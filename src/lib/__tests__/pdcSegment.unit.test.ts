/**
 * @description Unit tests for `cleanPdcSegment` (`lib/pdcSegment.ts`), the
 * per-segment cleanup + median normalization every MAST PDC segment goes
 * through in /api/lightcurve (issue #35, decision D3).
 *
 * Pinned behaviors:
 * 1. A segment shaped like the real K2-138 campaign-19 file (740 rows, 17
 *    non-finite, 385 of the 723 finite PDCSAP_FLUX values exactly 0.0) is
 *    CLEANED: the zero rows are dropped as missing, the survivors are
 *    normalized by a real median, and nothing in the result can render as a
 *    giant dip. Before the fix the median was 0, `median || 1` divided by
 *    1, and the campaign joined the curve at ~195,000× baseline beside a
 *    run of zeros.
 * 2. A segment that cannot be normalized (all zeros, too few rows, a
 *    non-positive median) is REJECTED — never divided by 1.
 * 3. On data with no zero-flux rows the output is bit-identical to the
 *    pre-fix algorithm, which is why existing Kepler/TESS curves (and every
 *    frozen data-regression fixture) are unchanged.
 *
 * Run via `npm run test:unit`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPdcSegment, MIN_SEGMENT_ROWS } from '../pdcSegment.ts'

/**
 * @description Deterministic pseudo-random generator (mulberry32) so the
 * synthetic segments are identical on every run.
 * @param seed Integer seed.
 * @returns A function returning floats in [0, 1).
 */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * @description Builds a segment shaped like `ktwo245950175-c19_llc.fits`:
 * 740 rows at K2 long cadence; the first 17 rows have NaN flux, the next
 * 385 finite rows are exactly 0.0, and the last 338 carry real photometry
 * around 195,000 e⁻/s with ~0.1% noise (the measured median of the real
 * file's non-zero rows is 194,967).
 * @returns Raw TIME and PDCSAP_FLUX columns (null = NaN cell).
 */
function c19ShapedSegment(): { times: (number | null)[]; flux: (number | null)[] } {
  const r = rng(19)
  const times: (number | null)[] = []
  const flux: (number | null)[] = []
  for (let i = 0; i < 740; i++) {
    times.push(3536.51 + i * 0.0204336)
    if (i < 17) flux.push(null)
    else if (i < 17 + 385) flux.push(0)
    else flux.push(194967 * (1 + (r() - 0.5) * 0.002))
  }
  return { times, flux }
}

/**
 * @description The pre-fix per-segment normalization, verbatim in behavior:
 * keep rows with finite TIME and flux, require 50, divide by
 * `median || 1`. Used only to prove the fix is a no-op on zero-free data.
 * @param rawTimes TIME column.
 * @param rawFlux Flux column.
 * @returns Normalized arrays, or null when the old code dropped the segment.
 */
function oldNormalize(
  rawTimes: (number | null)[],
  rawFlux: (number | null)[],
): { times: number[]; flux: number[] } | null {
  const pairs: Array<[number, number]> = []
  for (let i = 0; i < rawTimes.length; i++) {
    const t = rawTimes[i]
    const f = rawFlux[i]
    if (t != null && f != null && Number.isFinite(t) && Number.isFinite(f)) pairs.push([t, f])
  }
  if (pairs.length < 50) return null
  const sorted = pairs.map(p => p[1]).sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)] || 1
  return { times: pairs.map(p => p[0]), flux: pairs.map(p => p[1] / median) }
}

describe('cleanPdcSegment — zero-filled segments (K2-138 C19 shape)', () => {
  it('drops the 385 zero rows and the 17 NaN rows, keeping the 338 real ones', () => {
    const { times, flux } = c19ShapedSegment()
    const res = cleanPdcSegment(times, flux)
    assert.ok(res.ok, 'the segment still has 338 usable rows, so it is kept')
    assert.equal(res.dropped.zeroFlux, 385)
    assert.equal(res.dropped.nonFinite, 17)
    assert.equal(res.times.length, 338)
    assert.ok(Math.abs(res.median - 194967) / 194967 < 0.002, 'normalized by the REAL median, not by 1')
  })

  it('never normalizes the segment into a giant dip (or a giant spike)', () => {
    const { times, flux } = c19ShapedSegment()
    const res = cleanPdcSegment(times, flux)
    assert.ok(res.ok)
    const min = Math.min(...res.flux)
    const max = Math.max(...res.flux)
    assert.ok(min > 0.99 && max < 1.01, `normalized flux stays near 1 (got ${min}..${max})`)
  })

  it('the pre-fix algorithm on the same segment shows the bug this guards against', () => {
    const { times, flux } = c19ShapedSegment()
    const old = oldNormalize(times, flux)
    assert.ok(old, 'the old code kept the segment')
    assert.ok(old.flux.includes(0), 'a run of normalized zeros (a 100%-deep "dip")')
    assert.ok(Math.max(...old.flux) > 1e5, 'and the real rows left at ~195,000× baseline (median || 1)')
  })
})

describe('cleanPdcSegment — rejection instead of dividing by 1', () => {
  it('rejects an all-zero segment', () => {
    const times = Array.from({ length: 200 }, (_, i) => i * 0.02)
    const res = cleanPdcSegment(times, times.map(() => 0))
    assert.equal(res.ok, false)
    assert.equal(res.dropped.zeroFlux, 200)
  })

  it('rejects a segment whose median is negative', () => {
    const times = Array.from({ length: 100 }, (_, i) => i * 0.02)
    const res = cleanPdcSegment(times, times.map((_, i) => -50 - i))
    assert.equal(res.ok, false)
    assert.match(res.ok ? '' : res.detail, /not positive/)
  })

  it(`requires ${MIN_SEGMENT_ROWS} usable rows after cleaning`, () => {
    const times = Array.from({ length: MIN_SEGMENT_ROWS }, (_, i) => i * 0.02)
    assert.equal(cleanPdcSegment(times, times.map(() => 100)).ok, true)
    const withOneZero = times.map((_, i) => (i === 0 ? 0 : 100))
    assert.equal(cleanPdcSegment(times, withOneZero).ok, false, 'a zero row no longer counts toward the minimum')
  })

  it('treats ±Infinity like NaN', () => {
    const times = Array.from({ length: 60 }, (_, i) => i * 0.02)
    const flux = times.map((_, i) => (i === 3 ? Infinity : i === 4 ? -Infinity : 10))
    const res = cleanPdcSegment(times, flux)
    assert.ok(res.ok)
    assert.equal(res.dropped.nonFinite, 2)
    assert.equal(res.times.length, 58)
  })
})

describe('cleanPdcSegment — unchanged on zero-free data (Kepler/TESS)', () => {
  it('is bit-identical to the pre-fix algorithm when no flux is exactly 0.0', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const r = rng(seed)
      const times: (number | null)[] = []
      const flux: (number | null)[] = []
      for (let i = 0; i < 4000; i++) {
        times.push(r() < 0.01 ? null : 130 + i * 0.0204)
        flux.push(r() < 0.05 ? null : 52000 * (1 + (r() - 0.5) * 0.004) - (i % 700 < 8 ? 400 : 0))
      }
      const res = cleanPdcSegment(times, flux)
      const old = oldNormalize(times, flux)
      assert.ok(res.ok && old)
      assert.deepEqual(res.times, old.times, `seed ${seed}: same rows kept`)
      assert.deepEqual(res.flux, old.flux, `seed ${seed}: bit-identical normalized flux`)
    }
  })
})
