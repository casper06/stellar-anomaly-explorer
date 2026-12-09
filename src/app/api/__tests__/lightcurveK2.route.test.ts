/**
 * @description Route-level tests for K2 support in `GET /api/lightcurve/[id]`
 * (issue #35, phase 1), exercising the ACTUAL handler with MAST stubbed:
 *   - an EPIC id is a K2 MISSION id: it goes straight to the per-target
 *     K2 listing (`obs_collection='K2'`, `target_name='ktwo<digits>'`) with
 *     `resolvedVia: 'mission-id'` — SIMBAD and the cone search are NEVER
 *     called, even when a position is supplied, and there is no TESS
 *     fallback;
 *   - an empty K2 listing → `no-coverage` (NOT OBSERVED), like any mission;
 *     a listing holding only HLSP / short-cadence / pixel products →
 *     `no-product`;
 *   - the full download path on synthetic K2 FITS files: the `mast:K2/` URI
 *     goes through the MAST Download API, cadences flagged by the default
 *     quality mask are dropped (a flagged "dip" never reaches the curve),
 *     a zero-filled campaign is dropped and counted as a missing segment
 *     (PARTIAL 1/2) instead of becoming a giant fake dip, and the response
 *     carries K2 provenance + the K2 gap threshold;
 *   - the CACHE_SCHEMA_VERSION guard still works for K2 entries: an
 *     old-version entry is refetched, a current one served with no network.
 *
 * Isolation: like `lightcurveResolution.route.test.ts`, `TMPDIR`/`TEMP`/`TMP`
 * point at a private temp dir BEFORE the route is imported, so the
 * machine's real `stellar-cache` is never touched. Each case uses a unique
 * EPIC id so the in-process caches can't leak between cases. All network is
 * stubbed (`globalThis.fetch`). Run via `npm run test:routes`.
 */
import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs, mkdtempSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bintableHdu, primaryHdu } from '../../../../packages/stellar-vetting-engine/tests/syntheticFits.ts'

const REAL_TMP = os.tmpdir()
const TEST_TMP = mkdtempSync(path.join(REAL_TMP, 'lc-k2-test-'))
const SAVED_ENV = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }
const SAVED_NODE_ENV = process.env.NODE_ENV
const CACHE_DIR = path.join(TEST_TMP, 'stellar-cache')
const ROUTE_FILE = path.join(import.meta.dirname, '..', 'lightcurve', '[id]', 'route.ts')

/** @description The route's light-curve CACHE_SCHEMA_VERSION (mirrored; must match). */
const CURVE_SCHEMA_VERSION = 3

/** @description The MAST Download API prefix every `mast:K2/` URI must be routed through. */
const DOWNLOAD_API = 'https://mast.stsci.edu/api/v0.1/Download/file?uri='

type RouteGet = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
let GET: RouteGet

/** @description Sets NODE_ENV at runtime (its type is read-only, but it's a plain env var). */
function setNodeEnv(value: string | undefined): void {
  ;(process.env as Record<string, string | undefined>).NODE_ENV = value
}

/**
 * @description Builds a K2-shaped PDC light-curve FITS file: primary HDU +
 * one BINTABLE with TIME (1D), PDCSAP_FLUX (1E) and SAP_QUALITY (1J), the
 * real product's column names and types.
 * @param times TIME column.
 * @param flux PDCSAP_FLUX column (NaN allowed).
 * @param quality SAP_QUALITY column.
 * @returns Full file bytes.
 */
function k2File(times: number[], flux: number[], quality: number[]): Buffer {
  const hdu = bintableHdu(
    [
      { name: 'TIME', tform: '1D', write: (b, o, r) => { b.writeDoubleBE(times[r], o); return 8 } },
      { name: 'PDCSAP_FLUX', tform: '1E', write: (b, o, r) => { b.writeFloatBE(flux[r], o); return 4 } },
      { name: 'SAP_QUALITY', tform: '1J', write: (b, o, r) => { b.writeInt32BE(quality[r], o); return 4 } },
    ],
    times.length,
    16,
  )
  return Buffer.concat([primaryHdu(), hdu])
}

/** @description Thruster-firing flag (bit 21) — in the default mask. */
const THRUSTER_FIRING = 1048576
/** @description Possible-thruster-firing flag (bit 20) — NOT in the default mask. */
const POSSIBLE_THRUSTER_FIRING = 524288

/**
 * @description A clean campaign: 400 cadences at 1000 e⁻/s, except every
 * 12th cadence is flagged ThrusterFiring and sits at 500 e⁻/s (a 50%
 * "dip" that only exists on flagged cadences), and every 7th carries the
 * non-default PossibleThrusterFiring flag at normal flux.
 * @param t0 First TIME (BKJD).
 * @returns The FITS bytes and how many cadences the default mask must drop.
 */
function campaignWithThrusterDips(t0: number): { buf: Buffer; flagged: number } {
  const times: number[] = []
  const flux: number[] = []
  const quality: number[] = []
  let flagged = 0
  for (let i = 0; i < 400; i++) {
    times.push(t0 + i * 0.0204)
    if (i % 12 === 0) {
      flux.push(500)
      quality.push(THRUSTER_FIRING)
      flagged++
    } else {
      flux.push(1000 + (i % 5))
      quality.push(i % 7 === 0 ? POSSIBLE_THRUSTER_FIRING : 0)
    }
  }
  return { buf: k2File(times, flux, quality), flagged }
}

/**
 * @description A zero-filled campaign shaped like K2-138 C19's broken part:
 * 120 cadences, every PDCSAP_FLUX exactly 0.0.
 * @param t0 First TIME (BKJD).
 * @returns FITS bytes.
 */
function zeroFilledCampaign(t0: number): Buffer {
  const times = Array.from({ length: 120 }, (_, i) => t0 + i * 0.0204)
  return k2File(times, times.map(() => 0), times.map(() => 0))
}

/**
 * @description A MAST TAP listing body (the obscore columns the route reads).
 * @param urls access_url values.
 * @returns JSON body text.
 */
function listing(urls: string[]): string {
  return JSON.stringify({
    info: [{ name: 'obs_id' }, { name: 'access_url' }, { name: 'access_format' }],
    data: urls.map((u, i) => [`obs-${i}`, u, 'image/fits']),
  })
}

/**
 * @description The access_url MAST lists for a K2 mission product.
 * @param epic EPIC digits.
 * @param campaign Campaign field as in the filename (`01`, `19`, `102`).
 * @param kind `llc` (the mission PDC long cadence), `slc`, or `lpd-targ`.
 * @returns access_url string.
 */
function k2Url(epic: string, campaign: string, kind: 'llc' | 'slc' | 'lpd-targ' = 'llc'): string {
  const dir = kind === 'lpd-targ' ? 'target_pixel_files' : 'lightcurves'
  const ext = kind === 'lpd-targ' ? 'fits.gz' : 'fits'
  return `${DOWNLOAD_API}mast:K2/url/missions/k2/${dir}/c${Number(campaign)}/${epic.slice(0, 4)}00000/00000/ktwo${epic}-c${campaign}_${kind}.${ext}`
}

/** @description Upstream behavior for one case. */
interface Plan {
  /** Listing body per `obs_collection` value; missing = empty listing. */
  listings?: Partial<Record<'Kepler' | 'K2' | 'TESS', string>>
  /** FITS bytes per downloaded filename. */
  files?: Record<string, Buffer>
}

/**
 * @description Fetch stub recording every call by kind: SIMBAD, cone,
 * per-collection listing, download (with the URL as requested).
 */
class UpstreamStub {
  calls: string[] = []
  downloads: string[] = []
  private original = globalThis.fetch
  install(plan: Plan): void {
    this.calls = []
    this.downloads = []
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('simbad')) {
        this.calls.push('simbad')
        throw new Error('SIMBAD must not be called for an EPIC id')
      }
      if (url.startsWith('https://mast.stsci.edu/vo-tap/')) {
        const query = new URL(url).searchParams.get('QUERY') ?? ''
        if (query.includes('CONTAINS(POINT')) {
          this.calls.push('cone')
          throw new Error('the cone search must not be called for an EPIC id')
        }
        const collection = query.match(/obs_collection='([^']+)'/)?.[1] ?? '?'
        const target = query.match(/target_name='([^']+)'/)?.[1] ?? '?'
        this.calls.push(`list:${collection}:${target}`)
        const body = plan.listings?.[collection as 'K2'] ?? listing([])
        return new Response(body, { status: 200 })
      }
      if (url.startsWith(DOWNLOAD_API)) {
        this.downloads.push(url)
        const fname = decodeURIComponent(url).split('/').pop() ?? ''
        this.calls.push(`download:${fname}`)
        const buf = plan.files?.[fname]
        if (!buf) return new Response('not found', { status: 404 })
        return new Response(new Uint8Array(buf), { status: 200 })
      }
      throw new Error(`unexpected URL ${url}`)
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
 * @description Calls the handler for one id.
 * @param id Star id.
 * @param query Query string (default: a catalog click WITH a position).
 * @returns The parsed JSON body.
 */
async function call(id: string, query = 'ra=169.4827&dec=2.619'): Promise<Record<string, unknown>> {
  const res = await GET(new Request(`http://localhost/api/lightcurve/${id}?${query}`), {
    params: Promise.resolve({ id }),
  })
  return (await res.json()) as Record<string, unknown>
}

/**
 * @description Writes a complete curve-cache entry for `<id>|K2`.
 * @param id Request id.
 * @param schemaVersion Version stamp to write.
 * @param samples Sample count.
 */
async function seedK2Curve(id: string, schemaVersion: number, samples: number): Promise<void> {
  await fs.mkdir(CACHE_DIR, { recursive: true })
  const times = Array.from({ length: samples }, (_, i) => 1977 + i * 0.0204)
  const entry = {
    schemaVersion,
    fetchedAt: new Date().toISOString(),
    sampleCount: samples,
    segmentFiles: ['ktwo-seed-c01_llc.fits'],
    expectedSegments: 1,
    times,
    flux: times.map(() => 1),
  }
  await fs.writeFile(path.join(CACHE_DIR, `${`${id}|K2`.replace(/[^A-Za-z0-9_-]/g, '_')}.json`), JSON.stringify(entry), 'utf8')
}

/** @description Waits until no atomic-write temp file remains in the cache dir. */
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
afterEach(async () => {
  stub.restore()
  await settleWrites()
})

describe('lightcurve route — EPIC ids are K2 mission ids (issue #35)', () => {
  it('goes straight to the K2 per-target listing: resolvedVia mission-id, no SIMBAD, no cone', async () => {
    const id = 'EPIC900000101'
    stub.install({})
    const body = await call(id)
    assert.equal(body.resolvedVia, 'mission-id')
    assert.equal(stub.count('simbad'), 0, 'SIMBAD is never called for an EPIC id')
    assert.equal(stub.count('cone'), 0, 'the cone search is never called for an EPIC id, even with a position')
    assert.deepEqual(stub.calls, ['list:K2:ktwo900000101'], 'exactly one listing: K2 collection, ktwo + EPIC digits')
  })

  it('an empty K2 listing → NOT OBSERVED (no-coverage), with no TESS or Kepler fallback', async () => {
    const id = 'EPIC900000102'
    stub.install({ listings: { TESS: listing(['should-never-be-asked']) } })
    const body = await call(id)
    assert.equal(body.source, 'unavailable')
    assert.equal(body.reason, 'no-coverage')
    assert.equal(body.resolvedVia, 'mission-id')
    assert.equal(stub.count('list:TESS'), 0, 'no TESS fallback')
    assert.equal(stub.count('list:Kepler'), 0, 'no Kepler fallback')
    assert.deepEqual(body.checkedMissions, ['K2'], 'NOT OBSERVED may name K2 only')
    assert.equal(stub.count('cone'), 0)
  })

  it('a K2 listing with only HLSP / short-cadence / pixel products → NO LIGHT CURVE (no-product), nothing downloaded', async () => {
    const id = 'EPIC900000103'
    const epic = '900000103'
    stub.install({
      listings: {
        K2: listing([
          `${DOWNLOAD_API}mast:HLSP/k2sff/c01/900000000/00103/hlsp_k2sff_k2_lightcurve_${epic}-c01_kepler_v1_llc.fits`,
          `${DOWNLOAD_API}mast:HLSP/everest/v2/c01/900000000/00103/hlsp_everest_k2_llc_${epic}-c01_kepler_v2.0_lc.fits`,
          `${DOWNLOAD_API}mast:HLSP/polar/c01/900000000/hlsp_polar_k2_lightcurve_${epic}-c01_kepler_v1_llc.fits`,
          k2Url(epic, '01', 'slc'),
          k2Url(epic, '01', 'lpd-targ'),
        ]),
      },
    })
    const body = await call(id)
    assert.equal(body.reason, 'no-product')
    assert.equal(stub.count('download'), 0, 'no HLSP or short-cadence product is ever downloaded')
  })
})

describe('lightcurve route — K2 download path (issue #35)', () => {
  it('serves real K2 data: Download API, quality mask, zero-filled campaign dropped as a missing segment', async () => {
    const id = 'EPIC900000104'
    const epic = '900000104'
    const good = campaignWithThrusterDips(2905.4)
    stub.install({
      listings: { K2: listing([k2Url(epic, '12'), k2Url(epic, '19'), k2Url(epic, '12', 'lpd-targ')]) },
      files: {
        [`ktwo${epic}-c12_llc.fits`]: good.buf,
        [`ktwo${epic}-c19_llc.fits`]: zeroFilledCampaign(3536.5),
      },
    })
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'K2')
    assert.equal(body.resolvedVia, 'mission-id')
    assert.deepEqual(body.provenance, { sourceName: 'NASA/MAST', mission: 'K2', dataType: 'PDCSAP flux' })
    assert.equal(body.gapDays, 2, 'the K2 gap threshold')
    assert.equal(stub.downloads.length, 2, 'only the two mission _llc files are downloaded')
    for (const u of stub.downloads) {
      assert.ok(u.startsWith(`${DOWNLOAD_API}mast%3AK2%2F`), `mast:K2 URI routed through the Download API: ${u}`)
    }
    // The zero-filled campaign is dropped and counted as missing → PARTIAL 1/2.
    assert.equal(body.partial, true)
    assert.deepEqual(body.segments, { recovered: 1, expected: 2 })
    const flux = body.flux as number[]
    const times = body.times as number[]
    assert.equal(times.length, 400 - good.flagged, 'every ThrusterFiring cadence dropped; PossibleThrusterFiring kept')
    assert.ok(Math.min(...flux) > 0.99, 'no flagged 50% "dip" and no zero-fill "dip" reaches the curve')
    assert.ok(Math.max(...flux) < 1.01)
    assert.ok(Math.max(...times) < 3000, 'nothing from the zero-filled campaign was stitched in')
  })

  it('serves a campaign-10 split file (c102) — three-digit campaign suffix', async () => {
    const id = 'EPIC900000105'
    const epic = '900000105'
    const good = campaignWithThrusterDips(2750)
    stub.install({
      listings: { K2: listing([k2Url(epic, '102')]) },
      files: { [`ktwo${epic}-c102_llc.fits`]: good.buf },
    })
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.deepEqual(body.segments, { recovered: 1, expected: 1 })
  })
})

describe('lightcurve route — CACHE_SCHEMA_VERSION guard for K2 entries', () => {
  it('serves a current-version K2 entry with zero network calls', async () => {
    const id = 'EPIC900000106'
    await seedK2Curve(id, CURVE_SCHEMA_VERSION, 64)
    stub.install({})
    const body = await call(id)
    assert.equal(body.source, 'real')
    assert.equal(body.mission, 'K2')
    assert.equal((body.times as number[]).length, 64)
    assert.deepEqual(stub.calls, [], 'a cache hit makes no network call')
  })

  it('treats an older-version K2 entry as a miss and refetches', async () => {
    const id = 'EPIC900000107'
    await seedK2Curve(id, CURVE_SCHEMA_VERSION - 1, 64)
    stub.install({})
    const body = await call(id)
    assert.equal(body.source, 'unavailable', 'the stale entry was not served; the refetch found an empty listing')
    assert.equal(body.reason, 'no-coverage')
    assert.equal(stub.count('list:K2'), 1, 'a network refetch was attempted')
  })
})
