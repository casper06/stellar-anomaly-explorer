import { NextResponse } from 'next/server'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { KNOWN_ANOMALIES } from '@/lib/starCatalog'
import {
  VIZIER_HOSTS,
  VIZIER_HIP_COLUMNS,
  VIZIER_HIP_MAX_ROWS,
  VIZIER_HIP_MIN_ROWS,
  VIZIER_REQUIRED_COLUMNS,
  vizierHipUrl,
  type VizierHost,
  type VizierHostId,
} from '@/lib/externalEndpoints'

// VizieR query for the Hipparcos main catalog (I/239/hip_main) lives in
// `@/lib/externalEndpoints` (single source of truth shared with the
// external-health check). It is the FULL-catalog form — no `Vmag` ceiling,
// so all ~118,000 Hipparcos entries are requested, not just the ~8,800
// naked-eye stars. Position columns are the catalog-native ICRS degrees
// (`RAICRS`/`DEICRS`); columns are located BY NAME from the header row and
// a missing required column throws (contract-change detection, not garbage
// coordinates).
//
// Mirror fallback (issue #39): the same path + query is tried on each front
// in `VIZIER_HOSTS` (CDS, then CfA, then IDIA), body-sniffing every response
// rather than trusting its status, and the response + cache are LABELED with
// the front that served them (`servedBy`) — the Gaia ESAC → AIP pattern.

/** @description Columns the parser requires, by VizieR name. */
const REQUIRED_COLUMNS = VIZIER_REQUIRED_COLUMNS

/**
 * @description Per-front timeout for the full pull. The catalog is a ~5 MB
 * TSV and VizieR can be slow cold (CfA measured 3.0 s warm on 2026-12-07);
 * the old 20 s bound was fine for the 8,800-row query but risked a spurious
 * abort on the full pull. Applied per front, so the worst case with every
 * front hanging is 3 × this — the CDS outage itself answers in ~1 s (404).
 */
const VIZIER_FETCH_TIMEOUT_MS = 90000

interface StarRow {
  id: string
  name: string
  ra: number
  dec: number
  magnitude: number
  colorIndex: number
  hasAnomaly: boolean
  anomalyScore: number
}

/**
 * @description Response shape. `source: 'real'` carries the full catalog and
 * names the VizieR front that produced it (`servedBy`); `stale: true` marks
 * an EXPIRED same-version disk cache served because every front failed (the
 * Hipparcos dataset is fixed, so expired rows are still the real catalog).
 * `source: 'fallback'` carries only the curated KNOWN_ANOMALIES seeds plus
 * the per-front error; the client decides what to render around them.
 */
type StarsResponse =
  | { stars: StarRow[]; source: 'real'; servedBy: VizierHostId; stale?: true; error?: string }
  | { stars: StarRow[]; source: 'fallback'; error: string }

/**
 * @description In-process cache of the parsed catalog. Hipparcos is static,
 * so we only ever pay the ~118k-row parse cost once per server process.
 * The disk cache below survives restarts. Holds only a FRESH real catalog —
 * never the fallback and never a stale entry, so both retry the live fetch
 * on the next request.
 */
let cached: Extract<StarsResponse, { source: 'real' }> | null = null

/** @description Directory + file for the on-disk parsed-catalog cache. */
const DISK_CACHE_DIR = path.join(os.tmpdir(), 'stellar-cache')
const DISK_CACHE_FILE = path.join(DISK_CACHE_DIR, 'hipparcos-catalog.json')

/**
 * @description Disk-cache schema version. Bump when the parse output shape
 * changes (new fields, different id format) so stale-shaped entries are
 * treated as misses and refetched rather than served.
 *
 * v3 (issue #39): entries record `servedBy`, the VizieR front that produced
 * them. v2 entries carry no label, so they are refetched rather than served
 * unlabeled — and never used as the stale fallback.
 */
const DISK_CACHE_SCHEMA_VERSION = 3

/**
 * @description Long TTL for the Hipparcos disk cache. The Hipparcos catalog
 * is a FIXED historical dataset (ESA, 1997) — it does not change — so a
 * 30-day TTL is purely a bound on local disk staleness / a periodic
 * re-fetch to recover from a cache written during a VizieR outage.
 */
const DISK_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * @description Shape of the on-disk catalog cache. `count` and
 * `fetchedAt` sit before the big array so `head`-ing the file answers
 * "how many stars, fetched when, which schema" without parsing megabytes.
 */
interface DiskCacheEntry {
  schemaVersion: number
  fetchedAt: string
  count: number
  /** Which VizieR front produced this entry (audit trail for the mirror). */
  servedBy: VizierHostId
  stars: StarRow[]
}

/**
 * @description Reads the parsed catalog from disk WITH its age; freshness is
 * the caller's decision (an expired entry is still the stale fallback when
 * every front fails — the Gaia/identity rule). Returns null on a missing
 * file, a schema mismatch, a missing `servedBy` label, or a suspiciously
 * small row count (a cache written during a partial/failed fetch) — none of
 * those is ever served, fresh or stale.
 * @returns The cached catalog, its front, and its age, or null.
 */
async function readDiskCache(): Promise<{ stars: StarRow[]; servedBy: VizierHostId; ageMs: number } | null> {
  try {
    const stat = await fs.stat(DISK_CACHE_FILE)
    const ageMs = Date.now() - stat.mtimeMs
    const parsed = JSON.parse(await fs.readFile(DISK_CACHE_FILE, 'utf8')) as Partial<DiskCacheEntry>
    if (parsed.schemaVersion !== DISK_CACHE_SCHEMA_VERSION) {
      console.error(`[stars] disk cache schema v${parsed.schemaVersion ?? '<none>'} ≠ v${DISK_CACHE_SCHEMA_VERSION}; refetching`)
      return null
    }
    if (!VIZIER_HOSTS.some(h => h.id === parsed.servedBy)) {
      console.error(`[stars] disk cache has no valid servedBy label (${String(parsed.servedBy)}); refetching`)
      return null
    }
    if (!Array.isArray(parsed.stars) || parsed.stars.length < VIZIER_HIP_MIN_ROWS) {
      console.error(`[stars] disk cache has only ${parsed.stars?.length ?? 0} stars (expected ~118k); refetching`)
      return null
    }
    return { stars: parsed.stars, servedBy: parsed.servedBy as VizierHostId, ageMs }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[stars] disk cache read error:', e)
    }
    return null
  }
}

/**
 * @description Writes the parsed catalog to disk (temp + rename so a crash
 * mid-write can't leave a corrupt file). Stores the full array with
 * KNOWN_ANOMALIES already prepended so a cache hit needs no post-processing.
 * @param stars The full parsed catalog (anomaly seeds + Hipparcos rows).
 * @param servedBy Which VizieR front produced it.
 */
async function writeDiskCache(stars: StarRow[], servedBy: VizierHostId): Promise<void> {
  const tmp = `${DISK_CACHE_FILE}.${process.pid}.tmp`
  const entry: DiskCacheEntry = {
    schemaVersion: DISK_CACHE_SCHEMA_VERSION,
    fetchedAt: new Date().toISOString(),
    count: stars.length,
    servedBy,
    stars,
  }
  try {
    await fs.mkdir(DISK_CACHE_DIR, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(entry), 'utf8')
    await fs.rename(tmp, DISK_CACHE_FILE)
    console.error(`[stars] disk cache WROTE ${stars.length} stars → ${DISK_CACHE_FILE}`)
  } catch (e) {
    console.error('[stars] disk cache write error:', e)
    try { await fs.unlink(tmp) } catch { /* ignore */ }
  }
}

/**
 * @description Splits a VizieR TSV body into its content lines, dropping
 * comment lines AND the HTTP-header-echo lines VizieR prepends to the body
 * (`Content-Type:`, `Content-Disposition:`, `DocumentRef:`). The first
 * returned line is the column-name header row.
 * @param tsv Raw TSV body from VizieR.
 * @returns Non-empty, non-comment lines in order.
 */
function tsvContentLines(tsv: string): string[] {
  return tsv
    .split(/\r?\n/)
    .filter(l => l && !l.startsWith('#') && !l.startsWith('Content-') && !l.startsWith('DocumentRef'))
}

/**
 * @description Parses VizieR's TSV response into our CatalogStar shape.
 * VizieR emits `#`-prefixed comment lines, then a column-name row, a unit
 * row, a dash-separator row, then tab-separated data (numeric fields are
 * whitespace-padded). Columns are located BY NAME from the header row
 * rather than by position — VizieR silently drops unknown requested
 * columns, and a positional parser turns that into garbage coordinates
 * (this exact failure shipped the RArad/DErad breakage undetected).
 *
 * Also tolerates VizieR's error-envelope response (backend DB outage,
 * etc.), which carries `#INFO QUERY_STATUS=ERROR` and no data rows — that
 * surfaces as "0 usable rows" and the caller falls back loudly.
 * @param tsv Raw TSV body from VizieR.
 * @returns Parsed rows in our internal star shape.
 * @throws Error when any REQUIRED_COLUMNS name is missing from the header.
 */
function parseVizierTsv(tsv: string): StarRow[] {
  if (/QUERY_STATUS=ERROR/.test(tsv)) {
    const errLine = tsv.split(/\r?\n/).find(l => /#INFO\s+Error=/.test(l)) ?? '#INFO Error=<unknown>'
    throw new Error(`VizieR upstream error: ${errLine.replace(/^#INFO\s+Error=/, '').trim()}`)
  }
  const lines = tsvContentLines(tsv)
  const header = lines[0]?.split('\t').map(c => c.trim()) ?? []
  const col: Record<string, number> = {}
  header.forEach((name, i) => { col[name] = i })
  for (const required of REQUIRED_COLUMNS) {
    if (!(required in col)) {
      throw new Error(
        `VizieR response missing column '${required}' — got [${header.join(', ')}]. ` +
          'The VizieR contract likely changed; see the external-health check.',
      )
    }
  }
  const stars: StarRow[] = []
  for (const line of lines) {
    const cols = line.split('\t')
    const hip = cols[col.HIP]?.trim()
    // Skips the header/unit/separator rows too — none start with digits.
    if (!hip || !/^\d+$/.test(hip)) continue
    const ra = parseFloat(cols[col.RAICRS])
    const dec = parseFloat(cols[col.DEICRS])
    const mag = parseFloat(cols[col.Vmag])
    const bv = parseFloat(cols[col['B-V']] ?? '')
    if (!Number.isFinite(ra) || !Number.isFinite(dec) || !Number.isFinite(mag)) continue
    stars.push({
      id: `HIP${hip}`,
      name: `HIP ${hip}`,
      ra,
      dec,
      magnitude: mag,
      colorIndex: Number.isFinite(bv) ? bv : 0.6,
      hasAnomaly: false,
      anomalyScore: 0,
    })
  }
  return stars
}

/**
 * @description Prepends the KNOWN_ANOMALIES seeds to a parsed catalog,
 * guaranteeing they are present and appear first — REGARDLESS of the
 * source path (live fetch, disk cache, or fallback). The seeds are
 * hand-curated fixed entries (Tabby's Star et al.) that must always be
 * searchable / flaggable / visible even though most aren't ordinary
 * Hipparcos rows; they carry real Kepler light-curve data.
 *
 * Deduped by id: if a seed's id already appears in `parsed` (a rare
 * overlap, e.g. a seed that IS in Hipparcos), the seed wins and the
 * duplicate parsed row is dropped, so the seed's curated
 * position/score/anomaly flag is authoritative.
 *
 * This is defensive on purpose: earlier the seeds were baked into the
 * stored array at write time and NOT re-added on read, so any disk cache
 * written without them (e.g. injected test data during a VizieR outage)
 * silently dropped Tabby's Star from the app. Guaranteeing seeds at
 * serve time on every path removes that whole failure class.
 * @param parsed Hipparcos rows (or synthetic-scale rows).
 * @returns Seeds first, then every parsed row whose id isn't a seed.
 */
function withKnownAnomalies(parsed: StarRow[]): StarRow[] {
  const seedIds = new Set(KNOWN_ANOMALIES.map(s => s.id))
  const deduped = parsed.filter(s => !seedIds.has(s.id))
  return [...KNOWN_ANOMALIES, ...deduped]
}

/**
 * @description True when a body is an HTML page rather than TSV — e.g. the
 * CDS "Page unavailable" outage page (issue #39), which arrives as a 404 but
 * could equally arrive as a 200 (the Gaia C1 outage mode), so it is sniffed
 * from the body, never inferred from the status.
 * @param body Response body text.
 * @returns Whether the body looks like HTML.
 */
function looksLikeHtml(body: string): boolean {
  return /^\s*<(!doctype\s+html|html)\b/i.test(body) || /<html[\s>]/i.test(body.slice(0, 2048))
}

/**
 * @description Fetches and parses the full catalog from ONE VizieR front,
 * body-sniffing the response instead of trusting its status (issue #39).
 * The front FAILS on any of: a non-2xx status, a content-type that is not
 * tab-separated values, an HTML body, a header row that is not exactly
 * `VIZIER_HIP_COLUMNS`, a VizieR error envelope, or fewer than
 * `VIZIER_HIP_MIN_ROWS` usable rows.
 * @param host The VizieR front to query.
 * @returns Parsed Hipparcos rows, or a short failure reason.
 */
async function fetchFromHost(host: VizierHost): Promise<{ parsed: StarRow[] } | { error: string }> {
  try {
    const res = await fetch(vizierHipUrl(host.origin, VIZIER_HIP_MAX_ROWS), {
      signal: AbortSignal.timeout(VIZIER_FETCH_TIMEOUT_MS),
    })
    const body = await res.text().catch(() => '')
    const html = looksLikeHtml(body)
    if (!res.ok) {
      return { error: `HTTP ${res.status}${html ? ' (HTML outage page)' : ''}` }
    }
    if (html) return { error: 'HTTP 200 but the body is an HTML page (outage?), not TSV' }
    const contentType = res.headers.get('content-type') ?? ''
    if (!/tab-separated-values/i.test(contentType)) {
      return { error: `content-type is '${contentType || '<none>'}', not text/tab-separated-values` }
    }
    // Error envelope and missing-column detection live in the parser; the
    // exact-header check below is the stricter per-front contract.
    const header = tsvContentLines(body)[0]?.split('\t').map(c => c.trim()) ?? []
    if (!/QUERY_STATUS=ERROR/.test(body) && header.join('|') !== VIZIER_HIP_COLUMNS.join('|')) {
      return { error: `header row [${header.join(', ')}] ≠ expected [${VIZIER_HIP_COLUMNS.join(', ')}]` }
    }
    const parsed = parseVizierTsv(body)
    if (parsed.length < VIZIER_HIP_MIN_ROWS) {
      return { error: `only ${parsed.length} usable rows (expected ~118,000; minimum ${VIZIER_HIP_MIN_ROWS})` }
    }
    return { parsed }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * @description Tries each front in `VIZIER_HOSTS` order (CDS, CfA, IDIA)
 * until one serves the full catalog, logging every front that failed and
 * why. Returns which front served so the caller can LABEL the response —
 * no silent substitution (the Gaia ESAC → AIP rule).
 * @returns Parsed rows + servedBy, or every front's error joined.
 */
async function fetchWithMirrorFallback(): Promise<{ parsed: StarRow[]; servedBy: VizierHostId } | { error: string }> {
  const errors: string[] = []
  for (const host of VIZIER_HOSTS) {
    const result = await fetchFromHost(host)
    if ('parsed' in result) {
      if (errors.length > 0) console.error(`[stars] served by VizieR mirror ${host.label} after: ${errors.join('; ')}`)
      return { parsed: result.parsed, servedBy: host.id }
    }
    console.error(`[stars] VizieR ${host.label} FAILED: ${result.error}`)
    errors.push(`${host.label}: ${result.error}`)
  }
  return { error: errors.join('; ') }
}

/**
 * @description GET /api/stars — proxies the FULL ~118k-star Hipparcos main
 * catalog from VizieR (server-side, so the browser doesn't hit CORS),
 * parses the TSV, and ALWAYS merges in the KNOWN_ANOMALIES seeds (via
 * `withKnownAnomalies`) so they're present on every path.
 *
 * Order: in-process cache → FRESH disk cache (30-day TTL; the Hipparcos
 * dataset is fixed) → live fetch across the VizieR fronts (CDS, then the
 * CfA and IDIA mirrors; issue #39) → an EXPIRED same-version disk cache
 * served `stale: true` → KNOWN_ANOMALIES alone (`source: 'fallback'`).
 * Every real response names the front that produced it (`servedBy`).
 * Failures are LOGGED loudly per front: a silent fallback is how a VizieR
 * endpoint change once went undetected while users saw a synthetic sky.
 * @returns JSON `StarsResponse`.
 */
export async function GET() {
  if (cached) return NextResponse.json(cached)

  // L2 disk cache — the 118k parse is worth persisting across restarts.
  // Re-inject seeds at serve time in case the cached file predates the
  // seed guarantee or was written without them.
  const onDisk = await readDiskCache()
  if (onDisk && onDisk.ageMs <= DISK_CACHE_TTL_MS) {
    console.error(
      `[stars] disk cache HIT: ${onDisk.stars.length} stars (age ${Math.round(onDisk.ageMs / 3600000)}h, servedBy ${onDisk.servedBy})`,
    )
    cached = { stars: withKnownAnomalies(onDisk.stars), source: 'real', servedBy: onDisk.servedBy }
    return NextResponse.json(cached)
  }
  if (onDisk) console.error(`[stars] disk cache expired (${Math.round(onDisk.ageMs / 86400000)}d); refetching`)

  const result = await fetchWithMirrorFallback()
  if ('parsed' in result) {
    console.error(
      `[stars] VizieR OK via ${result.servedBy}: ${result.parsed.length} Hipparcos stars (full all-sky catalog)`,
    )
    // Prepend known anomalies (deduped) so they always appear up front.
    const stars: StarRow[] = withKnownAnomalies(result.parsed)
    cached = { stars, source: 'real', servedBy: result.servedBy }
    void writeDiskCache(stars, result.servedBy)
    return NextResponse.json(cached)
  }

  // Every front failed — an expired same-version entry is still the real
  // (fixed) catalog and beats the seeds. Not cached in-process: the next
  // request retries the live fetch.
  if (onDisk) {
    console.error(`[stars] every VizieR front FAILED — serving EXPIRED disk cache (stale): ${result.error}`)
    const stale: StarsResponse = {
      stars: withKnownAnomalies(onDisk.stars),
      source: 'real',
      servedBy: onDisk.servedBy,
      stale: true,
      error: result.error,
    }
    return NextResponse.json(stale)
  }

  console.error(`[stars] every VizieR front FAILED — serving the curated seeds only: ${result.error}`)
  // Don't cache fallback — retry on the next request.
  const fallback: StarsResponse = { stars: [...KNOWN_ANOMALIES], source: 'fallback', error: result.error }
  return NextResponse.json(fallback)
}
