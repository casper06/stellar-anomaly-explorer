import type { StarSource } from './store'
import type { VizierHostId } from './externalEndpoints'
import { quadrantFor } from './quadrants'

/**
 * @description A single entry in the star catalog. RA/Dec are in degrees, magnitude follows
 * the standard astronomical scale (lower = brighter), and colorIndex is the
 * B-V index used to map a star to its visual color in the renderer.
 *
 * `source` tags which mission catalog the entry came from (Kepler / TESS /
 * Hipparcos), if any. Undefined for synthetic fillers and entries that
 * predate the merge passes (e.g. raw Hipparcos rows before mission-merge
 * tags them). Drives the per-mission color in the renderer.
 */
export interface CatalogStar {
  id: string
  name: string
  ra: number
  dec: number
  magnitude: number
  colorIndex: number
  hasAnomaly: boolean
  anomalyScore: number
  source?: StarSource
  /**
   * @description Kepler-field quadrant id (e.g. "C4") for stars
   * inside RA 290–305 / Dec 36–52. Assigned by the KOI and TOI
   * merges. Undefined for non-anomaly entries and any star outside
   * the grid. Drives the per-quadrant HUD overlay.
   */
  quadrant?: string
}

/**
 * @description Hand-curated list of real stars known for anomalous light curves. These act
 * as guaranteed seeds in the catalog so the explorer always has something
 * interesting to find — including when the background catalog is
 * unavailable, in which case (outside development) they are the whole sky.
 */
export const KNOWN_ANOMALIES: CatalogStar[] = [
  {
    id: 'KIC8462852',
    name: "Tabby's Star",
    ra: 301.5642,
    dec: 44.4567,
    magnitude: 11.7,
    colorIndex: 0.64,
    hasAnomaly: true,
    anomalyScore: 0.94,
  },
  {
    id: 'KIC6543674',
    name: 'KIC 6543674',
    ra: 291.12,
    dec: 41.88,
    magnitude: 12.3,
    colorIndex: 0.71,
    hasAnomaly: true,
    anomalyScore: 0.67,
  },
  {
    id: 'KIC4150804',
    name: 'KIC 4150804',
    ra: 288.55,
    dec: 39.42,
    magnitude: 13.1,
    colorIndex: 0.58,
    hasAnomaly: true,
    anomalyScore: 0.72,
  },
  {
    id: 'KIC11610797',
    name: 'KIC 11610797',
    ra: 298.77,
    dec: 49.21,
    magnitude: 12.8,
    colorIndex: 0.81,
    hasAnomaly: true,
    anomalyScore: 0.61,
  },
  {
    id: 'EPIC201637175',
    name: 'EPIC 201637175',
    ra: 169.4827,
    dec: 2.6190,
    magnitude: 12.1,
    colorIndex: 0.55,
    hasAnomaly: true,
    anomalyScore: 0.58,
  },
  {
    id: 'KIC11852982',
    name: 'KIC 11852982',
    ra: 294.87,
    dec: 47.48,
    magnitude: 12.4,
    colorIndex: 0.71,
    hasAnomaly: true,
    anomalyScore: 0.63,
  },
  {
    id: 'KIC3542116',
    name: 'KIC 3542116',
    ra: 284.22,
    dec: 38.71,
    magnitude: 13.1,
    colorIndex: 0.58,
    hasAnomaly: true,
    anomalyScore: 0.61,
  },
  {
    id: 'KIC8548587',
    name: 'KIC 8548587',
    ra: 296.34,
    dec: 44.82,
    magnitude: 11.9,
    colorIndex: 0.82,
    hasAnomaly: true,
    anomalyScore: 0.59,
  },
  {
    id: 'KIC5955033',
    name: 'KIC 5955033',
    ra: 290.11,
    dec: 41.23,
    magnitude: 12.7,
    colorIndex: 0.65,
    hasAnomaly: true,
    anomalyScore: 0.57,
  },
  {
    id: 'KIC12557548',
    name: 'KIC 12557548',
    ra: 295.54,
    dec: 51.09,
    magnitude: 15.7,
    colorIndex: 0.95,
    hasAnomaly: true,
    anomalyScore: 0.71,
  },
  {
    id: 'KIC10195478',
    name: 'KIC 10195478',
    ra: 291.78,
    dec: 47.35,
    magnitude: 13.2,
    colorIndex: 0.73,
    hasAnomaly: true,
    anomalyScore: 0.58,
  },
]

/**
 * @description What the rendered sky actually is, so the UI can say so
 * (issue #39 — the sky must never be silently not-the-real-catalog):
 * - `'real'`: the Hipparcos catalog from `/api/stars` (any VizieR front).
 * - `'seeds-only'`: the catalog was unavailable outside development; the
 *   sky holds ONLY the curated KNOWN_ANOMALIES seeds.
 * - `'synthetic'`: the catalog was unavailable in development; the sky is
 *   the seeds plus random synthetic fillers (dev-only stand-in).
 */
export type CatalogStatus = 'real' | 'seeds-only' | 'synthetic'

/**
 * @description Result of `fetchHipparcosCatalog`: the stars to render plus
 * the provenance the loader and HUD need to label a degraded sky.
 */
export interface HipparcosCatalogResult {
  stars: CatalogStar[]
  status: CatalogStatus
  /** VizieR front that served a real catalog (`'cds'` primary; `'cfa'`/`'idia'` mirrors). */
  servedBy?: VizierHostId
  /** True when the server fell back to an EXPIRED disk cache (still the real catalog). */
  stale?: boolean
  /** Why the catalog was not real (server error text or client fetch failure). */
  error?: string
}

/**
 * @description Returns the catalog used by the renderer. Calls our own
 * `/api/stars` proxy so we hit VizieR server-side and avoid browser CORS.
 *
 * When the proxy returns the fallback shape (or fails entirely), the result
 * depends on the environment, mirroring `fetchLightcurve`'s rule that
 * synthetic data is never shown outside development (issue #39):
 * - `NODE_ENV === 'development'` → seeds + synthetic fillers, status
 *   `'synthetic'` (the HUD labels it "SYNTHETIC SKY (dev only)");
 * - anywhere else (production, test, unset) → the curated seeds ONLY,
 *   status `'seeds-only'` (the HUD says the catalog is unavailable).
 * `NODE_ENV` is read at call time.
 * @returns The stars to render plus their provenance.
 */
export async function fetchHipparcosCatalog(): Promise<HipparcosCatalogResult> {
  try {
    const res = await fetch('/api/stars')
    if (!res.ok) throw new Error(`stars proxy returned ${res.status}`)
    const data = (await res.json()) as {
      stars: CatalogStar[]
      source: 'real' | 'fallback'
      servedBy?: VizierHostId
      stale?: boolean
      error?: string
    }
    // Real responses already include KNOWN_ANOMALIES + ~118k Hipparcos stars.
    if (data.source === 'real') {
      return {
        stars: data.stars,
        status: 'real',
        servedBy: data.servedBy,
        ...(data.stale ? { stale: true } : {}),
      }
    }
    return catalogFallback(data.error ?? 'star catalog unavailable')
  } catch (e) {
    return catalogFallback(e instanceof Error ? e.message : String(e))
  }
}

/**
 * @description The non-real catalog, gated on `NODE_ENV` exactly like the
 * light-curve fallback: synthetic fillers ONLY in development; the curated
 * seeds alone everywhere else.
 * @param error Why the real catalog could not be used.
 * @returns The fallback stars and their status.
 */
function catalogFallback(error: string): HipparcosCatalogResult {
  if (process.env.NODE_ENV === 'development') {
    return { stars: generateSyntheticCatalog(), status: 'synthetic', error }
  }
  return { stars: [...KNOWN_ANOMALIES], status: 'seeds-only', error }
}

/**
 * @description Builds an ~8000-star synthetic catalog with uniformly random sky positions
 * and plausible magnitudes/colors. KNOWN_ANOMALIES is prepended so they
 * always appear regardless of seeding. Development-only: reachable solely
 * through `catalogFallback` when `NODE_ENV === 'development'`.
 * @returns Combined catalog (known anomalies first, then synthetic fillers).
 */
function generateSyntheticCatalog(): CatalogStar[] {
  const stars: CatalogStar[] = [...KNOWN_ANOMALIES]
  for (let i = 0; i < 8000; i++) {
    stars.push({
      id: `SYN${i}`,
      name: `Star ${i}`,
      ra: Math.random() * 360,
      dec: (Math.random() - 0.5) * 180,
      magnitude: 2 + Math.random() * 10,
      colorIndex: -0.3 + Math.random() * 2.0,
      hasAnomaly: false,
      anomalyScore: 0,
    })
  }
  return stars
}

/**
 * @description Wire-shape of one KOI row returned by `/api/koi`. Mirrors
 * the route's `KoiRow` interface (kept in sync by hand because crossing
 * the route boundary with a shared type adds bundler complexity for one
 * field set).
 */
interface KoiClientRow {
  id: string
  name: string
  ra: number
  dec: number
  disposition: 'CONFIRMED' | 'CANDIDATE'
  period: number
  depth: number
  duration: number
  score: number
}

interface KoiClientResponse {
  source: 'real' | 'cached' | 'unavailable'
  rows: KoiClientRow[]
  fetchedAt: number
  error?: string
}

/**
 * @description Result of `fetchKOICatalog`. `stars` is the merged catalog
 * the renderer should display. `koiCount` is the number of unique KOI
 * stars (deduped by kepid) — drives the HUD anomaly counter so it shows
 * the global scientific count, not the per-selected-star dip count.
 * `error` is non-null when the KOI fetch failed; the catalog may still
 * be usable (Hipparcos + KNOWN_ANOMALIES only) but the UI should
 * surface the degraded state.
 */
export interface MergedCatalog {
  stars: CatalogStar[]
  koiCount: number
  error?: string
}

/**
 * @description Distance threshold for declaring two stars "the same" when
 * merging KOI rows with Hipparcos entries. 0.01° ≈ 36 arcsec — generous
 * for a position match. In practice Hipparcos tops out at mag ~9 and
 * KOIs are mag 11–17, so the catalogs barely overlap; this merge is
 * mostly defensive correctness rather than a frequent join.
 */
const KOI_HIPPARCOS_MATCH_DEG = 0.01

/**
 * @description Computes the anomalyScore for a KOI row using the formula
 * specified in the catalog rollout: half of koi_score + depth bonus
 * (capped at 0.3 for very deep transits, ~20,000 ppm = 2% dip) +
 * confirmation bonus. CONFIRMED planets always score at least 0.2, so
 * the HUD shows them as at least NOTABLE.
 * @param koi One KOI row.
 * @returns anomalyScore in [0, 1], clamped.
 */
function scoreFromKoi(koi: KoiClientRow): number {
  const raw =
    koi.score * 0.5 +
    Math.min(koi.depth / 20000, 0.3) +
    (koi.disposition === 'CONFIRMED' ? 0.2 : 0)
  return Math.max(0, Math.min(1, raw))
}

/**
 * @description Result of `fetchKOICatalog` (raw KOI rows only, no merge).
 * The page-level orchestrator handles merging with Hipparcos so that the
 * two fetches can show independent loading states in the UI.
 */
export interface KoiFetchResult {
  rows: KoiClientRow[]
  source: 'real' | 'cached' | 'unavailable'
  error?: string
}

/**
 * @description Fetches the KOI catalog from `/api/koi` and dedupes by
 * kepid (a single Kepler star can host multiple KOIs — Kepler-90 has 8).
 * Returns the deduped rows so the page can merge them with the
 * Hipparcos catalog at its leisure. Doesn't fall back to the Hipparcos
 * catalog itself — that decoupling is what lets the page show two
 * independent loading messages.
 * @returns Deduped KOI rows + source/error metadata.
 */
export async function fetchKOICatalog(): Promise<KoiFetchResult> {
  let koiData: KoiClientResponse
  try {
    const res = await fetch('/api/koi')
    if (!res.ok) throw new Error(`koi route returned ${res.status}`)
    koiData = (await res.json()) as KoiClientResponse
  } catch (e) {
    return { rows: [], source: 'unavailable', error: (e as Error).message ?? 'KOI fetch failed' }
  }

  if (koiData.source === 'unavailable' || koiData.rows.length === 0) {
    return { rows: [], source: 'unavailable', error: koiData.error ?? 'KOI catalog unavailable' }
  }

  // Dedupe KOI rows by kepid (= the `id` field), keeping the highest score.
  const koiByKepid = new Map<string, KoiClientRow>()
  for (const row of koiData.rows) {
    const existing = koiByKepid.get(row.id)
    if (!existing || row.score > existing.score) {
      koiByKepid.set(row.id, row)
    }
  }
  return { rows: [...koiByKepid.values()], source: koiData.source }
}

/**
 * @description Asserts that incoming catalog rows are unique by host-star
 * id, logging loudly (never throwing) when they are not.
 *
 * WHY THIS EXISTS — the dedup that actually enforces this invariant lives
 * UPSTREAM in `fetchKOICatalog` / `fetchTOICatalog`, which collapse the
 * many-KOIs-per-star TAP response down to one row per host star. The
 * merge functions below just consume the result and never checked it.
 * That matters because the HUD's `koiCount` / `toiCount` is `rows.length`
 * — a number that only means "unique host stars" because of a guarantee
 * nothing downstream verified. A regression upstream would therefore
 * surface as a silently inflated counter, not as an error.
 *
 * Logs rather than throws deliberately: a duplicate corrupts a COUNTER,
 * and throwing here would take down the entire sky render over it. The
 * merge itself stays correct regardless — the id-match branch folds the
 * duplicate into the existing entry.
 * @param rows Rows about to be merged.
 * @param label Catalog name used in the log line ("KOI" / "TOI").
 * @returns True when the invariant holds.
 */
function assertUniqueByHostStar(rows: { id: string }[], label: string): boolean {
  const seen = new Set<string>()
  const dupes = new Set<string>()
  for (const r of rows) {
    if (seen.has(r.id)) dupes.add(r.id)
    else seen.add(r.id)
  }
  if (dupes.size === 0) return true
  const sample = [...dupes].slice(0, 5).join(', ')
  console.error(
    `[starCatalog] INVARIANT VIOLATED: ${label} rows are not unique by host-star id — ` +
      `${rows.length} rows carry only ${seen.size} distinct ids (${dupes.size} duplicated: ${sample}` +
      `${dupes.size > 5 ? ', …' : ''}). ` +
      `Dedup is owned by fetch${label}Catalog, so the regression is THERE, not in the merge. ` +
      `The ${label.toLowerCase()}Count HUD counter is now overstated.`,
  )
  return false
}

/**
 * @description Merges a deduped KOI catalog into a Hipparcos catalog by
 * position. For each KOI row, looks for a Hipparcos entry within
 * `KOI_HIPPARCOS_MATCH_DEG` (also checks by id first so seeded
 * `KNOWN_ANOMALIES` are recognized). If found, marks the existing entry
 * `hasAnomaly: true` and bumps `anomalyScore` if the KOI score is
 * higher. Otherwise adds the KOI star as a new entry with default
 * magnitude/color (the KOI table doesn't carry photometry).
 *
 * Uses a sparse RA/Dec grid for O(N + M) lookups instead of the naive
 * O(N×M) inner product — ~6,000 KOIs × ~5,000 Hipparcos would be 30M
 * comparisons every page load otherwise.
 *
 * Mutates the input `hipparcos` array's entries in place (cheaper than
 * cloning ~5,000 objects) but returns a new array reference so React
 * state updates correctly detect the change.
 * @param hipparcos Hipparcos catalog from `fetchHipparcosCatalog`.
 * @param kois Deduped KOI rows from `fetchKOICatalog`.
 * @returns Merged catalog + counts useful for debugging.
 */
export function mergeKoiIntoHipparcos(
  hipparcos: CatalogStar[],
  kois: KoiClientRow[],
): MergedCatalog {
  assertUniqueByHostStar(kois, 'KOI')
  // Index Hipparcos stars into a sparse RA/Dec grid for cheap proximity
  // lookups. Bucket size = match threshold so each KOI checks at most 9
  // buckets (its own + 8 neighbors).
  const bucketKey = (ra: number, dec: number) =>
    `${Math.floor(ra / KOI_HIPPARCOS_MATCH_DEG)}|${Math.floor(dec / KOI_HIPPARCOS_MATCH_DEG)}`
  const hipparcosGrid = new Map<string, CatalogStar[]>()
  for (const s of hipparcos) {
    const key = bucketKey(s.ra, s.dec)
    const bucket = hipparcosGrid.get(key)
    if (bucket) bucket.push(s)
    else hipparcosGrid.set(key, [s])
  }
  const byId = new Map<string, CatalogStar>(hipparcos.map(s => [s.id, s]))

  const merged: CatalogStar[] = [...hipparcos]
  let addedAsNew = 0
  let matchedExisting = 0

  for (const koi of kois) {
    // Id match first — handles KNOWN_ANOMALIES seeds and any other case
    // where the same KIC already appears in the Hipparcos response.
    const existingById = byId.get(koi.id)
    if (existingById) {
      existingById.hasAnomaly = true
      existingById.source = 'Kepler'
      existingById.quadrant = quadrantFor(existingById.ra, existingById.dec) ?? undefined
      const koiScore = scoreFromKoi(koi)
      if (koiScore > existingById.anomalyScore) existingById.anomalyScore = koiScore
      matchedExisting++
      continue
    }

    // Position match: check the 9 buckets around the KOI's bucket since
    // a star near a bucket edge could fall in any neighbor.
    let match: CatalogStar | null = null
    const baseRaBucket = Math.floor(koi.ra / KOI_HIPPARCOS_MATCH_DEG)
    const baseDecBucket = Math.floor(koi.dec / KOI_HIPPARCOS_MATCH_DEG)
    let bestDist = KOI_HIPPARCOS_MATCH_DEG
    for (let dRa = -1; dRa <= 1; dRa++) {
      for (let dDec = -1; dDec <= 1; dDec++) {
        const bucket = hipparcosGrid.get(`${baseRaBucket + dRa}|${baseDecBucket + dDec}`)
        if (!bucket) continue
        for (const cand of bucket) {
          const d = Math.hypot(cand.ra - koi.ra, cand.dec - koi.dec)
          if (d < bestDist) { bestDist = d; match = cand }
        }
      }
    }

    if (match) {
      match.hasAnomaly = true
      match.source = 'Kepler'
      match.quadrant = quadrantFor(match.ra, match.dec) ?? undefined
      const koiScore = scoreFromKoi(koi)
      if (koiScore > match.anomalyScore) match.anomalyScore = koiScore
      matchedExisting++
    } else {
      // No Hipparcos counterpart — add the KOI as a new sky entry. KOIs
      // are Kepler PDC targets, mag ~11–17 with unknown color (TAP
      // doesn't give us photometry). Default mag 13.5 (midpoint) and
      // colorIndex 0.65 (solar-yellow) so they render as visible
      // yellowish points rather than disappearing.
      const newEntry: CatalogStar = {
        id: koi.id,
        name: koi.name,
        ra: koi.ra,
        dec: koi.dec,
        magnitude: 13.5,
        colorIndex: 0.65,
        hasAnomaly: true,
        anomalyScore: scoreFromKoi(koi),
        source: 'Kepler',
        quadrant: quadrantFor(koi.ra, koi.dec) ?? undefined,
      }
      merged.push(newEntry)
      byId.set(koi.id, newEntry)
      addedAsNew++
    }
  }

  console.log(
    `[koi-merge] ${kois.length} unique KOIs · ${matchedExisting} matched existing entries · ${addedAsNew} added as new sky points`,
  )

  return { stars: merged, koiCount: kois.length }
}

// ─── TOI catalog (TESS Object of Interest) ─────────────────────────────────

/**
 * @description Wire-shape of one TOI row from /api/toi. Mirrors the
 * route's `ToiRow`. We don't share the type across the route/client
 * boundary to avoid bundler weirdness around importing server-only code.
 */
interface ToiClientRow {
  id: string
  name: string
  ra: number
  dec: number
  disposition: 'CP' | 'KP' | 'PC'
  period: number
  depth: number
  duration: number
  magnitude: number
}

interface ToiClientResponse {
  source: 'real' | 'cached' | 'unavailable'
  rows: ToiClientRow[]
  fetchedAt: number
  error?: string
}

/**
 * @description Result of `fetchTOICatalog` (raw, deduped rows). Same
 * shape as KOI's `KoiFetchResult` so the page-level orchestrator can
 * treat the two missions symmetrically.
 */
export interface ToiFetchResult {
  rows: ToiClientRow[]
  source: 'real' | 'cached' | 'unavailable'
  error?: string
}

/**
 * @description Result of `mergeToiIntoCatalog`. Returns the merged
 * catalog plus the unique TOI star count for the HUD counter.
 */
export interface ToiMergeResult {
  stars: CatalogStar[]
  toiCount: number
}

/** @description Hipparcos↔TOI position match threshold; same as KOI's. */
const TOI_HIPPARCOS_MATCH_DEG = 0.01

/**
 * @description Scoring formula for TOI rows. Mirrors KOI's depth-based
 * approach: depth term capped at 0.3 (saturates at 20,000 ppm = 2%
 * dip) + a 0.2 confirmation bonus for CP/KP (TESS-confirmed and
 * externally-confirmed planets). PC (candidate) gets no bonus.
 *
 * The literal spec asked for the dip-detector formula (`depth*3 +
 * sigma/8 + asymmetry*0.1`) but TOI doesn't carry sigma or asymmetry
 * and `pl_trandep` is in ppm — applying that formula naively would
 * make a 1% dip score 0.03 (NORMAL band). Using KOI's shape keeps the
 * score scale comparable across both missions.
 * @param toi One TOI row.
 * @returns anomalyScore in [0, 1], clamped.
 */
function scoreFromToi(toi: ToiClientRow): number {
  const depthBonus = Math.min(toi.depth / 20000, 0.3)
  const confirmedBonus = toi.disposition === 'CP' || toi.disposition === 'KP' ? 0.2 : 0
  return Math.max(0, Math.min(1, depthBonus + confirmedBonus))
}

/**
 * @description Fetches the TOI catalog from `/api/toi` and dedupes by
 * TIC id (a single TIC can host multiple TOIs — TIC 290131778 hosts
 * the TRAPPIST-1 system, for example). Returns the deduped rows so
 * the page can merge them at its leisure. Mirrors `fetchKOICatalog`
 * exactly so the page can treat both missions symmetrically.
 * @returns Deduped TOI rows + source/error metadata.
 */
export async function fetchTOICatalog(): Promise<ToiFetchResult> {
  let toiData: ToiClientResponse
  try {
    const res = await fetch('/api/toi')
    if (!res.ok) throw new Error(`toi route returned ${res.status}`)
    toiData = (await res.json()) as ToiClientResponse
  } catch (e) {
    return { rows: [], source: 'unavailable', error: (e as Error).message ?? 'TOI fetch failed' }
  }

  if (toiData.source === 'unavailable' || toiData.rows.length === 0) {
    return { rows: [], source: 'unavailable', error: toiData.error ?? 'TOI catalog unavailable' }
  }

  // Dedupe by TIC id (= the `id` field), keeping the highest-scoring
  // entry per star. The score function reflects depth + confirmation,
  // so the "best" surviving TOI per star is the most-confirmed-and-
  // deepest of that star's candidates.
  const toiByTid = new Map<string, ToiClientRow>()
  for (const row of toiData.rows) {
    const existing = toiByTid.get(row.id)
    if (!existing || scoreFromToi(row) > scoreFromToi(existing)) {
      toiByTid.set(row.id, row)
    }
  }
  return { rows: [...toiByTid.values()], source: toiData.source }
}

/**
 * @description Merges a deduped TOI catalog into the working star
 * catalog (which may already contain Hipparcos entries and previously-
 * merged KOIs). Same algorithm as `mergeKoiIntoHipparcos`:
 *
 *   1. Id match — if the TIC id is already present, mark hasAnomaly,
 *      bump the score, tag source as 'TESS' (overwriting Kepler tag
 *      is fine; same star, different mission catalog).
 *   2. Position match within `TOI_HIPPARCOS_MATCH_DEG` via a sparse
 *      RA/Dec bucket grid (O(N+M) lookup).
 *   3. Otherwise add as a new sky entry with default colorIndex 0.65
 *      and magnitude from `st_tmag` (TESS magnitude — bright TESS
 *      targets are mag 6–13, much brighter than Kepler PDC).
 *
 * Important: id collisions between KIC and TIC are vanishingly rare
 * (different mission, different ID space, prefixed). Position
 * collisions between KOI and TOI ARE possible (many Kepler stars
 * were re-observed by TESS) — when both catalogs claim the same
 * star, the LAST merge wins the source tag. TESS runs after KOI in
 * `page.tsx`, so dual-mission stars end up tagged 'TESS'. This is
 * acceptable for visual distinction since the mission overlap is
 * small relative to the per-mission catalog size.
 * @param catalog Working catalog (Hipparcos + KOI merged).
 * @param tois Deduped TOI rows.
 * @returns Merged catalog + TOI count.
 */
export function mergeToiIntoCatalog(
  catalog: CatalogStar[],
  tois: ToiClientRow[],
): ToiMergeResult {
  assertUniqueByHostStar(tois, 'TOI')
  const bucketKey = (ra: number, dec: number) =>
    `${Math.floor(ra / TOI_HIPPARCOS_MATCH_DEG)}|${Math.floor(dec / TOI_HIPPARCOS_MATCH_DEG)}`
  const grid = new Map<string, CatalogStar[]>()
  for (const s of catalog) {
    const key = bucketKey(s.ra, s.dec)
    const bucket = grid.get(key)
    if (bucket) bucket.push(s)
    else grid.set(key, [s])
  }
  const byId = new Map<string, CatalogStar>(catalog.map(s => [s.id, s]))

  const merged: CatalogStar[] = [...catalog]
  let addedAsNew = 0
  let matchedExisting = 0

  for (const toi of tois) {
    const existingById = byId.get(toi.id)
    if (existingById) {
      existingById.hasAnomaly = true
      existingById.source = 'TESS'
      existingById.quadrant = quadrantFor(existingById.ra, existingById.dec) ?? undefined
      const toiScore = scoreFromToi(toi)
      if (toiScore > existingById.anomalyScore) existingById.anomalyScore = toiScore
      matchedExisting++
      continue
    }

    let match: CatalogStar | null = null
    const baseRa = Math.floor(toi.ra / TOI_HIPPARCOS_MATCH_DEG)
    const baseDec = Math.floor(toi.dec / TOI_HIPPARCOS_MATCH_DEG)
    let bestDist = TOI_HIPPARCOS_MATCH_DEG
    for (let dRa = -1; dRa <= 1; dRa++) {
      for (let dDec = -1; dDec <= 1; dDec++) {
        const bucket = grid.get(`${baseRa + dRa}|${baseDec + dDec}`)
        if (!bucket) continue
        for (const cand of bucket) {
          const d = Math.hypot(cand.ra - toi.ra, cand.dec - toi.dec)
          if (d < bestDist) { bestDist = d; match = cand }
        }
      }
    }

    if (match) {
      match.hasAnomaly = true
      match.source = 'TESS'
      match.quadrant = quadrantFor(match.ra, match.dec) ?? undefined
      const toiScore = scoreFromToi(toi)
      if (toiScore > match.anomalyScore) match.anomalyScore = toiScore
      matchedExisting++
    } else {
      // New sky entry. TESS magnitude (`st_tmag`) is reported when
      // available; fall back to 11 (median TESS target brightness)
      // when missing. ColorIndex unknown → 0.65 (solar-yellow).
      const newEntry: CatalogStar = {
        id: toi.id,
        name: toi.name,
        ra: toi.ra,
        dec: toi.dec,
        magnitude: toi.magnitude > 0 ? toi.magnitude : 11,
        colorIndex: 0.65,
        hasAnomaly: true,
        anomalyScore: scoreFromToi(toi),
        source: 'TESS',
        quadrant: quadrantFor(toi.ra, toi.dec) ?? undefined,
      }
      merged.push(newEntry)
      byId.set(toi.id, newEntry)
      addedAsNew++
    }
  }

  console.log(
    `[toi-merge] ${tois.length} unique TOIs · ${matchedExisting} matched existing entries · ${addedAsNew} added as new sky points`,
  )

  return { stars: merged, toiCount: tois.length }
}

/**
 * @description Shape of one row from `/api/k2` (issue #35 phase 3).
 * Mirrors `ToiClientRow` but keeps K2's two depth sources distinct
 * because they arrive in different units — see `scoreFromK2`.
 */
export interface K2ClientRow {
  id: string
  name: string
  ra: number
  dec: number
  disposition: 'CONFIRMED' | 'CANDIDATE'
  period: number
  /** Transit depth in PERCENT, as `k2pandc.pl_trandep` reports it. */
  depthPercent: number
  /** Planet-to-star radius ratio (`pl_ratror`); 0 when absent. */
  radiusRatio: number
  duration: number
  magnitude: number
}

interface K2ClientResponse {
  source: 'real' | 'cached' | 'unavailable'
  rows: K2ClientRow[]
  fetchedAt: number
  error?: string
}

/**
 * @description Result of `fetchK2Catalog` (raw, deduped rows). Same
 * shape as `KoiFetchResult` / `ToiFetchResult`.
 */
export interface K2FetchResult {
  rows: K2ClientRow[]
  source: 'real' | 'cached' | 'unavailable'
  error?: string
}

/**
 * @description Result of `mergeK2IntoCatalog`. Returns the merged
 * catalog plus the unique K2 host count for the HUD counter.
 */
export interface K2MergeResult {
  stars: CatalogStar[]
  k2Count: number
}

/** @description Hipparcos↔K2 position match threshold; same as KOI's. */
const K2_HIPPARCOS_MATCH_DEG = 0.01

/**
 * @description Converts `k2pandc.pl_trandep` (PERCENT) to ppm.
 *
 * This constant exists because the unit differs from the `toi` table's
 * `pl_trandep`, which is already ppm — reusing TOI's formula without
 * converting would under-read every K2 depth by 10,000x and collapse the
 * depth term to ~0 for the whole catalog.
 *
 * Measured live 2026-12-10 over the 689 rows carrying BOTH `pl_trandep`
 * and `pl_ratror`: the ratio `pl_trandep / pl_ratror**2` clusters at ~100
 * for 604 of them (percent), with no row near 1 (fraction) or 1e6 (ppm),
 * and no `pl_trandep` above 100 anywhere in the table. 1% = 10,000 ppm.
 */
const K2_TRANDEP_PERCENT_TO_PPM = 10_000

/**
 * @description Resolves a K2 row's transit depth in ppm, and reports
 * WHICH source supplied it so callers can report the distribution.
 *
 * Priority (decided for phase 3):
 *   1. `pl_trandep` when strictly positive — converted from percent.
 *   2. `pl_ratror**2` when strictly positive — a radius ratio squared is
 *      the first-order transit depth (a fraction), so x1e6 gives ppm.
 *   3. Neither → no depth term at all (NOT a zero-depth measurement).
 *
 * A `pl_trandep` of exactly 0.0 counts as MISSING, not as a measured
 * zero-depth transit: 731 of 1,556 rows carry exact zeros, which is an
 * unfilled fill value. This is the same trap as the K2 zero-flux issue
 * in the light-curve pipeline (#35 D3) — a stored 0.0 is not data.
 * @param row One K2 row.
 * @returns Depth in ppm plus its provenance (`null` ppm when unknown).
 */
export function k2DepthPpm(
  row: Pick<K2ClientRow, 'depthPercent' | 'radiusRatio'>,
): { ppm: number | null; source: 'trandep' | 'ratror' | 'none' } {
  if (Number.isFinite(row.depthPercent) && row.depthPercent > 0) {
    return { ppm: row.depthPercent * K2_TRANDEP_PERCENT_TO_PPM, source: 'trandep' }
  }
  if (Number.isFinite(row.radiusRatio) && row.radiusRatio > 0) {
    return { ppm: row.radiusRatio ** 2 * 1e6, source: 'ratror' }
  }
  return { ppm: null, source: 'none' }
}

/**
 * @description Scoring formula for K2 rows. Structurally identical to
 * `scoreFromToi` so scores stay comparable across all three missions:
 *
 *     score = min(depth_ppm / 20000, 0.3) + (CONFIRMED ? 0.2 : 0)
 *
 * clamped to [0, 1]. The depth term saturates at 20,000 ppm (= 2%), and
 * CONFIRMED earns the same 0.2 confirmation bonus CP/KP earn in TOI, so
 * every CONFIRMED K2 planet reaches at least the NOTABLE band. CANDIDATE
 * gets no bonus, matching TOI's PC.
 *
 * The only K2-specific part is where the depth comes from: `pl_trandep`
 * (percent, converted) if present, else `pl_ratror**2`, else no depth
 * term at all — see `k2DepthPpm`. Dropping the term rather than
 * substituting 0 keeps "depth unknown" and "depth measured as tiny"
 * distinguishable, which matters because 731 rows store a fill-value 0.0.
 * @param k2 One K2 row.
 * @returns anomalyScore in [0, 1], clamped.
 */
export function scoreFromK2(k2: K2ClientRow): number {
  const { ppm } = k2DepthPpm(k2)
  const depthBonus = ppm === null ? 0 : Math.min(ppm / 20000, 0.3)
  const confirmedBonus = k2.disposition === 'CONFIRMED' ? 0.2 : 0
  return Math.max(0, Math.min(1, depthBonus + confirmedBonus))
}

/**
 * @description Fetches the K2 catalog from `/api/k2` and dedupes by EPIC
 * host id, keeping the highest-scoring candidate per host (168 of the
 * ~1,308 hosts carry more than one candidate; EPIC 246199087 hosts 7).
 * Mirrors `fetchTOICatalog` exactly so the page can treat all three
 * missions symmetrically.
 * @returns Deduped K2 rows + source/error metadata.
 */
export async function fetchK2Catalog(): Promise<K2FetchResult> {
  let k2Data: K2ClientResponse
  try {
    const res = await fetch('/api/k2')
    if (!res.ok) throw new Error(`k2 route returned ${res.status}`)
    k2Data = (await res.json()) as K2ClientResponse
  } catch (e) {
    return { rows: [], source: 'unavailable', error: (e as Error).message ?? 'K2 fetch failed' }
  }

  if (k2Data.source === 'unavailable' || k2Data.rows.length === 0) {
    return { rows: [], source: 'unavailable', error: k2Data.error ?? 'K2 catalog unavailable' }
  }

  const k2ByHost = new Map<string, K2ClientRow>()
  for (const row of k2Data.rows) {
    const existing = k2ByHost.get(row.id)
    if (!existing || scoreFromK2(row) > scoreFromK2(existing)) {
      k2ByHost.set(row.id, row)
    }
  }
  return { rows: [...k2ByHost.values()], source: k2Data.source }
}

/**
 * @description Merges a deduped K2 catalog into the working star catalog
 * (which may already contain Hipparcos entries plus merged KOIs and
 * TOIs). Same three-branch algorithm as `mergeKoiIntoHipparcos` /
 * `mergeToiIntoCatalog`: id match, then position match within
 * `K2_HIPPARCOS_MATCH_DEG` via a sparse bucket grid, else a new entry.
 *
 * The seed rule is load-bearing here: the curated `KNOWN_ANOMALIES`
 * entry `EPIC201637175` (K2-22) is matched BY ID, so it is never
 * duplicated as a second sky point, and the id branch only ever raises
 * `anomalyScore` and never rewrites `name`. K2-22's curated 0.58
 * therefore survives (its computed score is 0.267: a CONFIRMED planet
 * whose `pl_trandep` is null, giving 1,340 ppm via `pl_ratror` = 0.0366).
 *
 * Runs AFTER the KOI and TOI merges in `page.tsx`, so a star in several
 * mission catalogs ends up tagged 'K2'. K2 pointed at the ecliptic and
 * Kepler at Cygnus, so KOI/K2 overlap is essentially nil; TOI/K2 overlap
 * is possible but small, and the last writer winning is the same
 * accepted trade-off `mergeToiIntoCatalog` documents.
 * @param catalog Working catalog (Hipparcos + KOI + TOI merged).
 * @param k2s Deduped K2 rows.
 * @returns Merged catalog + unique K2 host count.
 */
export function mergeK2IntoCatalog(
  catalog: CatalogStar[],
  k2s: K2ClientRow[],
): K2MergeResult {
  assertUniqueByHostStar(k2s, 'K2')
  const bucketKey = (ra: number, dec: number) =>
    `${Math.floor(ra / K2_HIPPARCOS_MATCH_DEG)}|${Math.floor(dec / K2_HIPPARCOS_MATCH_DEG)}`
  const grid = new Map<string, CatalogStar[]>()
  for (const s of catalog) {
    const key = bucketKey(s.ra, s.dec)
    const bucket = grid.get(key)
    if (bucket) bucket.push(s)
    else grid.set(key, [s])
  }
  const byId = new Map<string, CatalogStar>(catalog.map(s => [s.id, s]))

  const merged: CatalogStar[] = [...catalog]
  let addedAsNew = 0
  let matchedExisting = 0

  for (const k2 of k2s) {
    const existingById = byId.get(k2.id)
    if (existingById) {
      existingById.hasAnomaly = true
      existingById.source = 'K2'
      existingById.quadrant = quadrantFor(existingById.ra, existingById.dec) ?? undefined
      const k2Score = scoreFromK2(k2)
      if (k2Score > existingById.anomalyScore) existingById.anomalyScore = k2Score
      matchedExisting++
      continue
    }

    let match: CatalogStar | null = null
    const baseRa = Math.floor(k2.ra / K2_HIPPARCOS_MATCH_DEG)
    const baseDec = Math.floor(k2.dec / K2_HIPPARCOS_MATCH_DEG)
    let bestDist = K2_HIPPARCOS_MATCH_DEG
    for (let dRa = -1; dRa <= 1; dRa++) {
      for (let dDec = -1; dDec <= 1; dDec++) {
        const bucket = grid.get(`${baseRa + dRa}|${baseDec + dDec}`)
        if (!bucket) continue
        for (const cand of bucket) {
          const d = Math.hypot(cand.ra - k2.ra, cand.dec - k2.dec)
          if (d < bestDist) { bestDist = d; match = cand }
        }
      }
    }

    if (match) {
      match.hasAnomaly = true
      match.source = 'K2'
      match.quadrant = quadrantFor(match.ra, match.dec) ?? undefined
      const k2Score = scoreFromK2(k2)
      if (k2Score > match.anomalyScore) match.anomalyScore = k2Score
      matchedExisting++
    } else {
      // New sky entry. Kepler magnitude (`sy_kepmag`) is reported when
      // available; fall back to 12 (median K2 target brightness) when
      // missing. ColorIndex unknown → 0.65 (solar-yellow), as KOI/TOI.
      const newEntry: CatalogStar = {
        id: k2.id,
        name: k2.name,
        ra: k2.ra,
        dec: k2.dec,
        magnitude: k2.magnitude > 0 ? k2.magnitude : 12,
        colorIndex: 0.65,
        hasAnomaly: true,
        anomalyScore: scoreFromK2(k2),
        source: 'K2',
        quadrant: quadrantFor(k2.ra, k2.dec) ?? undefined,
      }
      merged.push(newEntry)
      byId.set(k2.id, newEntry)
      addedAsNew++
    }
  }

  console.log(
    `[k2-merge] ${k2s.length} unique K2 hosts · ${matchedExisting} matched existing entries · ${addedAsNew} added as new sky points`,
  )

  return { stars: merged, k2Count: k2s.length }
}
