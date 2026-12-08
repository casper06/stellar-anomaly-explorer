/**
 * @description Unit tests for `lib/mastTargets.ts` — the id → MAST target
 * mapping, the PDC product filter, the segment noun, and the
 * mission-aware NOT OBSERVED / gap-hover copy (issue #35).
 *
 * These are load-bearing: a wrong `target_name` silently returns an empty
 * listing (reported as NOT OBSERVED), and a too-loose filter silently
 * downloads a high-level science product (a differently detrended curve)
 * as if it were the mission PDC light curve. The K2 product rows below are
 * the real access_url shapes MAST lists for K2-22 (EPIC 201637175) and
 * EPIC 228725972 (campaign 10, split file `c102`), captured 2026-12-07/08.
 *
 * Run via `npm run test:unit`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  describeNotObserved,
  describeObservationGap,
  identifyMastTarget,
  isPdcLightcurveUrl,
  segmentUnitFor,
} from '../mastTargets.ts'

/** @description Prefix MAST puts in front of every listed `mast:` URI. */
const DL = 'https://mast.stsci.edu/api/v0.1/Download/file?uri='

describe('identifyMastTarget', () => {
  it('maps EPIC ids to the K2 collection as ktwo + the EPIC digits', () => {
    assert.deepEqual(identifyMastTarget('EPIC201637175'), { mission: 'K2', targetName: 'ktwo201637175' })
    assert.deepEqual(identifyMastTarget('EPIC245950175'), { mission: 'K2', targetName: 'ktwo245950175' })
  })

  it('keeps the Kepler and TESS mappings unchanged', () => {
    assert.deepEqual(identifyMastTarget('KIC8462852'), { mission: 'Kepler', targetName: 'kplr008462852' })
    assert.deepEqual(identifyMastTarget('8462852'), { mission: 'Kepler', targetName: 'kplr008462852' })
    assert.deepEqual(identifyMastTarget('TIC25155310'), { mission: 'TESS', targetName: '25155310' })
    assert.deepEqual(identifyMastTarget('TIC0025155310'), { mission: 'TESS', targetName: '25155310' })
  })

  it('returns null for ids without a mission cross-reference', () => {
    for (const id of ['HIP96825', 'SYN42', 'EPIC', 'EPIC12a', 'epic201637175', 'Gaia DR3 1', '']) {
      assert.equal(identifyMastTarget(id), null, id)
    }
  })
})

describe('isPdcLightcurveUrl — K2', () => {
  const mission = `${DL}mast:K2/url/missions/k2/lightcurves/c1/201600000/37000/ktwo201637175-c01_llc.fits`

  it('accepts the K2 mission PDC long-cadence file', () => {
    assert.equal(isPdcLightcurveUrl(mission, 'K2'), true)
    assert.equal(
      isPdcLightcurveUrl(`${DL}mast:K2/url/missions/k2/lightcurves/c19/245900000/50000/ktwo245950175-c19_llc.fits`, 'K2'),
      true,
    )
  })

  it('accepts a split-campaign (c102) mission file', () => {
    assert.equal(
      isPdcLightcurveUrl(`${DL}mast:K2/url/missions/k2/lightcurves/c102/228700000/25000/ktwo228725972-c102_llc.fits`, 'K2'),
      true,
    )
  })

  const rejected: Array<[string, string]> = [
    ['k2sff HLSP', `${DL}mast:HLSP/k2sff/c01/201600000/37175/hlsp_k2sff_k2_lightcurve_201637175-c01_kepler_v1_llc.fits`],
    ['k2varcat HLSP', `${DL}mast:HLSP/k2varcat/c01/201600000/37000/hlsp_k2varcat_k2_lightcurve_201637175-c01_kepler_v2_llc.fits`],
    ['everest HLSP', `${DL}mast:HLSP/everest/v2/c01/201600000/37175/hlsp_everest_k2_llc_201637175-c01_kepler_v2.0_lc.fits`],
    ['k2sc HLSP', `${DL}mast:HLSP/k2sc/v2/c03/206100000/hlsp_k2sc_k2_llc_206103150-c03_kepler_v2_lc.fits`],
    // POLAR is filed under obs_collection 'K2' (target_name polar…); its
    // exact path is irrelevant — the filename alone must reject it, even
    // under the mission light-curve directory.
    ['POLAR HLSP', `${DL}mast:K2/url/missions/k2/lightcurves/c1/201600000/37000/hlsp_polar_k2_lightcurve_201637175-c01_kepler_v1_llc.fits`],
    ['short cadence', `${DL}mast:K2/url/missions/k2/lightcurves/c19/245900000/50000/ktwo245950175-c19_slc.fits`],
    ['target pixel file', `${DL}mast:K2/url/missions/k2/target_pixel_files/c1/201600000/37000/ktwo201637175-c01_lpd-targ.fits.gz`],
    ['preview image', `${DL}mast:K2/url/missions/k2/previews/c1/201600000/37000/ktwo201637175-c01_llc_bw_large.png`],
    ['mission filename outside the light-curve path', `${DL}mast:K2/url/missions/k2/previews/c1/201600000/37000/ktwo201637175-c01_llc.fits`],
    ['Kepler prime-mission file', 'https://archive.stsci.edu/missions/kepler/lightcurves/0084/008462852/kplr008462852-2009131105131_llc.fits'],
  ]
  for (const [label, url] of rejected) {
    it(`rejects ${label}`, () => {
      assert.equal(isPdcLightcurveUrl(url, 'K2'), false, url)
    })
  }
})

describe('isPdcLightcurveUrl — Kepler and TESS unchanged', () => {
  it('Kepler keeps any _llc.fits', () => {
    assert.equal(isPdcLightcurveUrl('https://archive.stsci.edu/x/kplr008462852-2009131105131_llc.fits', 'Kepler'), true)
    assert.equal(isPdcLightcurveUrl('https://archive.stsci.edu/x/kplr008462852-2009131105131_lpd-targ.fits.gz', 'Kepler'), false)
  })

  it('TESS keeps 2-min _lc.fits and rejects fast cadence and Kepler files', () => {
    const tess = `${DL}mast:TESS/product/tess2019198215352-s0014-0000000185336364-0150-s_lc.fits`
    assert.equal(isPdcLightcurveUrl(tess, 'TESS'), true)
    assert.equal(isPdcLightcurveUrl(tess.replace('s_lc.fits', 'a_fast-lc.fits'), 'TESS'), false)
    assert.equal(isPdcLightcurveUrl('https://archive.stsci.edu/x/kplr008462852-2009131105131_llc.fits', 'TESS'), false)
  })
})

describe('segmentUnitFor', () => {
  it('names each mission\'s segment', () => {
    assert.equal(segmentUnitFor('Kepler'), 'quarters')
    assert.equal(segmentUnitFor('K2'), 'campaigns')
    assert.equal(segmentUnitFor('TESS'), 'sectors')
    assert.equal(segmentUnitFor(null), 'quarters')
    assert.equal(segmentUnitFor(undefined), 'quarters')
  })
})

describe('describeNotObserved — names only the missions actually queried', () => {
  it('an EPIC request (K2 only) says K2 did not observe the star, and names no other mission', () => {
    const s = describeNotObserved(['K2'])
    assert.match(s, /no K2 record/)
    assert.match(s, /K2 did not observe it/)
    assert.doesNotMatch(s, /Kepler|TESS/)
  })

  it('a KIC request (Kepler only) names Kepler alone', () => {
    const s = describeNotObserved(['Kepler'])
    assert.match(s, /no Kepler record/)
    assert.doesNotMatch(s, /K2|TESS/)
  })

  it('a TIC-only identity lookup names TESS alone', () => {
    const s = describeNotObserved(['TESS'])
    assert.match(s, /no TESS record/)
    assert.doesNotMatch(s, /Kepler|K2/)
  })

  it('the cone search / KIC+TIC identity path keeps the Kepler-or-TESS wording, never K2', () => {
    const s = describeNotObserved(['TESS', 'Kepler'])
    assert.equal(s, 'The MAST archive has no Kepler or TESS record for this star. Neither mission pointed at it.')
    assert.doesNotMatch(s, /K2/)
  })

  it('duplicates collapse and the order is canonical', () => {
    assert.equal(describeNotObserved(['TESS', 'Kepler', 'TESS']), describeNotObserved(['Kepler', 'TESS']))
    assert.match(describeNotObserved(['TESS', 'K2', 'Kepler']), /no Kepler, K2 or TESS record/)
  })

  it('with no list it names no mission at all (vaguer, never a stronger claim)', () => {
    for (const none of [undefined, null, []]) {
      const s = describeNotObserved(none)
      assert.doesNotMatch(s, /Kepler|K2|TESS/)
    }
  })
})

describe('describeObservationGap — mission-aware gap hover', () => {
  it('keeps the historical Kepler text for Kepler and for an unknown mission', () => {
    const want = { title: 'Kepler observation gap', detail: 'telescope reorientation · 3.2 days' }
    assert.deepEqual(describeObservationGap('Kepler', 3.21), want)
    assert.deepEqual(describeObservationGap(null, 3.21), want)
    assert.deepEqual(describeObservationGap(undefined, 3.21), want)
  })

  it('K2 calls it a K2 coverage gap: a campaign interruption or the time between campaigns', () => {
    const g = describeObservationGap('K2', 2.9)
    assert.equal(g.title, 'K2 coverage gap')
    assert.equal(g.detail, 'campaign interruption or time between campaigns · 2.9 days')
    assert.doesNotMatch(g.title + g.detail, /Kepler|reorientation/)
  })

  it('TESS describes a sector gap, not a Kepler reorientation', () => {
    const g = describeObservationGap('TESS', 1.04)
    assert.equal(g.title, 'TESS coverage gap')
    assert.match(g.detail, /between sectors/)
    assert.match(g.detail, /1\.0 days$/)
    assert.doesNotMatch(g.title + g.detail, /Kepler|reorientation/)
  })
})
