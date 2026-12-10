import { test, expect, type Page, type Route } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { panelName, searchPick } from './helpers'

/**
 * @description Formalizes issue #35 phase 3 in the browser: a K2 star that
 * came from the INGESTED CATALOG (`/api/k2` → `k2pandc`), not from the
 * hand-curated `KNOWN_ANOMALIES` seeds, is searchable, opens the panel,
 * and reaches the phase-1 K2 light-curve path — i.e. its EPIC id resolves
 * `resolvedVia: 'mission-id'` and the curve is labelled K2 with CAMPAIGNS
 * wording.
 *
 * This is the complement to `k2-lightcurve.spec.ts`, which covers the
 * SEED (EPIC 201637175). The distinction matters: the seed is present in
 * the catalog even when `/api/k2` fails, so a seed-only test would pass
 * with the whole phase-3 ingestion broken. The host used here
 * (EPIC 210965800) exists ONLY because the K2 catalog merge ran.
 *
 * Network posture follows the existing specs — nothing hits a live
 * archive:
 *   - `/api/k2` is served from the frozen `k2pandc` TAP fixture
 *     (`k2-multi-EPIC210965800.json`), reshaped into the route's client
 *     response. That exercises the real `fetchK2Catalog` dedup (6
 *     candidates → 1 host) and `mergeK2IntoCatalog` in the browser.
 *   - `/api/lightcurve/EPIC210965800` is served from the engine's frozen
 *     K2-22 curve (`selection-race.spec.ts` pattern) — the flux belongs
 *     to a different star, which is irrelevant here: the assertions are
 *     about MISSION LABELLING and the resolution path, not the photometry.
 *   - `/api/koi`, `/api/toi` are stubbed empty so the only mission markers
 *     come from K2, and `/api/identity/*` is a SIMBAD miss (never put CI
 *     traffic on CDS).
 */

const CURVE_FIXTURE = path.join(
  __dirname, '..', 'packages', 'stellar-vetting-engine', 'tests', 'fixtures', 'EPIC201637175.json.gz',
)
const K2_TAP_FIXTURE = path.join(
  __dirname, '..', 'src', 'lib', '__tests__', 'fixtures', 'k2', 'k2-multi-EPIC210965800.json',
)

/** @description The catalog-only host this spec drives (NOT a seed). */
const HOST_ID = 'EPIC210965800'

/**
 * @description Reshapes the frozen raw `k2pandc` TAP rows into the
 * `/api/k2` client response, applying the same parse the route applies
 * (disposition filter + 9-digit EPIC host id + percent depth passthrough).
 * @returns JSON body string for `/api/k2`.
 */
function k2CatalogPayload(): string {
  const raw = JSON.parse(fs.readFileSync(K2_TAP_FIXTURE, 'utf8')).rows as Array<Record<string, unknown>>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const rows = raw
    .filter(r => r.disposition === 'CONFIRMED' || r.disposition === 'CANDIDATE')
    .map(r => {
      const epic = /EPIC\s*(\d{9})\b/.exec(String(r.epic_hostname))![1]
      return {
        id: `EPIC${epic}`,
        name: String(r.epic_candname ?? `EPIC ${epic}`),
        ra: num(r.ra),
        dec: num(r.dec),
        disposition: r.disposition,
        period: num(r.pl_orbper),
        depthPercent: num(r.pl_trandep),
        radiusRatio: num(r.pl_ratror),
        duration: num(r.pl_trandur),
        magnitude: num(r.sy_kepmag),
      }
    })
  return JSON.stringify({ source: 'real', rows, fetchedAt: Date.now() })
}

/**
 * @description Builds the `/api/lightcurve` K2 mission-id response from
 * the frozen curve fixture.
 * @returns JSON body string.
 */
function k2CurvePayload(): string {
  const { times, flux } = JSON.parse(zlib.gunzipSync(fs.readFileSync(CURVE_FIXTURE)).toString('utf8')) as {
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
    segments: { recovered: 1, expected: 1 },
    partial: false,
    resolvedVia: 'mission-id',
  })
}

/**
 * @description Installs every network stub this spec needs and opens the
 * app, waiting for the search box (the catalog-ready signal
 * `openAppWithCatalog` uses) — but with the K2 catalog served from the
 * fixture rather than live NASA.
 * @param page Playwright page.
 * @returns The captured `/api/lightcurve` request URLs, for path assertions.
 */
async function openWithK2Catalog(page: Page): Promise<string[]> {
  const curveRequests: string[] = []
  await page.route('**/api/identity/**', (route: Route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ source: 'real', identity: null, fetchedAt: Date.now() }),
    }),
  )
  // Empty KOI/TOI so K2 is the only mission catalog in play.
  for (const ep of ['koi', 'toi']) {
    await page.route(`**/api/${ep}`, (route: Route) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ source: 'real', rows: [], fetchedAt: Date.now() }),
      }),
    )
  }
  await page.route('**/api/k2', (route: Route) =>
    route.fulfill({ contentType: 'application/json', body: k2CatalogPayload() }),
  )
  await page.route('**/api/lightcurve/**', (route: Route) => {
    curveRequests.push(route.request().url())
    return route.fulfill({ contentType: 'application/json', body: k2CurvePayload() })
  })

  // Pre-dismiss the first-run overlays. `openAppWithCatalog` does this
  // too, but it is not reusable here: its catalog-readiness poll waits
  // for a KOI row (K02357), and this spec deliberately serves an EMPTY
  // KOI catalog — so readiness is polled on the K2 host instead.
  await page.addInitScript(() => {
    try {
      localStorage.setItem('sae:onboarded:v1', '1')
      localStorage.setItem('sae:tutorial-seen:v1', '1')
    } catch { /* ignore */ }
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  const search = page.locator('input[placeholder^="Search star"]')
  await search.waitFor({ timeout: 60_000 })
  // Wait until the K2 merge has landed, i.e. the host is searchable.
  await expect(async () => {
    await search.fill('EPIC 210965800')
    await page.waitForTimeout(700)
    const rows = await page.getByText(/EPIC 210965800/).count()
    expect(rows).toBeGreaterThanOrEqual(1)
  }).toPass({ timeout: 90_000, intervals: [1_000] })
  await search.fill('')
  return curveRequests
}

test('a K2 star from the ingested catalog opens with K2 data via the mission-id path', async ({ page }) => {
  const curveRequests = await openWithK2Catalog(page)

  // The host is findable ONLY because /api/k2 was ingested and merged.
  await searchPick(page, HOST_ID, /EPIC 210965800/)
  await expect.poll(() => panelName(page), { timeout: 30_000 }).toBe('EPIC 210965800.01')

  // Real K2 data, labelled as K2 with the campaign unit and the caveat.
  await expect(page.getByText('REAL DATA')).toBeVisible({ timeout: 30_000 })
  const caveat = page.getByTestId('k2-caveat')
  await expect(caveat).toHaveCount(1)
  await expect(caveat).toContainText('K2 DATA — 1 of 1 campaigns')
  await expect(page.getByText(/quarters/i)).toHaveCount(0)

  // The light curve was requested for the EPIC id itself — the phase-1
  // mission-id path — with no position-only fallback (?ra=…&dec=… are
  // still sent as hints, but the id is what resolves).
  expect(curveRequests.length).toBeGreaterThan(0)
  expect(curveRequests.some(u => u.includes(`/api/lightcurve/${HOST_ID}`))).toBe(true)
  // onDemand must NOT be set: an EPIC is a catalog id, not a background star.
  expect(curveRequests.every(u => !u.includes('onDemand=1'))).toBe(true)
})

test('the ingested K2 host is deduped to one entry despite six candidates', async ({ page }) => {
  await openWithK2Catalog(page)

  // The frozen fixture carries SIX candidates on this one host. If
  // `fetchK2Catalog`'s host dedup regressed, the merge would plant six
  // sky entries sharing one EPIC id and the dropdown would list six
  // rows. Exactly one row proves the dedup ran in the browser.
  const input = page.locator('input[placeholder^="Search star"]')
  await input.fill('EPIC 210965800')
  await page.waitForTimeout(500)
  const dropdown = page.locator('[data-testid="star-search-dropdown"]')
  await dropdown.waitFor({ timeout: 10_000 })
  // Six candidates on one host must collapse to ONE sky entry.
  const matching = dropdown.getByText(/EPIC 210965800/).filter({ hasNot: page.locator('input') })
  await expect(matching).toHaveCount(1)

  // And the surviving row is the CONFIRMED candidate (.01), which wins
  // the dedup on its 0.2 confirmation bonus.
  await matching.first().click()
  await expect.poll(() => panelName(page), { timeout: 30_000 }).toBe('EPIC 210965800.01')
})
