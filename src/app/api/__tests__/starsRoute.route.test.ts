/**
 * @description Route-level tests for `GET /api/stars` — the Hipparcos
 * catalog proxy — pinning the VizieR mirror fallback added for issue #39
 * (CDS offline since 2026-11-09; CfA and IDIA serve the identical query):
 *   - CDS serves its HTML outage page and CfA serves valid TSV → `real`,
 *     `servedBy: 'cfa'`, and the disk cache records the label;
 *   - every front fails → `source: 'fallback'` with the 11 curated seeds
 *     ONLY (the client decides what to render around them), the error
 *     names every front, and nothing is cached;
 *   - per-front body-sniffing: an HTML body at HTTP 200, a short TSV, a
 *     wrong header row, and a non-TSV content-type each count as a
 *     FAILURE of that front (the next front is tried);
 *   - a healthy CDS is used first and the mirrors are never queried;
 *   - disk cache: a fresh v3 entry is served without a fetch; an EXPIRED
 *     entry is served `stale: true` (keeping its `servedBy`) only when
 *     every front fails; an old-schema (v2, unlabeled) entry is never
 *     served, fresh or stale.
 *
 * Isolation: the route derives its cache dir from `os.tmpdir()` at module
 * load and keeps an in-process catalog cache. This file therefore points
 * `TMPDIR`/`TEMP`/`TMP` at a private temp dir BEFORE importing the route,
 * and imports a FRESH module instance per case (`?case=N` query), so no
 * case sees another's in-process cache and the machine's real
 * `stellar-cache` directory is never touched.
 *
 * All network is stubbed (`globalThis.fetch`, dispatched by origin).
 * Run via `npm run test:routes`.
 */
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, mkdtempSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { KNOWN_ANOMALIES } from '@/lib/starCatalog'

const REAL_TMP = os.tmpdir()
const TEST_TMP = mkdtempSync(path.join(REAL_TMP, 'stars-route-test-'))
const SAVED_ENV = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
const CACHE_FILE = path.join(TEST_TMP, 'stellar-cache', 'hipparcos-catalog.json')
const ROUTE_FILE = path.join(import.meta.dirname, '..', 'stars', 'route.ts')
const SCHEMA_VERSION = 3
const DAY = 24 * 3600 * 1000

/** @description A catalog size comfortably above the route's 10,000-row acceptance threshold. */
const FULL_ROWS = 10500

/**
 * @description Builds a VizieR-shaped TSV body: `#` comment preamble, the
 * column-name header, the unit row, the dash separator, then `rows` data
 * lines (HIP ids from 1, positions spread over the sky).
 * @param rows Number of data rows.
 * @param header Header columns (override to simulate a contract change).
 * @returns TSV text.
 */
function vizierTsv(rows: number, header = ['HIP', 'RAICRS', 'DEICRS', 'Vmag', 'B-V']): string {
  const lines = [
    '#',
    '#   VizieR Astronomical Server vizier.cfa.harvard.edu',
    '#INFO\tservice_protocol=ASU',
    '',
    header.join('\t'),
    ' \tdeg\tdeg\tmag\tmag',
    '------\t------------\t------------\t-----\t------',
  ]
  for (let i = 1; i <= rows; i++) {
    const ra = ((i * 7.3) % 360).toFixed(8)
    const dec = (((i * 3.1) % 180) - 90).toFixed(8)
    lines.push(`${String(i).padStart(6)}\t${ra.padStart(12, '0')}\t${dec}\t ${(5 + (i % 7)).toFixed(2)}\t 0.500`)
  }
  return lines.join('\n') + '\n'
}

/** @description Excerpt of the real CDS outage page (issue #39), captured 2026-12-07. */
const CDS_OUTAGE_HTML =
  '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n' +
  '  <title>Page unavailable — CDS</title>\n</head>\n<body>\n' +
  '  <h1>404</h1><p>This page is currently unavailable.</p>\n</body>\n</html>\n'

const TSV_TYPE = 'text/tab-separated-values'

/** @description One front's stubbed response, or `'down'` (network failure). */
type FrontPlan = { body: string; status?: number; contentType?: string } | 'down'
type Front = 'cds' | 'cfa' | 'idia'

/**
 * @description Origin-dispatching fetch stub; records which fronts were
 * queried, in order.
 */
class FetchStub {
  calls: Front[] = []
  private original = globalThis.fetch
  install(plan: Partial<Record<Front, FrontPlan>>): void {
    this.calls = []
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      const front: Front | null = url.includes('vizier.cds.unistra.fr')
        ? 'cds'
        : url.includes('vizier.cfa.harvard.edu')
          ? 'cfa'
          : url.includes('vizier.idia.ac.za')
            ? 'idia'
            : null
      if (front === null) throw new Error(`unexpected host in ${url}`)
      this.calls.push(front)
      const p = plan[front] ?? 'down'
      if (p === 'down') throw new Error(`simulated ${front} network failure`)
      return new Response(p.body, {
        status: p.status ?? 200,
        headers: { 'content-type': p.contentType ?? TSV_TYPE },
      })
    }) as typeof fetch
  }
  restore(): void {
    globalThis.fetch = this.original
  }
}

const stub = new FetchStub()
let caseN = 0
/**
 * @description Set when a case's response came from a LIVE fetch, i.e. the
 * route fired its un-awaited disk-cache write. `afterEach` waits for that
 * write to land before deleting the file — otherwise it lands AFTER the
 * cleanup and the next case reads it as a disk-cache hit.
 */
let pendingWrite = false

/**
 * @description Imports a FRESH instance of the route module (empty
 * in-process cache) and calls its GET.
 * @returns HTTP status and parsed body.
 */
async function callFresh(): Promise<{ status: number; body: Record<string, unknown> }> {
  caseN++
  const mod = (await import(`${pathToFileURL(ROUTE_FILE).href}?case=${caseN}`)) as {
    GET: () => Promise<Response>
  }
  const res = await mod.GET()
  const body = (await res.json()) as Record<string, unknown>
  pendingWrite = body.source === 'real' && body.stale === undefined && stub.calls.length > 0
  return { status: res.status, body }
}

/**
 * @description Waits for the route's fire-and-forget cache write to land.
 * @returns The parsed cache entry.
 */
async function waitForCache(): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    try {
      return JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'))
    } catch {
      await new Promise(r => setTimeout(r, 20))
    }
  }
  throw new Error('cache file was never written')
}

/**
 * @description Writes a cache entry directly, with a controlled schema,
 * label and age (the route reads age from the file mtime).
 */
async function writeCache(opts: { schemaVersion?: number; servedBy?: string | null; ageMs: number }): Promise<void> {
  const stars = Array.from({ length: FULL_ROWS }, (_, i) => ({
    id: `HIP${i + 1}`,
    name: `HIP ${i + 1}`,
    ra: (i * 7.3) % 360,
    dec: ((i * 3.1) % 180) - 90,
    magnitude: 7,
    colorIndex: 0.5,
    hasAnomaly: false,
    anomalyScore: 0,
  }))
  const entry: Record<string, unknown> = {
    schemaVersion: opts.schemaVersion ?? SCHEMA_VERSION,
    fetchedAt: new Date(Date.now() - opts.ageMs).toISOString(),
    count: stars.length,
    stars,
  }
  if (opts.servedBy !== null) entry.servedBy = opts.servedBy ?? 'cds'
  await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true })
  await fs.writeFile(CACHE_FILE, JSON.stringify(entry), 'utf8')
  const when = new Date(Date.now() - opts.ageMs)
  await fs.utimes(CACHE_FILE, when, when)
}

/** @description Sets (or clears) one env var. */
function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

before(() => {
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) setEnv(k, TEST_TMP)
  assert.equal(os.tmpdir(), TEST_TMP, 'os.tmpdir() must be redirected before the route is imported')
})
after(async () => {
  for (const [k, v] of Object.entries(SAVED_ENV)) setEnv(k, v)
  await fs.rm(TEST_TMP, { recursive: true, force: true })
})
afterEach(async () => {
  stub.restore()
  if (pendingWrite) await waitForCache()
  pendingWrite = false
  await fs.rm(path.dirname(CACHE_FILE), { recursive: true, force: true })
})

describe('stars route — VizieR mirror fallback (issue #39)', () => {
  it('CDS HTML outage (404) + CfA valid TSV → real, servedBy cfa, cache labeled', async () => {
    stub.install({ cds: { body: CDS_OUTAGE_HTML, status: 404, contentType: 'text/html' }, cfa: { body: vizierTsv(FULL_ROWS) } })
    const { status, body } = await callFresh()
    assert.equal(status, 200)
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'cfa', 'mirror substitution is labeled, never silent')
    assert.equal(body.stale, undefined)
    const stars = body.stars as Array<{ id: string }>
    assert.equal(stars.length, KNOWN_ANOMALIES.length + FULL_ROWS, 'seeds + every parsed row')
    assert.equal(stars[0].id, KNOWN_ANOMALIES[0].id, 'seeds first')
    assert.deepEqual(stub.calls, ['cds', 'cfa'], 'primary first, then CfA; IDIA not needed')
    const onDisk = await waitForCache()
    assert.equal(onDisk.servedBy, 'cfa', 'served-by persisted for the audit trail')
    assert.equal(onDisk.schemaVersion, SCHEMA_VERSION)
  })

  it('every front fails → fallback with the curated seeds ONLY, every front named, nothing cached', async () => {
    stub.install({
      cds: { body: CDS_OUTAGE_HTML, status: 404, contentType: 'text/html' },
      cfa: 'down',
      idia: { body: 'Service Unavailable', status: 503, contentType: 'text/plain' },
    })
    const { body } = await callFresh()
    assert.equal(body.source, 'fallback')
    assert.equal(body.servedBy, undefined)
    const ids = (body.stars as Array<{ id: string }>).map(s => s.id)
    assert.deepEqual(ids, KNOWN_ANOMALIES.map(s => s.id), 'exactly the 11 seeds — no synthetic padding server-side')
    assert.match(String(body.error), /CDS: HTTP 404 \(HTML outage page\).*CfA: .*IDIA: HTTP 503/)
    assert.deepEqual(stub.calls, ['cds', 'cfa', 'idia'])
    await new Promise(r => setTimeout(r, 50))
    await assert.rejects(fs.readFile(CACHE_FILE, 'utf8'), /ENOENT/, 'a fallback is never cached')
  })

  it('a healthy CDS is used first; the mirrors are never queried', async () => {
    stub.install({ cds: { body: vizierTsv(FULL_ROWS) }, cfa: { body: vizierTsv(FULL_ROWS) } })
    const { body } = await callFresh()
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'cds')
    assert.deepEqual(stub.calls, ['cds'])
  })
})

describe('stars route — per-front body-sniffing (issue #39)', () => {
  it('an HTML page served with HTTP 200 is a failure (body-sniff, not status-trust)', async () => {
    stub.install({ cds: { body: CDS_OUTAGE_HTML, status: 200, contentType: 'text/html' }, cfa: { body: vizierTsv(FULL_ROWS) } })
    const { body } = await callFresh()
    assert.equal(body.servedBy, 'cfa')
  })

  it('a SHORT TSV (fewer than 10,000 rows) is a failure — a truncated catalog is not the catalog', async () => {
    stub.install({ cds: { body: vizierTsv(500) }, cfa: { body: vizierTsv(FULL_ROWS) } })
    const { body } = await callFresh()
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'cfa', 'the short CDS response was rejected')
  })

  it('a WRONG header row is a failure (a different contract, not the same catalog)', async () => {
    stub.install({
      cds: { body: vizierTsv(FULL_ROWS, ['HIP', 'RAJ2000', 'DEJ2000', 'Vmag', 'B-V']) },
      cfa: { body: vizierTsv(FULL_ROWS, ['HIP', 'RAICRS', 'DEICRS', 'Vmag']) }, // B-V dropped
      idia: { body: vizierTsv(FULL_ROWS) },
    })
    const { body } = await callFresh()
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'idia', 'both header mismatches rejected; IDIA served')
    assert.deepEqual(stub.calls, ['cds', 'cfa', 'idia'])
  })

  it('a valid-looking body with a non-TSV content-type is a failure', async () => {
    stub.install({ cds: { body: vizierTsv(FULL_ROWS), contentType: 'text/plain' }, cfa: { body: vizierTsv(FULL_ROWS) } })
    const { body } = await callFresh()
    assert.equal(body.servedBy, 'cfa')
  })

  it('short / wrong-header TSV on EVERY front → fallback (seeds only), not a partial catalog', async () => {
    stub.install({
      cds: { body: vizierTsv(500) },
      cfa: { body: vizierTsv(FULL_ROWS, ['HIP', 'RA', 'DE', 'Vmag', 'B-V']) },
      idia: { body: vizierTsv(9999) },
    })
    const { body } = await callFresh()
    assert.equal(body.source, 'fallback')
    assert.equal((body.stars as unknown[]).length, KNOWN_ANOMALIES.length)
    assert.match(String(body.error), /CDS: only 500 usable rows.*CfA: header row .*IDIA: only 9999 usable rows/)
  })
})

describe('stars route — disk cache with servedBy (schema v3)', () => {
  it('a FRESH v3 entry is served with its servedBy and no network', async () => {
    await writeCache({ servedBy: 'idia', ageMs: 1 * DAY })
    stub.install({})
    const { body } = await callFresh()
    assert.equal(body.source, 'real')
    assert.equal(body.servedBy, 'idia')
    assert.equal(stub.calls.length, 0)
  })

  it('an EXPIRED entry is served stale:true (keeping servedBy) only when every front fails', async () => {
    await writeCache({ servedBy: 'cfa', ageMs: 40 * DAY })
    stub.install({ cds: { body: CDS_OUTAGE_HTML, status: 404, contentType: 'text/html' }, cfa: 'down', idia: 'down' })
    const { body } = await callFresh()
    assert.equal(body.source, 'real', 'the Hipparcos catalog is fixed — expired rows are still the real catalog')
    assert.equal(body.stale, true)
    assert.equal(body.servedBy, 'cfa')
    assert.ok(body.error)
    assert.equal((body.stars as unknown[]).length, KNOWN_ANOMALIES.length + FULL_ROWS)
  })

  it('an EXPIRED entry is refetched (not served) when a front is up', async () => {
    await writeCache({ servedBy: 'cds', ageMs: 40 * DAY })
    stub.install({ cfa: { body: vizierTsv(FULL_ROWS) } })
    const { body } = await callFresh()
    assert.equal(body.stale, undefined)
    assert.equal(body.servedBy, 'cfa')
  })

  it('an old-schema (v2, unlabeled) entry is never served — fresh or as the stale fallback', async () => {
    await writeCache({ schemaVersion: 2, servedBy: null, ageMs: 1 * DAY })
    stub.install({})
    const { body } = await callFresh()
    assert.equal(body.source, 'fallback', 'v2 entry ignored; all fronts down → seeds only')
    assert.equal(stub.calls.length, 3, 'a refetch was attempted on every front')
  })
})
