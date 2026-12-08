import { test, expect, type Page, type Route } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { openAppWithCatalog, panelName, searchPick } from './helpers'

/**
 * @description Formalizes issue #35 phase 1 in the browser: selecting the
 * K2-22 seed (EPIC 201637175) shows its K2 mission light curve labelled as
 * K2 — the segment unit reads CAMPAIGNS (never QUARTERS) and the K2
 * pointing-drift caveat appears, both in the side panel and in the
 * fullscreen MEASURED PROFILE readout. Hovering the curve's real 2.9-day
 * mid-campaign gap shows the K2 gap wording (never the Kepler
 * "telescope reorientation" text), and an EPIC that MAST reports no K2
 * coverage for says K2 did not observe it — naming no mission that was
 * not queried.
 *
 * Network posture follows the existing specs:
 *   - `/api/lightcurve/EPIC201637175` is intercepted with `page.route()`
 *     and served from the engine package's frozen K2-22 fixture
 *     (`EPIC201637175.json.gz` — real campaign-1 PDC flux as produced by
 *     the route after the zero-flux guard + K2 quality mask), wrapped in
 *     the route's exact K2 response shape (`selection-race.spec.ts`
 *     pattern). No cold MAST, offline-reproducible.
 *   - `/api/identity/*` is stubbed as a SIMBAD miss (`ask-simbad.spec.ts`
 *     posture: never put CI traffic on CDS). A miss renders nothing in the
 *     panel, which keeps it out of the way of these assertions.
 */

const FIXTURE = path.join(
  __dirname, '..', 'packages', 'stellar-vetting-engine', 'tests', 'fixtures', 'EPIC201637175.json.gz',
)

/**
 * @description Builds the `/api/lightcurve` response the route returns for a
 * K2 mission-id fetch, from the frozen K2-22 fixture.
 * @param segments Campaign coverage to report (`partial` follows from it).
 * @returns JSON body string.
 */
function k2Payload(segments: { recovered: number; expected: number }): string {
  const { times, flux } = JSON.parse(zlib.gunzipSync(fs.readFileSync(FIXTURE)).toString('utf8')) as {
    times: number[]
    flux: number[]
  }
  return JSON.stringify({
    times,
    flux,
    source: 'real',
    provenance: { sourceName: 'NASA/MAST', mission: 'K2', dataType: 'PDCSAP flux' },
    mission: 'K2',
    gapDays: 2,
    segments,
    partial: segments.recovered < segments.expected,
    resolvedVia: 'mission-id',
  })
}

/**
 * @description Hovers across the fullscreen chart's main canvas, left to
 * right at mid-height, until `text` appears or the sweep ends. The main
 * canvas is the largest canvas that is not the full-viewport star field.
 * @param page Playwright page.
 * @param text Tooltip text to look for.
 * @returns True when the text became visible during the sweep.
 */
async function sweepChartFor(page: Page, text: string): Promise<boolean> {
  const box = await page.evaluate(() => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    let best: { x: number; y: number; width: number; height: number } | null = null
    for (const c of Array.from(document.querySelectorAll('canvas'))) {
      const r = c.getBoundingClientRect()
      if (r.width >= vw - 2 && r.height >= vh - 2) continue // the 3D sky
      if (!best || r.width * r.height > best.width * best.height) best = { x: r.x, y: r.y, width: r.width, height: r.height }
    }
    return best
  })
  if (!box) return false
  const y = box.y + box.height / 2
  for (let x = box.x + 2; x < box.x + box.width - 2; x += 6) {
    await page.mouse.move(x, y)
    if ((await page.getByText(text).count()) > 0) return true
  }
  return false
}

/**
 * @description Stubs `/api/identity/*` as a SIMBAD miss.
 * @param page Playwright page.
 */
async function stubIdentityMiss(page: Page): Promise<void> {
  await page.route('**/api/identity/**', (route: Route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ source: 'real', identity: null, fetchedAt: Date.now() }),
    }),
  )
}

test('K2-22 seed shows K2 data with CAMPAIGNS wording and the K2 caveat', async ({ page }) => {
  await stubIdentityMiss(page)
  // Hold the light-curve response until the loading narration has shown
  // its per-mission segment step, then serve the fixture.
  let release: (() => Promise<void>) | null = null
  const held = new Promise<void>(resolveHeld => {
    void page.route('**/api/lightcurve/EPIC201637175**', (route: Route) => {
      release = () => route.fulfill({ contentType: 'application/json', body: k2Payload({ recovered: 1, expected: 1 }) })
      resolveHeld()
    })
  })

  await openAppWithCatalog(page)
  await searchPick(page, 'EPIC201637175', /EPIC 201637175/)
  await expect.poll(() => panelName(page)).toBe('EPIC 201637175')
  await held

  // Loading narration names the K2 unit (was hard-coded "Kepler quarters").
  await expect(page.getByText('Found K2 campaigns for this target')).toBeVisible({ timeout: 10_000 })
  expect(release, 'the EPIC201637175 request should have been intercepted').toBeTruthy()
  await release!()

  await expect(page.getByText('REAL DATA')).toBeVisible()
  const caveat = page.getByTestId('k2-caveat')
  await expect(caveat).toHaveCount(1)
  await expect(caveat).toContainText('K2 DATA — 1 of 1 campaigns')
  await expect(caveat).toContainText('thruster firings about every 6 h')
  await expect(caveat).toContainText('some dips may be instrumental')
  // Complete coverage → no PARTIAL badge, and nothing calls a campaign a quarter.
  await expect(page.getByText(/PARTIAL \d+\/\d+/)).toHaveCount(0)
  await expect(page.getByText(/quarters/i)).toHaveCount(0)

  // Fullscreen readout carries the same caveat beside the measured profile.
  await page.getByText('VIEW LIGHT CURVE').click()
  await expect(page.getByText('MEASURED PROFILE')).toBeVisible({ timeout: 30_000 })
  await expect(page.getByTestId('k2-caveat')).toHaveCount(2)

  // The fixture's real 2.9-day mid-C1 gap: K2 wording, never Kepler's.
  expect(await sweepChartFor(page, 'K2 coverage gap'), 'hovering the C1 gap shows the K2 gap tooltip').toBe(true)
  await expect(page.getByText(/campaign interruption or time between campaigns · 2\.9 days/)).toBeVisible()
  await expect(page.getByText('Kepler observation gap')).toHaveCount(0)
  await expect(page.getByText(/telescope reorientation/)).toHaveCount(0)
})

test('a partial K2 curve labels its coverage in CAMPAIGNS', async ({ page }) => {
  await stubIdentityMiss(page)
  // Same real flux, reported as 1 of 2 campaigns, to exercise the PARTIAL
  // badge's unit wording (K2-22 itself has one campaign; this is a UI-wiring
  // check, not a claim about the star's coverage).
  await page.route('**/api/lightcurve/EPIC201637175**', (route: Route) =>
    route.fulfill({ contentType: 'application/json', body: k2Payload({ recovered: 1, expected: 2 }) }),
  )

  await openAppWithCatalog(page)
  await searchPick(page, 'EPIC201637175', /EPIC 201637175/)
  await expect.poll(() => panelName(page)).toBe('EPIC 201637175')

  await expect(page.getByText('PARTIAL 1/2 CAMPAIGNS')).toBeVisible()
  await expect(page.getByTestId('k2-caveat')).toContainText('1 of 2 campaigns')
  await expect(page.getByText(/QUARTERS/)).toHaveCount(0)
})

test('an EPIC with no K2 coverage says K2 did not observe it, naming no other mission', async ({ page }) => {
  await stubIdentityMiss(page)
  // The route's real no-coverage shape for an EPIC (mission-id, K2 only
  // queried). K2-22 does have K2 data; this is a copy-wiring check.
  await page.route('**/api/lightcurve/EPIC201637175**', (route: Route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        times: [],
        flux: [],
        source: 'unavailable',
        provenance: { sourceName: 'NASA/MAST', mission: 'Kepler', dataType: 'PDCSAP flux (unavailable)' },
        mission: null,
        gapDays: 5,
        reason: 'no-coverage',
        error: 'K2 TAP listing for ktwo201637175 returned no rows',
        resolvedVia: 'mission-id',
        checkedMissions: ['K2'],
      }),
    }),
  )

  await openAppWithCatalog(page)
  await searchPick(page, 'EPIC201637175', /EPIC 201637175/)
  await expect.poll(() => panelName(page)).toBe('EPIC 201637175')

  await expect(page.getByText('NOT OBSERVED')).toBeVisible()
  await expect(page.getByText(/no K2 record for this star: K2 did not observe it/)).toBeVisible()
  // Kepler and TESS were never queried for an EPIC id, so the copy must not name them.
  await expect(page.getByText(/no Kepler|Kepler or TESS|Kepler, K2|TESS record/)).toHaveCount(0)
  await expect(page.getByTestId('k2-caveat')).toHaveCount(0)
})
