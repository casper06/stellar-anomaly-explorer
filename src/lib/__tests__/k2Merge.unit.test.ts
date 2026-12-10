/**
 * @description Unit tests for the K2 catalog merge and score (issue #35
 * phase 3) — the parts that are pure functions over rows, as opposed to
 * the route/TTL/dedup wiring pinned in
 * `src/app/api/__tests__/missionCatalogRoutes.route.test.ts`.
 *
 * Three things are load-bearing here and each has its own suite:
 *
 * 1. THE SEED RULE. `KNOWN_ANOMALIES` carries a curated entry for
 *    `EPIC201637175` (K2-22) with `anomalyScore: 0.58` and the name
 *    "EPIC 201637175". The merge must match it BY ID — never add a
 *    second sky point at the same position — and must not overwrite the
 *    curated name or lower the curated score. K2-22's computed score is
 *    0.267, so a merge that blindly assigned the computed value would
 *    silently demote a hand-picked anomaly.
 *
 * 2. THE DEPTH SOURCE LADDER. `pl_trandep` (PERCENT) → `pl_ratror**2` →
 *    no depth term. The percent→ppm conversion is the one that would
 *    fail silently: `k2pandc.pl_trandep` is percent while the `toi`
 *    table's identically-named column is ppm, so reusing TOI's formula
 *    unconverted under-reads every K2 depth by 10,000x.
 *
 * 3. A STORED 0.0 IS NOT A MEASUREMENT. 731 of 1,556 live rows carry
 *    `pl_trandep` exactly 0.0 — an unfilled fill value. It must fall
 *    through to `pl_ratror`, exactly as the light-curve pipeline treats
 *    an exact-0.0 flux as missing (#35 D3).
 *
 * Run via `npm run test:unit`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  KNOWN_ANOMALIES,
  mergeK2IntoCatalog,
  scoreFromK2,
  k2DepthPpm,
  type CatalogStar,
  type K2ClientRow,
} from '../starCatalog'

/**
 * @description Builds a K2 row with sensible defaults so each test can
 * vary only the field under test.
 * @param over Fields to override.
 * @returns A complete `K2ClientRow`.
 */
function row(over: Partial<K2ClientRow> = {}): K2ClientRow {
  return {
    id: 'EPIC200000001',
    name: 'EPIC 200000001.01',
    ra: 170,
    dec: 2,
    disposition: 'CANDIDATE',
    period: 8,
    depthPercent: 0,
    radiusRatio: 0,
    duration: 3,
    magnitude: 12,
    ...over,
  }
}

describe('k2DepthPpm — the depth-source ladder', () => {
  it('prefers pl_trandep and converts PERCENT to ppm (1% = 10,000 ppm)', () => {
    const d = k2DepthPpm({ depthPercent: 1, radiusRatio: 0.5 })
    assert.equal(d.source, 'trandep')
    assert.equal(d.ppm, 10_000, '1 percent is 10,000 ppm — NOT 1 ppm as the toi column would be')
  })

  it('falls back to pl_ratror squared, scaled to ppm', () => {
    // 0.0366² = 0.00133956 of the stellar disc → 1,339.56 ppm.
    const d = k2DepthPpm({ depthPercent: 0, radiusRatio: 0.0366 })
    assert.equal(d.source, 'ratror')
    assert.ok(Math.abs(d.ppm! - 1339.56) < 0.01, `expected ~1339.56 ppm, got ${d.ppm}`)
  })

  it('treats a stored pl_trandep of exactly 0.0 as MISSING, not as a zero-depth transit', () => {
    const d = k2DepthPpm({ depthPercent: 0, radiusRatio: 0.07 })
    assert.equal(d.source, 'ratror', '731 of 1,556 live rows store a fill-value 0.0 here')
    assert.equal(d.ppm, 0.07 ** 2 * 1e6)
  })

  it('reports no depth at all when both sources are absent', () => {
    const d = k2DepthPpm({ depthPercent: 0, radiusRatio: 0 })
    assert.equal(d.source, 'none')
    assert.equal(d.ppm, null, 'null, not 0 — "unknown" and "measured tiny" stay distinguishable')
  })

  it('ignores a negative or non-finite value in either slot', () => {
    assert.equal(k2DepthPpm({ depthPercent: -1, radiusRatio: 0 }).source, 'none')
    assert.equal(k2DepthPpm({ depthPercent: NaN, radiusRatio: NaN }).source, 'none')
    assert.equal(k2DepthPpm({ depthPercent: -1, radiusRatio: 0.05 }).source, 'ratror')
  })
})

describe('scoreFromK2 — same structure as the TOI formula', () => {
  it('CONFIRMED earns the 0.2 confirmation bonus; CANDIDATE earns none', () => {
    assert.equal(scoreFromK2(row({ disposition: 'CONFIRMED' })), 0.2, 'no depth → bonus only')
    assert.equal(scoreFromK2(row({ disposition: 'CANDIDATE' })), 0, 'no depth, no bonus → 0')
  })

  it('adds the depth term capped at 0.3 (saturating at 20,000 ppm = 2%)', () => {
    // 1% = 10,000 ppm → 10000/20000 = 0.5 → capped contribution 0.3? No:
    // 0.5 exceeds the cap, so the term saturates at 0.3.
    assert.equal(scoreFromK2(row({ depthPercent: 1 })), 0.3, '1% already saturates the cap')
    // 0.2% = 2,000 ppm → 0.1 exactly.
    assert.ok(Math.abs(scoreFromK2(row({ depthPercent: 0.2 })) - 0.1) < 1e-12)
  })

  it('CONFIRMED + a saturating depth reaches 0.5, and the result is clamped to [0,1]', () => {
    assert.equal(scoreFromK2(row({ disposition: 'CONFIRMED', depthPercent: 1.87 })), 0.5)
    assert.equal(scoreFromK2(row({ disposition: 'CONFIRMED', depthPercent: 69.6741 })), 0.5, 'clamped, never above 1')
  })

  it('scores the ratror fallback path (K2-22: null trandep, ratror 0.0366)', () => {
    const s = scoreFromK2(row({ disposition: 'CONFIRMED', depthPercent: 0, radiusRatio: 0.0366 }))
    // 1,339.56 ppm / 20,000 = 0.066978 + 0.2
    assert.ok(Math.abs(s - 0.266978) < 1e-6, `expected ~0.266978, got ${s}`)
  })

  it('a missing depth does NOT drag the score below the confirmation bonus', () => {
    const s = scoreFromK2(row({ disposition: 'CONFIRMED', depthPercent: 0, radiusRatio: 0 }))
    assert.equal(s, 0.2, 'no depth term at all, rather than a 0-depth penalty')
  })

  it('is comparable in scale to TOI: a 2% dip reads the same 0.3 depth term in both', () => {
    // TOI: pl_trandep is ppm, so 2% arrives as 20000 → min(20000/20000, .3) = .3
    // K2:  pl_trandep is percent, so 2% arrives as 2 → 20000 ppm → .3
    assert.equal(scoreFromK2(row({ depthPercent: 2 })), 0.3)
  })
})

describe('mergeK2IntoCatalog — the K2-22 seed rule', () => {
  /** @description The curated K2-22 seed, as shipped in KNOWN_ANOMALIES. */
  const seed = KNOWN_ANOMALIES.find(s => s.id === 'EPIC201637175')!

  it('the seed exists and is the K2 anchor this suite depends on', () => {
    assert.ok(seed, 'EPIC201637175 must stay in KNOWN_ANOMALIES')
    assert.equal(seed.anomalyScore, 0.58)
    assert.equal(seed.name, 'EPIC 201637175')
  })

  it('matches the seed BY ID and does not add a second sky point', () => {
    const catalog: CatalogStar[] = [{ ...seed }]
    const { stars, k2Count } = mergeK2IntoCatalog(catalog, [
      row({ id: 'EPIC201637175', name: 'EPIC 201637175.01', ra: seed.ra, dec: seed.dec, disposition: 'CONFIRMED', radiusRatio: 0.0366 }),
    ])
    assert.equal(stars.length, 1, 'the seed is updated in place, never duplicated')
    assert.equal(k2Count, 1)
    assert.equal(stars.filter(s => s.id === 'EPIC201637175').length, 1)
  })

  it('keeps the curated name and the curated (higher) score', () => {
    const catalog: CatalogStar[] = [{ ...seed }]
    const { stars } = mergeK2IntoCatalog(catalog, [
      row({ id: 'EPIC201637175', name: 'EPIC 201637175.01', ra: seed.ra, dec: seed.dec, disposition: 'CONFIRMED', radiusRatio: 0.0366 }),
    ])
    const merged = stars[0]
    assert.equal(merged.name, 'EPIC 201637175', 'the curated name survives the merge')
    assert.equal(merged.anomalyScore, 0.58, 'computed 0.267 must NOT demote the curated 0.58')
    assert.equal(merged.source, 'K2', 'but it is now tagged as a K2 mission star')
    assert.equal(merged.hasAnomaly, true)
  })

  it('still RAISES the score when the catalog row scores higher than the seed', () => {
    const catalog: CatalogStar[] = [{ ...seed, anomalyScore: 0.1 }]
    const { stars } = mergeK2IntoCatalog(catalog, [
      row({ id: 'EPIC201637175', ra: seed.ra, dec: seed.dec, disposition: 'CONFIRMED', depthPercent: 1.87 }),
    ])
    assert.equal(stars[0].anomalyScore, 0.5, 'bump-upward still applies in the other direction')
  })

  it('does not duplicate the seed even when the row arrives with a slightly different position', () => {
    // Id match must take precedence over position match: the live
    // k2pandc position agrees with the seed to 0.13", but an id match
    // must not depend on that staying true.
    const catalog: CatalogStar[] = [{ ...seed }]
    const { stars } = mergeK2IntoCatalog(catalog, [
      row({ id: 'EPIC201637175', ra: seed.ra + 5, dec: seed.dec + 5, disposition: 'CONFIRMED' }),
    ])
    assert.equal(stars.length, 1, 'matched by id regardless of the position drift')
    assert.equal(stars[0].ra, seed.ra, 'and the curated position is kept')
  })
})

describe('mergeK2IntoCatalog — new entries and position matching', () => {
  it('adds an unmatched K2 host as a new sky entry tagged K2', () => {
    const { stars, k2Count } = mergeK2IntoCatalog([], [row({ id: 'EPIC210965800', magnitude: 12.134 })])
    assert.equal(stars.length, 1)
    assert.equal(k2Count, 1)
    assert.equal(stars[0].source, 'K2')
    assert.equal(stars[0].hasAnomaly, true)
    assert.equal(stars[0].magnitude, 12.134, 'sy_kepmag is used when present')
    assert.equal(stars[0].colorIndex, 0.65, 'TAP returns no colour → solar-yellow default')
  })

  it('falls back to magnitude 12 when sy_kepmag is missing', () => {
    const { stars } = mergeK2IntoCatalog([], [row({ magnitude: 0 })])
    assert.equal(stars[0].magnitude, 12)
  })

  it('matches an existing catalog star by POSITION within the threshold and retags it K2', () => {
    const existing: CatalogStar = {
      id: 'HIP99999', name: 'Star 99999', ra: 170.0, dec: 2.0,
      magnitude: 9, colorIndex: 0.5, hasAnomaly: false, anomalyScore: 0,
    }
    const { stars } = mergeK2IntoCatalog([existing], [row({ id: 'EPIC200000009', ra: 170.001, dec: 2.001 })])
    assert.equal(stars.length, 1, 'no new point added — the existing star absorbed it')
    assert.equal(stars[0].id, 'HIP99999', 'the existing identity is kept')
    assert.equal(stars[0].source, 'K2')
    assert.equal(stars[0].hasAnomaly, true)
  })

  it('does NOT position-match a star beyond the 0.01-degree threshold', () => {
    const existing: CatalogStar = {
      id: 'HIP99999', name: 'Star 99999', ra: 170.0, dec: 2.0,
      magnitude: 9, colorIndex: 0.5, hasAnomaly: false, anomalyScore: 0,
    }
    const { stars } = mergeK2IntoCatalog([existing], [row({ id: 'EPIC200000009', ra: 170.5, dec: 2.5 })])
    assert.equal(stars.length, 2, 'too far → a separate sky entry')
  })

  it('runs last, so a star already tagged TESS becomes K2', () => {
    const existing: CatalogStar = {
      id: 'EPIC200000001', name: 'TOI 9999.01', ra: 170, dec: 2,
      magnitude: 11, colorIndex: 0.65, hasAnomaly: true, anomalyScore: 0.2, source: 'TESS',
    }
    const { stars } = mergeK2IntoCatalog([existing], [row({ id: 'EPIC200000001' })])
    assert.equal(stars[0].source, 'K2', 'documented last-writer-wins, matching mergeToiIntoCatalog')
  })

  it('an empty K2 catalog is a no-op that still returns the input stars', () => {
    const existing: CatalogStar = {
      id: 'HIP1', name: 'Star 1', ra: 10, dec: 10,
      magnitude: 8, colorIndex: 0.4, hasAnomaly: false, anomalyScore: 0,
    }
    const { stars, k2Count } = mergeK2IntoCatalog([existing], [])
    assert.equal(k2Count, 0)
    assert.deepEqual(stars.map(s => s.id), ['HIP1'])
    assert.equal(stars[0].source, undefined, 'untouched')
  })
})
