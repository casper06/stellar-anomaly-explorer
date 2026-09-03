import { test, expect, type Page } from '@playwright/test'

/**
 * @description First-run overlay sequencing (issue #25). The tutorial now
 * auto-opens once, but must never stack on top of <Onboarding /> — it is a
 * z-index-200 modal and Onboarding is 100, so both at once would bury the
 * welcome screen.
 *
 * These specs deliberately do NOT use `openAppWithCatalog` from
 * `./helpers`: that helper seeds BOTH storage keys precisely to suppress
 * these overlays for every other spec, which is the opposite of what is
 * under test here. Locators are testid/role-anchored rather than
 * text-matched, for the reason issue #30 documents — matching visible copy
 * across the whole page silently picks up unrelated elements.
 */

const ONBOARDING_KEY = 'sae:onboarded:v1'
const TUTORIAL_KEY = 'sae:tutorial-seen:v1'

/** @description The Onboarding overlay (welcome screen). */
const onboarding = (page: Page) => page.locator('[data-testid="onboarding-overlay"]')

/** @description The Tutorial modal, by its dialog role. */
const tutorial = (page: Page) => page.getByRole('dialog', { name: 'Tutorial' })

/**
 * @description Opens the app with an explicitly controlled first-run
 * storage state, then waits until the HUD has mounted (the search input is
 * the cheapest always-present HUD element). Catalog readiness is NOT
 * required — these specs never select a star.
 * @param page Playwright page.
 * @param seed Which first-run keys to pre-set before the app boots.
 */
async function openWithSeed(
  page: Page,
  seed: { onboarded?: boolean; tutorialSeen?: boolean },
): Promise<void> {
  // `addInitScript` re-runs on EVERY navigation, reloads included. It must
  // therefore seed only once: re-applying it on a reload would wipe the
  // keys the app itself just wrote and fake a first visit forever.
  await page.addInitScript(
    ([onboardKey, tutKey, onboarded, tutorialSeen, guardKey]) => {
      try {
        if (localStorage.getItem(guardKey as string)) return
        localStorage.setItem(guardKey as string, '1')
        localStorage.removeItem(onboardKey as string)
        localStorage.removeItem(tutKey as string)
        if (onboarded) localStorage.setItem(onboardKey as string, '1')
        if (tutorialSeen) localStorage.setItem(tutKey as string, '1')
      } catch { /* ignore */ }
    },
    [ONBOARDING_KEY, TUTORIAL_KEY, !!seed.onboarded, !!seed.tutorialSeen, 'e2e:seeded'] as const,
  )
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.locator('input[placeholder^="Search star"]').waitFor({ timeout: 60_000 })
}

test('brand-new user: onboarding first, then tutorial, then neither returns', async ({ page }) => {
  await openWithSeed(page, {})

  // 1. Onboarding alone. The tutorial must NOT be stacked behind it.
  await expect(onboarding(page)).toBeVisible()
  await expect(tutorial(page)).toHaveCount(0)

  // 2. Dismissing onboarding hands off to the tutorial.
  await page.getByRole('button', { name: 'GOT IT, EXPLORE' }).click()
  await expect(tutorial(page)).toBeVisible({ timeout: 10_000 })
  await expect(onboarding(page)).toHaveCount(0)

  // 3. Dismissing the tutorial persists that decision.
  await tutorial(page).getByRole('button', { name: 'SKIP ✕' }).click()
  await expect(tutorial(page)).toHaveCount(0)
  expect(await page.evaluate(k => localStorage.getItem(k), TUTORIAL_KEY)).toBe('1')

  // 4. A reload brings back neither overlay.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('input[placeholder^="Search star"]').waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1_500) // let both mount effects run
  await expect(onboarding(page)).toHaveCount(0)
  await expect(tutorial(page)).toHaveCount(0)
})

test('existing user (onboarded, never saw the tutorial): tutorial opens directly', async ({ page }) => {
  // The upgrade path — someone who has used the app before today. It must
  // fall out of the ordinary gating, with no special-casing.
  await openWithSeed(page, { onboarded: true })

  await expect(tutorial(page)).toBeVisible({ timeout: 10_000 })
  await expect(onboarding(page)).toHaveCount(0)
})

test('returning user who has seen both: no overlay auto-opens', async ({ page }) => {
  await openWithSeed(page, { onboarded: true, tutorialSeen: true })
  await page.waitForTimeout(1_500) // give both mount effects time to fire

  await expect(onboarding(page)).toHaveCount(0)
  await expect(tutorial(page)).toHaveCount(0)

  // The button still works — auto-open is additive, not a replacement.
  await page.getByRole('button', { name: '? TUTORIAL' }).click()
  await expect(tutorial(page)).toBeVisible()
})
