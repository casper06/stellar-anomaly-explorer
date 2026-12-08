/**
 * @description Pure MAST target plumbing for /api/lightcurve: which mission
 * archive a star id maps to (and its ObsCore `target_name`), which listed
 * products are the mission PDC light curves we download, and what a
 * mission calls one observing segment (plus the mission-aware coverage
 * copy built on those facts). Moved out of the route (issue #35)
 * for the same reason as {@link ./flyToZoom} and {@link ./nearestAnomaly}:
 * a Next.js route module can't be imported by the plain-Node unit suite,
 * and this mapping is load-bearing — a wrong `target_name` or a too-loose
 * filter silently serves the wrong product. No `next/*` or Node-only
 * imports, so the client may import it too.
 */
import type { LightcurveMission } from './anomalyDetector'

/** @description A mission archive target: which collection, and the ObsCore `target_name` in it. */
export interface MastTarget {
  mission: LightcurveMission
  targetName: string
}

/**
 * @description Identifies which MAST archive collection (if any) a star id
 * should be fetched against. Returns `null` for ids that don't carry a
 * direct mission cross-reference — those go through identity / position
 * resolution instead. Prefix-based dispatch:
 *   - `KIC{N}` (KOI catalog, KNOWN_ANOMALIES seeds) → Kepler,
 *     `kplr` + 9-digit zero-padded id.
 *   - Bare integer (legacy / numeric kepid) → Kepler, same form.
 *   - `TIC{N}` (TOI catalog) → TESS, the bare TIC integer (no prefix, no
 *     padding — verified live; padded or prefixed forms return zero rows).
 *   - `EPIC{N}` → K2, `ktwo` + the EPIC digits (issue #35; verified live:
 *     `ktwo201637175` is K2-22's `target_name` in the `K2` collection).
 *     EPIC ids are always 9 digits, so no padding is involved.
 *   - Anything else (HIP*, SYN*, …) → null.
 * @param id Catalog id.
 * @returns The mission and its archive `target_name`, or null.
 */
export function identifyMastTarget(id: string): MastTarget | null {
  const kicMatch = id.match(/^KIC(\d+)$/)
  if (kicMatch) {
    return { mission: 'Kepler', targetName: `kplr${kicMatch[1].padStart(9, '0')}` }
  }
  const ticMatch = id.match(/^TIC(\d+)$/)
  if (ticMatch) {
    return { mission: 'TESS', targetName: String(parseInt(ticMatch[1], 10)) }
  }
  const epicMatch = id.match(/^EPIC(\d+)$/)
  if (epicMatch) {
    return { mission: 'K2', targetName: `ktwo${epicMatch[1]}` }
  }
  const numeric = Number(id)
  if (Number.isFinite(numeric) && numeric > 0 && /^\d+$/.test(id)) {
    return { mission: 'Kepler', targetName: `kplr${String(Math.floor(numeric)).padStart(9, '0')}` }
  }
  return null
}

/**
 * @description Filename of a K2 MISSION PDC long-cadence light curve:
 * `ktwo<9-digit EPIC>-c<campaign>_llc.fits`. The campaign field is two
 * digits for whole campaigns (`c01`, `c19`) and THREE for the split
 * campaigns 10 and 11 (`c102`, `c111`, `c112` — verified live 2026-12-08:
 * EPIC 228725972's only light curve is `ktwo228725972-c102_llc.fits`), so
 * `\d{2,3}`. Anchored at both ends: every HLSP light curve (k2sff,
 * k2varcat, everest, k2sc, POLAR — the last filed under obs_collection
 * `K2`) has an `hlsp_` filename, and short cadence is `_slc`.
 */
const K2_PDC_FILENAME = /^ktwo\d{9}-c\d{2,3}_llc\.fits$/

/** @description Archive path segment of the K2 mission light-curve products. */
const K2_LIGHTCURVE_PATH = 'missions/k2/lightcurves/'

/**
 * @description The archive path behind a TAP `access_url`: the decoded
 * `uri=` parameter when the URL wraps one (MAST Download API / portal
 * proxy), else the URL itself.
 * @param url TAP-provided access_url.
 * @returns The underlying archive path or URI.
 */
function archivePathOf(url: string): string {
  const m = url.match(/[?&]uri=([^&]+)/)
  return m ? decodeURIComponent(m[1]) : url
}

/**
 * @description Returns true when an `access_url` points at a PDC
 * light-curve FITS file for the given mission. Skips target-pixel files,
 * data-validation reports, previews, high-level science products, etc.
 *
 * Mission-specific rules:
 *   - Kepler: `_llc.fits` (long-cadence light curve).
 *   - TESS: `_lc.fits` BUT NOT `_fast-lc.fits` (20-s cadence). Note
 *     `_llc.fits` (Kepler) contains `_lc.fits` as a substring, so the TESS
 *     filter also requires a TESS path/filename indicator — otherwise a
 *     Kepler URL passed here as TESS would incorrectly match.
 *   - K2 (issue #35): the mission PDC long-cadence file ONLY — filename
 *     matching `K2_PDC_FILENAME` AND an archive path under
 *     `missions/k2/lightcurves/`. Rejects every HLSP (k2sff, k2varcat,
 *     everest, k2sc, POLAR), short cadence (`_slc`), and TPFs.
 * @param url TAP-provided access_url.
 * @param mission The mission the listing was for.
 * @returns Whether to download this product.
 */
export function isPdcLightcurveUrl(url: string, mission: LightcurveMission): boolean {
  if (mission === 'Kepler') return url.includes('_llc.fits')
  if (mission === 'K2') {
    const archivePath = archivePathOf(url)
    const filename = archivePath.split('/').pop() ?? ''
    return archivePath.includes(K2_LIGHTCURVE_PATH) && K2_PDC_FILENAME.test(filename)
  }
  // TESS: require `_lc.fits` (which catches both the standard `_s_lc.fits`
  // and `_a_fast-lc.fits` cases) and a TESS path/filename indicator.
  if (!url.includes('_lc.fits')) return false
  if (url.includes('_llc.fits')) return false // Kepler, not TESS
  if (url.includes('_fast-lc.fits')) return false // 20-second cadence; skip, the 2-min cadence is the main product
  return url.includes('mast:TESS/') || url.includes('/tess/') || url.includes('/tess20')
}

/**
 * @description What each mission calls one observing segment, plural and
 * lower-case: Kepler `quarters`, K2 `campaigns`, TESS `sectors`. Unknown /
 * missing missions fall back to `quarters` (the historical label).
 * @param mission Mission that served (or will serve) the curve.
 * @returns The segment noun.
 */
export function segmentUnitFor(mission: LightcurveMission | null | undefined): 'quarters' | 'campaigns' | 'sectors' {
  if (mission === 'TESS') return 'sectors'
  if (mission === 'K2') return 'campaigns'
  return 'quarters'
}

/** @description Canonical display order for mission lists. */
const MISSION_ORDER: readonly LightcurveMission[] = ['Kepler', 'K2', 'TESS']

/**
 * @description The NOT OBSERVED sentence for a `no-coverage` answer,
 * naming ONLY the missions the route actually queried for this star
 * (`checkedMissions` on the response, issue #35): an EPIC request checks
 * K2 alone, a KIC request Kepler alone, an identity lookup whichever of
 * KIC/TIC SIMBAD listed, and the cone search Kepler and TESS. A mission
 * that was never asked is never named — saying "no TESS record" for a
 * star we only looked up in Kepler would claim a check that didn't
 * happen. With no list (a response from before the field existed) the
 * sentence names no mission at all: vaguer, never a stronger claim.
 * @param checkedMissions Missions MAST was queried in, in any order.
 * @returns One or two plain sentences for the notice body.
 */
export function describeNotObserved(checkedMissions: readonly LightcurveMission[] | null | undefined): string {
  const missions = MISSION_ORDER.filter(m => checkedMissions?.includes(m))
  if (missions.length === 0) {
    return 'The MAST archive has no light-curve record for this star in the missions searched.'
  }
  if (missions.length === 1) {
    const [m] = missions
    return `The MAST archive has no ${m} record for this star: ${m} did not observe it.`
  }
  if (missions.length === 2) {
    return `The MAST archive has no ${missions[0]} or ${missions[1]} record for this star. Neither mission pointed at it.`
  }
  return `The MAST archive has no ${missions.slice(0, -1).join(', ')} or ${missions[missions.length - 1]} record for this star. None of these missions pointed at it.`
}

/**
 * @description Hover copy for a break in a light curve's time coverage
 * (a run of consecutive samples more than `gapDays` apart), per mission:
 * - Kepler (and unknown — the historical default): the telescope
 *   reorienting between quarters.
 * - K2: a campaign interruption (e.g. the 2.9-day hole measured mid-C1) or
 *   the time between two campaigns — the two can be the same length
 *   (consecutive campaigns sit days apart), so the copy names both
 *   rather than guessing from the duration.
 * - TESS: the space between sectors, or an interruption within one.
 * @param mission Mission that served the curve, if known.
 * @param days Gap length in days.
 * @returns `{ title, detail }` for the two-line tooltip.
 */
export function describeObservationGap(
  mission: LightcurveMission | null | undefined,
  days: number,
): { title: string; detail: string } {
  const d = `${days.toFixed(1)} days`
  if (mission === 'K2') {
    return { title: 'K2 coverage gap', detail: `campaign interruption or time between campaigns · ${d}` }
  }
  if (mission === 'TESS') {
    return { title: 'TESS coverage gap', detail: `between sectors, or an interruption within a sector · ${d}` }
  }
  return { title: 'Kepler observation gap', detail: `telescope reorientation · ${d}` }
}
