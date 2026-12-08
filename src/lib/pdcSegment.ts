/**
 * @description Per-segment cleanup and normalization of a MAST PDC light
 * curve segment (a Kepler quarter, K2 campaign or TESS sector): drop
 * unusable rows, then divide by the segment's own median so concatenated
 * segments join without seam jumps. Extracted from the /api/lightcurve
 * route so it carries NO `next/*` or Node-only imports and can be
 * unit-tested on synthetic arrays shaped like real archive files.
 *
 * Why the zero guard exists (issue #35): the K2-138 campaign 19 file
 * (`ktwo245950175-c19_llc.fits`) has 723 finite PDCSAP_FLUX rows, 385 of
 * them EXACTLY 0.0 — placeholders, not photometry (its SAP_FLUX has no
 * zeros: median 187,669 e⁻/s). The old cleanup kept them as finite values,
 * so the segment median was 0, the `median || 1` fallback divided by 1,
 * and the whole campaign joined the curve at ~195,000× the baseline next to
 * a run of zeros — rendered as a 100%-deep "dip" spanning the campaign gap.
 * Exact 0.0 is never a real PDC flux measurement (fluxes are continuous
 * floats; a true zero has probability nil), so it is treated as missing,
 * like NaN, for every mission.
 */

/** @description Minimum usable rows for a segment to be kept at all. */
export const MIN_SEGMENT_ROWS = 50

/**
 * @description The standard "default" quality bitmask for Kepler-spacecraft
 * light curves, applied to K2 segments only (issue #35, decision D4): a
 * cadence whose SAP_QUALITY shares any bit with this mask is dropped.
 *
 * It is Lightkurve's `KeplerQualityFlags.DEFAULT_BITMASK` ("identifies all
 * cadences which are definitely useless"), source
 * lightkurve/src/lightkurve/utils.py, flag meanings per the Kepler Archive
 * Manual Table 2-3:
 *
 *   bit  1 (1)        AttitudeTweak     attitude tweak
 *   bit  2 (2)        SafeMode          spacecraft in safe mode
 *   bit  3 (4)        CoarsePoint       coarse point
 *   bit  4 (8)        EarthPoint        Earth point
 *   bit  6 (32)       Desat             reaction-wheel desaturation event
 *   bit  9 (256)      ManualExclude     manual exclude
 *   bit 15 (16384)    DetectorAnomaly   detector anomaly
 *   bit 17 (65536)    NoData            no data
 *   bit 21 (1048576)  ThrusterFiring    thruster firing
 *
 *   = 1 + 2 + 4 + 8 + 32 + 256 + 16384 + 65536 + 1048576 = 1130799
 *
 * Deliberately NOT the "hard" mask: PossibleThrusterFiring (524288),
 * cosmic-ray (128 / 8192) and SensitivityDropout (1024) flag cadences that
 * may be usable. Kepler and TESS segments are NOT masked (their pipeline
 * output is unchanged by this issue).
 */
export const K2_DEFAULT_QUALITY_BITMASK = 1130799

/**
 * @description Quality-flag masking for one segment: the SAP_QUALITY column
 * (parallel to TIME/flux; null for an unreadable cell = no flags) and the
 * bitmask whose bits mark a cadence as unusable.
 */
export interface QualityMaskInput {
  flags: ReadonlyArray<number | null>
  mask: number
}

/**
 * @description How many rows a cleanup pass removed, by cause. Reported in
 * logs so a dropped/thin segment is explainable from one line. Causes are
 * counted in the order they are checked: non-finite, then zero flux, then
 * quality flags.
 */
export interface SegmentDropCounts {
  /** TIME or PDCSAP_FLUX null / NaN / ±Infinity. */
  nonFinite: number
  /** PDCSAP_FLUX exactly 0.0 (placeholder, treated as missing). */
  zeroFlux: number
  /** Finite, non-zero rows whose quality flags hit the mask (K2 only). */
  quality: number
}

/**
 * @description Result of `cleanPdcSegment`: the kept rows normalized by the
 * segment median, or a rejection. A rejected segment is dropped by the
 * caller and counts as a MISSING segment in coverage (so the curve is
 * flagged PARTIAL instead of silently absorbing a broken campaign).
 */
export type CleanedSegment =
  | { ok: true; times: number[]; flux: number[]; median: number; dropped: SegmentDropCounts }
  | { ok: false; detail: string; dropped: SegmentDropCounts }

/**
 * @description Cleans and median-normalizes one PDC segment. Drops rows
 * whose TIME or flux is non-finite and rows whose flux is exactly 0.0,
 * requires at least `MIN_SEGMENT_ROWS` survivors, and rejects the segment
 * when the median of the survivors is not a positive finite number (there
 * is no longer a `median || 1` fallback: dividing by 1 is what turned a
 * zero-filled segment into a giant fake dip).
 *
 * When `quality` is given (K2 segments only), rows whose flags share a bit
 * with `quality.mask` are dropped too, before the row minimum and the
 * median are computed.
 *
 * On real Kepler/TESS data with no zero-flux rows this is exactly the old
 * behavior (same rows kept, same median), so their curves are unchanged.
 * @param rawTimes TIME column (null for NaN cells).
 * @param rawFlux PDCSAP_FLUX column (null for NaN cells), parallel to `rawTimes`.
 * @param quality Optional SAP_QUALITY flags + mask; omit for no masking.
 * @returns Normalized times/flux plus drop counts, or a rejection with a reason.
 */
export function cleanPdcSegment(
  rawTimes: ReadonlyArray<number | null>,
  rawFlux: ReadonlyArray<number | null>,
  quality?: QualityMaskInput,
): CleanedSegment {
  const dropped: SegmentDropCounts = { nonFinite: 0, zeroFlux: 0, quality: 0 }
  const times: number[] = []
  const flux: number[] = []
  const n = Math.min(rawTimes.length, rawFlux.length)
  for (let i = 0; i < n; i++) {
    const t = rawTimes[i]
    const f = rawFlux[i]
    if (t == null || f == null || !Number.isFinite(t) || !Number.isFinite(f)) {
      dropped.nonFinite++
      continue
    }
    if (f === 0) {
      dropped.zeroFlux++
      continue
    }
    if (quality && ((quality.flags[i] ?? 0) & quality.mask) !== 0) {
      dropped.quality++
      continue
    }
    times.push(t)
    flux.push(f)
  }
  if (times.length < MIN_SEGMENT_ROWS) {
    return { ok: false, detail: `only ${times.length} valid rows (need ${MIN_SEGMENT_ROWS})`, dropped }
  }
  const sorted = [...flux].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  if (!Number.isFinite(median) || median <= 0) {
    return { ok: false, detail: `segment median flux ${median} is not positive; cannot normalize`, dropped }
  }
  return { ok: true, times, flux: flux.map(f => f / median), median, dropped }
}
