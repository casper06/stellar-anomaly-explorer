import { NextResponse } from 'next/server'
import { promises as fs } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  generateSyntheticLightcurve,
  K2_PROVENANCE,
  KEPLER_PROVENANCE,
  SYNTHETIC_PROVENANCE,
  TESS_PROVENANCE,
  UNAVAILABLE_PROVENANCE,
  type LightcurveFailureReason,
  type LightcurveMission,
  type LightcurveResolvedVia,
} from '@/lib/anomalyDetector'
import { readMastLightcurveColumns } from '@/lib/fitsReader'
import { cleanPdcSegment, K2_DEFAULT_QUALITY_BITMASK } from '@/lib/pdcSegment'
import { identifyMastTarget, isPdcLightcurveUrl, segmentUnitFor } from '@/lib/mastTargets'
import {
  mastTapQueryUrl,
  mastConeSearchUrl,
  MAST_CONE_TIMEOUT_MS,
  resolveSegmentDownloadUrl,
} from '@/lib/externalEndpoints'
import { resolveIdentity, SAFE_LOOKUP } from '@/lib/identityResolver'
import {
  downloadSegmentsBounded as poolDownloadSegments,
  type SegmentResult,
  type SegmentPoolConfig,
} from '@/lib/segmentDownloadPool'
import { LruCache } from '@/lib/lruCache'

/**
 * @description Recommended canvas-line gap-break threshold (in days) per
 * mission. Kepler has 1–4 day inter-quarter gaps so 5 cleanly separates
 * real observation windows from intra-quarter cadence; TESS has more
 * frequent sector boundaries (~1 day between sectors) so 2 is tighter
 * but still safely above the 2-min intra-sector cadence.
 *
 * K2 (issue #35) — 2 days, from the real mission files (measured
 * 2026-12-08 after the zero-flux guard + default quality mask): routine
 * spacing inside a campaign is the 0.0204-d long cadence, and the longest
 * routine hole (runs of thruster-flagged NaN cadences) is 0.163 d
 * (WASP-47, C3). Genuine interruptions inside a campaign are 2.90 d (C1,
 * K2-22 / K2-18) and 5.27 d (C12, K2-138); between campaigns the gap is
 * months to years (K2-138 C12 → C19: 552 d). Kepler's 5 d would draw a
 * line straight across the 2.90-d C1 interruption; 2 d breaks every real
 * interruption while staying 12× above the longest routine hole.
 */
const GAP_DAYS_KEPLER = 5
const GAP_DAYS_TESS = 2
const GAP_DAYS_K2 = 2

/**
 * @description Maximum entries in the L1 in-process cache. Each entry is
 * a full-mission curve (~1–2 MB of arrays), so 40 bounds L1 at roughly
 * 80 MB worst-case. Sized for the on-demand path (a user flipping among
 * recently viewed stars); the batch's linear scan just cycles the window
 * — it never benefited from L1 anyway (each star is fetched once), and
 * unbounded growth under batch load is what drove Next.js dev into its
 * memory-threshold auto-restarts (KNOWLEDGE_BASE, 2026-07-08).
 */
const L1_MAX_ENTRIES = 40

/**
 * @description Cache successful real fetches for the lifetime of the server
 * process. L1 cache — instant, but lost on restart; bounded LRU so batch
 * runs can't grow it without limit. The L2 disk cache below survives
 * restarts and is the real persistence layer.
 */
const cache = new LruCache<CachedCurve>(L1_MAX_ENTRIES)

/**
 * @description In-memory / on-disk light-curve payload plus segment
 * coverage. `expectedSegments` is how many PDC segments MAST's TAP
 * listing said exist for the target; `segmentFiles.length` is how many
 * we actually downloaded + parsed. When they differ the curve is PARTIAL
 * (some quarters/sectors dropped) and must be flagged all the way to the
 * UI — never treated as authoritative or frozen in cache as complete.
 */
interface CachedCurve {
  times: number[]
  flux: number[]
  segmentFiles: string[]
  expectedSegments: number
}

/**
 * @description Two-week TTL for the disk cache. Kepler PDC files are static
 * so we could cache forever, but expiring lets us retry occasionally
 * in case MAST publishes corrected data, and bounds local disk usage.
 */
const DISK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * @description Schema/provenance version of disk-cache entries. BUMP THIS
 * whenever the fetch pipeline changes in a way that can alter the cached
 * arrays: segment-file filtering rules, per-segment normalization,
 * stitching/sorting, FITS parsing, or the TAP query itself. Entries
 * written under a different version are treated as cache MISSES and
 * refetched, never served.
 *
 * Why: during the 2026-06/07 dev period the route was edited while
 * 7-day-TTL entries written by older iterations kept being served —
 * K02357.02's dip measured 1.08% deep from a stale-provenance entry vs
 * 1.00% from a fresh fetch of the same star (same reader code, different
 * write-time code). Quarter availability was quantitatively ruled out
 * (leave-one-quarter-out moves depth ≤0.0001 pp); mixed-provenance cache
 * data was the remaining cause. Versioning eliminates the class.
 *
 * v1 → v2 (2026-07-06): the segment-download stage changed from an
 * unbounded `Promise.all` (which let archive.stsci.edu drop a random
 * subset of connections and silently cache a partial curve) to a
 * bounded pool + per-segment retry, and entries now carry
 * `expectedSegments`. Bumping to 2 invalidates every v1 entry —
 * including the ~9k-star batch cache — so potentially-truncated curves
 * are refetched with the reliable pipeline instead of served as
 * complete.
 *
 * v2 → v3 (issue #35): per-segment normalization changed for every
 * mission (`cleanPdcSegment`): PDCSAP_FLUX exactly 0.0 is now treated as
 * missing, and a segment whose median is not positive is dropped (counted
 * as a missing segment) instead of being divided by 1. Curves with no
 * zero-flux rows come out identical, but entries can't be told apart
 * without refetching, so every v2 entry is invalidated.
 */
const CACHE_SCHEMA_VERSION = 3

/**
 * @description Max simultaneous segment (quarter/sector) downloads per
 * target. archive.stsci.edu / the undici connection pool drops a random
 * subset of connections under a large simultaneous burst (measured: full
 * 17-way parallel recovered only 2–5/17; a bounded pool of 3–4 recovered
 * 17/17). 4 is the sweet spot — fast, and comfortably below the drop
 * threshold so retries almost never fire.
 */
const SEGMENT_DOWNLOAD_CONCURRENCY = 4

/**
 * @description Max download attempts per segment before giving up on it.
 * Retries fire ONLY on transient failures (connection-level `fetch
 * failed`, timeout, 5xx) — never on a clean 404 or a FITS-parse error,
 * which won't fix themselves.
 */
const SEGMENT_MAX_ATTEMPTS = 3

/**
 * @description Base backoff between segment retry attempts (linear:
 * attempt N waits N × this). Retries rarely fire at concurrency 4, so a
 * short linear backoff is sufficient.
 */
const SEGMENT_RETRY_BACKOFF_MS = 300

/**
 * @description Minimum fraction of MAST-listed segments we must recover
 * to SERVE a curve at all. Above this (but below 100%) the curve is
 * served, flagged PARTIAL, and refetched on later requests to try to
 * complete it. At or below this we return null (→ unavailable/synthetic
 * fallback) rather than serve a badly-truncated curve. 0.5 = at least
 * half the quarters.
 */
const MIN_SEGMENT_COVERAGE_TO_SERVE = 0.5

/**
 * @description Shape of a disk-cache entry. Metadata fields sit
 * before the big arrays so `head`-ing the JSON file answers "when was
 * this fetched, by which schema, from which segment files" without
 * parsing megabytes — drift investigations become a file read.
 */
interface DiskCacheEntry {
  schemaVersion: number
  /** ISO timestamp of the MAST fetch that produced this entry. */
  fetchedAt: string
  /** Number of samples in `times`/`flux`. */
  sampleCount: number
  /** Archive filenames of the segments that parsed successfully. */
  segmentFiles: string[]
  /**
   * @description How many PDC segments MAST's TAP listing said exist for
   * this target. When `segmentFiles.length < expectedSegments` the entry
   * is PARTIAL — it is served (flagged) but NOT frozen: a later request
   * refetches to try to complete it, so a bad parallel-download roll
   * never gets stuck in cache for the full TTL.
   */
  expectedSegments: number
  times: number[]
  flux: number[]
}

/** @description Directory under OS temp where parsed light curves are cached. */
const DISK_CACHE_DIR = path.join(os.tmpdir(), 'stellar-cache')

/**
 * @description Client-side timeout for one per-target MAST TAP listing
 * query (`mastTapQueryUrl`). These are lookups by `target_name` and
 * answer in well under a second (measured 2026-12-07: 0.24–0.86 s on 20
 * KIC/TIC targets, one outlier at 4.2 s). Unchanged value; named so the
 * abort is classified as the `timeout` reason (issue #37). The cone
 * search uses the shared `MAST_CONE_TIMEOUT_MS` instead.
 */
const MAST_TAP_TIMEOUT_MS = 60000

/**
 * @description Whether a thrown fetch error is our own client-side
 * timeout firing. `AbortSignal.timeout(ms)` rejects the fetch (or a
 * mid-flight body read) with a DOMException named `TimeoutError`
 * (verified on Node 24), distinct from a manual abort's `AbortError` and
 * from connection failures (`TypeError: fetch failed`).
 * @param e The caught value.
 * @returns True when the query was aborted for taking too long.
 */
function isTimeoutError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'TimeoutError'
}

/**
 * @description How a position-resolved star (an id that is not a KIC/TIC
 * catalog id) was mapped to its MAST target, remembered so a later request
 * can find the cached light curve with NO network call (issue #37: the
 * cone search used to run on every request, even when the curve itself
 * was cached). Kept in its OWN small file beside the curve cache rather
 * than inside the curve entry, so the curve cache's shape — and its
 * CACHE_SCHEMA_VERSION, which guards the ~9k-star batch cache — is
 * unchanged.
 */
interface ResolutionEntry {
  schemaVersion: number
  /** The request id this mapping answers for (e.g. `HIP96825`). */
  id: string
  mission: LightcurveMission
  targetName: string
  /** Never `'mission-id'`: those ids map to their target without lookup. */
  resolvedVia: Exclude<LightcurveResolvedVia, 'mission-id'>
  /** ISO timestamp of the resolution. */
  resolvedAt: string
}

/** @description Schema version of `ResolutionEntry` files; mismatches are ignored (re-resolved). */
const RESOLUTION_SCHEMA_VERSION = 1

/**
 * @description In-process mirror of the resolution files. Entries are a
 * few dozen bytes, so the bound is generous; it exists only so a batch
 * can't grow it without limit.
 */
const resolutionL1 = new LruCache<ResolutionEntry>(1000)

/**
 * @description Path of the resolution-mapping file for a request id.
 * Same sanitizer as `diskCachePath`, distinct `lc-resolution-` prefix so
 * it can never collide with a curve entry (`<id>|<mission>` keys).
 * @param id Request id.
 * @returns Absolute file path.
 */
function resolutionCachePath(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_')
  return path.join(DISK_CACHE_DIR, `lc-resolution-${safe}.json`)
}

/**
 * @description Reads the remembered resolution for a request id, L1 then
 * disk, with NO network. Returns null on a missing, malformed,
 * other-version, or expired file (expiry = the curve cache's TTL: once
 * the curve has expired the mapping is moot and is simply re-resolved).
 * @param id Request id.
 * @param tag Log prefix.
 * @returns The mapping, or null.
 */
async function readResolution(id: string, tag: string): Promise<ResolutionEntry | null> {
  const inMemory = resolutionL1.get(id)
  if (inMemory) return inMemory
  const file = resolutionCachePath(id)
  try {
    const stat = await fs.stat(file)
    if (Date.now() - stat.mtimeMs > DISK_CACHE_TTL_MS) return null
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<ResolutionEntry>
    if (
      parsed.schemaVersion !== RESOLUTION_SCHEMA_VERSION ||
      parsed.id !== id ||
      (parsed.mission !== 'Kepler' && parsed.mission !== 'K2' && parsed.mission !== 'TESS') ||
      typeof parsed.targetName !== 'string' ||
      (parsed.resolvedVia !== 'identity' && parsed.resolvedVia !== 'cone')
    ) {
      console.error(`${tag} resolution cache for ${id} malformed or other schema; ignoring`)
      return null
    }
    const entry = parsed as ResolutionEntry
    resolutionL1.set(id, entry)
    return entry
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`${tag} resolution cache read error for ${id}:`, e)
    }
    return null
  }
}

/**
 * @description Remembers how a request id resolved (L1 + atomic disk
 * write). Called only after a REAL curve was served for it, so the mapping
 * always points at a curve that exists.
 * @param id Request id.
 * @param mission Mission that served the curve.
 * @param targetName Archive target name.
 * @param resolvedVia How the target was found.
 * @param tag Log prefix.
 */
async function writeResolution(
  id: string,
  mission: LightcurveMission,
  targetName: string,
  resolvedVia: Exclude<LightcurveResolvedVia, 'mission-id'>,
  tag: string,
): Promise<void> {
  const entry: ResolutionEntry = {
    schemaVersion: RESOLUTION_SCHEMA_VERSION,
    id,
    mission,
    targetName,
    resolvedVia,
    resolvedAt: new Date().toISOString(),
  }
  resolutionL1.set(id, entry)
  const file = resolutionCachePath(id)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    await fs.mkdir(DISK_CACHE_DIR, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(entry), 'utf8')
    await fs.rename(tmp, file)
  } catch (e) {
    console.error(`${tag} resolution cache write error for ${id}:`, e)
    try { await fs.unlink(tmp) } catch { /* ignore */ }
  }
}

/**
 * @description Returns the cache file path for a given star id. Sanitizes
 * the id so unexpected characters can't escape the cache directory.
 * @param id Catalog id (e.g. "KIC8462852").
 */
function diskCachePath(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_')
  return path.join(DISK_CACHE_DIR, `${safe}.json`)
}

/**
 * @description Reads the disk cache for a star id. Returns null if the file
 * doesn't exist, is older than TTL, or fails to parse. Logs the reason
 * either way so cache misses are visible alongside hits.
 * @param id Catalog id.
 * @param tag Log prefix.
 */
async function readDiskCache(
  id: string,
  tag: string,
): Promise<CachedCurve | null> {
  const file = diskCachePath(id)
  try {
    const stat = await fs.stat(file)
    const ageMs = Date.now() - stat.mtimeMs
    if (ageMs > DISK_CACHE_TTL_MS) {
      console.error(`${tag} disk cache for ${id} is stale (${Math.round(ageMs / 86400000)}d old); ignoring`)
      return null
    }
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as Partial<DiskCacheEntry>
    if (!Array.isArray(parsed.times) || !Array.isArray(parsed.flux) || parsed.times.length < 10) {
      console.error(`${tag} disk cache for ${id} parsed but malformed; ignoring`)
      return null
    }
    // Provenance guard: an entry written under a different (or missing —
    // pre-v1) schema version may have been produced by a different fetch/
    // normalization pipeline. Serving it would mix data provenances across
    // code changes, so treat it as a miss and refetch. The v1→v2 bump
    // (bounded-pool download + expectedSegments) invalidates every
    // pre-2026-07-06 entry this way, so potentially-truncated curves are
    // refetched rather than served as complete.
    if (parsed.schemaVersion !== CACHE_SCHEMA_VERSION) {
      console.error(
        `${tag} disk cache for ${id} has schema v${parsed.schemaVersion ?? '<none>'} ≠ current v${CACHE_SCHEMA_VERSION}; ignoring (will refetch)`,
      )
      return null
    }
    const segmentFiles = parsed.segmentFiles ?? []
    // `expectedSegments` is required from v2 on; a v2 entry without it is
    // malformed. Fall back to segmentFiles.length (treats as complete) only
    // defensively — real v2 writes always set it.
    const expectedSegments = parsed.expectedSegments ?? segmentFiles.length
    // Partial-entry policy: a PARTIAL cached curve (fewer segments than MAST
    // listed) is NOT served from cache — we treat it as a miss so the
    // request refetches and tries to complete it. This is what keeps a bad
    // parallel-download roll from being frozen in cache for the full TTL.
    if (segmentFiles.length < expectedSegments) {
      console.error(
        `${tag} disk cache for ${id} is PARTIAL (${segmentFiles.length}/${expectedSegments} segments); ignoring to retry completion`,
      )
      return null
    }
    console.error(
      `${tag} disk cache HIT for ${id} (schema v${parsed.schemaVersion}, ${parsed.times.length} samples, ` +
        `${segmentFiles.length}/${expectedSegments} segments, fetchedAt ${parsed.fetchedAt ?? 'unknown'}, age ${Math.round(ageMs / 3600000)}h)`,
    )
    return { times: parsed.times, flux: parsed.flux, segmentFiles, expectedSegments }
  } catch (e) {
    // ENOENT is the common case — file doesn't exist yet. Don't spam logs.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`${tag} disk cache read error for ${id}:`, e)
    }
    return null
  }
}

/**
 * @description Writes a successful MAST fetch to the disk cache as a
 * `DiskCacheEntry` stamped with the current `CACHE_SCHEMA_VERSION` —
 * schema version + fetch timestamp + segment file list + sample count
 * ahead of the arrays. Uses write-to-temp + rename so a
 * crash mid-write can't leave a corrupted file that would then be
 * returned on next read.
 * @param id Catalog id.
 * @param data Parsed light curve (times + flux) plus the archive
 * filenames of the segments that produced it.
 * @param tag Log prefix.
 */
async function writeDiskCache(
  id: string,
  data: CachedCurve,
  tag: string,
): Promise<void> {
  const file = diskCachePath(id)
  const tmp = `${file}.${process.pid}.tmp`
  const entry: DiskCacheEntry = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    fetchedAt: new Date().toISOString(),
    sampleCount: data.times.length,
    segmentFiles: data.segmentFiles,
    expectedSegments: data.expectedSegments,
    times: data.times,
    flux: data.flux,
  }
  const partial = data.segmentFiles.length < data.expectedSegments
  try {
    await fs.mkdir(DISK_CACHE_DIR, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(entry), 'utf8')
    await fs.rename(tmp, file)
    console.error(
      `${tag} disk cache WROTE ${id} (schema v${entry.schemaVersion}, ${entry.sampleCount} samples, ` +
        `${entry.segmentFiles.length}/${entry.expectedSegments} segments${partial ? ' PARTIAL' : ''}) → ${file}`,
    )
  } catch (e) {
    console.error(`${tag} disk cache write error for ${id}:`, e)
    // Best-effort cleanup of the temp file
    try { await fs.unlink(tmp) } catch { /* ignore */ }
  }
}

/**
 * Failure granularity (`LightcurveFailureReason`, imported from
 * `@/lib/anomalyDetector` so client and server share one definition) is
 * bounded by what the TAP response can actually distinguish. Issue #18:
 * this function used to return a bare `null` on every failure, so a 429, a
 * parse failure and a genuine coverage gap were indistinguishable and all
 * rendered as "not observed by Kepler or TESS" in the panel.
 *
 * Mapping used throughout this route:
 *   - `rate-limited` — HTTP 429 from TAP or the cone search.
 *   - `no-coverage` — a SUCCESSFUL query that returned NO rows at all.
 *     The archive knows of nothing here. Strongest confirmed absence.
 *   - `no-product` — a SUCCESSFUL query that DID return rows, but none is
 *     a usable PDC light curve (or, on the cone-search path, none names a
 *     Kepler/TESS target we can follow up on). The target was observed;
 *     we just have nothing plottable. Split out from `no-coverage`
 *     because "not observed" would overstate what the listing proves.
 *   - `timeout` — the per-target TAP listing or the cone search was
 *     aborted by our own client-side timeout (`MAST_TAP_TIMEOUT_MS` /
 *     `MAST_CONE_TIMEOUT_MS`): MAST was too slow, coverage unknown, a
 *     retry may work (issue #37).
 *   - `fetch-error` — everything else: non-429 HTTP errors, JSON parse
 *     failures, a missing `access_url` column, all segments failing to
 *     download, below-floor segment coverage, or a thrown exception.
 *
 * Both absence reasons are decided from `rows.length`, which is already in
 * scope at each site — the split costs no extra query.
 */

/**
 * @description Result of `tryFetchRealLightcurve`: either the parsed curve
 * or a discriminated failure carrying WHY. `detail` is a short
 * human-readable amplification for logs/telemetry (never user-facing
 * copy — the UI keys off `reason`).
 */
type FetchOutcome =
  | { ok: true; curve: CachedCurve }
  | { ok: false; reason: LightcurveFailureReason; detail: string }

// `identifyMastTarget` (KIC/TIC/EPIC id → mission + ObsCore target_name),
// `isPdcLightcurveUrl` (which listed products we download) and
// `segmentUnitFor` live in `@/lib/mastTargets` — next-free, so the unit
// suite can pin them (issue #35).

/**
 * @description The missions position-only stars can resolve to: the
 * identity path lists a SIMBAD KIC/TIC and the cone search filters
 * obs_collection to Kepler/TESS. K2 joins these in phase 2 of issue #35;
 * in phase 1 it is reached only through an EPIC mission id.
 */
type ResolvableMission = Exclude<LightcurveMission, 'K2'>

// `mastTapQueryUrl` and `mastConeSearchUrl` are imported from
// `@/lib/externalEndpoints` — the single source of truth shared with the
// external-health check so probe URLs can't drift from production URLs.

/**
 * @description One row of the VO-TAP JSON response. The TAP server returns
 * `{ info: [...columns], data: [[row], [row], ...] }`, so each row is a
 * positional array aligned with `info`. We index by position rather than
 * name to keep things simple.
 */
interface TapResponse {
  info?: Array<{ name: string }>
  data?: Array<Array<string | number | null>>
}

// `SegmentResult` / `SegmentFailureReason` and the bounded-pool +
// retry orchestration (`downloadSegmentsBounded`, `fetchSegmentWithRetry`)
// live in `@/lib/segmentDownloadPool` — a next-free module so they can be
// unit-tested with an injected segment fetcher. This route supplies the
// real fetcher (`fetchAndParseSegment`) below.

/**
 * @description Downloads and parses one MAST PDC FITS segment (a Kepler
 * quarter OR a TESS sector — both have the same BINTABLE structure and
 * column names), returning its TIME and per-segment-median-normalized
 * flux as parallel arrays. Each segment is normalized independently
 * because both missions' instrument throughputs drift across segment
 * boundaries — joining unnormalized segments produces stepwise jumps at
 * the seams.
 *
 * Returns a discriminated result rather than null: `{ ok: false, reason }`
 * distinguishes a `transient` failure (connection drop / timeout / 5xx —
 * the archive.stsci.edu-under-concurrency failure class) from a
 * `permanent` one (4xx / FITS parse / too-few-rows). Only transient
 * failures are retried by the caller.
 *
 * K2 segments (issue #35) also read SAP_QUALITY and drop cadences flagged
 * by `K2_DEFAULT_QUALITY_BITMASK` (thruster firings, safe mode, …).
 * Kepler and TESS segments read exactly the two columns they always did.
 * @param accessUrl The TAP-provided `access_url` (we extract the embedded
 * `uri=` since the portal Download proxy returns 400 as of 2026).
 * @param mission Mission the segment belongs to.
 * @returns A `SegmentResult`.
 */
async function fetchAndParseSegment(accessUrl: string, mission: LightcurveMission): Promise<SegmentResult> {
  const tag = '[lightcurve]'
  // The TAP `access_url` points at the MAST portal's Download/file proxy,
  // which returns 400 as of 2026 — the embedded `uri=` param is the real,
  // public archive URL. `resolveSegmentDownloadUrl` (shared with the health
  // check) extracts it, routing TESS `mast:TESS/...` and K2 `mast:K2/...`
  // URIs through the MAST Download API and upgrading Kepler
  // `http://archive...` URLs to HTTPS.
  const downloadUrl = resolveSegmentDownloadUrl(accessUrl)

  // Short-name label for per-segment logs so a long URL doesn't dominate
  // the line. Kepler filenames look like
  // `kplrNNNNNNNNN-YYYYDDDHHMMSS_llc.fits`; K2 `ktwoNNNNNNNNN-cNN_llc.fits`;
  // TESS `tessYYYYDDDHHMMSS-sSSSS-TTTTTTTTTTTTT-NNNN-s_lc.fits`.
  const fname = downloadUrl.split('/').pop() ?? downloadUrl

  try {
    const fitsRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(60000) })
    if (!fitsRes.ok) {
      // 5xx (and 429) are transient server-side conditions worth a retry;
      // 4xx (bad/missing product) is permanent.
      const transient = fitsRes.status >= 500 || fitsRes.status === 429
      console.error(`${tag} segment ${fname} → HTTP ${fitsRes.status} ${fitsRes.statusText}${transient ? ' (transient)' : ''}`)
      return { ok: false, reason: transient ? 'transient' : 'permanent', detail: `HTTP ${fitsRes.status}` }
    }
    const fitsBuf = Buffer.from(await fitsRes.arrayBuffer())

    let rawTimes: (number | null)[]
    let rawFlux: (number | null)[]
    let rawQuality: (number | null)[] | null = null
    try {
      const cols = readMastLightcurveColumns(fitsBuf, ['TIME', 'PDCSAP_FLUX'])
      rawTimes = cols.col1
      rawFlux = cols.col2
      // K2 only (D4): the quality flags, read from the same BINTABLE. Row
      // order is the table's, so the column is parallel to TIME/flux.
      if (mission === 'K2') rawQuality = readMastLightcurveColumns(fitsBuf, ['TIME', 'SAP_QUALITY']).col2
    } catch (e) {
      // A parse error means the bytes we got aren't valid FITS — retrying
      // the same URL won't help. Permanent.
      console.error(`${tag} segment ${fname} → FITS parse error:`, e)
      return { ok: false, reason: 'permanent', detail: 'FITS parse error' }
    }

    // Drop non-finite and exactly-zero flux rows (and, for K2, cadences
    // hit by the default quality mask), then normalize by the segment's
    // own median so concatenated segments join smoothly. A segment that
    // can't be normalized (too few rows, median ≤ 0) is a permanent
    // failure: the pool counts it as a missing segment, so the curve is
    // flagged PARTIAL rather than absorbing a broken segment.
    const cleaned = cleanPdcSegment(
      rawTimes,
      rawFlux,
      rawQuality ? { flags: rawQuality, mask: K2_DEFAULT_QUALITY_BITMASK } : undefined,
    )
    const { nonFinite, zeroFlux, quality } = cleaned.dropped
    const dropNote = `dropped ${nonFinite} non-finite, ${zeroFlux} zero-flux, ${quality} quality-flagged rows`
    if (!cleaned.ok) {
      console.error(`${tag} segment ${fname} → ${cleaned.detail} (${dropNote}); dropping segment`)
      return { ok: false, reason: 'permanent', detail: cleaned.detail }
    }
    if (zeroFlux > 0 || quality > 0) {
      console.error(`${tag} segment ${fname} → kept ${cleaned.times.length} rows; ${dropNote}`)
    }
    return { ok: true, times: cleaned.times, flux: cleaned.flux }
  } catch (e) {
    // The outer catch is the connection-level failure path — this is the
    // `TypeError: fetch failed` / AbortError (timeout) that archive.stsci.edu
    // throws when it drops a connection under concurrency. Transient →
    // retriable.
    console.error(`${tag} segment ${fname} → caught (transient):`, e instanceof Error ? e.message : e)
    return { ok: false, reason: 'transient', detail: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * @description Downloads a target's segments through the shared bounded
 * pool (`@/lib/segmentDownloadPool`), wiring in this route's real
 * per-segment fetcher (`fetchAndParseSegment`) and the tuned constants.
 * Thin adapter — all orchestration/retry logic lives in the tested module.
 * @param lcUrls Segment access_urls to download.
 * @param lcFilenames Parallel array of short filenames (for logs).
 * @param mission Mission the segments belong to (K2 adds quality masking).
 * @param tag Log prefix.
 * @returns Parsed segments (in input order, nulls for failures).
 */
function downloadSegmentsBounded(
  lcUrls: string[],
  lcFilenames: string[],
  mission: LightcurveMission,
  tag: string,
) {
  const cfg: SegmentPoolConfig = {
    concurrency: SEGMENT_DOWNLOAD_CONCURRENCY,
    maxAttempts: SEGMENT_MAX_ATTEMPTS,
    backoffMs: SEGMENT_RETRY_BACKOFF_MS,
    log: line => console.error(`${tag} ${line}`),
  }
  return poolDownloadSegments(
    lcUrls.length,
    lcFilenames,
    (i): Promise<SegmentResult> => fetchAndParseSegment(lcUrls[i], mission),
    cfg,
  )
}

/**
 * @description A successful per-target listing: the PDC light-curve
 * segment URLs MAST listed for one target (at least one), their short
 * filenames for logs, and how many observation rows the listing held.
 */
interface PdcListing {
  ok: true
  lcUrls: string[]
  lcFilenames: string[]
  rows: number
}

/**
 * @description Runs the per-target MAST TAP listing query for one
 * mission target and keeps only its PDC light-curve segments. This is the
 * fast query (lookup by `target_name`, sub-second) — separated from the
 * segment download so identity-first resolution (issue #37) can list a
 * star's KIC and TIC targets in parallel and download only the mission it
 * picks. An empty listing is `no-coverage`, rows without a PDC light
 * curve are `no-product`, a 429 is `rate-limited`, an aborted query is
 * `timeout`, anything else `fetch-error`.
 * @param mission The mission whose collection to query.
 * @param targetName Archive target name (mission-specific format).
 * @returns The PDC listing, or `{ ok: false, reason, detail }`.
 */
async function listPdcSegments(
  mission: LightcurveMission,
  targetName: string,
): Promise<PdcListing | { ok: false; reason: LightcurveFailureReason; detail: string }> {
  const tag = '[lightcurve]'
  try {
    const tapUrl = mastTapQueryUrl(mission, targetName)
    console.error(`${tag} ${mission} TAP query URL: ${tapUrl}`)
    const tapRes = await fetch(tapUrl, { signal: AbortSignal.timeout(MAST_TAP_TIMEOUT_MS) })
    console.error(`${tag} ${mission} TAP status: ${tapRes.status} ${tapRes.statusText}`)
    if (!tapRes.ok) {
      const body = await tapRes.text().catch(() => '<unreadable>')
      console.error(`${tag} TAP body (first 500): ${body.slice(0, 500)}`)
      // 429 is the one status that names its own cause: MAST is throttling
      // us, so coverage is UNKNOWN — never report it as "not observed".
      if (tapRes.status === 429) {
        return { ok: false, reason: 'rate-limited', detail: `TAP HTTP 429 ${tapRes.statusText}` }
      }
      return { ok: false, reason: 'fetch-error', detail: `TAP HTTP ${tapRes.status} ${tapRes.statusText}` }
    }
    const tapText = await tapRes.text()
    let tap: TapResponse
    try {
      tap = JSON.parse(tapText) as TapResponse
    } catch (e) {
      console.error(`${tag} TAP JSON parse error:`, e)
      return { ok: false, reason: 'fetch-error', detail: 'TAP response was not valid JSON' }
    }
    const colIdx = Object.fromEntries((tap.info ?? []).map((c, i) => [c.name, i]))
    const accessUrlIdx = colIdx['access_url']
    if (accessUrlIdx === undefined) {
      console.error(`${tag} TAP response missing 'access_url' column; have: ${Object.keys(colIdx).join(', ')}`)
      // A schema change on MAST's side — we cannot read the listing, so we
      // learned nothing about coverage.
      return { ok: false, reason: 'fetch-error', detail: "TAP response missing 'access_url' column" }
    }
    const rows = tap.data ?? []
    console.error(`${tag} ${mission} TAP returned ${rows.length} rows for ${targetName}`)

    // Filter to PDC light curves only (skip TPF target-pixel files,
    // DV reports, etc.)
    const lcUrls: string[] = []
    for (const row of rows) {
      const u = row[accessUrlIdx]
      if (typeof u === 'string' && isPdcLightcurveUrl(u, mission)) lcUrls.push(u)
    }
    // Resolve each TAP `access_url` to its underlying archive filename so
    // logs identify segments by their canonical name. Helps diagnose
    // "missing segments" — if TAP returned only N rows you'll see
    // exactly which timestamps came back.
    const lcFilenames = lcUrls.map(u => {
      const m = u.match(/[?&]uri=([^&]+)/)
      const inner = m ? decodeURIComponent(m[1]) : u
      return inner.split('/').pop() ?? inner
    })
    // The confirmed-absence branches: MAST answered successfully and we
    // still have no PDC light curve. Everything else in this function is
    // "we could not find out". Which absence it is turns on whether the
    // listing was empty or merely held no plottable product — the archive
    // returning rows means the target WAS observed, so that case must not
    // be reported as non-observation.
    if (lcUrls.length === 0) {
      return rows.length === 0
        ? {
            ok: false,
            reason: 'no-coverage',
            detail: `${mission} TAP listed no observations at all for ${targetName}`,
          }
        : {
            ok: false,
            reason: 'no-product',
            detail: `${mission} TAP listed ${rows.length} observation rows for ${targetName}, none a PDC light curve`,
          }
    }
    return { ok: true, lcUrls, lcFilenames, rows: rows.length }
  } catch (e) {
    console.error(`${tag} caught error in listPdcSegments:`, e)
    // Our own timeout firing (MAST too slow) vs any other connection-level
    // failure — coverage indeterminate either way.
    if (isTimeoutError(e)) {
      return {
        ok: false,
        reason: 'timeout',
        detail: `${mission} TAP listing for ${targetName} did not answer within ${MAST_TAP_TIMEOUT_MS / 1000} s`,
      }
    }
    return { ok: false, reason: 'fetch-error', detail: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * @description Tries to fetch and parse a real PDC light curve from MAST
 * via the VO-TAP service for Kepler, K2 or TESS. One TAP query
 * returns one row per mission-segment (Kepler quarter / K2 campaign /
 * TESS sector) for the target; we download the PDC `_lc.fits` /
 * `_llc.fits` files
 * through a BOUNDED worker pool with per-segment retry (not an unbounded
 * `Promise.all` — that let archive.stsci.edu drop a random subset of the
 * connections and silently produce a partial curve), normalize each by
 * its own median (so the seams don't jump), then concatenate and sort by
 * time. This is what makes the famous Tabby's Star dips (Q8, Q16)
 * visible — the first quarter alone is just commissioning data.
 *
 * The returned `expectedSegments` is how many PDC segments TAP LISTED
 * for the target; `segmentFiles.length` is how many actually downloaded.
 * When they differ the curve is PARTIAL and the caller flags it. Below
 * `MIN_SEGMENT_COVERAGE_TO_SERVE` coverage we report a failure instead of
 * a badly-truncated curve.
 *
 * On failure this returns a DISCRIMINATED result carrying the reason
 * rather than a bare null, so the caller can tell an empty archive
 * listing (`no-coverage`) apart from a listing with no plottable product
 * (`no-product`), throttling (`rate-limited`), an aborted listing query
 * (`timeout`), or an indeterminate transport/parse failure
 * (`fetch-error`). Only `no-coverage` licenses
 * "neither mission pointed at it" copy in the UI.
 * @param mission The mission whose collection to query.
 * @param targetName Archive target name (mission-specific format).
 * @returns `{ ok: true, curve }` with the concatenated light curve, the
 * archive filenames of the segments that parsed, and the expected segment
 * count — or `{ ok: false, reason, detail }` on failure / below-floor
 * coverage.
 */
async function tryFetchRealLightcurve(
  mission: LightcurveMission,
  targetName: string,
): Promise<FetchOutcome> {
  const listing = await listPdcSegments(mission, targetName)
  if (!listing.ok) return listing
  return downloadListedCurve(mission, listing)
}

/**
 * @description Downloads, normalizes and stitches the PDC segments of a
 * listing already returned by `listPdcSegments` (see
 * `tryFetchRealLightcurve` for the pipeline and its coverage floor).
 * Used directly by identity-first resolution, which lists a star's
 * targets first and downloads only the mission it picks (issue #37).
 * @param mission Mission the listing belongs to.
 * @param listing A successful PDC listing (at least one segment).
 * @returns `{ ok: true, curve }` or `{ ok: false, reason, detail }`.
 */
async function downloadListedCurve(
  mission: LightcurveMission,
  listing: PdcListing,
): Promise<FetchOutcome> {
  const tag = '[lightcurve]'
  const { lcUrls, lcFilenames } = listing
  try {
    const segmentLabel = `${mission === 'TESS' ? '_lc.fits' : '_llc.fits'} ${segmentUnitFor(mission)}`
    // `expectedSegments` is MAST's own count of PDC segments for this
    // target — the ground-truth baseline for detecting a partial download.
    const expectedSegments = lcUrls.length
    console.error(
      `${tag} ${expectedSegments} ${segmentLabel} to download (pool of ${SEGMENT_DOWNLOAD_CONCURRENCY}): ${lcFilenames.join(', ')}`,
    )

    // Download + parse through the bounded pool with per-segment retry.
    // Pair each success with its archive filename — the successful list is
    // written into the disk-cache entry as provenance metadata.
    const segments = await downloadSegmentsBounded(lcUrls, lcFilenames, mission, tag)
    const ok: Array<{ times: number[]; flux: number[]; file: string }> = []
    const failed: string[] = []
    segments.forEach((q, i) => {
      if (q === null) failed.push(lcFilenames[i])
      else ok.push({ ...q, file: lcFilenames[i] })
    })
    if (failed.length > 0) {
      console.error(
        `${tag} ${ok.length}/${expectedSegments} segments parsed successfully; failed: ${failed.join(', ')}`,
      )
    } else {
      console.error(`${tag} ${ok.length}/${expectedSegments} segments parsed successfully`)
    }
    // MAST listed segments but none downloaded/parsed — the products exist,
    // so this is a transport failure, NOT a coverage gap.
    if (ok.length === 0) {
      return {
        ok: false,
        reason: 'fetch-error',
        detail: `all ${expectedSegments} listed segments failed to download or parse`,
      }
    }

    // Coverage gate: if we recovered too small a fraction of the listed
    // segments, don't serve a badly-truncated curve — report a failure so
    // the caller falls through to unavailable/synthetic. Above the floor we
    // serve it and let the caller flag PARTIAL. Again a transport problem:
    // MAST says the data exists, we just couldn't get enough of it.
    const coverage = ok.length / expectedSegments
    if (coverage < MIN_SEGMENT_COVERAGE_TO_SERVE) {
      console.error(
        `${tag} ${mission} coverage ${ok.length}/${expectedSegments} (${(coverage * 100).toFixed(0)}%) below floor ` +
          `${(MIN_SEGMENT_COVERAGE_TO_SERVE * 100).toFixed(0)}%; treating as fetch failure`,
      )
      return {
        ok: false,
        reason: 'fetch-error',
        detail: `only ${ok.length}/${expectedSegments} segments recovered (below ${(MIN_SEGMENT_COVERAGE_TO_SERVE * 100).toFixed(0)}% floor)`,
      }
    }

    // Sort segments by first timestamp, then flatten. Within each segment
    // the FITS rows are already chronological.
    ok.sort((a, b) => a.times[0] - b.times[0])
    const times: number[] = []
    const flux: number[] = []
    const segmentFiles: string[] = []
    for (const q of ok) {
      times.push(...q.times)
      flux.push(...q.flux)
      segmentFiles.push(q.file)
    }
    // BKJD for Kepler and K2 (both BJDREFI 2454833 — verified in the K2
    // file headers), TJD for TESS — labels for the raw FITS TIME offset.
    const tUnit = mission === 'TESS' ? 'TJD' : 'BKJD'
    const partial = segmentFiles.length < expectedSegments
    console.error(
      `${tag} ${mission} success: ${segmentFiles.length}/${expectedSegments} segments concatenated → ${times.length} samples, ` +
        `time range ${tUnit} ${times[0].toFixed(1)} → ${times[times.length - 1].toFixed(1)}${partial ? ' [PARTIAL]' : ''}`,
    )
    return { ok: true, curve: { times, flux, segmentFiles, expectedSegments } }
  } catch (e) {
    console.error(`${tag} caught error in downloadListedCurve:`, e)
    // Unexpected failure while stitching — coverage indeterminate. (Segment
    // timeouts are handled per segment by the pool, as transient retries.)
    return { ok: false, reason: 'fetch-error', detail: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * @description The route's single mission-preference rule for a
 * position-resolved star with light curves from BOTH missions: prefer
 * TESS — broader sky coverage and shorter cadence make it the better
 * default for the on-demand path, where the user clicked something the
 * catalogs didn't already index. Used by the cone search (where the rule
 * has always lived) and by identity-first resolution (issue #37), so the
 * two paths can't disagree.
 * @param byMission The candidate for each mission, when present.
 * @returns The TESS candidate if present, else the Kepler one, else undefined.
 */
function preferMission<T>(byMission: { Kepler?: T; TESS?: T }): T | undefined {
  return byMission.TESS ?? byMission.Kepler
}

/**
 * @description Cone-searches MAST for ANY Kepler or TESS light curve
 * near (ra, dec). Used by the on-demand path for stars without a
 * KIC/TIC catalog id — we check whether MAST has observed that
 * patch of sky and, if so, route to the same fetch pipeline.
 * Returns the first MAST target found (with mission tag), or a
 * discriminated failure — `no-coverage` only when the cone search
 * SUCCEEDED and came back EMPTY (a confirmed absence of observation at
 * that position). A search that returned rows but no usable Kepler/TESS
 * target is `no-product` (something was observed there, just nothing we
 * can plot), so the on-demand path can tell both apart from a throttled
 * or broken query.
 * @param ra Right ascension in degrees.
 * @param dec Declination in degrees.
 * @returns Resolved target spec, or `{ ok: false, reason, detail }`.
 */
async function resolveTargetByPosition(
  ra: number,
  dec: number,
): Promise<
  | { ok: true; mission: ResolvableMission; targetName: string }
  | { ok: false; reason: LightcurveFailureReason; detail: string }
> {
  const tag = '[lightcurve]'
  try {
    const url = mastConeSearchUrl(ra, dec)
    console.error(`${tag} cone search URL: ${url}`)
    const res = await fetch(url, { signal: AbortSignal.timeout(MAST_CONE_TIMEOUT_MS) })
    if (!res.ok) {
      console.error(`${tag} cone search failed: HTTP ${res.status}`)
      if (res.status === 429) {
        return { ok: false, reason: 'rate-limited', detail: `cone search HTTP 429 ${res.statusText}` }
      }
      return { ok: false, reason: 'fetch-error', detail: `cone search HTTP ${res.status} ${res.statusText}` }
    }
    let tap: TapResponse
    try {
      tap = (await res.json()) as TapResponse
    } catch (e) {
      // The timeout can fire mid-body too; that is MAST being slow, not a
      // malformed response.
      if (isTimeoutError(e)) throw e
      console.error(`${tag} cone search JSON parse error:`, e)
      return { ok: false, reason: 'fetch-error', detail: 'cone search response was not valid JSON' }
    }
    const colIdx = Object.fromEntries((tap.info ?? []).map((c, i) => [c.name, i]))
    const collIdx = colIdx['obs_collection']
    const tnameIdx = colIdx['target_name']
    if (collIdx === undefined || tnameIdx === undefined) {
      console.error(`${tag} cone search missing expected columns`)
      return { ok: false, reason: 'fetch-error', detail: 'cone search response missing expected columns' }
    }
    const rows = tap.data ?? []
    console.error(`${tag} cone search returned ${rows.length} rows at (${ra}, ${dec})`)
    // Successful query, ZERO rows = MAST has genuinely not observed this
    // patch of sky. This is the only absence strong enough for the
    // "neither mission pointed at it" copy. (Rows-but-unusable is handled
    // below as `no-product`.)
    if (rows.length === 0) {
      return { ok: false, reason: 'no-coverage', detail: `no MAST observation within the search radius of (${ra}, ${dec})` }
    }
    // Prefer TESS if both missions have data (`preferMission`, shared
    // with identity-first resolution).
    type Found = { ok: true; mission: ResolvableMission; targetName: string }
    let kepler: Found | undefined
    let tess: Found | undefined
    for (const row of rows) {
      const coll = row[collIdx]
      const tname = row[tnameIdx]
      if (typeof tname !== 'string' || tname === '') continue
      if (coll === 'Kepler' && !kepler) kepler = { ok: true, mission: 'Kepler', targetName: tname }
      if (coll === 'TESS' && !tess) tess = { ok: true, mission: 'TESS', targetName: tname }
      if (kepler && tess) break
    }
    const resolved = preferMission({ Kepler: kepler, TESS: tess })
    if (resolved) return resolved
    // Rows came back but none named a usable Kepler/TESS target. Something
    // WAS observed at this position, so this is `no-product`, not the
    // stronger "nothing here" — the distinction the panel copy relies on.
    return {
      ok: false,
      reason: 'no-product',
      detail: `cone search returned ${rows.length} rows but no usable Kepler/TESS target_name`,
    }
  } catch (e) {
    console.error(`${tag} cone search caught:`, e)
    if (isTimeoutError(e)) {
      // Issue #37: MAST's cone search is slow in dense ObsCore regions; our
      // own timeout fired. Coverage unknown, a retry may work.
      return {
        ok: false,
        reason: 'timeout',
        detail: `cone search did not answer within ${MAST_CONE_TIMEOUT_MS / 1000} s at (${ra}, ${dec})`,
      }
    }
    return { ok: false, reason: 'fetch-error', detail: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * @description Outcome of identity-first resolution (issue #37):
 * - `resolved`: the identity listed a KIC/TIC whose per-target listing
 *   holds a PDC light curve; `listing` is reused for the download.
 * - `final`: the identity listed a KIC and/or TIC and their listings
 *   settled the answer with NO usable light curve (`no-coverage` when every
 *   listing was empty, `no-product` when rows but no light curve, or the
 *   failure reason when a listing could not be read). The cone search is
 *   NOT tried: it would ask MAST the same question, far more slowly.
 * - `fallback`: identity cannot decide — a confirmed SIMBAD miss, SIMBAD
 *   unreachable on every front, or an identity with no KIC/TIC. Only these
 *   license the cone search.
 * `resolved` and `final` carry `queried`: the missions whose listings were
 * actually requested (Kepler for a listed KIC, TESS for a listed TIC), so
 * the NOT OBSERVED copy names only those (issue #35).
 */
type IdentityOutcome =
  | { kind: 'resolved'; mission: ResolvableMission; targetName: string; listing: PdcListing; queried: ResolvableMission[] }
  | { kind: 'final'; reason: LightcurveFailureReason; detail: string; queried: ResolvableMission[] }
  | { kind: 'fallback'; why: string }

/**
 * @description Resolves a position-only star (e.g. `HIP96825`) to its MAST
 * target through its SIMBAD identity, the fast replacement for the cone
 * search (issue #37). Measured 2026-12-07 on 15 Hipparcos stars: SIMBAD
 * 0.17–0.56 s and per-target listings 0.24–0.86 s (one 4.2 s), against a
 * cone search that never answered within 240 s in the Kepler field or the
 * TESS CVZ.
 *
 * Uses the SAME resolver and cache as /api/identity (`resolveIdentity`:
 * 30-day TTL, cached misses, CDS → CfA mirror with `servedBy`), in-process
 * — never an HTTP call to our own route. The identity's KIC and TIC are
 * listed IN PARALLEL with the existing per-target query
 * (`listPdcSegments`); among those with a PDC light curve the mission is
 * chosen by `preferMission` (TESS first).
 * @param id Request id (already known NOT to be a KIC/TIC/EPIC id).
 * @param tag Log prefix.
 * @returns See `IdentityOutcome`.
 */
async function resolveViaIdentity(id: string, tag: string): Promise<IdentityOutcome> {
  if (!SAFE_LOOKUP.test(id)) {
    return { kind: 'fallback', why: `id '${id}' is not a valid SIMBAD lookup key` }
  }
  const resolution = await resolveIdentity(id, `${tag} [identity ${id}]`)
  if (resolution.source === 'unavailable') {
    return { kind: 'fallback', why: `SIMBAD unreachable on every front (${resolution.error ?? 'unknown error'})` }
  }
  const identity = resolution.identity
  if (!identity) {
    return { kind: 'fallback', why: `SIMBAD has no record of ${id} (confirmed miss, servedBy ${resolution.servedBy})` }
  }
  const candidates: Array<{ mission: ResolvableMission; targetName: string; label: string }> = []
  if (identity.kic) {
    const t = identifyMastTarget(`KIC${identity.kic}`)
    if (t) candidates.push({ mission: 'Kepler', targetName: t.targetName, label: `KIC ${identity.kic}` })
  }
  if (identity.tic) {
    const t = identifyMastTarget(`TIC${identity.tic}`)
    if (t) candidates.push({ mission: 'TESS', targetName: t.targetName, label: `TIC ${identity.tic}` })
  }
  if (candidates.length === 0) {
    return { kind: 'fallback', why: `SIMBAD identity ${identity.mainId} lists no KIC or TIC` }
  }
  console.error(
    `${tag} ${id} = ${identity.mainId} (SIMBAD ${resolution.source}${resolution.stale ? ', stale' : ''}, servedBy ${resolution.servedBy}); ` +
      `listing ${candidates.map(c => c.label).join(' + ')} in parallel`,
  )
  const listings = await Promise.all(candidates.map(c => listPdcSegments(c.mission, c.targetName)))
  const queried = candidates.map(c => c.mission)

  const withCurve: { Kepler?: IdentityOutcome; TESS?: IdentityOutcome } = {}
  listings.forEach((l, i) => {
    if (l.ok) {
      const c = candidates[i]
      withCurve[c.mission] = { kind: 'resolved', mission: c.mission, targetName: c.targetName, listing: l, queried }
    }
  })
  const picked = preferMission(withCurve)
  if (picked) return picked

  // No listed id has a light curve. Say exactly as much as the listings
  // proved: an unreadable listing leaves coverage unknown (its reason
  // wins); otherwise any rows mean "observed, nothing to plot"; only
  // all-empty listings mean "not observed".
  const failures = listings.flatMap((l, i) =>
    l.ok ? [] : [{ reason: l.reason, detail: l.detail, label: candidates[i].label }],
  )
  const detail = failures.map(f => `${f.label}: ${f.detail}`).join('; ')
  const indeterminate = failures.find(f => f.reason !== 'no-coverage' && f.reason !== 'no-product')
  if (indeterminate) return { kind: 'final', reason: indeterminate.reason, detail, queried }
  if (failures.some(f => f.reason === 'no-product')) return { kind: 'final', reason: 'no-product', detail, queried }
  return { kind: 'final', reason: 'no-coverage', detail, queried }
}

/**
 * @description Picks the right provenance + gap-day pair for a mission.
 * @param mission Mission tag from `identifyMastTarget` / cone search.
 * @returns Provenance and gap-day threshold.
 */
function missionMeta(mission: LightcurveMission) {
  if (mission === 'K2') return { provenance: K2_PROVENANCE, gapDays: GAP_DAYS_K2 }
  return mission === 'Kepler'
    ? { provenance: KEPLER_PROVENANCE, gapDays: GAP_DAYS_KEPLER }
    : { provenance: TESS_PROVENANCE, gapDays: GAP_DAYS_TESS }
}

/**
 * @description Successful real-data response shape. Emits `partial` and
 * `segments: { recovered, expected }` so the UI can surface a
 * "PARTIAL N/M QUARTERS|CAMPAIGNS|SECTORS" state when MAST served fewer segments than its
 * TAP listing said exist — loud partial-data signalling, per the
 * data-integrity principle (never a silent partial result).
 * @param data Cached/fetched curve including segment coverage.
 * @param mission Mission that served the data.
 * @param resolvedVia How the MAST target was found (issue #37).
 * @returns JSON response with `source: 'real'` plus the partial flags.
 */
function realResponse(data: CachedCurve, mission: LightcurveMission, resolvedVia: LightcurveResolvedVia) {
  const m = missionMeta(mission)
  const recovered = data.segmentFiles.length
  const expected = data.expectedSegments
  return NextResponse.json({
    times: data.times,
    flux: data.flux,
    source: 'real' as const,
    provenance: m.provenance,
    mission,
    gapDays: m.gapDays,
    partial: recovered < expected,
    segments: { recovered, expected },
    resolvedVia,
  })
}

/**
 * @description Looks a curve up in L1 (in-process) then L2 (disk), with
 * no network. An L2 hit is promoted into L1.
 * @param cacheKey `"<id>|<mission>"` cache key.
 * @param tag Log prefix.
 * @returns The cached curve, or null.
 */
async function readCachedCurve(cacheKey: string, tag: string): Promise<CachedCurve | null> {
  const inMemory = cache.get(cacheKey)
  if (inMemory) {
    console.error(`${tag} in-process cache HIT for ${cacheKey}`)
    return inMemory
  }
  const onDisk = await readDiskCache(cacheKey, tag)
  if (onDisk) cache.set(cacheKey, onDisk)
  return onDisk
}

/**
 * @description GET /api/lightcurve/[id] — returns a star's light curve as
 * JSON. The id determines which path runs:
 *
 *   - `KIC{N}` / bare numeric: query MAST Kepler collection
 *     (`resolvedVia: 'mission-id'`).
 *   - `TIC{N}`: query MAST TESS collection (`'mission-id'`).
 *   - `EPIC{N}`: query MAST K2 collection, target `ktwo{N}`
 *     (`'mission-id'`, issue #35) — mission PDC long cadence only, no
 *     identity lookup, no cone search, no TESS fallback. An empty K2
 *     listing is `no-coverage`, as for the other missions.
 *   - Anything else, when `?ra=…&dec=…` were provided (a position-only
 *     star, e.g. a Hipparcos click) — issue #37, in this order:
 *       1. a light curve already cached for this id, found through the
 *          remembered resolution, with NO network call;
 *       2. the star's SIMBAD identity (shared resolver + cache with
 *          /api/identity): its KIC and/or TIC listed in parallel, TESS
 *          preferred (`'identity'`). If they settle the answer without a
 *          light curve that answer is final — no cone search;
 *       3. the MAST cone search, ONLY when identity was a confirmed miss,
 *          unreachable on every SIMBAD front, or listed no KIC/TIC
 *          (`'cone'`).
 *   - A non-catalog id with no position: MAST is not queried
 *     (`resolvedVia: null`).
 *
 * Synthetic fallback policy:
 *   - On-demand requests (`?onDemand=1`) NEVER receive synthetic data,
 *     even in dev. They get `source: 'unavailable'` immediately on
 *     MAST miss. This is the contract for stars the user clicked from
 *     the Hipparcos background — we promise "real or nothing".
 *   - Catalog-driven requests (default) get the existing behavior:
 *     synthetic in dev, unavailable in production.
 *
 * An `unavailable` response also carries `reason`
 * (`'rate-limited' | 'no-coverage' | 'no-product' | 'timeout' |
 * 'fetch-error'`) plus a human-readable `error` detail, so the panel can
 * say what actually happened rather than inferring a coverage gap from the
 * id's shape. `no-coverage` means MAST was consulted and reported nothing
 * at all; `no-product` means it reported observations but no plottable
 * light curve — only the former supports "not observed" copy. `timeout`
 * means MAST answered too slowly and a retry may work.
 *
 * Every response carries `resolvedVia` so the resolution path is labeled,
 * never silent.
 *
 * @param req Request — we read `ra`/`dec`/`onDemand` from the query string.
 * @param ctx Route context carrying the dynamic `id` segment.
 * @returns JSON `{ times, flux, source, provenance, mission, gapDays,
 * resolvedVia }`, plus `{ reason, error, checkedMissions }` when `source`
 * is `'unavailable'` (`checkedMissions` = the missions actually queried).
 */
export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  const tag = '[lightcurve]'
  const url = new URL(req.url)
  const onDemand = url.searchParams.get('onDemand') === '1'
  const raParam = url.searchParams.get('ra')
  const decParam = url.searchParams.get('dec')
  const ra = raParam !== null ? Number(raParam) : NaN
  const dec = decParam !== null ? Number(decParam) : NaN
  const havePos = Number.isFinite(ra) && Number.isFinite(dec)
  console.error(
    `${tag} GET /api/lightcurve/${id}` +
      ` (onDemand=${onDemand}, pos=${havePos ? `${ra},${dec}` : 'none'}, NODE_ENV=${process.env.NODE_ENV})`,
  )

  // Why we ended up with no data, threaded into the unavailable response
  // so the UI can describe the actual cause. Starts as the "we never even
  // asked MAST" case (no mission id and no position to resolve with),
  // and is overwritten by whichever stage actually failed.
  let failure: { reason: LightcurveFailureReason; detail: string } = {
    reason: 'fetch-error',
    detail: 'no mission id and no position supplied; MAST was not queried',
  }

  // Every mission archive MAST is actually asked about for this star,
  // returned on an unavailable response as `checkedMissions` so the NOT
  // OBSERVED copy names only missions that were checked (issue #35).
  const checked = new Set<LightcurveMission>()

  // Dispatch the id to a mission archive when possible.
  let target = identifyMastTarget(id)
  let resolvedVia: LightcurveResolvedVia | null = target ? 'mission-id' : null
  if (target) checked.add(target.mission)
  // A listing already fetched during identity resolution, reused so the
  // per-target query isn't repeated before the download.
  let listing: PdcListing | null = null

  if (!target && havePos) {
    // 1. Cached light curve via the remembered resolution — no network.
    const known = await readResolution(id, tag)
    if (known) {
      const cached = await readCachedCurve(`${id}|${known.mission}`, tag)
      if (cached) {
        console.error(`${tag} ${id} served from cache via remembered ${known.resolvedVia} resolution → ${known.mission}/${known.targetName}`)
        return realResponse(cached, known.mission, known.resolvedVia)
      }
    }

    // 2. Identity first. (EPIC ids never get here: since issue #35 they
    // are K2 mission ids, dispatched directly above.)
    let coneAllowed = true
    const viaIdentity = await resolveViaIdentity(id, tag)
    if (viaIdentity.kind !== 'fallback') viaIdentity.queried.forEach(m => checked.add(m))
    if (viaIdentity.kind === 'resolved') {
      target = { mission: viaIdentity.mission, targetName: viaIdentity.targetName }
      listing = viaIdentity.listing
      resolvedVia = 'identity'
      coneAllowed = false
      console.error(`${tag} identity resolved ${id} → ${target.mission}/${target.targetName}`)
    } else if (viaIdentity.kind === 'final') {
      failure = { reason: viaIdentity.reason, detail: viaIdentity.detail }
      resolvedVia = 'identity'
      coneAllowed = false
      console.error(`${tag} identity settled ${id} without a light curve: ${viaIdentity.reason} (${viaIdentity.detail}); no cone search`)
    } else {
      console.error(`${tag} identity cannot resolve ${id}: ${viaIdentity.why}; falling back to the cone search`)
    }

    // 3. Cone search — last resort.
    if (coneAllowed) {
      resolvedVia = 'cone'
      // The cone search's obs_collection filter is Kepler + TESS.
      checked.add('Kepler')
      checked.add('TESS')
      console.error(`${tag} ${id} cone-searching at ${ra}, ${dec}`)
      const resolved = await resolveTargetByPosition(ra, dec)
      if (resolved.ok) {
        target = { mission: resolved.mission, targetName: resolved.targetName }
        console.error(`${tag} cone search resolved ${id} → ${target.mission}/${target.targetName}`)
      } else {
        // Carries `no-coverage` only when the cone search genuinely came back
        // empty — that's what licenses the "not observed" copy downstream.
        failure = { reason: resolved.reason, detail: resolved.detail }
        console.error(`${tag} cone search did not resolve ${id}: ${resolved.reason} (${resolved.detail})`)
      }
    }
  }

  if (target && resolvedVia) {
    const via: LightcurveResolvedVia = resolvedVia
    // Remember how a non-catalog id resolved, once a real curve is served
    // for it, so step 1 above can serve it next time with no network.
    const remember = (mission: LightcurveMission, targetName: string) => {
      if (via !== 'mission-id') void writeResolution(id, mission, targetName, via, tag)
    }

    // L1 then L2 curve cache. Keyed by id + mission so that a Kepler hit and
    // a TESS hit for the same request id can both cache independently.
    const cacheKey = `${id}|${target.mission}`
    const cached = await readCachedCurve(cacheKey, tag)
    if (cached) {
      remember(target.mission, target.targetName)
      return realResponse(cached, target.mission, via)
    }

    console.error(`${tag} ${id} → ${target.mission} target_name='${target.targetName}'; querying MAST TAP`)
    const real = listing
      ? await downloadListedCurve(target.mission, listing)
      : await tryFetchRealLightcurve(target.mission, target.targetName)
    if (real.ok) {
      console.error(`${tag} returning REAL ${target.mission} data for ${id} (resolvedVia ${via})`)
      cache.set(cacheKey, real.curve)
      void writeDiskCache(cacheKey, real.curve, tag)
      remember(target.mission, target.targetName)
      return realResponse(real.curve, target.mission, via)
    }
    failure = { reason: real.reason, detail: real.detail }
    console.error(`${tag} MAST fetch failed for ${id} (${target.mission}): ${real.reason} — ${real.detail}`)
  } else if (!havePos && !target) {
    console.error(`${tag} ${id} is not a parseable KIC/TIC/EPIC id and no position supplied; skipping MAST`)
  }

  // Synthetic fallback — gated. On-demand requests NEVER get synthetic,
  // even in dev: the user explicitly clicked a star outside the catalog
  // and the UI should make MAST coverage gaps visible, not paper them
  // over with fake data.
  if (process.env.NODE_ENV === 'development' && !onDemand) {
    console.error(`${tag} dev mode → returning SYNTHETIC for ${id}`)
    const synthetic = generateSyntheticLightcurve(id)
    return NextResponse.json({
      ...synthetic,
      source: 'synthetic' as const,
      provenance: SYNTHETIC_PROVENANCE,
      mission: null,
      gapDays: GAP_DAYS_KEPLER,
      resolvedVia,
    })
  }

  console.error(
    `${tag} returning UNAVAILABLE for ${id}${onDemand ? ' (onDemand)' : ''} — ${failure.reason}: ${failure.detail} (resolvedVia ${resolvedVia})`,
  )
  return NextResponse.json({
    times: [],
    flux: [],
    source: 'unavailable' as const,
    provenance: UNAVAILABLE_PROVENANCE,
    mission: null,
    gapDays: GAP_DAYS_KEPLER,
    // Why there's no data. The UI branches its copy on this instead of
    // guessing from the star's id shape (issue #18). `error` mirrors the
    // convention the Gaia/identity routes already use for the
    // human-readable amplification.
    reason: failure.reason,
    error: failure.detail,
    resolvedVia,
    // Which missions were actually queried — the NOT OBSERVED copy names
    // these and no others (issue #35). Empty when MAST was never asked.
    checkedMissions: [...checked],
  })
}
