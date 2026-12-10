/**
 * @description External-dependency health check. Probes the TEN
 * external contracts the app relies on, using the EXACT endpoint
 * constants and URL builders the production API routes use (imported
 * from `src/lib/externalEndpoints.ts`), so a contract change at any
 * provider — an endpoint move, a renamed column, a schema change —
 * surfaces here instead of silently degrading the app to a fallback.
 *
 * Run with `npm run test:external-health`. This hits the live network and
 * is intentionally NOT part of `npm test` (which must stay offline and
 * fast). Exit code 0 = every contract served (PASS, or PASS WITH WARNING
 * when only a mirror serves it); 1 = one or more failed.
 *
 * The ten checks:
 *   1. VizieR (Hipparcos catalog)              — /api/stars. Probes the
 *      CDS primary and the CfA / IDIA mirrors in production order
 *      (`VIZIER_HOSTS`, issue #39), one status line per front.
 *   2. NASA Exoplanet Archive KOI (Kepler)     — /api/koi
 *   3. NASA Exoplanet Archive TOI (TESS)       — /api/toi
 *   4. MAST VO-TAP obscore (segment discovery) — /api/lightcurve, /api/centroid
 *   5. MAST archive FITS download (segment)    — /api/lightcurve
 *   6. TESS TPF URL derivation                 — /api/centroid (TESS
 *      path). The TPF URL is a derived naming pattern (`-s_lc.fits` →
 *      `-s_tp.fits`), not a documented MAST contract; it was monitored
 *      here BEFORE the TESS implementation landed and is load-bearing
 *      now.
 *   7. SIMBAD TAP identity resolution          — /api/identity. Verifies
 *      the JSON envelope (vs the VOTable XML error envelope SIMBAD
 *      returns for query errors even with FORMAT=json), the
 *      `main_id`/`ids` column names, and that Tabby's Star still
 *      resolves with its KIC and a TIC cross-identifier. Probes the CDS
 *      primary and the CfA mirror (`SIMBAD_HOSTS`, issue #39).
 *   8. Gaia DR3 TAP gaia_source                — /api/gaia. Resolves
 *      Tabby's source_id through the exact `gaiaSourceQueryUrl` builder
 *      and asserts a real `<TABLEDATA>` row with the columns the parser
 *      reads by name. Crucially it detects the C1 outage mode — an
 *      HTTP-200 body that is HTML/BINARY2/anything-but-tabular-VOTable —
 *      by requiring the parsed row, not by trusting the status code.
 *   9. MAST cone-search ADQL translation      — /api/lightcurve
 *      (on-demand path). Added after issue #34: the position-based
 *      rescue query had no probe, and MAST's translator was rejecting
 *      it with HTTP 400 (a multi-value `IN (…)` before the geometry
 *      term) while every on-demand click silently reported
 *      "unavailable". Asserts the query translates and executes.
 *  10. K2 mission light curves                — /api/lightcurve (EPIC
 *      ids, issue #35). Lists K2-22's K2 collection rows through the
 *      exact `mastTapQueryUrl('K2', …)` builder, keeps the mission PDC
 *      long-cadence file through the route's own `isPdcLightcurveUrl`
 *      filter, resolves it through `resolveSegmentDownloadUrl` (which
 *      must route a `mast:K2/` URI to the MAST Download API) and
 *      downloads it, asserting valid FITS with the TIME / PDCSAP_FLUX /
 *      SAP_QUALITY columns the K2 path reads.
 *
 * Each check verifies not just "reachable" but "still shaped how we
 * parse it" — the Hipparcos required columns, the `tid` TOI column, an
 * `access_url` in the MAST TAP response, and a valid FITS magic number
 * on the downloaded segment. Reachability alone is what let the VizieR
 * column rename go undetected; this checks the contract.
 */
import {
  VIZIER_HOSTS,
  VIZIER_HIP_COLUMNS,
  VIZIER_HIP_PROBE_MAX_ROWS,
  vizierHipUrl,
  SIMBAD_HOSTS,
  KOI_TAP_PROBE_URL,
  TOI_TAP_PROBE_URL,
  K2_TAP_PROBE_URL,
  mastTapQueryUrl,
  mastConeSearchUrl,
  MAST_CONE_TIMEOUT_MS,
  resolveSegmentDownloadUrl,
  MAST_HEALTH_PROBE_TARGET,
  TESS_TPF_HEALTH_PROBE_TARGET,
  deriveTessTpfUrl,
  simbadIdsQueryUrl,
  SIMBAD_HEALTH_PROBE_IDENTIFIER,
  gaiaSourceQueryUrl,
  GAIA_HEALTH_PROBE_SOURCE_ID,
  K2_HEALTH_PROBE_TARGET,
} from '../src/lib/externalEndpoints.ts'
import { isPdcLightcurveUrl } from '../src/lib/mastTargets.ts'
import { readMastLightcurveColumns } from '../src/lib/fitsReader.ts'
import { parseGaiaSourceVotable, isGaiaErrorEnvelope } from '../src/lib/gaiaSource.ts'

/** @description Per-check network timeout. Some of these services are slow cold. */
const TIMEOUT_MS = 60000

/** @description Probe position for the cone search: Tabby's Star (covered by Kepler). */
const MAST_CONE_PROBE_RA = 301.5642
const MAST_CONE_PROBE_DEC = 44.4567

/**
 * @description Runs one named check, catching any throw so a single
 * failure doesn't abort the remaining checks. Times the call.
 *
 * A check body may return either a plain detail string, or an object
 * `{ detail, warn?, lines? }`: `warn: true` = the contract IS served, but
 * only by a mirror (PASS WITH WARNING — does not fail the run); `lines` =
 * per-front status lines printed under the check (issue #39). A thrown
 * error may carry the same `lines` property so a FAIL still shows every
 * front's status.
 * @param name Human-readable check name.
 * @param fn Async check body; should throw on failure.
 * @returns Result record with pass/fail/warn, elapsed ms, a detail line,
 * and optional per-front lines.
 */
async function runCheck(name, fn) {
  const started = Date.now()
  try {
    const out = await fn()
    const result = typeof out === 'object' && out !== null ? out : { detail: out ?? '' }
    return { name, ok: true, warn: !!result.warn, ms: Date.now() - started, detail: result.detail ?? '', lines: result.lines ?? [] }
  } catch (e) {
    return {
      name,
      ok: false,
      warn: false,
      ms: Date.now() - started,
      detail: e instanceof Error ? e.message : String(e),
      lines: Array.isArray(e?.lines) ? e.lines : [],
    }
  }
}

/**
 * @description Classifies a non-data body (issue #39). The CDS outage page
 * is an HTML "Page unavailable — CDS" document served with HTTP 404; it is
 * an AVAILABILITY problem at that front (service degraded), not a contract
 * change, so it is named as such instead of a bare "HTTP 404".
 * @param status HTTP status.
 * @param body Response body text.
 * @returns A short reason string, or null when the body is not HTML.
 */
function describeHtmlOutage(status, body) {
  if (!/^\s*<(!doctype\s+html|html)\b/i.test(body) && !/<html[\s>]/i.test(body.slice(0, 2048))) return null
  const title = body.match(/<title>\s*([^<]*?)\s*<\/title>/i)?.[1] ?? 'untitled HTML page'
  return `service degraded: HTML outage page "${title}" (HTTP ${status})`
}

/**
 * @description Probes every front of a mirrored contract in production
 * order and folds the per-front outcomes into one check result:
 * primary OK → PASS; primary down but a mirror OK → PASS WITH WARNING;
 * no front OK → FAIL (thrown, carrying the per-front lines). Every front is
 * probed (not just until the first success) so the report always shows
 * primary AND mirror status on separate lines.
 * @param hosts Fronts in production order; the first is the primary.
 * @param probe Async `(host) => detail string`, throwing on failure.
 * @returns `{ detail, warn, lines }` for `runCheck`.
 */
async function probeFronts(hosts, probe) {
  const outcomes = []
  for (const [i, host] of hosts.entries()) {
    const started = Date.now()
    const role = i === 0 ? 'primary' : 'mirror'
    try {
      const detail = await probe(host)
      outcomes.push({ host, role, ok: true, ms: Date.now() - started, detail })
    } catch (e) {
      outcomes.push({ host, role, ok: false, ms: Date.now() - started, detail: e instanceof Error ? e.message : String(e) })
    }
  }
  const lines = outcomes.map(
    o => `${`${o.host.label} (${o.role})`.padEnd(16)} ${o.ok ? 'OK  ' : 'DOWN'} ${String(o.ms).padStart(6)}ms  ${o.detail}`,
  )
  const firstOk = outcomes.find(o => o.ok)
  if (!firstOk) {
    const err = new Error(`no front serves the contract (${outcomes.map(o => o.host.label).join(', ')} all down)`)
    err.lines = lines
    throw err
  }
  if (firstOk.role === 'primary') return { detail: `${firstOk.host.label}: ${firstOk.detail}`, lines }
  return {
    warn: true,
    detail: `primary DOWN — served by mirror ${firstOk.host.label}: ${firstOk.detail}`,
    lines,
  }
}

/** @description GETs a URL with the shared timeout, throwing on non-2xx. */
async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  return res
}

/**
 * @description Probes ONE VizieR front with the 5-row Hipparcos query,
 * applying the same per-front contract /api/stars enforces: HTTP OK, not an
 * HTML page, `text/tab-separated-values`, a header row EXACTLY equal to
 * `VIZIER_HIP_COLUMNS`, and at least one data row.
 * @param host One entry of `VIZIER_HOSTS`.
 * @returns A short success detail; throws with the failure reason.
 */
async function probeVizierHost(host) {
  const res = await fetch(vizierHipUrl(host.origin, VIZIER_HIP_PROBE_MAX_ROWS), {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const tsv = await res.text()
  const outage = describeHtmlOutage(res.status, tsv)
  if (outage) throw new Error(outage)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  // VizieR signals a server-side outage (backend DB down, etc.) with
  // `#INFO Error=...` / `#INFO QUERY_STATUS=ERROR` comment lines and an
  // error VOTable envelope. Distinguish that (upstream availability) from
  // a real contract change (header mismatch) so the report is actionable.
  if (/QUERY_STATUS=ERROR/.test(tsv) || /#INFO\s+Error=/.test(tsv)) {
    const errLine = tsv.split(/\r?\n/).find(l => /#INFO\s+Error=/.test(l)) ?? ''
    throw new Error(`VizieR upstream error (service degraded): ${errLine.replace(/^#INFO\s+Error=/, '').trim()}`)
  }
  const contentType = res.headers.get('content-type') ?? ''
  if (!/tab-separated-values/i.test(contentType)) {
    throw new Error(`content-type '${contentType || '<none>'}', not text/tab-separated-values`)
  }
  const lines = tsv.split(/\r?\n/).filter(l => l && !l.startsWith('#') && !l.startsWith('Content-') && !l.startsWith('DocumentRef'))
  const header = lines[0]?.split('\t').map(c => c.trim()) ?? []
  if (header.join('|') !== VIZIER_HIP_COLUMNS.join('|')) {
    throw new Error(`header [${header.join(', ')}] ≠ expected [${VIZIER_HIP_COLUMNS.join(', ')}] (contract change?)`)
  }
  const dataRows = lines.filter(l => /^\s*\d+\t/.test(l)).length
  if (dataRows === 0) throw new Error('header OK but 0 data rows')
  return `columns OK (${VIZIER_HIP_COLUMNS.join(', ')}), ${dataRows} probe rows`
}

/**
 * @description Check 1 — VizieR Hipparcos. Probes every front in
 * `VIZIER_HOSTS` (the production order: CDS, CfA, IDIA) with a 5-row query
 * built by the same `vizierHipUrl` /api/stars uses, and reports each
 * front's status on its own line. Fails only when NO front serves the
 * contract; passes with a warning when only a mirror does (issue #39).
 * Catches the class of failure (endpoint move → 404; column rename →
 * header mismatch) that silently pushed the app onto the synthetic
 * fallback in 2026-07, and recognizes the CDS HTML outage page as
 * "service degraded" rather than a bare 404.
 * @returns `{ detail, warn, lines }` for `runCheck`.
 */
async function checkVizier() {
  return probeFronts(VIZIER_HOSTS, probeVizierHost)
}

/**
 * @description Check 2 — NASA Exoplanet Archive KOI. One-row TAP probe
 * against the `cumulative` table; asserts a JSON array with the `kepid`
 * and `koi_disposition` fields the parser depends on.
 */
async function checkKoi() {
  const res = await get(KOI_TAP_PROBE_URL)
  const json = await res.json()
  if (!Array.isArray(json)) throw new Error('response was not a JSON array')
  if (json.length === 0) throw new Error('probe returned 0 rows')
  const row = json[0]
  for (const field of ['kepid', 'koi_disposition', 'koi_depth', 'ra', 'dec']) {
    if (!(field in row)) throw new Error(`row missing field '${field}'; keys: [${Object.keys(row).join(', ')}]`)
  }
  return `schema OK (${Object.keys(row).length} columns)`
}

/**
 * @description Check 3 — NASA Exoplanet Archive TOI. One-row TAP probe
 * against the `toi` table; asserts the `tid` column specifically, since
 * the historical `tic_id` mistake returns ORA-00904 and would break the
 * TOI merge. A malformed query returns an error object, not an array.
 */
async function checkToi() {
  const res = await get(TOI_TAP_PROBE_URL)
  const json = await res.json()
  if (!Array.isArray(json)) throw new Error(`response was not a JSON array (got ${JSON.stringify(json).slice(0, 120)})`)
  if (json.length === 0) throw new Error('probe returned 0 rows')
  const row = json[0]
  if (!('tid' in row)) throw new Error(`row missing 'tid' column; keys: [${Object.keys(row).join(', ')}]`)
  for (const field of ['toi', 'ra', 'dec', 'tfopwg_disp']) {
    if (!(field in row)) throw new Error(`row missing field '${field}'; keys: [${Object.keys(row).join(', ')}]`)
  }
  return `schema OK, 'tid' present`
}

/**
 * @description Check 11 — NASA Exoplanet Archive K2 candidates
 * (`k2pandc`, issue #35 phase 3). One-row TAP probe asserting the
 * columns /api/k2 parses BY NAME, so a rename surfaces here instead of
 * silently emptying the K2 counter:
 *   - `epic_hostname` — the host designation the route parses the EPIC
 *     id out of. Without it every row drops and the catalog reads 0.
 *   - `disposition` — spelled-out CONFIRMED/CANDIDATE, not KOI's
 *     `koi_disposition` nor TOI's `tfopwg_disp`.
 *   - `default_flag` — the one-row-per-planet selector. If this ever
 *     stopped filtering, every multi-reference host would multiply.
 *   - `pl_trandep` + `pl_ratror` — the two depth sources the score
 *     formula reads, in that priority.
 *
 * It also re-asserts the measured UNIT of `pl_trandep`: percent, not
 * ppm. A silent switch to ppm would not throw anywhere — it would just
 * make every K2 depth term saturate the 0.3 cap — so the probe checks
 * that any populated depth stays within the percent domain (≤ 100).
 */
async function checkK2Catalog() {
  const res = await get(K2_TAP_PROBE_URL)
  const json = await res.json()
  if (!Array.isArray(json)) throw new Error(`response was not a JSON array (got ${JSON.stringify(json).slice(0, 120)})`)
  if (json.length === 0) throw new Error('probe returned 0 rows')
  const row = json[0]
  for (const field of ['epic_hostname', 'disposition', 'default_flag', 'pl_trandep', 'pl_ratror', 'ra', 'dec']) {
    if (!(field in row)) throw new Error(`row missing field '${field}'; keys: [${Object.keys(row).join(', ')}]`)
  }
  const depth = row['pl_trandep']
  if (typeof depth === 'number' && Number.isFinite(depth) && depth > 100) {
    throw new Error(
      `pl_trandep=${depth} exceeds 100 — the column is documented as PERCENT; ` +
        'a switch to ppm would silently saturate every K2 depth score',
    )
  }
  return `schema OK, 'epic_hostname' + 'default_flag' present, pl_trandep in percent domain`
}

/**
 * @description Check 4 — MAST VO-TAP obscore discovery. Queries the
 * obscore view for a known Kepler target (Tabby's Star) using the exact
 * `mastTapQueryUrl` builder /api/lightcurve uses, and asserts the
 * response carries an `access_url` column with at least one PDC
 * `_llc.fits` row. Returns the first access_url so check 5 can reuse it.
 * @returns The resolved download URL of the first PDC segment (side data
 * for check 5), embedded in the detail string via a module-level stash.
 */
async function checkMastTap() {
  const res = await get(mastTapQueryUrl('Kepler', MAST_HEALTH_PROBE_TARGET))
  const json = await res.json()
  const info = json.info ?? json.metadata ?? []
  const cols = info.map(c => c.name)
  const iurl = cols.indexOf('access_url')
  if (iurl < 0) throw new Error(`response missing 'access_url' column; columns: [${cols.join(', ')}]`)
  const rows = json.data ?? []
  const llc = rows.map(r => String(r[iurl] ?? '')).filter(u => u.includes('_llc.fits'))
  if (llc.length === 0) throw new Error(`no _llc.fits PDC rows for ${MAST_HEALTH_PROBE_TARGET} (got ${rows.length} rows)`)
  // Stash the first segment URL for check 5.
  firstSegmentAccessUrl = llc[0]
  return `${llc.length} PDC quarters discoverable`
}

/** @description Cross-check state: first PDC access_url found by check 4. */
let firstSegmentAccessUrl = null

/**
 * @description Check 5 — MAST archive FITS download. Resolves the segment
 * URL discovered by check 4 (via the shared `resolveSegmentDownloadUrl`)
 * and downloads it, asserting the payload starts with the FITS magic
 * bytes `SIMPLE  =` — i.e. we can actually retrieve and would parse real
 * FITS, not an HTML error page. Skips (as a failure) if check 4 didn't
 * find a segment.
 */
async function checkMastDownload() {
  if (!firstSegmentAccessUrl) throw new Error('no segment URL from check 4 (MAST TAP check must pass first)')
  const dl = resolveSegmentDownloadUrl(firstSegmentAccessUrl)
  const res = await get(dl)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 2880) throw new Error(`downloaded only ${buf.length} bytes (FITS blocks are 2880)`)
  const magic = buf.subarray(0, 9).toString('ascii')
  if (magic !== 'SIMPLE  =') throw new Error(`payload is not FITS (first 9 bytes: ${JSON.stringify(magic)})`)
  return `FITS OK (${(buf.length / 1024).toFixed(0)} KB, valid header)`
}

/**
 * @description Check 6 — TESS TPF URL derivation (load-bearing for
 * /api/centroid's TESS path). Queries the TESS collection for a
 * known 2-min target, takes the first `-s_lc.fits` access_url, derives
 * the `_tp.fits` URL via the shared `deriveTessTpfUrl`, and confirms the
 * derived file EXISTS and is FITS — via a ranged GET (a full sector TPF
 * is ~47 MB; we only need the first block's magic bytes). Handles servers
 * that ignore Range by reading just the first chunk and cancelling.
 */
async function checkTessTpfDerivation() {
  const res = await get(mastTapQueryUrl('TESS', TESS_TPF_HEALTH_PROBE_TARGET))
  const json = await res.json()
  const cols = (json.info ?? []).map(c => c.name)
  const iurl = cols.indexOf('access_url')
  if (iurl < 0) throw new Error(`TESS TAP response missing 'access_url'; columns: [${cols.join(', ')}]`)
  const lcRow = (json.data ?? []).map(r => String(r[iurl] ?? '')).find(u => deriveTessTpfUrl(u) !== null)
  if (!lcRow) throw new Error(`no -s_lc.fits row for TIC ${TESS_TPF_HEALTH_PROBE_TARGET} to derive from`)
  const tpUrl = deriveTessTpfUrl(lcRow)
  const tpRes = await fetch(tpUrl, {
    headers: { Range: 'bytes=0-2879' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!tpRes.ok) throw new Error(`derived TPF URL → HTTP ${tpRes.status} (naming convention may have changed)`)
  // Read only the first chunk; a 200 (Range ignored) would otherwise pull ~47 MB.
  const reader = tpRes.body.getReader()
  let first = Buffer.alloc(0)
  while (first.length < 9) {
    const { done, value } = await reader.read()
    if (done) break
    first = Buffer.concat([first, Buffer.from(value)])
  }
  await reader.cancel().catch(() => {})
  const magic = first.subarray(0, 9).toString('ascii')
  if (magic !== 'SIMPLE  =') throw new Error(`derived TPF is not FITS (first 9 bytes: ${JSON.stringify(magic)})`)
  return `derivation OK (${lcRow.split('/').pop().replace(/^.*uri=/, '')} → _tp.fits exists, HTTP ${tpRes.status})`
}

/**
 * @description Check 7 — SIMBAD TAP identity resolution (load-bearing
 * for /api/identity). Resolves Tabby's Star through the exact
 * `simbadIdsQueryUrl` builder production uses and asserts the measured
 * contract: JSON envelope (a VOTable XML body = SIMBAD rejected the
 * query — reported as an upstream/query error, distinct from a column
 * rename), `main_id` + `ids` columns present BY NAME, ≥1 data row, and
 * the `ids` string still carrying `KIC 8462852` plus a `TIC ` entry
 * (cross-mission identifiers are the whole point of the feature).
 *
 * Probes every front in `SIMBAD_HOSTS` (production order: CDS, then the
 * CfA mirror) and reports each on its own line. Fails only when NO front
 * serves the contract; passes with a warning when only the mirror does
 * (issue #39).
 * @returns `{ detail, warn, lines }` for `runCheck`.
 */
async function checkSimbad() {
  return probeFronts(SIMBAD_HOSTS, probeSimbadHost)
}

/**
 * @description Probes ONE SIMBAD TAP front with the production identity
 * query for Tabby's Star (`simbadIdsQueryUrl` with that front's sync URL)
 * and asserts the measured contract (see `checkSimbad`). An HTML body at
 * any status is reported as "service degraded" (the CDS outage page).
 * @param host One entry of `SIMBAD_HOSTS`.
 * @returns A short success detail; throws with the failure reason.
 */
async function probeSimbadHost(host) {
  const res = await fetch(simbadIdsQueryUrl(SIMBAD_HEALTH_PROBE_IDENTIFIER, host.syncUrl), {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  const outage = describeHtmlOutage(res.status, text)
  if (outage) throw new Error(outage)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
  let json
  try {
    json = JSON.parse(text)
  } catch {
    const votableError = /QUERY_STATUS[^>]*ERROR/.test(text)
    throw new Error(
      votableError
        ? `SIMBAD rejected the query (VOTable error envelope): ${text.slice(0, 200)}`
        : `response was not JSON: ${text.slice(0, 200)}`,
    )
  }
  if (!Array.isArray(json.metadata) || !Array.isArray(json.data)) {
    throw new Error(`response missing metadata/data arrays; keys: [${Object.keys(json).join(', ')}]`)
  }
  const cols = json.metadata.map(c => c.name)
  for (const name of ['main_id', 'ids']) {
    if (!cols.includes(name)) throw new Error(`response missing '${name}' column; columns: [${cols.join(', ')}]`)
  }
  if (json.data.length === 0) {
    throw new Error(`0 rows for ${SIMBAD_HEALTH_PROBE_IDENTIFIER} (Tabby's Star should always resolve)`)
  }
  const ids = String(json.data[0][cols.indexOf('ids')] ?? '')
  if (!ids.includes('KIC 8462852')) throw new Error(`ids string lost 'KIC 8462852': ${ids.slice(0, 200)}`)
  if (!/(^|\|)TIC \d+/.test(ids)) throw new Error(`ids string has no TIC entry: ${ids.slice(0, 200)}`)
  return `identity OK (${ids.split('|').length} cross-ids, KIC + TIC present)`
}

/**
 * @description Check 8 — Gaia DR3 TAP `gaia_source` (load-bearing for
 * /api/gaia). Resolves Tabby's source_id through the exact
 * `gaiaSourceQueryUrl` builder production uses, then runs the REAL
 * `parseGaiaSourceVotable` engine parser on the body — so a schema change
 * (renamed/removed column) surfaces as a thrown parse error naming the
 * column, and the C1 OUTAGE mode surfaces too: Gaia serves downtime as
 * HTTP 200 + an HTML page, so this check must NOT trust the status code.
 * It deliberately does its own fetch (not the shared `get`, which throws
 * only on non-2xx) and asserts the body parses into a row with the trap
 * column populated (`phot_variable_flag = NOT_AVAILABLE` for Tabby), which
 * an HTML outage page or a BINARY2-serialized body could not do.
 */
async function checkGaia() {
  const res = await fetch(gaiaSourceQueryUrl(GAIA_HEALTH_PROBE_SOURCE_ID), {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  // Body-sniff BEFORE trusting status. An outage is 200 + HTML.
  if (isGaiaErrorEnvelope(text)) {
    throw new Error(`Gaia rejected the query (error envelope): ${text.slice(0, 160)}`)
  }
  if (!/<VOTABLE|<FIELD\b/i.test(text)) {
    const looksHtml = /<html/i.test(text)
    throw new Error(
      looksHtml
        ? `Gaia returned an HTTP-200 HTML page (outage), not VOTable: ${text.slice(0, 120)}`
        : `Gaia returned a non-VOTable body: ${text.slice(0, 160)}`,
    )
  }
  // Run the actual production parser — catches column-contract changes by name.
  const row = parseGaiaSourceVotable(text)
  if (row === null) {
    throw new Error(`0 rows for source_id ${GAIA_HEALTH_PROBE_SOURCE_ID} (Tabby's Star should always resolve)`)
  }
  if (row.photVariableFlag !== 'NOT_AVAILABLE') {
    // A strong signal the row we parsed is the wrong object or a changed
    // value — worth flagging loudly (Tabby's flag is a stable NOT_AVAILABLE).
    throw new Error(`unexpected phot_variable_flag for Tabby: ${JSON.stringify(row.photVariableFlag)} (expected NOT_AVAILABLE)`)
  }
  if (row.ruwe === null) throw new Error('ruwe came back null for Tabby (column contract change?)')
  return `gaia_source OK (RUWE ${row.ruwe.toFixed(3)}, flag ${row.photVariableFlag})`
}

/**
 * @description Check 9 — MAST cone-search ADQL translation (issue #34).
 * The on-demand rescue path (`/api/lightcurve` for any star without a
 * KIC/TIC id) resolves a target by POSITION, and that query is built by
 * `mastConeSearchUrl`. It had no probe here, which is exactly how it
 * broke silently: MAST's ADQL translator rejects the query with HTTP 400
 * whenever a multi-value predicate (`IN (…)`, or a parenthesized `OR`)
 * precedes the `CONTAINS(…)=1` geometry term. Every on-demand click then
 * fell through to "unavailable" (or synthetic, in dev) with nothing
 * failing loudly.
 *
 * Asserts the query TRANSLATES AND EXECUTES — a 400 here means the
 * clause-ordering contract regressed. It deliberately does NOT assert a
 * row count: an empty result is a legitimate answer (that patch of sky
 * was never observed), so requiring rows would make the check fail for a
 * reason unrelated to the contract. The probe uses Tabby's position,
 * which IS covered, so a zero-row result is still reported as a warning
 * in the detail string without failing.
 *
 * Uses `MAST_CONE_TIMEOUT_MS`, the SAME timeout /api/lightcurve applies
 * (issue #37). It used to allow 180 s here while production aborted at
 * 30 s, so a cone search answering in 59 s passed this check and failed
 * every user. A probe slower than production's budget now FAILS, naming
 * the timeout, because that is what users experience.
 */
async function checkMastConeSearch() {
  const url = mastConeSearchUrl(MAST_CONE_PROBE_RA, MAST_CONE_PROBE_DEC)
  let res
  let body
  try {
    // The body read is inside the try too: the abort can land mid-body.
    res = await fetch(url, { signal: AbortSignal.timeout(MAST_CONE_TIMEOUT_MS) })
    body = await res.text()
  } catch (e) {
    if (e instanceof Error && e.name === 'TimeoutError') {
      throw new Error(
        `no answer within the production timeout (${MAST_CONE_TIMEOUT_MS / 1000} s, MAST_CONE_TIMEOUT_MS) — ` +
          `/api/lightcurve would report 'timeout' for a cone-resolved star (issue #37)`,
      )
    }
    throw e
  }
  if (!res.ok) {
    // MAST reports ADQL translation failures as an XML VOTable envelope
    // even though we asked for FORMAT=json — surface its own words.
    const reason = body.match(/value="ERROR">\s*([\s\S]*?)\s*<\/INFO>/)?.[1]?.replace(/\s+/g, ' ')
    throw new Error(
      `HTTP ${res.status} — ${reason ?? body.slice(0, 120)}` +
        ` (issue #34: is the CONTAINS(...) geometry term still FIRST in the WHERE clause?)`,
    )
  }
  if (!body.trimStart().startsWith('{')) {
    throw new Error(`expected JSON, got ${body.slice(0, 80)}`)
  }
  const json = JSON.parse(body)
  const cols = (json.info ?? json.metadata ?? []).map(c => c.name)
  for (const required of ['obs_collection', 'target_name', 'access_url']) {
    if (!cols.includes(required)) {
      throw new Error(`response missing '${required}' column; columns: [${cols.join(', ')}]`)
    }
  }
  const rows = json.data ?? []
  return rows.length > 0
    ? `ADQL translated, ${rows.length} rows at the probe position`
    : 'ADQL translated OK (0 rows — probe position uncovered?)'
}

/**
 * @description Check 10 — K2 mission light curves (issue #35). Lists the
 * K2 collection for K2-22 (`K2_HEALTH_PROBE_TARGET`) with the production
 * builder, keeps the mission PDC long-cadence product with the route's own
 * filter (so a renamed product, or HLSPs leaking through, fails here), and
 * downloads it through `resolveSegmentDownloadUrl`, which must send the
 * `mast:K2/` URI to the MAST Download API. The file must be FITS and carry
 * TIME, PDCSAP_FLUX and SAP_QUALITY (the K2 quality mask reads the last).
 * @returns Detail string on success.
 */
async function checkK2() {
  const res = await get(mastTapQueryUrl('K2', K2_HEALTH_PROBE_TARGET))
  const json = await res.json()
  const cols = (json.info ?? json.metadata ?? []).map(c => c.name)
  const iurl = cols.indexOf('access_url')
  if (iurl < 0) throw new Error(`response missing 'access_url' column; columns: [${cols.join(', ')}]`)
  const rows = json.data ?? []
  const pdc = rows.map(r => String(r[iurl] ?? '')).filter(u => isPdcLightcurveUrl(u, 'K2'))
  if (pdc.length === 0) {
    throw new Error(`no K2 mission PDC (ktwo…_llc.fits) row for ${K2_HEALTH_PROBE_TARGET} among ${rows.length} K2 rows`)
  }
  const dl = resolveSegmentDownloadUrl(pdc[0])
  if (!dl.startsWith('https://mast.stsci.edu/api/v0.1/Download/file?uri=')) {
    throw new Error(`mast:K2 URI not routed through the MAST Download API: ${dl}`)
  }
  const fileRes = await get(dl)
  const buf = Buffer.from(await fileRes.arrayBuffer())
  const magic = buf.subarray(0, 9).toString('ascii')
  if (magic !== 'SIMPLE  =') throw new Error(`payload is not FITS (first 9 bytes: ${JSON.stringify(magic)})`)
  const flux = readMastLightcurveColumns(buf, ['TIME', 'PDCSAP_FLUX'])
  const quality = readMastLightcurveColumns(buf, ['TIME', 'SAP_QUALITY'])
  if (flux.col1.length === 0 || quality.col2.length !== flux.col1.length) {
    throw new Error(`unexpected column lengths (TIME ${flux.col1.length}, SAP_QUALITY ${quality.col2.length})`)
  }
  const fname = decodeURIComponent(dl).split('/').pop()
  return `${pdc.length} K2 PDC campaign(s); ${fname} FITS OK (${(buf.length / 1024).toFixed(0)} KB, ${flux.col1.length} rows, SAP_QUALITY present)`
}

/**
 * @description Runs all ten checks in order (checks 4→5 are dependent,
 * the rest independent), prints an aligned report, and exits non-zero if
 * any failed.
 */
async function main() {
  console.log('External dependency health check — probing 11 live contracts\n')
  const results = []
  // Independent checks first, in parallel.
  const [vizier, koi, toi, k2cat, simbad, gaia] = await Promise.all([
    runCheck('VizieR (Hipparcos)', checkVizier),
    runCheck('NASA KOI (Kepler)', checkKoi),
    runCheck('NASA TOI (TESS)', checkToi),
    runCheck('NASA k2pandc (K2 candidates)', checkK2Catalog),
    runCheck('SIMBAD TAP (identity)', checkSimbad),
    runCheck('Gaia DR3 TAP (gaia_source)', checkGaia),
  ])
  results.push(vizier, koi, toi, k2cat, simbad, gaia)
  // MAST TAP must run before MAST download (download reuses TAP's segment URL).
  const mastTap = await runCheck('MAST VO-TAP (discovery)', checkMastTap)
  results.push(mastTap)
  results.push(await runCheck('MAST FITS download', checkMastDownload))
  results.push(await runCheck('TESS TPF URL derivation', checkTessTpfDerivation))
  results.push(await runCheck('MAST cone search (ADQL)', checkMastConeSearch))
  results.push(await runCheck('K2 light curve (EPIC)', checkK2))

  const nameW = Math.max(...results.map(r => r.name.length))
  for (const r of results) {
    const status = !r.ok ? 'FAIL' : r.warn ? 'WARN' : 'PASS'
    console.log(`  [${status}] ${r.name.padEnd(nameW)}  ${String(r.ms).padStart(6)}ms  ${r.detail}`)
    // Per-front status lines for the mirrored contracts (issue #39).
    for (const line of r.lines) console.log(`         ↳ ${line}`)
  }
  const failed = results.filter(r => !r.ok)
  const warned = results.filter(r => r.ok && r.warn)
  console.log('')
  if (failed.length === 0) {
    console.log(
      warned.length === 0
        ? `All ${results.length} external contracts healthy.`
        : `All ${results.length} external contracts served; ${warned.length} PASS WITH WARNING ` +
            `(primary down, mirror serving): ${warned.map(w => w.name).join(', ')}`,
    )
    process.exit(0)
  } else {
    console.log(`${failed.length}/${results.length} checks FAILED: ${failed.map(f => f.name).join(', ')}`)
    if (warned.length > 0) console.log(`${warned.length} PASS WITH WARNING (mirror serving): ${warned.map(w => w.name).join(', ')}`)
    process.exit(1)
  }
}

main().catch(e => {
  console.error('health check harness crashed:', e)
  process.exit(1)
})
