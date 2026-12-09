/**
 * @description Side-effect test helper: points `os.tmpdir()` at a private,
 * freshly created directory for the importing test PROCESS.
 *
 * Why: `lib/patternCache.ts` writes one fixed file,
 * `<os.tmpdir()>/stellar-cache/pattern-cache.json`, and derives that path
 * from `os.tmpdir()` when the module is evaluated. `node --test` runs each
 * test FILE in its own process, in parallel, so two suites using the real
 * temp dir (patternCache + batchClassifier) deleted and rewrote each
 * other's file mid-test — an intermittent CI failure. Each suite now gets
 * its own temp root, and a developer's real radar cache is never touched.
 *
 * Mechanism: Node's `os.tmpdir()` reads `TMPDIR` / `TEMP` / `TMP` on every
 * call (the same redirect the lightcurve route tests use). This module
 * must be the FIRST import of the test file: ESM evaluates imports in
 * order, so the env is redirected before `patternCache.ts` computes its
 * path. It is not named `*.unit.test.ts`, so the runner never executes it
 * as a suite.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** @description Env vars `os.tmpdir()` consults, saved for restoration. */
const SAVED_ENV = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP }

/** @description The private temp root this test process now uses. */
export const TEST_TMP = mkdtempSync(path.join(os.tmpdir(), 'sae-unit-tmp-'))

process.env.TMPDIR = TEST_TMP
process.env.TEMP = TEST_TMP
process.env.TMP = TEST_TMP
if (os.tmpdir() !== TEST_TMP) {
  throw new Error(`isolateTmpdir: os.tmpdir() did not follow the env redirect (${os.tmpdir()})`)
}

/**
 * @description Restores the original temp-dir env vars and deletes the
 * private temp root. Call from the suite's `after` hook.
 */
export function restoreTmpdir(): void {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(TEST_TMP, { recursive: true, force: true, maxRetries: 5 })
}
