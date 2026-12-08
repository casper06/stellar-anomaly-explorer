/**
 * @description Route-level tests for the SIMBAD identity handler —
 * exercising the ACTUAL `GET` function to pin the cache/TTL wiring
 * end to end:
 *   - a FRESH entry (< 30-day TTL) is served from disk with no SIMBAD
 *     fetch;
 *   - an EXPIRED entry triggers a live refetch; success rewrites the
 *     cache and serves `real`;
 *   - an EXPIRED entry + fetch FAILURE serves the expired entry with
 *     `stale: true` (graceful degradation);
 *   - no cache + fetch failure → `unavailable`;
 *   - a MISS (SIMBAD empty data) is cached as `identity: null` and the
 *     next request is served from disk without a fetch;
 *   - a schema-version-mismatched entry is refetched even when fresh,
 *     and is NEVER served as the stale fallback;
 *   - an unsafe id is rejected 400 before any network or disk touch.
 *
 * The route hardcodes its per-star cache file under the OS temp dir;
 * tests write that exact file with a controlled `fetchedAt`, stub
 * `globalThis.fetch` with the FROZEN real KIC8462852 fixture, and back
 * up / restore any pre-existing cache.
 *
 * Run via `npm run test:routes` (route-test resolver: `@/…` alias +
 * `next/server` shim).
 */
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { GET } from '@/app/api/identity/[id]/route'

const CACHE_DIR = path.join(os.tmpdir(), 'stellar-cache')

/**
 * @description The star id these tests own on disk.
 *
 * Deliberately a SYNTHETIC id, not the real `KIC8462852` whose fixture
 * body is served below: the cache directory is shared with anything
 * else on this machine that talks to the route — a running dev server,
 * a browser session, an E2E run. Using a real id let a concurrent
 * writer clobber the exact file these tests back up and restore, which
 * produced an intermittent failure (observed 2026-07-18 with a dev
 * server open in another terminal). No real session ever resolves this
 * id, so the tests are now isolated by construction rather than by
 * hoping nothing else runs.
 */
const STAR = 'KIC999999998'

/**
 * @description Mirrors the route's `cacheKeyFor` normalization
 * (lowercase, whitespace-collapsed, non-filename chars replaced).
 * Duplicated rather than imported because these tests assert the
 * route's ON-DISK layout from the outside — importing the route's own
 * helper would make a key-derivation regression invisible here.
 * @param lookup Lookup key as sent to the route.
 * @returns Absolute cache file path.
 */
function cacheFileFor(lookup: string): string {
  const key = lookup.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_')
  return path.join(CACHE_DIR, `identity-${key}.json`)
}

const CACHE_FILE = cacheFileFor(STAR)

/** @description Current cache schema version (2 = normalized keys; 3 = `servedBy` label, issue #39). */
const SCHEMA_VERSION = 3

const DAY = 24 * 3600 * 1000

/**
 * @description The frozen real SIMBAD TAP body for Tabby's Star, served
 * as the stubbed upstream response regardless of which id the test asks
 * for. The fixture FILENAME is the real star's (`KIC8462852.json`) —
 * only the id these tests write to disk under is synthetic (`STAR`),
 * and the two are intentionally decoupled: the body needs to be a real
 * response, the cache path needs to be one nothing else touches.
 */
const TABBY_BODY = JSON.parse(
  readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'lib', '__tests__', 'fixtures', 'simbad', 'KIC8462852.json'), 'utf8'),
).response

/** @description A structurally valid SIMBAD response with zero rows (a miss). */
const MISS_BODY = { metadata: TABBY_BODY.metadata, data: [] }

/**
 * @description Invokes the route handler for one star id.
 * @param id Star id path segment.
 * @returns Parsed JSON body and HTTP status.
 */
async function call(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await GET(new Request('http://localhost/api/identity/' + id), { params: Promise.resolve({ id }) })
  return { status: res.status, body: await res.json() }
}

/** @description Writes the route's cache file with a controlled age, version and served-by front. */
async function writeCache(
  identity: unknown,
  ageMs: number,
  schemaVersion = SCHEMA_VERSION,
  servedBy = 'cds',
): Promise<void> {
  await fs.mkdir(CACHE_DIR, { recursive: true })
  await fs.writeFile(
    CACHE_FILE,
    JSON.stringify({ schemaVersion, fetchedAt: Date.now() - ageMs, identity, servedBy }),
    'utf8',
  )
}

/** @description Fetch stub: counts calls; serves a fixed body or rejects. */
class FetchStub {
  called = 0
  private original = globalThis.fetch
  install(body: unknown | 'fail'): void {
    this.called = 0
    globalThis.fetch = (async () => {
      this.called++
      if (body === 'fail') throw new Error('simulated network failure')
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch
  }
  restore(): void {
    globalThis.fetch = this.original
  }
}

const fetchStub = new FetchStub()
let saved: string | null = null

before(async () => {
  try {
    saved = await fs.readFile(CACHE_FILE, 'utf8')
  } catch {
    saved = null
  }
})
after(async () => {
  if (saved === null) await fs.rm(CACHE_FILE, { force: true })
  else await fs.writeFile(CACHE_FILE, saved, 'utf8')
})
afterEach(async () => {
  fetchStub.restore()
  await fs.rm(CACHE_FILE, { force: true })
})

describe('identity route — cache + TTL + fallback wiring', () => {
  it('serves a FRESH entry from disk with no SIMBAD fetch', async () => {
    await writeCache({ mainId: 'TYC 3162-665-1', otype: '*', ra: 1, dec: 2, kic: '8462852', tic: null, epic: null, hip: null, gaiaDr3: null, twoMass: null, tycho: null, commonNames: [], allIds: [] }, 1 * DAY)
    fetchStub.install(TABBY_BODY)
    const { body } = await call(STAR)
    assert.equal(body.source, 'cached')
    assert.equal((body.identity as Record<string, unknown>).kic, '8462852')
    assert.equal(body.stale, undefined)
    assert.equal(fetchStub.called, 0)
  })

  it('refetches an EXPIRED entry, rewrites the cache, serves real', async () => {
    await writeCache(null, 40 * DAY) // 40d > 30-day TTL
    fetchStub.install(TABBY_BODY)
    const { body } = await call(STAR)
    assert.equal(body.source, 'real')
    assert.equal(fetchStub.called, 1)
    const identity = body.identity as Record<string, unknown>
    assert.equal(identity.mainId, 'TYC 3162-665-1')
    assert.equal(identity.tic, '185336364')
    // Cache was rewritten with a fresh fetchedAt.
    const onDisk = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'))
    assert.ok(Date.now() - onDisk.fetchedAt < 60_000, 'cache fetchedAt is fresh')
    assert.equal(onDisk.identity.mainId, 'TYC 3162-665-1')
  })

  it('serves an EXPIRED entry with stale:true when the live refetch fails', async () => {
    const expired = { mainId: 'TYC 3162-665-1', otype: '*', ra: 1, dec: 2, kic: '8462852', tic: null, epic: null, hip: null, gaiaDr3: null, twoMass: null, tycho: null, commonNames: [], allIds: [] }
    await writeCache(expired, 40 * DAY)
    fetchStub.install('fail')
    const { body } = await call(STAR)
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, true)
    assert.ok(body.error, 'failure reason is surfaced')
    assert.equal((body.identity as Record<string, unknown>).kic, '8462852')
  })

  it('returns unavailable when there is no cache and the fetch fails', async () => {
    fetchStub.install('fail')
    const { body } = await call(STAR)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.identity, null)
    assert.ok(body.error)
  })

  it('caches a MISS (identity:null) and serves the second request from disk', async () => {
    fetchStub.install(MISS_BODY)
    const first = await call(STAR)
    assert.equal(first.body.source, 'real')
    assert.equal(first.body.identity, null, 'SIMBAD consulted, object unknown')
    assert.equal(fetchStub.called, 1)
    const second = await call(STAR)
    assert.equal(second.body.source, 'cached')
    assert.equal(second.body.identity, null)
    assert.equal(fetchStub.called, 1, 'miss was served from cache, no second query')
  })

  it('treats a schema-version mismatch as a miss (refetch even when fresh, never the stale fallback)', async () => {
    await writeCache({ mainId: 'old-shape' }, 1 * DAY, 0) // fresh but v0
    fetchStub.install(TABBY_BODY)
    const { body } = await call(STAR)
    assert.equal(body.source, 'real', 'mismatched entry refetched despite being fresh')
    assert.equal(fetchStub.called, 1)

    // And a mismatched entry must NOT be served when the refetch fails.
    await writeCache({ mainId: 'old-shape' }, 1 * DAY, 0)
    fetchStub.install('fail')
    const failed = await call(STAR)
    assert.equal(failed.body.source, 'unavailable', 'v0 entry is not a usable fallback')
  })

  it('rejects an unsafe id with 400 before any fetch', async () => {
    fetchStub.install(TABBY_BODY)
    const { status, body } = await call('KIC1/../evil')
    assert.equal(status, 400)
    assert.equal(body.source, 'unavailable')
    assert.equal(fetchStub.called, 0)
  })
})

/**
 * @description Free-text NAME lookups (phase B3 mechanism (b)). The
 * route accepts a name in the same segment an id goes in, because
 * SIMBAD's `ident` join matches any alias — these pin that the wider
 * input alphabet works and that it did not widen what reaches the
 * filesystem.
 */
describe('identity route — name lookups (phase B3 mechanism (b))', () => {
  // Synthetic name, same isolation reasoning as STAR above: a real name
  // like "Boyajian's Star" is exactly what a concurrent dev session or
  // E2E run would write. The apostrophe and space are what matter here
  // (they are what the v1 SAFE_ID rejected), not the specific words.
  const NAME = "Zzz Testfixture's Star"
  const NAME_CACHE = cacheFileFor(NAME)
  const NOCAT_NAME = 'ZzzTestfixtureNoCatalog'

  afterEach(async () => {
    await fs.rm(NAME_CACHE, { force: true })
    await fs.rm(cacheFileFor(NOCAT_NAME), { force: true })
  })

  it('accepts a name with a space and an apostrophe (the v1 SAFE_ID would have 400ed)', async () => {
    fetchStub.install(TABBY_BODY)
    const { status, body } = await call(NAME)
    assert.equal(status, 200)
    assert.equal(body.source, 'real')
    assert.equal((body.identity as Record<string, unknown>).kic, '8462852')
    assert.equal(fetchStub.called, 1)
  })

  it('writes the name cache under a filename-safe normalized key', async () => {
    fetchStub.install(TABBY_BODY)
    await call(NAME)
    const onDisk = JSON.parse(await fs.readFile(NAME_CACHE, 'utf8'))
    assert.equal(onDisk.identity.kic, '8462852')
    // The apostrophe and space must not survive into the filename.
    assert.equal(path.basename(NAME_CACHE), 'identity-zzz_testfixture_s_star.json')
  })

  it('shares one cache entry across case and spacing variants', async () => {
    fetchStub.install(TABBY_BODY)
    await call(NAME)
    assert.equal(fetchStub.called, 1)
    // SIMBAD matching is case/whitespace-insensitive, so these are the
    // same query upstream and must not each cost a round trip.
    const upper = await call("ZZZ  TESTFIXTURE'S   STAR")
    assert.equal(upper.body.source, 'cached')
    assert.equal(fetchStub.called, 1, 'variant served from the same cache entry')
  })

  it('resolves a real object that carries no stellar catalog id (the not-tracked source case)', async () => {
    const M31_BODY = JSON.parse(
      readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'lib', '__tests__', 'fixtures', 'simbad', 'M31.json'), 'utf8'),
    ).response
    fetchStub.install(M31_BODY)
    const { body } = await call(NOCAT_NAME)
    assert.equal(body.source, 'real')
    const identity = body.identity as Record<string, unknown>
    // The route's job ends at "SIMBAD knows it"; deciding that we do
    // not render it is `resolveAgainstCatalog`'s (unit-tested there).
    assert.ok(identity, 'SIMBAD recognizes M31')
    assert.equal(identity.kic, null)
    assert.equal(identity.tic, null)
    assert.equal(identity.epic, null)
    assert.equal(identity.hip, null)
  })

  it('still rejects path separators and other junk', async () => {
    fetchStub.install(TABBY_BODY)
    for (const bad of ['../etc/passwd', 'a/b', 'a\\b', 'x'.repeat(65), '']) {
      const { status } = await call(bad)
      assert.equal(status, 400, `${JSON.stringify(bad)} must be rejected`)
    }
    assert.equal(fetchStub.called, 0, 'no rejected input reached the network')
  })
})

/**
 * @description Excerpt of the real CDS outage page (issue #39), served
 * since 2026-11-09 for every SIMBAD/VizieR path as an HTTP 404
 * `text/html` document. Captured 2026-12-07.
 */
const CDS_OUTAGE_HTML =
  '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n' +
  '  <title>Page unavailable — CDS</title>\n</head>\n<body>\n' +
  '  <h1>404</h1><p>This page is currently unavailable.</p>\n</body>\n</html>\n'

/** @description One front's stubbed behavior: a JSON body, an HTML page at a status, or down. */
type FrontPlan = { json: unknown } | { html: string; status: number } | 'down'

/**
 * @description Host-dispatching fetch stub for the mirror tests: routes
 * each request by origin (CDS `simbad.cds.unistra.fr` vs CfA
 * `simbad.cfa.harvard.edu`) and records which fronts were queried.
 */
class MirrorStub {
  calls: string[] = []
  private original = globalThis.fetch
  install(plan: { cds: FrontPlan; cfa: FrontPlan }): void {
    this.calls = []
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      const front = url.includes('simbad.cfa.harvard.edu') ? 'cfa' : url.includes('simbad.cds.unistra.fr') ? 'cds' : null
      if (front === null) throw new Error(`unexpected host in ${url}`)
      this.calls.push(front)
      const p = plan[front]
      if (p === 'down') throw new Error(`simulated ${front} network failure`)
      if ('html' in p) return new Response(p.html, { status: p.status, headers: { 'content-type': 'text/html' } })
      return new Response(JSON.stringify(p.json), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
  }
  restore(): void {
    globalThis.fetch = this.original
  }
}

/**
 * @description Mirror fallback (issue #39): the identical query is tried on
 * CDS, then the CfA mirror; the CDS HTML outage page is a FAILURE, never a
 * miss; a genuine miss stays a cached miss; an outage is never cached.
 */
describe('identity route — CDS → CfA mirror fallback (issue #39)', () => {
  const mirror = new MirrorStub()
  afterEach(() => mirror.restore())

  it('CDS outage (HTML 404) + CfA hit → real, servedBy cfa, persisted with the label', async () => {
    mirror.install({ cds: { html: CDS_OUTAGE_HTML, status: 404 }, cfa: { json: TABBY_BODY } })
    const { body } = await call(STAR)
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'cfa', 'mirror substitution is labeled, never silent')
    assert.equal((body.identity as Record<string, unknown>).tic, '185336364')
    assert.deepEqual(mirror.calls, ['cds', 'cfa'], 'primary tried first, then the mirror')
    const onDisk = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'))
    assert.equal(onDisk.servedBy, 'cfa', 'served-by is persisted for the audit trail')
    assert.equal(onDisk.schemaVersion, SCHEMA_VERSION)
  })

  it('an HTML outage page served with HTTP 200 is still a failure (body-sniff, not status-trust)', async () => {
    mirror.install({ cds: { html: CDS_OUTAGE_HTML, status: 200 }, cfa: { json: TABBY_BODY } })
    const { body } = await call(STAR)
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'cfa', 'a 200 HTML page must not be trusted as SIMBAD data')
  })

  it('CDS outage + CfA MISS → a genuine miss, cached as identity:null and served from disk next time', async () => {
    mirror.install({ cds: { html: CDS_OUTAGE_HTML, status: 404 }, cfa: { json: MISS_BODY } })
    const first = await call(STAR)
    assert.equal(first.body.source, 'real')
    assert.equal(first.body.identity, null, 'SIMBAD (mirror) consulted, object unknown')
    assert.equal(first.body.servedBy, 'cfa')
    const onDisk = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'))
    assert.equal(onDisk.identity, null, 'the miss is cached')
    assert.equal(onDisk.servedBy, 'cfa')
    const callsAfterFirst = mirror.calls.length
    const second = await call(STAR)
    assert.equal(second.body.source, 'cached')
    assert.equal(second.body.identity, null)
    assert.equal(mirror.calls.length, callsAfterFirst, 'cached miss → no re-query')
  })

  it('a well-formed MISS from CDS is final — the mirror is not asked again', async () => {
    mirror.install({ cds: { json: MISS_BODY }, cfa: { json: TABBY_BODY } })
    const { body } = await call(STAR)
    assert.equal(body.source, 'real')
    assert.equal(body.identity, null)
    assert.equal(body.servedBy, 'cds')
    assert.deepEqual(mirror.calls, ['cds'], 'a miss is SIMBAD\'s answer, not an outage')
  })

  it('ALL fronts down → unavailable, and the outage is NOT cached as a miss', async () => {
    mirror.install({ cds: { html: CDS_OUTAGE_HTML, status: 404 }, cfa: 'down' })
    const { body } = await call(STAR)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.identity, null)
    assert.match(String(body.error), /CDS: HTTP 404 \(HTML outage page\).*CfA:/, 'both fronts named in the error')
    await assert.rejects(fs.readFile(CACHE_FILE, 'utf8'), /ENOENT/, 'nothing was written to the cache')

    // Proof the outage did not poison the cache: once a front recovers,
    // the identity resolves instead of being served as a cached miss.
    mirror.install({ cds: { json: TABBY_BODY }, cfa: 'down' })
    const recovered = await call(STAR)
    assert.equal(recovered.body.source, 'real')
    assert.equal((recovered.body.identity as Record<string, unknown>).kic, '8462852')
  })

  it('ALL fronts down + an EXPIRED entry → stale fallback keeps the entry\'s servedBy', async () => {
    const expired = { mainId: 'TYC 3162-665-1', otype: '*', ra: 1, dec: 2, kic: '8462852', tic: null, epic: null, hip: null, gaiaDr3: null, twoMass: null, tycho: null, commonNames: [], allIds: [] }
    await writeCache(expired, 40 * DAY, SCHEMA_VERSION, 'cfa')
    mirror.install({ cds: { html: CDS_OUTAGE_HTML, status: 404 }, cfa: 'down' })
    const { body } = await call(STAR)
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, true)
    assert.equal(body.servedBy, 'cfa')
  })

  it('a current-version entry with no servedBy label is treated as a miss (refetched, never served unlabeled)', async () => {
    await fs.mkdir(CACHE_DIR, { recursive: true })
    await fs.writeFile(
      CACHE_FILE,
      JSON.stringify({ schemaVersion: SCHEMA_VERSION, fetchedAt: Date.now() - DAY, identity: null }),
      'utf8',
    )
    mirror.install({ cds: { json: TABBY_BODY }, cfa: 'down' })
    const { body } = await call(STAR)
    assert.equal(body.source, 'real', 'unlabeled entry refetched')
    assert.equal(body.servedBy, 'cds')
  })
})
