/**
 * @description Route-level tests for the KOI, TOI and K2 catalog handlers —
 * exercising the ACTUAL `GET` route functions (not just the
 * `catalogCache.ts` helper) to pin two things end to end:
 *
 * 1. TTL + stale-while-revalidate wiring:
 *   - a FRESH cache entry is served straight from disk with no TAP fetch
 *     and no `stale` flag;
 *   - a STALE entry (past the route's TTL) is served immediately WITH
 *     `stale: true` while a background TAP refresh fires (deduped);
 *   - the routes' different TTLs are each respected — an entry aged
 *     between 24 h and 7 days is STALE for TOI (24 h TTL) but still FRESH
 *     for KOI and K2 (7-day TTL each).
 *
 * 2. Host-star DEDUP, against the real multi-row-per-host shape NASA
 *    returns (frozen in `src/lib/__tests__/fixtures/koitoi/`) — the debt
 *    tracked since the 2026-07-20 sprint, i.e. the coverage the merge-side
 *    `assertUniqueByHostStar()` mitigation was built around but never had.
 *    Two layers are exercised together so they are proven to agree:
 *    the ROUTE's disposition filter (`parseTapRow` drops FALSE POSITIVE /
 *    FA etc. and stamps `KIC{kepid}` / `TIC{tid}`) and the FETCH-side dedup
 *    in `fetchKOICatalog` / `fetchTOICatalog` (collapse to one row per host
 *    id). Deduped rows are then run through the real merge functions and
 *    their `assertUniqueByHostStar()` is asserted NOT to fire.
 *    DEDUP KEY (verified in code, C-DEDUP.3): both the fetch dedup and the
 *    merge assertion key on `row.id` = `KIC{kepid}` / `TIC{tid}`, the
 *    host-star catalog id — not the per-candidate name.
 *
 * These live in ONE file (not three) on purpose: the routes hardcode fixed
 * cache filenames (`koi-catalog.json` / `toi-catalog.json` /
 * `k2-catalog.json`), and `node --test` runs separate files CONCURRENTLY —
 * so a second file touching those same fixed paths races this one on disk
 * (observed: the fresh-cache test intermittently failed). Same-file tests
 * run sequentially, sharing the one backup/restore, which removes the
 * race. This is why the K2 route tests (issue #35 phase 3) were added
 * HERE rather than in a new `k2Route.route.test.ts`.
 *
 * The routes hardcode their cache file path under the OS temp dir; these
 * tests write that exact file with a controlled `fetchedAt`, stub
 * `globalThis.fetch`, and back up / restore any pre-existing cache so the
 * developer's real cache is untouched.
 *
 * Run via `npm run test:routes` (uses the route-test resolver, which maps
 * `@/…` and shims `next/server`).
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { readFileSync } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { GET as koiGET } from '@/app/api/koi/route'
import { GET as toiGET } from '@/app/api/toi/route'
import { GET as k2GET } from '@/app/api/k2/route'
import {
  fetchKOICatalog, fetchTOICatalog, fetchK2Catalog,
  mergeKoiIntoHipparcos, mergeToiIntoCatalog, mergeK2IntoCatalog,
  scoreFromK2,
} from '@/lib/starCatalog'

const CACHE_DIR = path.join(os.tmpdir(), 'stellar-cache')
const KOI_FILE = path.join(CACHE_DIR, 'koi-catalog.json')
const TOI_FILE = path.join(CACHE_DIR, 'toi-catalog.json')
const K2_FILE = path.join(CACHE_DIR, 'k2-catalog.json')

const HOUR = 3600 * 1000
const DAY = 24 * HOUR

/** @description A minimal KOI cache row (only the fields the route reads back verbatim). */
const KOI_ROW = { id: 'KIC1', name: 'K00001.01', ra: 290, dec: 44, disposition: 'CONFIRMED', period: 3, depth: 500, duration: 4, score: 0.9 }
/** @description A minimal TOI cache row. */
const TOI_ROW = { id: 'TIC1', name: 'TOI 1.01', ra: 100, dec: -20, disposition: 'PC', period: 5, depth: 800, duration: 3, magnitude: 10 }
/** @description A minimal K2 cache row (depth in PERCENT, as `k2pandc` reports it). */
const K2_ROW = { id: 'EPIC200000001', name: 'EPIC 200000001.01', ra: 170, dec: 2, disposition: 'CANDIDATE', period: 8, depthPercent: 0.5, radiusRatio: 0.07, duration: 3, magnitude: 12 }

/** @description Saves a file's contents (or null if absent) for later restore. */
async function backup(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return null
  }
}

/** @description Restores (or deletes) a file to a previously backed-up state. */
async function restore(file: string, saved: string | null): Promise<void> {
  if (saved === null) {
    await fs.rm(file, { force: true })
  } else {
    await fs.writeFile(file, saved, 'utf8')
  }
}

/** @description Writes a cache file with rows and an explicit fetchedAt age. */
async function writeCache(file: string, rows: unknown[], ageMs: number): Promise<void> {
  await fs.mkdir(CACHE_DIR, { recursive: true })
  await fs.writeFile(file, JSON.stringify({ fetchedAt: Date.now() - ageMs, rows }), 'utf8')
}

/**
 * @description Fetch stub that records whether it was called and returns a
 * fresh TAP-shaped payload. KOI TAP returns an array of row objects; the
 * route's `fetchFromTap` parses those. For these tests we only care
 * WHETHER a background refresh fired, so a small valid payload suffices.
 */
class FetchRecorder {
  called = 0
  private original = globalThis.fetch
  install(rows: unknown[]): void {
    this.called = 0
    globalThis.fetch = (async () => {
      this.called++
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
  }
  restore(): void {
    globalThis.fetch = this.original
  }
}

/** @description Yields to the microtask/timer queue so a fire-and-forget background refresh can settle. */
async function settle(): Promise<void> {
  await new Promise(r => setTimeout(r, 20))
}

let savedKoi: string | null = null
let savedToi: string | null = null
let savedK2: string | null = null
const fetchStub = new FetchRecorder()

before(async () => {
  savedKoi = await backup(KOI_FILE)
  savedToi = await backup(TOI_FILE)
  savedK2 = await backup(K2_FILE)
})
after(async () => {
  await restore(KOI_FILE, savedKoi)
  await restore(TOI_FILE, savedToi)
  await restore(K2_FILE, savedK2)
})
beforeEach(() => {
  // TAP row objects the routes can parse into ≥1 row (so a refresh "succeeds").
  fetchStub.install([
    { kepid: 2, kepoi_name: 'K00002.01', ra: 291, dec: 45, koi_disposition: 'CONFIRMED', koi_period: 4, koi_depth: 600, koi_duration: 3, koi_score: 0.8 },
    { tid: 2, toi: '2.01', ra: 101, dec: -21, tfopwg_disp: 'PC', pl_orbper: 6, pl_trandep: 900, pl_trandurh: 2, st_tmag: 11 },
    { epic_hostname: 'EPIC 200000002', epic_candname: 'EPIC 200000002.01', disposition: 'CANDIDATE', default_flag: 1, pl_orbper: 9, pl_trandep: 0.4, pl_trandur: 2, pl_ratror: 0.06, sy_kepmag: 12, ra: 171, dec: 3 },
  ])
})
afterEach(async () => {
  await settle() // let any background revalidation finish before the next test swaps the cache
  fetchStub.restore()
})

describe('KOI route — TTL + stale-while-revalidate', () => {
  it('serves a FRESH cache entry from disk with no TAP fetch and no stale flag', async () => {
    await writeCache(KOI_FILE, [KOI_ROW], 1 * HOUR) // 1h old ≪ 7-day TTL
    const res = await koiGET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.rows.length, 1)
    assert.equal(body.stale, undefined, 'a fresh entry is not flagged stale')
    assert.equal(fetchStub.called, 0, 'no background refresh for a fresh entry')
  })

  it('serves a STALE entry immediately with stale:true and fires a background refresh', async () => {
    await writeCache(KOI_FILE, [KOI_ROW], 10 * DAY) // 10d old > 7-day TTL
    const res = await koiGET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, true, 'past-TTL entry is flagged stale')
    assert.equal(body.rows.length, 1, 'stale data is still served immediately')
    await settle()
    assert.equal(fetchStub.called, 1, 'exactly one background TAP refresh fired')
  })
})

describe('TOI route — TTL + stale-while-revalidate', () => {
  it('serves a FRESH cache entry from disk with no TAP fetch and no stale flag', async () => {
    await writeCache(TOI_FILE, [TOI_ROW], 1 * HOUR) // 1h old ≪ 24h TTL
    const res = await toiGET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, undefined)
    assert.equal(fetchStub.called, 0)
  })

  it('serves a STALE entry immediately with stale:true and fires a background refresh', async () => {
    await writeCache(TOI_FILE, [TOI_ROW], 2 * DAY) // 2d old > 24h TTL
    const res = await toiGET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, true)
    await settle()
    assert.equal(fetchStub.called, 1)
  })
})

describe('K2 route — TTL + stale-while-revalidate', () => {
  it('serves a FRESH cache entry from disk with no TAP fetch and no stale flag', async () => {
    await writeCache(K2_FILE, [K2_ROW], 1 * HOUR) // 1h old ≪ 7-day TTL
    const res = await k2GET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.rows.length, 1)
    assert.equal(body.stale, undefined, 'a fresh entry is not flagged stale')
    assert.equal(fetchStub.called, 0, 'no background refresh for a fresh entry')
  })

  it('serves a STALE entry immediately with stale:true and fires a background refresh', async () => {
    await writeCache(K2_FILE, [K2_ROW], 10 * DAY) // 10d old > 7-day TTL
    const res = await k2GET()
    const body = await res.json()
    assert.equal(body.source, 'cached')
    assert.equal(body.stale, true, 'past-TTL entry is flagged stale')
    assert.equal(body.rows.length, 1, 'stale data is still served immediately')
    await settle()
    assert.equal(fetchStub.called, 1, 'exactly one background TAP refresh fired')
  })
})

describe('the three routes honor their OWN TTLs (K2 + KOI 7 days vs TOI 24 hours)', () => {
  it('an entry aged 3 days is FRESH for KOI and K2 (7-day TTL) but STALE for TOI (24h TTL)', async () => {
    // Write ALL caches at the same 3-day age.
    await writeCache(KOI_FILE, [KOI_ROW], 3 * DAY)
    await writeCache(TOI_FILE, [TOI_ROW], 3 * DAY)
    await writeCache(K2_FILE, [K2_ROW], 3 * DAY)

    const koiBody = await (await koiGET()).json()
    assert.equal(koiBody.stale, undefined, 'KOI: 3 days < 7-day TTL → fresh')

    const toiBody = await (await toiGET()).json()
    assert.equal(toiBody.stale, true, 'TOI: 3 days > 24h TTL → stale')

    const k2Body = await (await k2GET()).json()
    assert.equal(k2Body.stale, undefined, 'K2: 3 days < 7-day TTL → fresh (K2 stopped observing in 2018)')
  })
})

/* ────────────────────────── host-star dedup ────────────────────────── */

const FIXDIR = path.join(import.meta.dirname, '..', '..', '..', 'lib', '__tests__', 'fixtures', 'koitoi')

/** @description Loads a frozen fixture's raw TAP rows array. */
function tapRows(file: string): unknown[] {
  return JSON.parse(readFileSync(path.join(FIXDIR, file), 'utf8')).rows
}

const KOI_MULTI = tapRows('koi-multi-KIC3832474.json') // 3 CONFIRMED + 2 FALSE POSITIVE
const KOI_SINGLE = tapRows('koi-single-KIC10666592.json') // single CONFIRMED (HAT-P-7)
const TOI_MULTI = tapRows('toi-multi-TIC29781292.json') // 3 CP + 1 FA
const TOI_SINGLE = tapRows('toi-single-TIC25155310.json') // single KP (WASP-126)

const K2FIXDIR = path.join(import.meta.dirname, '..', '..', '..', 'lib', '__tests__', 'fixtures', 'k2')
/** @description Loads a frozen K2 fixture's raw TAP rows array. */
function k2TapRows(file: string): unknown[] {
  return JSON.parse(readFileSync(path.join(K2FIXDIR, file), 'utf8')).rows
}
const K2_MULTI_FP = k2TapRows('k2-multi-EPIC205703094.json')   // 2 CANDIDATE + 1 FALSE POSITIVE
const K2_MULTI_MIX = k2TapRows('k2-multi-EPIC210965800.json')  // 1 CONFIRMED + 5 CANDIDATE
const K2_SEED = k2TapRows('k2-single-EPIC201637175.json')      // K2-22, CONFIRMED, null trandep
const K2_DEPTH = k2TapRows('k2-single-EPIC201862715.json')     // CONFIRMED, trandep 1.87 PERCENT
const K2_NODEPTH = k2TapRows('k2-nodepth-EPIC201505350.json')  // K2-18, rows with neither depth source

/**
 * @description Installs a `globalThis.fetch` stub returning `body` as a
 * JSON response. Used two ways: to feed the route a raw TAP JSON array,
 * and to feed `fetchKOICatalog`/`fetchTOICatalog` a route-shaped
 * `{source, rows}` body. Restored by the file-wide `afterEach`.
 * @param body The JSON payload to serve for any fetch.
 */
function installJsonFetch(body: unknown): void {
  fetchStub.restore()
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
}

/**
 * @description Runs a raw TAP fixture through the real KOI route GET,
 * returning the parsed body. Clears the cache FIRST because the route
 * writes a cache on success — without this a second call in one test would
 * be served the first call's cached rows instead of the new fixture.
 * @param rawTap Raw TAP rows to serve as the upstream response.
 * @returns Parsed route response (`source` + filtered/shaped `rows`).
 */
async function runKoiRoute(rawTap: unknown[]): Promise<{ source: string; rows: Array<Record<string, unknown>> }> {
  await fs.rm(KOI_FILE, { force: true })
  installJsonFetch(rawTap)
  return (await koiGET()).json()
}
/**
 * @description TOI counterpart of `runKoiRoute`.
 * @param rawTap Raw TAP rows to serve as the upstream response.
 * @returns Parsed route response.
 */
async function runToiRoute(rawTap: unknown[]): Promise<{ source: string; rows: Array<Record<string, unknown>> }> {
  await fs.rm(TOI_FILE, { force: true })
  installJsonFetch(rawTap)
  return (await toiGET()).json()
}

/**
 * @description K2 counterpart of `runKoiRoute` (issue #35 phase 3).
 * @param rawTap Raw TAP rows to serve as the upstream response.
 * @returns Parsed route response.
 */
async function runK2Route(rawTap: unknown[]): Promise<{ source: string; rows: Array<Record<string, unknown>> }> {
  await fs.rm(K2_FILE, { force: true })
  installJsonFetch(rawTap)
  return (await k2GET()).json()
}

/** @description Captures console.error lines during `fn` — the channel `assertUniqueByHostStar` logs on. */
async function captureErrors(fn: () => void | Promise<void>): Promise<string[]> {
  const lines: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')) }
  try { await fn() } finally { console.error = original }
  return lines
}

describe('KOI dedup — real multi-candidate host (KIC 3832474)', () => {
  it('route filters excluded dispositions: 3 CONFIRMED survive, 2 FALSE POSITIVE dropped', async () => {
    const body = await runKoiRoute(KOI_MULTI)
    assert.equal(body.source, 'real')
    assert.equal(body.rows.length, 3, 'only CONFIRMED/CANDIDATE rows survive the route filter')
    for (const r of body.rows) {
      assert.equal(r.disposition, 'CONFIRMED')
      assert.equal(r.id, 'KIC3832474', 'host-star id stamped as KIC{kepid}')
    }
    assert.ok(!body.rows.some(r => r.disposition === 'FALSE POSITIVE'), 'the FALSE POSITIVE rows are gone')
  })

  it('fetchKOICatalog collapses the 3 surviving rows to ONE host entry', async () => {
    const routeBody = await runKoiRoute(KOI_MULTI)
    installJsonFetch(routeBody)
    const { rows, source } = await fetchKOICatalog()
    assert.equal(source, 'real')
    assert.equal(rows.length, 1, 'three KOIs on one host → one deduped entry')
    assert.equal(rows[0].id, 'KIC3832474')
    // Highest koi_score wins: .01 = 1.0 (vs .02 0.745, .03 null→0).
    assert.equal(rows[0].score, 1, 'the highest-scoring candidate is the survivor')
  })

  it('the deduped rows do NOT trip the merge-side assertUniqueByHostStar', async () => {
    const routeBody = await runKoiRoute(KOI_MULTI)
    installJsonFetch(routeBody)
    const { rows } = await fetchKOICatalog()
    const errs = await captureErrors(() => { mergeKoiIntoHipparcos([], rows) })
    assert.deepEqual(errs, [], 'fetch-side dedup and merge-side assertion agree: no INVARIANT VIOLATED log')
  })
})

describe('KOI dedup — single-candidate host (KIC 10666592) is untouched', () => {
  it('one candidate stays one entry and does not merge with an unrelated host', async () => {
    // Route each host separately (as production does across the catalog),
    // then dedup the union — the single host must remain distinct.
    const multiBody = await runKoiRoute(KOI_MULTI)
    const singleBody = await runKoiRoute(KOI_SINGLE)
    installJsonFetch({ source: 'real', rows: [...multiBody.rows, ...singleBody.rows], fetchedAt: Date.now() })
    const { rows } = await fetchKOICatalog()
    const ids = rows.map(r => r.id).sort()
    assert.deepEqual(ids, ['KIC10666592', 'KIC3832474'], 'two distinct hosts stay two entries')
    const single = rows.find(r => r.id === 'KIC10666592')!
    assert.equal(single.name, 'K00002.01', 'the lone candidate is unchanged, not merged into the other host')
  })
})

describe('TOI dedup — real multi-candidate host (TIC 29781292)', () => {
  it('route filters the excluded FA disposition: 3 CP survive, 1 FA dropped', async () => {
    const body = await runToiRoute(TOI_MULTI)
    assert.equal(body.source, 'real')
    assert.equal(body.rows.length, 3, 'only CP/KP/PC rows survive the route filter')
    for (const r of body.rows) {
      assert.equal(r.disposition, 'CP')
      assert.equal(r.id, 'TIC29781292', 'host-star id stamped as TIC{tid}')
    }
    assert.ok(!body.rows.some(r => r.disposition === 'FA'), 'the FA row is filtered out')
  })

  it('fetchTOICatalog collapses the 3 surviving rows to ONE host entry', async () => {
    const routeBody = await runToiRoute(TOI_MULTI)
    installJsonFetch(routeBody)
    const { rows, source } = await fetchTOICatalog()
    assert.equal(source, 'real')
    assert.equal(rows.length, 1, 'three TOIs on one host → one deduped entry')
    assert.equal(rows[0].id, 'TIC29781292')
  })

  it('the deduped rows do NOT trip the merge-side assertUniqueByHostStar', async () => {
    const routeBody = await runToiRoute(TOI_MULTI)
    installJsonFetch(routeBody)
    const { rows } = await fetchTOICatalog()
    const errs = await captureErrors(() => { mergeToiIntoCatalog([], rows) })
    assert.deepEqual(errs, [], 'fetch-side dedup and merge-side assertion agree: no INVARIANT VIOLATED log')
  })
})

describe('TOI dedup — single-candidate host (TIC 25155310) is untouched', () => {
  it('one candidate stays one entry and does not merge with an unrelated host', async () => {
    const multiBody = await runToiRoute(TOI_MULTI)
    const singleBody = await runToiRoute(TOI_SINGLE)
    installJsonFetch({ source: 'real', rows: [...multiBody.rows, ...singleBody.rows], fetchedAt: Date.now() })
    const { rows } = await fetchTOICatalog()
    const ids = rows.map(r => r.id).sort()
    assert.deepEqual(ids, ['TIC25155310', 'TIC29781292'], 'two distinct hosts stay two entries')
  })
})

describe('dedup cross-check — the frozen raw fixtures actually contain excluded rows', () => {
  it('KOI multi fixture carries FALSE POSITIVE rows for the same host (else the filter test is vacuous)', () => {
    const rows = KOI_MULTI as Array<Record<string, unknown>>
    const dispositions = rows.map(r => r.koi_disposition)
    assert.ok(dispositions.includes('FALSE POSITIVE'), 'fixture must include an excluded disposition')
    assert.ok(dispositions.filter(d => d === 'CONFIRMED').length >= 2, 'and multiple kept rows')
    assert.equal(new Set(rows.map(r => r.kepid)).size, 1, 'all one host')
  })
  it('TOI multi fixture carries an excluded (FA) row for the same host', () => {
    const rows = TOI_MULTI as Array<Record<string, unknown>>
    assert.ok(rows.map(r => r.tfopwg_disp).includes('FA'), 'fixture must include an excluded disposition')
    assert.equal(new Set(rows.map(r => r.tid)).size, 1, 'all one host')
  })
})

/* ───────────────────── K2 (issue #35 phase 3) ───────────────────── */

describe('K2 route — disposition filter + EPIC host id (EPIC 205703094)', () => {
  it('drops the FALSE POSITIVE row and stamps the host id as EPIC{digits}', async () => {
    const body = await runK2Route(K2_MULTI_FP)
    assert.equal(body.source, 'real')
    assert.equal(body.rows.length, 2, 'only CONFIRMED/CANDIDATE rows survive the route filter')
    for (const r of body.rows) {
      assert.equal(r.disposition, 'CANDIDATE')
      assert.equal(r.id, 'EPIC205703094', 'host-star id stamped from epic_hostname, not epic_candname')
    }
    assert.ok(!body.rows.some(r => r.disposition === 'FALSE POSITIVE'), 'the FALSE POSITIVE row is gone')
  })

  it('keeps the per-candidate name while keying on the host', async () => {
    const body = await runK2Route(K2_MULTI_FP)
    const names = body.rows.map(r => r.name).sort()
    assert.deepEqual(names, ['EPIC 205703094.01', 'EPIC 205703094.02'])
  })

  it('rejects a row whose epic_hostname carries no 9-digit EPIC id', async () => {
    // The two real 8-digit engineering-campaign ids measured live
    // (EPIC 60021410 = HIP 116454, EPIC 60017806 = WASP-28) plus a
    // null hostname: all three must drop, because an 8-digit EPIC has
    // no ktwo<9-digit>-cNN_llc.fits product to plot.
    const body = await runK2Route([
      { epic_hostname: 'EPIC 60021410', epic_candname: null, disposition: 'CONFIRMED', default_flag: 1, pl_trandep: 1, pl_ratror: 0.1, ra: 1, dec: 1 },
      { epic_hostname: 'EPIC 60017806', epic_candname: null, disposition: 'CONFIRMED', default_flag: 1, pl_trandep: 1.3396, pl_ratror: null, ra: 2, dec: 2 },
      { epic_hostname: null, epic_candname: null, disposition: 'CANDIDATE', default_flag: 1, pl_trandep: 0, pl_ratror: 0, ra: 3, dec: 3 },
      { epic_hostname: 'EPIC 201637175', epic_candname: 'EPIC 201637175.01', disposition: 'CONFIRMED', default_flag: 1, pl_trandep: null, pl_ratror: 0.0366, ra: 169.4827046, dec: 2.6190363 },
    ])
    assert.equal(body.rows.length, 1, 'only the 9-digit EPIC survives')
    assert.equal(body.rows[0].id, 'EPIC201637175')
  })

  it('passes pl_trandep through in PERCENT, unconverted (the route is transport only)', async () => {
    const body = await runK2Route(K2_DEPTH)
    assert.equal(body.rows.length, 1)
    assert.equal(body.rows[0].depthPercent, 1.87, 'raw percent value, not ppm')
    assert.equal(body.rows[0].magnitude, 10.247, 'sy_kepmag carried through')
  })
})

describe('K2 dedup — real multi-candidate host (EPIC 210965800: 1 CONFIRMED + 5 CANDIDATE)', () => {
  it('fetchK2Catalog collapses six candidates to ONE host entry', async () => {
    const routeBody = await runK2Route(K2_MULTI_MIX)
    assert.equal(routeBody.rows.length, 6, 'all six are kept dispositions')
    installJsonFetch(routeBody)
    const { rows, source } = await fetchK2Catalog()
    assert.equal(source, 'real')
    assert.equal(rows.length, 1, 'six K2 candidates on one host → one deduped entry')
    assert.equal(rows[0].id, 'EPIC210965800')
  })

  it('the CONFIRMED candidate wins the dedup via its 0.2 confirmation bonus', async () => {
    const routeBody = await runK2Route(K2_MULTI_MIX)
    installJsonFetch(routeBody)
    const { rows } = await fetchK2Catalog()
    // .01 is the only CONFIRMED row; its depth comes from ratror
    // (0.036763² ≈ 1,352 ppm → 0.068) + 0.2 = 0.268. The best CANDIDATE
    // is .04 (trandep 0.0872% = 872 ppm → 0.0436), so CONFIRMED wins.
    assert.equal(rows[0].name, 'EPIC 210965800.01', 'the CONFIRMED candidate is the survivor')
    assert.ok(scoreFromK2(rows[0]) > 0.2, 'and it carries the confirmation bonus')
  })

  it('the deduped rows do NOT trip the merge-side assertUniqueByHostStar', async () => {
    const routeBody = await runK2Route(K2_MULTI_MIX)
    installJsonFetch(routeBody)
    const { rows } = await fetchK2Catalog()
    const errs = await captureErrors(() => { mergeK2IntoCatalog([], rows) })
    assert.deepEqual(errs.filter(l => l.includes('INVARIANT VIOLATED')), [], 'no INVARIANT VIOLATED log')
  })

  it('two distinct hosts stay two entries', async () => {
    const multi = await runK2Route(K2_MULTI_MIX)
    const seed = await runK2Route(K2_SEED)
    installJsonFetch({ source: 'real', rows: [...multi.rows, ...seed.rows], fetchedAt: Date.now() })
    const { rows } = await fetchK2Catalog()
    assert.deepEqual(rows.map(r => r.id).sort(), ['EPIC201637175', 'EPIC210965800'])
  })
})

describe('K2 dedup cross-check — the frozen raw fixtures contain what the tests assume', () => {
  it('the multi/FP fixture really carries a FALSE POSITIVE for one host (else the filter test is vacuous)', () => {
    const rows = K2_MULTI_FP as Array<Record<string, unknown>>
    assert.ok(rows.map(r => r.disposition).includes('FALSE POSITIVE'), 'fixture must include an excluded disposition')
    assert.equal(new Set(rows.map(r => r.epic_hostname)).size, 1, 'all one host')
  })
  it('the mixed fixture really carries >1 kept candidate on one host', () => {
    const rows = K2_MULTI_MIX as Array<Record<string, unknown>>
    assert.ok(rows.length >= 2, 'multiple candidates')
    assert.equal(new Set(rows.map(r => r.epic_hostname)).size, 1, 'all one host')
    assert.ok(rows.map(r => r.disposition).includes('CONFIRMED'), 'and at least one CONFIRMED')
  })
  it('every fixture row is default_flag=1 (production filters on it in the QUERY, not the parser)', () => {
    for (const set of [K2_MULTI_FP, K2_MULTI_MIX, K2_SEED, K2_DEPTH, K2_NODEPTH]) {
      for (const r of set as Array<Record<string, unknown>>) {
        assert.equal(r.default_flag, 1)
      }
    }
  })
  it('the no-depth fixture really has rows with NEITHER pl_trandep NOR pl_ratror', () => {
    const rows = K2_NODEPTH as Array<Record<string, unknown>>
    const bare = rows.filter(r => !r.pl_trandep && !r.pl_ratror)
    assert.ok(bare.length >= 1, 'at least one row exercises the no-depth-term fallback')
  })
})
