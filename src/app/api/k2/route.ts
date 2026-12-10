import { NextResponse } from 'next/server'
import * as os from 'node:os'
import * as path from 'node:path'
import { K2_TAP_URL } from '@/lib/externalEndpoints'
import { readCatalogCache, writeCatalogCache } from '@/lib/catalogCache'

// NASA Exoplanet Archive TAP endpoint for the K2 candidate table
// (`k2pandc`) lives in `@/lib/externalEndpoints` (shared with the
// external-health check and the fixture capture script). Disposition
// filtering is applied in the parse step, mirroring /api/toi, so the
// frozen fixtures can carry excluded rows and exercise the filter.
//
// Column facts verified live 2026-12-10 — see `K2_TAP_COLUMNS`. The two
// that bite:
//   - `default_flag=1` is part of the QUERY, not the parser: without it
//     the table returns one row per published reference, not per planet.
//   - `pl_trandep` is in PERCENT here, unlike the `toi` table's ppm.
//     The unit conversion lives with the score formula in `starCatalog.ts`
//     (`K2_TRANDEP_PERCENT_TO_PPM`), not here: this route stays a faithful
//     transport of what NASA returned.

/**
 * @description Freshness target for the K2 catalog: 7 days — matching
 * KOI rather than TOI's 24 hours. K2 stopped observing in 2018, so
 * `k2pandc` is a closed historical table that sees only occasional
 * disposition revisions as follow-up papers land; a daily refetch would
 * buy nothing. Past this age the cache is still SERVED (stale-while-
 * revalidate, see `lib/catalogCache.ts`) — the TTL decides when a
 * background refresh fires, not whether data is available.
 */
const DISK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DISK_CACHE_FILE = path.join(os.tmpdir(), 'stellar-cache', 'k2-catalog.json')

/**
 * @description `k2pandc` dispositions we keep. The column is plain
 * `disposition` (NOT KOI's `koi_disposition` or TOI's `tfopwg_disp`) and
 * carries spelled-out values, so the kept set is the same pair of words
 * KOI uses. Excluded: FALSE POSITIVE and REFUTED.
 */
type K2Disposition = 'CONFIRMED' | 'CANDIDATE'
const KEPT_DISPOSITIONS = new Set<string>(['CONFIRMED', 'CANDIDATE'])

/**
 * @description Matches the 9-digit EPIC id inside an `epic_hostname`
 * value ("EPIC 211390903" → "211390903").
 *
 * Deliberately requires NINE digits. Measured 2026-12-10: of 1,556 rows,
 * 1,553 carry a 9-digit EPIC, two carry 8-digit K2 engineering-campaign
 * ids (`EPIC 60021410` = HIP 116454, `EPIC 60017806` = WASP-28) and one
 * (a microlensing event) has a null hostname. The 8-digit ids have no
 * standard `ktwo<9-digit>-cNN_llc.fits` long-cadence product, so
 * admitting them would create sky entries whose light curve can never
 * load — a star that only ever answers NOT OBSERVED. They are dropped
 * and COUNTED in the parse log, never silently discarded.
 */
const EPIC_HOSTNAME_RE = /EPIC\s*(\d{9})\b/

/**
 * @description Shape of a parsed K2 row as returned to the client.
 * Mirrors `ToiRow` so the page-level orchestrator can treat all three
 * missions symmetrically. `id` is formatted `EPIC{digits}` to parallel
 * KOI's `KIC{kepid}` and TOI's `TIC{tid}`, which is also exactly the id
 * form `identifyMastTarget` routes to the K2 light-curve path.
 */
interface K2Row {
  id: string                 // `EPIC{9 digits}`
  name: string               // `EPIC {digits}.NN` candidate name, else the host
  ra: number
  dec: number
  disposition: K2Disposition
  period: number             // days (pl_orbper)
  /**
   * Transit depth in PERCENT, exactly as `k2pandc.pl_trandep` reports it
   * (NOT ppm — see the module note). 0 when absent OR when NASA stored a
   * literal 0.0, which is a fill value rather than a measurement: 731 of
   * 1,556 rows carry exact zeros. Consumers treat 0 as "no depth here"
   * and fall back to `radiusRatio`.
   */
  depthPercent: number
  /** Planet-to-star radius ratio (pl_ratror); 0 when absent. */
  radiusRatio: number
  duration: number           // hours (pl_trandur)
  magnitude: number          // Kepler magnitude (sy_kepmag); 0 if unknown
}

/**
 * @description Response shape — same envelope as /api/koi and /api/toi.
 */
interface K2Response {
  source: 'real' | 'cached' | 'unavailable'
  rows: K2Row[]
  /**
   * Epoch ms of the upstream TAP fetch that produced `rows` (0 for
   * unavailable). For `source: 'cached'` this is the REAL fetch time
   * persisted in the cache file, not the response time.
   */
  fetchedAt: number
  /** True when `rows` exceeded the TTL and a background refresh fired. */
  stale?: boolean
  error?: string
}

/**
 * @description Why a row was dropped, for the aggregate parse log.
 */
interface DropCounts {
  byDisposition: number
  byEpicId: number
  byFields: number
}

/**
 * @description Parses one TAP row. Returns null when the disposition is
 * excluded, when `epic_hostname` carries no 9-digit EPIC id, or when an
 * essential field is missing. Numeric fields the renderer doesn't
 * strictly need are coerced to 0 when absent.
 * @param r Raw TAP row object.
 * @returns Parsed row, or null with the reason recorded in `drops`.
 * @param drops Mutable counters, so the caller can log WHY rows went.
 */
function parseTapRow(r: Record<string, unknown>, drops: DropCounts): K2Row | null {
  const disp = r['disposition']
  if (typeof disp !== 'string' || !KEPT_DISPOSITIONS.has(disp)) {
    drops.byDisposition++
    return null
  }
  const host = r['epic_hostname']
  const epic = typeof host === 'string' ? EPIC_HOSTNAME_RE.exec(host)?.[1] : undefined
  if (!epic) {
    drops.byEpicId++
    return null
  }
  const ra = r['ra']
  const dec = r['dec']
  if (typeof ra !== 'number' || typeof dec !== 'number') {
    drops.byFields++
    return null
  }
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const cand = r['epic_candname']
  return {
    id: `EPIC${epic}`,
    name: typeof cand === 'string' && cand.length > 0 ? cand : `EPIC ${epic}`,
    ra,
    dec,
    disposition: disp as K2Disposition,
    period: num(r['pl_orbper']),
    depthPercent: num(r['pl_trandep']),
    radiusRatio: num(r['pl_ratror']),
    duration: num(r['pl_trandur']),
    magnitude: num(r['sy_kepmag']),
  }
}

/**
 * @description Fetches and parses the `k2pandc` table from the NASA TAP
 * endpoint. Shared by the cold (blocking) path and the background
 * revalidation, so both go through identical parsing and error taxonomy.
 * @param tag Log prefix.
 * @returns Parsed rows, or a short error tag on any failure.
 */
async function fetchFromTap(tag: string): Promise<{ rows: K2Row[] } | { error: string }> {
  try {
    console.error(`${tag} fetching from NASA Exoplanet Archive…`)
    const res = await fetch(K2_TAP_URL, { signal: AbortSignal.timeout(60000) })
    console.error(`${tag} TAP status: ${res.status} ${res.statusText}`)
    if (!res.ok) {
      const body = await res.text().catch(() => '<unreadable>')
      console.error(`${tag} TAP body (first 500): ${body.slice(0, 500)}`)
      return { error: `TAP returned HTTP ${res.status}` }
    }
    const text = await res.text()
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch (e) {
      console.error(`${tag} TAP JSON parse error:`, e)
      console.error(`${tag} TAP body (first 500): ${text.slice(0, 500)}`)
      return { error: 'TAP response was not valid JSON' }
    }
    if (!Array.isArray(raw)) {
      console.error(`${tag} TAP response was not an array`)
      return { error: 'TAP response was not an array' }
    }
    const rows: K2Row[] = []
    const drops: DropCounts = { byDisposition: 0, byEpicId: 0, byFields: 0 }
    for (const item of raw) {
      const parsed = parseTapRow(item as Record<string, unknown>, drops)
      if (parsed) rows.push(parsed)
    }
    const hosts = new Set(rows.map(r => r.id)).size
    console.error(
      `${tag} parsed ${rows.length} K2 rows over ${hosts} EPIC hosts ` +
        `(dropped ${drops.byDisposition} by disposition, ${drops.byEpicId} with no 9-digit EPIC id, ` +
        `${drops.byFields} by missing fields)`,
    )
    if (rows.length === 0) return { error: 'TAP returned 0 usable rows' }
    return { rows }
  } catch (e) {
    console.error(`${tag} fetch failed:`, e)
    return { error: (e as Error).message ?? 'unknown error' }
  }
}

/**
 * @description True while a background revalidation is in flight, so a
 * burst of requests against a stale cache triggers exactly one TAP
 * fetch. Module-scope; resets when the refresh settles.
 */
let revalidating = false

/**
 * @description Background refresh of the disk cache (stale-while-
 * revalidate). Failures are logged and swallowed — the stale cache
 * stays in place and the next stale read retries.
 * @param tag Log prefix.
 */
async function revalidateInBackground(tag: string): Promise<void> {
  if (revalidating) return
  revalidating = true
  try {
    const result = await fetchFromTap(tag)
    if ('rows' in result) {
      await writeCatalogCache(DISK_CACHE_FILE, result.rows, tag)
      console.error(`${tag} background revalidation complete (${result.rows.length} rows)`)
    } else {
      console.error(`${tag} background revalidation failed (${result.error}); stale cache stays`)
    }
  } finally {
    revalidating = false
  }
}

/**
 * @description GET /api/k2 — returns the K2 candidate catalog with the
 * same stale-while-revalidate freshness as /api/koi and /api/toi: any
 * cached copy is served immediately with its TRUE `fetchedAt`; when
 * older than the 7-day TTL it is additionally flagged `stale: true` and
 * a deduped background refresh is kicked off. Only a missing/legacy
 * cache blocks on the TAP fetch. On total failure with no cache,
 * returns `{ source: 'unavailable', rows: [], error }` so the client can
 * show a "K2 catalog unavailable" state rather than a misleading 0.
 * @returns JSON `K2Response`.
 */
export async function GET() {
  const tag = '[k2]'
  console.error(`${tag} GET /api/k2`)

  const cached = await readCatalogCache<K2Row>(DISK_CACHE_FILE, tag)
  if (cached) {
    const stale = cached.ageMs > DISK_CACHE_TTL_MS
    console.error(
      `${tag} disk cache HIT (${cached.rows.length} K2 candidates, age ${Math.round(cached.ageMs / 3600000)}h${stale ? ' — STALE, revalidating in background' : ''})`,
    )
    if (stale) void revalidateInBackground(tag)
    return NextResponse.json<K2Response>({
      source: 'cached',
      rows: cached.rows,
      fetchedAt: cached.fetchedAt,
      ...(stale ? { stale: true } : {}),
    })
  }

  const result = await fetchFromTap(tag)
  if ('error' in result) {
    return NextResponse.json<K2Response>({
      source: 'unavailable',
      rows: [],
      fetchedAt: 0,
      error: result.error,
    })
  }
  const fetchedAt = await writeCatalogCache(DISK_CACHE_FILE, result.rows, tag)
  return NextResponse.json<K2Response>({
    source: 'real',
    rows: result.rows,
    fetchedAt,
  })
}
