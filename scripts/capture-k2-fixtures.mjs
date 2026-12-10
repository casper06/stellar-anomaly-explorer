/**
 * @description Captures frozen REAL NASA Exoplanet Archive TAP responses
 * from the `k2pandc` (K2 Planets and Candidates) table, used by
 * `src/app/api/__tests__/k2Route.route.test.ts` and
 * `src/lib/__tests__/k2Merge.unit.test.ts`. Mirrors
 * `capture-koi-toi-dedup-fixtures.mjs` — same raw-TAP-array format, same
 * "freeze what NASA actually returns, not a hand-built stand-in" rule.
 *
 * Each fixture is the RAW TAP JSON array (`format=json`) selecting the
 * exact columns `/api/k2` selects, so the frozen shape matches production.
 *
 * Hosts (verified live 2026-12-10, `default_flag=1` only — one row per
 * planet, the archive's preferred parameter set):
 *   EPIC 205703094 — 2 kept (CONFIRMED/CANDIDATE) + 1 FALSE POSITIVE, so
 *                    one fixture exercises the disposition filter AND the
 *                    host-star dedup together, end to end.
 *   EPIC 210965800 — 1 CONFIRMED + 5 CANDIDATE, a real multi-candidate
 *                    host for the "highest score wins" dedup.
 *   EPIC 201637175 — K2-22, single CONFIRMED, NULL pl_trandep with a
 *                    present pl_ratror: pins the ratror**2 depth
 *                    fallback. Also the curated KNOWN_ANOMALIES seed.
 *   EPIC 201862715 — single CONFIRMED with a populated pl_trandep
 *                    (1.87 PERCENT = 18,700 ppm), pinning the primary
 *                    depth path and the percent->ppm conversion.
 *   EPIC 201505350 — K2-18, 3 CONFIRMED rows where pl_trandep AND
 *                    pl_ratror are both NULL on two of them: pins the
 *                    "no depth term at all" fallback.
 *
 * Run only to refreeze after an INTENTIONAL contract change:
 *   node --import ./scripts/register-ts-resolver.mjs scripts/capture-k2-fixtures.mjs
 *
 * Then re-verify the frozen row counts / dispositions / depth units by
 * hand before updating the test expectations.
 */
import { promises as fs } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { K2_TAP_COLUMNS } from '../src/lib/externalEndpoints.ts'

const TAP = 'https://exoplanetarchive.ipac.caltech.edu/TAP/sync'

/**
 * @description Columns the /api/k2 route selects. Imported from the single
 * source of truth rather than retyped, so a fixture can never be frozen
 * against a different column set than production requests.
 */
const K2_COLS = K2_TAP_COLUMNS

/**
 * @description Fixtures to capture. The ADQL keeps `default_flag=1` (as
 * production does) but applies NO disposition filter, so excluded rows
 * are present in the frozen data — that is what lets the test exercise
 * the route's filter.
 */
const TARGETS = [
  {
    file: 'k2-multi-EPIC205703094.json',
    adql: `select ${K2_COLS} from k2pandc where default_flag=1 and epic_hostname='EPIC 205703094' order by epic_candname`,
    note: '2 kept + 1 FALSE POSITIVE, one host (filter + dedup)',
  },
  {
    file: 'k2-multi-EPIC210965800.json',
    adql: `select ${K2_COLS} from k2pandc where default_flag=1 and epic_hostname='EPIC 210965800' order by epic_candname`,
    note: '1 CONFIRMED + 5 CANDIDATE, one host (highest score wins)',
  },
  {
    file: 'k2-single-EPIC201637175.json',
    adql: `select ${K2_COLS} from k2pandc where default_flag=1 and epic_hostname='EPIC 201637175' order by epic_candname`,
    note: 'K2-22: single CONFIRMED, NULL pl_trandep -> pl_ratror fallback; also the curated seed',
  },
  {
    file: 'k2-single-EPIC201862715.json',
    adql: `select ${K2_COLS} from k2pandc where default_flag=1 and epic_hostname='EPIC 201862715' order by epic_candname`,
    note: 'single CONFIRMED, pl_trandep 1.87 PERCENT (= 18,700 ppm): primary depth path',
  },
  {
    file: 'k2-nodepth-EPIC201505350.json',
    adql: `select ${K2_COLS} from k2pandc where default_flag=1 and epic_hostname='EPIC 201505350' order by epic_candname`,
    note: 'K2-18: 3 CONFIRMED; two rows have NULL pl_trandep AND NULL pl_ratror (no-depth-term fallback)',
  },
]

const OUT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', 'src', 'lib', '__tests__', 'fixtures', 'k2',
)

/**
 * @description Fetches one TAP JSON array. Throws on network/HTTP failure —
 * a fixture capture must not silently freeze an error body.
 * @param adql ADQL query text.
 * @returns Parsed JSON array of TAP rows.
 */
async function fetchTapJson(adql) {
  const url = `${TAP}?query=${encodeURIComponent(adql)}&format=json`
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) })
  const text = await res.text()
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
  const rows = JSON.parse(text)
  if (!Array.isArray(rows)) throw new Error(`expected a JSON array, got: ${text.slice(0, 200)}`)
  return rows
}

async function main() {
  console.log(`Capturing ${TARGETS.length} K2 fixtures → ${OUT_DIR}\n`)
  await fs.mkdir(OUT_DIR, { recursive: true })
  for (const t of TARGETS) {
    const rows = await fetchTapJson(t.adql)
    const payload = {
      capturedAt: new Date().toISOString(),
      mission: 'K2',
      note: t.note,
      adql: t.adql,
      rows,
    }
    await fs.writeFile(path.join(OUT_DIR, t.file), JSON.stringify(payload, null, 1) + '\n', 'utf8')
    const disp = rows.map(r => r.disposition).join(', ')
    console.log(`✓ ${t.file}: ${rows.length} rows [${disp}]`)
  }
  console.log('\nDone. Re-verify by hand before updating test expectations.')
}

await main()
