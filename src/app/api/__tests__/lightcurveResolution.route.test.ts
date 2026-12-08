/**
 * @description Route-level tests for `GET /api/lightcurve/[id]`'s
 * resolution order for position-only stars (issue #37), exercising the
 * ACTUAL handler with SIMBAD and MAST stubbed:
 *   - identity lists KIC + TIC, both with light curves → TESS wins
 *     (`preferMission`), `resolvedVia: 'identity'`, no cone search;
 *   - identity lists only a TIC → TESS;
 *   - every listed id has an EMPTY listing → `no-coverage` (NOT OBSERVED)
 *     and the cone search is NEVER called;
 *   - `checkedMissions` on unavailable responses names exactly the
 *     missions queried (issue #35): the listed KIC/TIC missions on the
 *     identity path, Kepler + TESS once the cone runs, the id's own
 *     mission for a catalog id, none when MAST was never asked;
 *   - rows but no light curve → `no-product` (NO LIGHT CURVE), no cone;
 *   - an unreadable listing (429) keeps coverage unknown → its reason, no
 *     cone;
 *   - identity a confirmed miss / unreachable on every SIMBAD front / no
 *     KIC or TIC → the cone search runs, `resolvedVia: 'cone'`;
 *   - (EPIC ids are K2 mission ids since issue #35 and never reach this
 *     path — pinned in `lightcurveK2.route.test.ts`);
 *   - a light curve already cached for the id is served with ZERO network
 *     calls (remembered resolution), keeping its `resolvedVia`;
 *   - aborted MAST queries (cone, per-target listing, mission-id listing)
 *     report the distinct `timeout` reason — simulated by rejecting with
 *     the exact `TimeoutError` DOMException `AbortSignal.timeout` produces,
 *     so no case waits on a real timer;
 *   - every response carries `resolvedVia` (including synthetic and the
 *     no-position case, where it is null).
 *
 * Isolation: the route and the shared identity resolver derive their cache
 * dir from `os.tmpdir()` at module load, so this file points
 * `TMPDIR`/`TEMP`/`TMP` at a private temp dir BEFORE importing the route
 * (the machine's real `stellar-cache` is never touched). Each case uses a
 * unique star id, so the route's in-process caches can't leak between
 * cases. Light-curve "downloads" are avoided by pre-seeding the curve
 * cache for the mission(s) a case expects: a wrong mission choice would
 * try to download a segment, which the stub rejects as an unexpected URL.
 *
 * All network is stubbed (`globalThis.fetch`). Run via `npm run test:routes`.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, mkdtempSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

const REAL_TMP = os.tmpdir()
const TEST_TMP = mkdtempSync(path.join(REAL_TMP, 'lc-resolution-test-'))
const SAVED_ENV = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
const SAVED_NODE_ENV = process.env.NODE_ENV
const CACHE_DIR = path.join(TEST_TMP, 'stellar-cache')
const ROUTE_FILE = path.join(import.meta.dirname, '..', 'lightcurve', '[id]', 'route.ts')

/** @description The route's light-curve CACHE_SCHEMA_VERSION (mirrored; must match). */
const CURVE_SCHEMA_VERSION = 3

type RouteGet = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
let GET: RouteGet

/** @description Sets NODE_ENV at runtime (its type is read-only, but it's a plain env var). */
function setNodeEnv(value: string | undefined): void {
  ;(process.env as Record<string, string | undefined>).NODE_ENV = value
}

/**
 * @description A SIMBAD TAP JSON envelope for one object, in the measured
 * shape (`metadata` column list + positional `data` rows).
 * @param mainId SIMBAD main identifier.
 * @param ids Identifiers, joined with `|` as SIMBAD's `ids` column does.
 * @returns JSON body text.
 */
function simbadBody(mainId: string, ids: string[]): string {
  return JSON.stringify({
    metadata: [{ name: 'main_id' }, { name: 'otype' }, { name: 'ra' }, { name: 'dec' }, { name: 'ids' }],
    data: [[mainId, '*', 10, 20, ids.join('|')]],
  })
}

/** @description A well-formed SIMBAD envelope with zero rows — a genuine miss. */
const SIMBAD_MISS = JSON.stringify({
  metadata: [{ name: 'main_id' }, { name: 'otype' }, { name: 'ra' }, { name: 'dec' }, { name: 'ids' }],
  data: [],
})

/** @description Excerpt of the real CDS outage page (issue #39). */
const CDS_OUTAGE_HTML = '<!doctype html>\n<html lang="en"><head><title>Page unavailable — CDS</title></head><body>404</body></html>\n'

/**
 * @description One MAST per-target listing's behavior: PDC light curves
 * present, rows without a light curve, an empty listing, HTTP 429, or our
 * own timeout firing.
 */
type ListingPlan = 'lc' | 'rows-no-lc' | 'empty' | 'rate-limited' | 'timeout'

/** @description The SIMBAD answer per front: an identity, a miss, the HTML outage page, or a network failure. */
type SimbadPlan = { ids: string[]; mainId?: string } | 'miss' | 'outage' | 'down'

/** @description The cone search's behavior: an empty result, a resolved target, or our own timeout firing. */
type ConePlan = 'empty' | 'timeout' | { collection: 'Kepler' | 'TESS'; targetName: string }

/** @description What a case's stubbed upstreams return. */
interface Plan {
  simbad?: { cds?: SimbadPlan; cfa?: SimbadPlan }
  /** Keyed by MAST `target_name` (e.g. `kplr009163520`, `271545295`). */
  listings?: Record<string, ListingPlan>
  cone?: ConePlan
}

/** @description The `TimeoutError` DOMException that `AbortSignal.timeout` rejects a fetch with. */
function timeoutError(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError')
}

/**
 * @description A MAST TAP listing body for one target.
 * @param targetName MAST target name.
 * @param mission Mission collection.
 * @param plan `lc` → two PDC rows + a TPF; `rows-no-lc` → TPF/FFI rows only; `empty` → no rows.
 * @returns JSON body text.
 */
function listingBody(targetName: string, mission: 'Kepler' | 'TESS', plan: 'lc' | 'rows-no-lc' | 'empty'): string {
  const lc =
    mission === 'Kepler'
      ? [
          [`kplr${targetName}-q1`, `https://archive.stsci.edu/x/${targetName}-2009_llc.fits`, 'application/fits'],
          [`kplr${targetName}-q2`, `https://archive.stsci.edu/x/${targetName}-2010_llc.fits`, 'application/fits'],
        ]
      : [
          [`tess-${targetName}-s1`, `https://mast.stsci.edu/portal/Download/file?uri=mast:TESS/product/tess2019-s0001-${targetName}-s_lc.fits`, 'application/fits'],
          [`tess-${targetName}-s2`, `https://mast.stsci.edu/portal/Download/file?uri=mast:TESS/product/tess2019-s0002-${targetName}-s_lc.fits`, 'application/fits'],
        ]
  const noLc = [[`${targetName}-tp`, `https://archive.stsci.edu/x/${targetName}_tp.fits`, 'application/fits']]
  return JSON.stringify({
    info: [{ name: 'obs_id' }, { name: 'access_url' }, { name: 'access_format' }],
    data: plan === 'lc' ? [...lc, ...noLc] : plan === 'rows-no-lc' ? noLc : [],
  })
}

/**
 * @description Fetch stub dispatching by upstream: SIMBAD (per front), the
 * MAST per-target listing (per `target_name`), and the MAST cone search.
 * Records every call by kind; any other URL (a segment download) fails
 * the case.
 */
class UpstreamStub {
  calls: string[] = []
  private original = globalThis.fetch
  install(plan: Plan): void {
    this.calls = []
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('simbad.cds.unistra.fr') || url.includes('simbad.cfa.harvard.edu')) {
        const front = url.includes('simbad.cds.unistra.fr') ? 'cds' : 'cfa'
        this.calls.push(`simbad:${front}`)
        const p = plan.simbad?.[front] ?? 'down'
        if (p === 'down') throw new Error(`simulated SIMBAD ${front} network failure`)
        if (p === 'outage') return new Response(CDS_OUTAGE_HTML, { status: 404, headers: { 'content-type': 'text/html' } })
        return new Response(p === 'miss' ? SIMBAD_MISS : simbadBody(p.mainId ?? 'HD 1', p.ids), { status: 200 })
      }
      if (url.startsWith('https://mast.stsci.edu/vo-tap/')) {
        const query = new URL(url).searchParams.get('QUERY') ?? ''
        if (query.includes('CONTAINS(POINT')) {
          this.calls.push('cone')
          const p = plan.cone ?? 'empty'
          if (p === 'timeout') throw timeoutError()
          return new Response(
            JSON.stringify({
              info: [{ name: 'obs_id' }, { name: 'obs_collection' }, { name: 'target_name' }, { name: 'access_url' }, { name: 'access_format' }],
              data: p === 'empty' ? [] : [['o1', p.collection, p.targetName, 'x', 'application/fits']],
            }),
            { status: 200 },
          )
        }
        const target = query.match(/target_name='([^']+)'/)?.[1] ?? '?'
        const mission = query.includes("obs_collection='Kepler'") ? 'Kepler' : 'TESS'
        this.calls.push(`list:${target}`)
        const p = plan.listings?.[target] ?? 'empty'
        if (p === 'timeout') throw timeoutError()
        if (p === 'rate-limited') return new Response('slow down', { status: 429, statusText: 'Too Many Requests' })
        return new Response(listingBody(target, mission, p), { status: 200 })
      }
      throw new Error(`unexpected URL (segment download?) ${url}`)
    }) as typeof fetch
  }
  restore(): void {
    globalThis.fetch = this.original
  }
  count(prefix: string): number {
    return this.calls.filter(c => c.startsWith(prefix)).length
  }
}

const stub = new UpstreamStub()

/**
 * @description Seeds a complete current-schema curve-cache entry for
 * `<id>|<mission>`, so serving it needs no segment download.
 * @param id Request id.
 * @param mission Mission half of the cache key.
 * @param samples Sample count (distinct per mission so a case can tell which was served).
 */
async function seedCurve(id: string, mission: 'Kepler' | 'TESS', samples: number): Promise<void> {
  await fs.mkdir(CACHE_DIR, { recursive: true })
  const times = Array.from({ length: samples }, (_, i) => 100 + i * 0.02)
  const entry = {
    schemaVersion: CURVE_SCHEMA_VERSION,
    fetchedAt: new Date().toISOString(),
    sampleCount: samples,
    segmentFiles: ['seg-a.fits'],
    expectedSegments: 1,
    times,
    flux: times.map(() => 1),
  }
  const safe = `${id}|${mission}`.replace(/[^A-Za-z0-9_-]/g, '_')
  await fs.writeFile(path.join(CACHE_DIR, `${safe}.json`), JSON.stringify(entry), 'utf8')
}

/** @description Path of the route's remembered-resolution file for an id (mirrors the route's naming). */
function resolutionFile(id: string): string {
  return path.join(CACHE_DIR, `lc-resolution-${id.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
}

/**
 * @description Calls the handler for one id.
 * @param id Star id.
 * @param query Query string (default: a position, on-demand).
 * @returns The parsed JSON body.
 */
async function call(id: string, query = 'ra=10&dec=20&onDemand=1'): Promise<Record<string, unknown>> {
  const res = await GET(new Request(`http://localhost/api/lightcurve/${id}?${query}`), {
    params: Promise.resolve({ id }),
  })
  return (await res.json()) as Record<string, unknown>
}

/** @description Waits until no atomic-write temp file remains in the cache dir (fire-and-forget writes). */
async function settleWrites(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const files = await fs.readdir(CACHE_DIR).catch(() => [] as string[])
    if (!files.some(f => f.endsWith('.tmp'))) return
    await new Promise(r => setTimeout(r, 10))
  }
}

before(async () => {
  process.env.TMPDIR = TEST_TMP
  process.env.TEMP = TEST_TMP
  process.env.TMP = TEST_TMP
  assert.equal(os.tmpdir(), TEST_TMP, 'os.tmpdir() must follow the redirected env')
  setNodeEnv('production')
  ;({ GET } = (await import(pathToFileURL(ROUTE_FILE).href)) as { GET: RouteGet })
})
after(async () => {
  stub.restore()
  setNodeEnv(SAVED_NODE_ENV)
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await settleWrites()
  await fs.rm(TEST_TMP, { recursive: true, force: true, maxRetries: 5 })
})
beforeEach(() => setNodeEnv('production'))
afterEach(async () => {
  stub.restore()
  await settleWrites()
})

describe('lightcurve route — identity-first resolution (issue #37)', () => {
  it('KIC + TIC both with light curves → TESS wins, resolvedVia identity, no cone search', async () => {
    const id = 'HIP900001'
    await seedCurve(id, 'Kepler', 30)
    await seedCurve(id, 'TESS', 40)
    stub.install({
      simbad: { cds: 'outage', cfa: { mainId: 'HD 186155', ids: ['HIP 900001', 'KIC 9163520', 'TIC 271545295'] } },
      listings: { kplr009163520: 'lc', '271545295': 'lc' },
    })
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'TESS', 'existing TESS-preferred rule')
    assert.equal((body.times as number[]).length, 40, 'the TESS curve was served')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('cone'), 0, 'the cone search is never called when identity resolves')
    assert.equal(stub.count('list:kplr009163520'), 1, 'KIC listed')
    assert.equal(stub.count('list:271545295'), 1, 'TIC listed')
    assert.deepEqual(stub.calls.filter(c => c.startsWith('simbad')), ['simbad:cds', 'simbad:cfa'], 'identity used the mirror fallback')
    const identityCache = JSON.parse(await fs.readFile(path.join(CACHE_DIR, 'identity-hip900001.json'), 'utf8'))
    assert.equal(identityCache.servedBy, 'cfa', 'the SAME identity cache as /api/identity, labeled servedBy')
  })

  it('a cached light curve is then served with ZERO network calls, keeping resolvedVia', async () => {
    const id = 'HIP900001' // resolved (and remembered) by the previous case
    stub.install({})
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'TESS')
    assert.equal(body.resolvedVia, 'identity')
    assert.deepEqual(stub.calls, [], 'no SIMBAD, listing, or cone call')
    const remembered = JSON.parse(await fs.readFile(resolutionFile(id), 'utf8'))
    assert.equal(remembered.mission, 'TESS')
    assert.equal(remembered.resolvedVia, 'identity')
  })

  it('a remembered resolution on DISK serves the cached curve with zero network calls', async () => {
    const id = 'HIP900002'
    await seedCurve(id, 'Kepler', 25)
    await fs.writeFile(
      resolutionFile(id),
      JSON.stringify({ schemaVersion: 1, id, mission: 'Kepler', targetName: 'kplr000000042', resolvedVia: 'cone', resolvedAt: new Date().toISOString() }),
    )
    stub.install({})
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'Kepler')
    assert.equal(body.resolvedVia, 'cone', 'the label of how it was originally resolved')
    assert.deepEqual(stub.calls, [], 'zero network calls')
  })

  it('identity lists only a TIC with a light curve → TESS', async () => {
    const id = 'HIP900003'
    await seedCurve(id, 'TESS', 33)
    stub.install({ simbad: { cds: { ids: ['HIP 900003', 'TIC 41232189'] } }, listings: { '41232189': 'lc' } })
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'TESS')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('list:'), 1, 'only the listed TIC was queried')
    assert.equal(stub.count('cone'), 0)
  })

  it('every listed id has an EMPTY listing → NOT OBSERVED, and the cone search is NEVER called', async () => {
    const id = 'HIP900004'
    stub.install({
      simbad: { cds: { ids: ['KIC 6106152', 'TIC 399821989'] } },
      listings: { kplr006106152: 'empty', '399821989': 'empty' },
    })
    const body = await call(id)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'no-coverage')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('cone'), 0, 'empty listings are final — no fall-through to the cone search')
    assert.deepEqual(body.checkedMissions, ['Kepler', 'TESS'], 'both listed ids were queried')
  })

  it('an identity listing only a KIC, empty → checkedMissions names Kepler alone (TESS was never asked)', async () => {
    const id = 'HIP900050'
    stub.install({ simbad: { cds: { ids: ['KIC 5555555'] } }, listings: { kplr005555555: 'empty' } })
    const body = await call(id)
    assert.equal(body.reason, 'no-coverage')
    assert.equal(body.resolvedVia, 'identity')
    assert.deepEqual(body.checkedMissions, ['Kepler'])
    assert.equal(stub.count('list:TESS'), 0)
    assert.equal(stub.count('cone'), 0)
  })

  it('rows but no light curve on every listed id → NO LIGHT CURVE, no cone search', async () => {
    const id = 'HIP900005' // Arcturus-shaped: TIC with pixel files only
    stub.install({ simbad: { cds: { ids: ['TIC 459832522'] } }, listings: { '459832522': 'rows-no-lc' } })
    const body = await call(id)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'no-product')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('cone'), 0)
  })

  it('one empty listing + one with rows but no light curve → NO LIGHT CURVE (observed, nothing to plot)', async () => {
    const id = 'HIP900006'
    stub.install({
      simbad: { cds: { ids: ['KIC 1111111', 'TIC 2222222'] } },
      listings: { kplr001111111: 'empty', '2222222': 'rows-no-lc' },
    })
    const body = await call(id)
    assert.equal(body.reason, 'no-product')
    assert.equal(stub.count('cone'), 0)
  })

  it('an unreadable listing keeps coverage unknown → its reason wins over "not observed", no cone', async () => {
    const id = 'HIP900007'
    stub.install({
      simbad: { cds: { ids: ['KIC 3333333', 'TIC 4444444'] } },
      listings: { kplr003333333: 'rate-limited', '4444444': 'empty' },
    })
    const body = await call(id)
    assert.equal(body.reason, 'rate-limited', 'never claim NOT OBSERVED while one listing went unread')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('cone'), 0)
  })

  it('identity is a confirmed SIMBAD miss → cone search, resolvedVia cone', async () => {
    const id = 'HIP900008'
    stub.install({ simbad: { cds: 'miss' }, cone: 'empty' })
    const body = await call(id)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'no-coverage')
    assert.equal(body.resolvedVia, 'cone')
    assert.deepEqual(body.checkedMissions, ['Kepler', 'TESS'], 'the cone search covers exactly Kepler + TESS')
    assert.equal(stub.count('cone'), 1)
    assert.equal(stub.count('simbad:cfa'), 0, 'a well-formed miss is final on the primary front')
  })

  it('identity unreachable on every SIMBAD front → cone search, resolving a target', async () => {
    const id = 'HIP900009'
    await seedCurve(id, 'Kepler', 27)
    stub.install({ simbad: { cds: 'outage', cfa: 'down' }, cone: { collection: 'Kepler', targetName: 'kplr000000777' } })
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'Kepler')
    assert.equal(body.resolvedVia, 'cone')
    assert.equal(stub.count('simbad'), 2, 'both SIMBAD fronts were tried')
    assert.equal(stub.count('cone'), 1)
    await assert.rejects(fs.stat(path.join(CACHE_DIR, 'identity-hip900009.json')), 'an outage is never cached as an identity')
  })

  it('identity lists no KIC or TIC → cone search', async () => {
    const id = 'HIP900010'
    stub.install({ simbad: { cds: { ids: ['HIP 900010', 'HD 99999'] } }, cone: 'empty' })
    const body = await call(id)
    assert.equal(body.resolvedVia, 'cone')
    assert.equal(stub.count('list:'), 0)
    assert.equal(stub.count('cone'), 1)
  })
})

describe('lightcurve route — timeout reason (issue #37)', () => {
  it('an aborted cone search reports reason "timeout", distinct from fetch-error', async () => {
    const id = 'HIP900012'
    stub.install({ simbad: { cds: 'miss' }, cone: 'timeout' })
    const body = await call(id)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'timeout')
    assert.equal(body.resolvedVia, 'cone')
    assert.match(String(body.error), /30 s/, 'detail names the shared cone timeout')
  })

  it('an aborted per-target listing on the identity path reports "timeout" and does not cone-search', async () => {
    const id = 'HIP900013'
    stub.install({ simbad: { cds: { ids: ['TIC 5555555'] } }, listings: { '5555555': 'timeout' } })
    const body = await call(id)
    assert.equal(body.reason, 'timeout')
    assert.equal(body.resolvedVia, 'identity')
    assert.equal(stub.count('cone'), 0)
  })

  it('an aborted listing for a KIC catalog id reports "timeout" with resolvedVia mission-id', async () => {
    const id = 'KIC900000014'
    stub.install({ listings: { kplr900000014: 'timeout' } })
    const body = await call(id, '')
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'timeout')
    assert.equal(body.resolvedVia, 'mission-id')
    assert.deepEqual(body.checkedMissions, ['Kepler'], 'a KIC id is checked in Kepler only')
  })

  it('a non-timeout transport failure still reports "fetch-error"', async () => {
    const id = 'HIP900015'
    stub.install({ simbad: { cds: 'miss' } })
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('simbad')) return new Response(SIMBAD_MISS, { status: 200 })
      throw new TypeError('fetch failed')
    }) as typeof fetch
    const body = await call(id)
    assert.equal(body.reason, 'fetch-error')
    assert.equal(body.resolvedVia, 'cone')
  })
})

describe('lightcurve route — every response carries resolvedVia', () => {
  it('real data for a KIC catalog id → mission-id', async () => {
    const id = 'KIC900000016'
    await seedCurve(id, 'Kepler', 21)
    stub.install({})
    const body = await call(id, '')
    assert.equal(body.source, 'real')
    assert.equal(body.resolvedVia, 'mission-id')
  })

  it('a non-catalog id with no position → null (MAST never queried)', async () => {
    stub.install({})
    const body = await call('HIP900017', '')
    assert.equal(body.source, 'unavailable')
    assert.ok('resolvedVia' in body, 'the field is present')
    assert.equal(body.resolvedVia, null)
    assert.deepEqual(body.checkedMissions, [], 'MAST was never asked, so no mission may be named')
    assert.deepEqual(stub.calls, [])
  })

  it('the dev-only synthetic fallback also carries it', async () => {
    setNodeEnv('development')
    const id = 'KIC900000018'
    stub.install({ listings: { kplr900000018: 'empty' } })
    const body = await call(id, '')
    assert.equal(body.source, 'synthetic')
    assert.equal(body.resolvedVia, 'mission-id')
  })
})
