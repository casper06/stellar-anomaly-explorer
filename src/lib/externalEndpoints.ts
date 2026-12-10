/**
 * @description Single source of truth for every EXTERNAL data endpoint the
 * app depends on. Both the API routes and the external-health check
 * (`npm run test:external-health`) import from here, so the health check
 * exercises the EXACT URLs and query strings production hits — it cannot
 * drift from what the routes actually send.
 *
 * This module is deliberately dependency-free (no `next/*`, no Node-only
 * built-ins beyond `URLSearchParams`, which exists in every runtime) so
 * the plain-Node health-check harness can import it without pulling in the
 * Next.js server bundle.
 *
 * Eleven external contracts are represented, matching the health checks:
 *   1. VizieR (Hipparcos catalog)                → `VIZIER_HOSTS` + `vizierHipUrl()`
 *      — CDS primary, CfA and IDIA mirrors (issue #39).
 *   2. NASA Exoplanet Archive KOI (Kepler)       → `KOI_TAP_URL`
 *   3. NASA Exoplanet Archive TOI (TESS)         → `TOI_TAP_URL`
 *   4. MAST VO-TAP obscore (segment discovery)   → `mastTapQueryUrl()`
 *   5. MAST archive FITS download (segment data) → resolved from a TAP row
 *   6. TESS TPF URL derivation                   → `deriveTessTpfUrl()`
 *      — used by /api/centroid's TESS path (obscore doesn't list TESS
 *      `_tp.fits`; the URL is derived from the `-s_lc.fits` listing).
 *      Monitored since BEFORE the TESS path shipped, per the
 *      never-build-on-an-unwatched-assumption rule.
 *   7. SIMBAD TAP identity resolution            → `simbadIdsQueryUrl()`
 *      — used by /api/identity's cross-identifier lookup; CDS primary,
 *      CfA mirror (`SIMBAD_HOSTS`, issue #39).
 *   8. Gaia DR3 TAP `gaia_source`                → `gaiaSourceQueryUrl()`
 *      — used by /api/gaia's descriptive engine (RUWE + RV-variability +
 *      phot-variable reading). The health check body-sniffs for the C1
 *      HTTP-200-HTML outage mode, not just the status code.
 *   9. MAST cone search (position resolution)   → `mastConeSearchUrl()`
 *      + `MAST_CONE_TIMEOUT_MS`.
 *  10. K2 mission light curves (issue #35)      → `mastTapQueryUrl('K2', …)`
 *      + `resolveSegmentDownloadUrl()` on a `mast:K2/` URI, probed at
 *      `K2_HEALTH_PROBE_TARGET`.
 *  11. NASA Exoplanet Archive K2 candidates     → `K2_TAP_URL`
 *      — the `k2pandc` table behind /api/k2 (issue #35 phase 3).
 */
import type { LightcurveMission } from './anomalyDetector'


/** @description Which VizieR front served a Hipparcos response. Labeled, never silent. */
export type VizierHostId = 'cds' | 'cfa' | 'idia'

/** @description One VizieR front: its served-by id, a log label, and its origin. */
export interface VizierHost {
  id: VizierHostId
  label: string
  origin: string
}

/**
 * @description VizieR fronts in the order /api/stars (and health check 1)
 * try them: the CDS primary, then the official mirrors CDS itself lists on
 * its outage page. Issue #39: CDS has been offline since a 2026-11-09
 * cybersecurity incident, serving an HTML "Page unavailable" 404 for every
 * `/viz-bin/` path, while CfA and IDIA answer the IDENTICAL path + query
 * with the same columns (measured 2026-12-07: CfA served all 118,218 rows
 * of the full pull in 3.0 s). Only the origin differs between fronts, so
 * the same parser covers all three; the route labels which one served
 * (`servedBy`), exactly like the Gaia ESAC → AIP fallback.
 */
export const VIZIER_HOSTS: readonly VizierHost[] = [
  { id: 'cds', label: 'CDS', origin: 'https://vizier.cds.unistra.fr' },
  { id: 'cfa', label: 'CfA', origin: 'https://vizier.cfa.harvard.edu' },
  { id: 'idia', label: 'IDIA', origin: 'https://vizier.idia.ac.za' },
]

/**
 * @description Builds the Hipparcos main-catalog (I/239/hip_main) query
 * URL for one VizieR front. Uses `/viz-bin/asu-tsv` (the older
 * `/viz-bin/TSV` path 404s as of 2026-07). Position columns are the
 * catalog-native ICRS degrees (`RAICRS`/`DEICRS`). Path and query string
 * are identical on every front; only the origin changes.
 * @param origin Front origin, e.g. `https://vizier.cfa.harvard.edu`.
 * @param maxRows `-out.max` row cap.
 * @returns Fully-formed GET URL.
 */
export function vizierHipUrl(origin: string, maxRows: number): string {
  return `${origin}/viz-bin/asu-tsv?-source=I/239/hip_main&-out=HIP,RAICRS,DEICRS,Vmag,B-V&-out.max=${maxRows}&-oc.form=dec`
}

/**
 * @description `-out.max` for the production pull: the FULL catalog, no
 * `Vmag` ceiling, set well above the ~118,000 Hipparcos entries so VizieR
 * doesn't truncate.
 */
export const VIZIER_HIP_MAX_ROWS = 130000

/** @description `-out.max` for the health-check probe: a handful of rows, fast. */
export const VIZIER_HIP_PROBE_MAX_ROWS = 5

/**
 * @description Full-catalog URL on the CDS primary (the first entry of
 * `VIZIER_HOSTS`). Kept as a named constant for references and tests; the
 * route iterates `VIZIER_HOSTS` with `vizierHipUrl` instead.
 */
export const VIZIER_HIP_URL = vizierHipUrl(VIZIER_HOSTS[0].origin, VIZIER_HIP_MAX_ROWS)

/**
 * @description A cheap VizieR probe URL on the CDS primary, capped to a
 * handful of rows. The health check builds the same probe for every front
 * in `VIZIER_HOSTS` via `vizierHipUrl`.
 */
export const VIZIER_HIP_PROBE_URL = vizierHipUrl(VIZIER_HOSTS[0].origin, VIZIER_HIP_PROBE_MAX_ROWS)

/** @description Columns the Hipparcos TSV parser requires, by VizieR name. */
export const VIZIER_REQUIRED_COLUMNS = ['HIP', 'RAICRS', 'DEICRS', 'Vmag'] as const

/**
 * @description The exact TSV header row a VizieR front must return for the
 * query above: the five requested columns, in request order. A front whose
 * header differs is treated as FAILED and the next one is tried (issue #39
 * body-sniff), because a different header means a different contract, not
 * the same catalog.
 */
export const VIZIER_HIP_COLUMNS = ['HIP', 'RAICRS', 'DEICRS', 'Vmag', 'B-V'] as const

/**
 * @description The minimum number of usable rows for a full pull to count
 * as the real catalog. Anything smaller is a partial/truncated response
 * and the front is treated as failed. Shared by the route's live-fetch
 * check and its disk-cache read check.
 */
export const VIZIER_HIP_MIN_ROWS = 10000

/**
 * @description NASA Exoplanet Archive TAP URL for the KOI cumulative
 * table (CONFIRMED + CANDIDATE dispositions). Selects only the columns
 * the app renders or scores against.
 */
export const KOI_TAP_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent(
    'select kepid,kepoi_name,koi_disposition,koi_period,koi_depth,koi_duration,koi_score,ra,dec ' +
      'from cumulative ' +
      "where koi_disposition in ('CONFIRMED','CANDIDATE')",
  ) +
  '&format=json'

/**
 * @description A 1-row KOI probe used by the health check — same TAP
 * endpoint and table, `select top 1`, so a schema/endpoint change surfaces
 * without downloading ~9,500 rows.
 */
export const KOI_TAP_PROBE_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent(
    'select top 1 kepid,kepoi_name,koi_disposition,koi_period,koi_depth,koi_duration,koi_score,ra,dec ' +
      'from cumulative',
  ) +
  '&format=json'

/**
 * @description NASA Exoplanet Archive TAP URL for the TOI (TESS Object of
 * Interest) table. The TIC id column is `tid` (NOT `tic_id`, which returns
 * `ORA-00904: invalid identifier`).
 */
export const TOI_TAP_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent(
    'select toi,tid,ra,dec,tfopwg_disp,pl_trandep,pl_trandurh,pl_orbper,st_tmag ' +
      'from toi',
  ) +
  '&format=json'

/**
 * @description A 1-row TOI probe used by the health check. Exercises the
 * same table and the `tid` column so the historical `tic_id` mistake can
 * never silently reappear.
 */
export const TOI_TAP_PROBE_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent('select top 1 toi,tid,ra,dec,tfopwg_disp,pl_trandep,pl_trandurh,pl_orbper,st_tmag from toi') +
  '&format=json'

/**
 * @description Columns `/api/k2` selects from the NASA Exoplanet Archive
 * `k2pandc` (K2 Planets and Candidates) table. Shared by the production
 * URL, the health-check probe, and `scripts/capture-k2-fixtures.mjs`, so
 * a frozen fixture can never be captured against a different column set
 * than production requests.
 *
 * Column facts measured live 2026-12-10 (the VizieR/`tid` lesson: verify
 * names, never assume them):
 *   - `epic_hostname` is the HOST designation ("EPIC 211390903");
 *     `epic_candname` is the per-planet one ("EPIC 211390903.01").
 *   - `disposition` carries CONFIRMED / CANDIDATE / FALSE POSITIVE /
 *     REFUTED (not the KOI `koi_disposition` or TOI `tfopwg_disp` names).
 *   - `default_flag=1` selects the archive's preferred parameter set,
 *     i.e. exactly one row per planet. Without it the table carries one
 *     row per published reference and every host multiplies.
 *   - `pl_trandep` here is in **PERCENT**, NOT ppm as in the `toi`
 *     table. See `K2_TRANDEP_PERCENT_TO_PPM` in `starCatalog.ts`.
 */
export const K2_TAP_COLUMNS =
  'epic_hostname,epic_candname,disposition,default_flag,pl_orbper,pl_trandep,pl_trandur,pl_ratror,sy_kepmag,ra,dec'

/**
 * @description NASA Exoplanet Archive TAP URL for the K2 candidate table
 * (`k2pandc`), restricted to `default_flag=1` (one row per planet) and the
 * CONFIRMED + CANDIDATE dispositions we surface. ~1,556 rows over ~1,308
 * distinct EPIC hosts as of 2026-12-10.
 */
export const K2_TAP_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent(
    `select ${K2_TAP_COLUMNS} ` +
      'from k2pandc ' +
      "where default_flag=1 and disposition in ('CONFIRMED','CANDIDATE')",
  ) +
  '&format=json'

/**
 * @description A 1-row K2 probe used by the health check — same table and
 * columns, `select top 1`, so a schema/endpoint change surfaces without
 * downloading the full candidate table.
 */
export const K2_TAP_PROBE_URL =
  'https://exoplanetarchive.ipac.caltech.edu/TAP/sync?' +
  'query=' +
  encodeURIComponent(`select top 1 ${K2_TAP_COLUMNS} from k2pandc`) +
  '&format=json'

/** @description Base of the MAST VO-TAP CAOM synchronous query service. */
export const MAST_TAP_BASE = 'https://mast.stsci.edu/vo-tap/api/v0.1/caom/sync'

/**
 * @description Builds the MAST VO-TAP query URL for one mission's
 * timeseries products for a single target. Shared by the lightcurve
 * route (production) and the health check (probe against a known target).
 * The mission name IS the ObsCore `obs_collection` value (`Kepler`,
 * `K2`, `TESS` — verified live for all three).
 * @param mission Which mission collection to query.
 * @param targetName Archive target name (mission-specific format).
 * @returns Fully-formed GET URL against `MAST_TAP_BASE`.
 */
export function mastTapQueryUrl(mission: LightcurveMission, targetName: string): string {
  const adql = `SELECT TOP 100 obs_id, access_url, access_format FROM ivoa.obscore WHERE obs_collection='${mission}' AND dataproduct_type='timeseries' AND target_name='${targetName}'`
  const params = new URLSearchParams({
    LANG: 'ADQL',
    FORMAT: 'json',
    REQUEST: 'doQuery',
    QUERY: adql,
  })
  return `${MAST_TAP_BASE}?${params.toString()}`
}

/**
 * @description Builds the MAST cone-search VO-TAP URL used by the on-demand
 * lightcurve path (stars with no KIC/TIC id). Queries both Kepler and TESS
 * collections at a position.
 *
 * **CLAUSE ORDER IS LOAD-BEARING — the geometry predicate MUST come first**
 * (issue #34). MAST's ADQL translator rejects the query with HTTP 400
 * (`Exception translating ADQL: Unexpected issue translating non-geometry
 * section of WHERE constraints: null`) whenever a **multi-value** predicate
 * — `IN (…)`, or a parenthesized `OR` — appears BEFORE the
 * `CONTAINS(…)=1` term. Measured 2026-09-02, live:
 *   - `IN ('Kepler','TESS') AND CONTAINS(…)` → 400 (the old shape)
 *   - `CONTAINS(…) AND IN ('Kepler','TESS')` → 200
 *   - `IN ('Kepler')` (single value!) before geometry → still 400, so it is
 *     the predicate FORM, not the number of values
 *   - a plain `col='x' AND CONTAINS(…)` → 200, so simple equality is fine
 *     in either position
 *   - `IN (…)` with NO geometry in the query → 200 (hence `mastTapQueryUrl`
 *     was never affected)
 * Keep `CONTAINS(...)=1` as the first WHERE term. Do not "tidy" the filters
 * back above it, and prefer this over rewriting `IN` as `OR` — the `OR`
 * form fails identically in the leading position.
 *
 * Unrelated to the 400 but worth knowing before setting a client timeout:
 * cone searches are genuinely SLOW server-side (a bare `TOP 1` geometry
 * query measured 45 s while a non-geometry query answered in 0.8 s, same
 * minute). A timeout is not evidence of this bug returning.
 * @param ra Right ascension in degrees.
 * @param dec Declination in degrees.
 * @param radiusDeg Search radius in degrees (default 0.001° ≈ 3.6 arcsec).
 * @returns Fully-formed GET URL against `MAST_TAP_BASE`.
 */
export function mastConeSearchUrl(ra: number, dec: number, radiusDeg = 0.001): string {
  const adql =
    `SELECT TOP 20 obs_id, obs_collection, target_name, access_url, access_format ` +
    `FROM ivoa.obscore ` +
    `WHERE CONTAINS(POINT('ICRS', s_ra, s_dec), CIRCLE('ICRS', ${ra}, ${dec}, ${radiusDeg}))=1 ` +
    `AND obs_collection IN ('Kepler','TESS') ` +
    `AND dataproduct_type='timeseries'`
  const params = new URLSearchParams({
    LANG: 'ADQL',
    FORMAT: 'json',
    REQUEST: 'doQuery',
    QUERY: adql,
  })
  return `${MAST_TAP_BASE}?${params.toString()}`
}

/**
 * @description Client-side timeout for the MAST ObsCore cone search
 * (`mastConeSearchUrl`). ONE constant, used by both /api/lightcurve and
 * health check 9, so the probe can no longer pass a query that production
 * gives up on (issue #37: the probe allowed 180 s while the route aborted
 * at 30 s, so a 59 s answer passed the check and failed every user).
 *
 * Deliberately kept at 30 s rather than raised: measured 2026-12-07, the
 * densest ObsCore regions (the Kepler field, the TESS CVZ) never answered
 * within 240 s, so no tolerable timeout fixes the cone search. Issue #37
 * instead resolves position-only stars through their SIMBAD KIC/TIC ids
 * (sub-second per-target queries) and keeps the cone as a last resort. A
 * slow cone search is reported as the distinct `timeout` reason.
 */
export const MAST_CONE_TIMEOUT_MS = 30000

/**
 * @description Rewrites a TAP `access_url` into a directly-downloadable
 * archive URL. Shared by the lightcurve route's segment fetcher and the
 * health check's MAST-download probe so both resolve URLs identically.
 * TESS `mast:TESS/...` and K2 `mast:K2/...` URIs (issue #35) route
 * through the MAST Download API — a bare `mast:` URI is not fetchable;
 * Kepler `http://archive...` URLs are upgraded to HTTPS.
 * @param accessUrl TAP-provided access_url.
 * @returns Downloadable HTTPS URL.
 */
export function resolveSegmentDownloadUrl(accessUrl: string): string {
  const uriMatch = accessUrl.match(/[?&]uri=([^&]+)/)
  if (uriMatch) {
    const inner = decodeURIComponent(uriMatch[1])
    if (inner.startsWith('mast:TESS/') || inner.startsWith('mast:K2/')) {
      return `https://mast.stsci.edu/api/v0.1/Download/file?uri=${encodeURIComponent(inner)}`
    }
    return inner.replace(/^http:\/\//, 'https://')
  }
  return accessUrl
}

/**
 * @description A well-known Kepler target used by the health check to probe
 * both MAST TAP discovery AND a single-segment FITS download. Tabby's Star
 * (KIC 8462852) is guaranteed to have Kepler coverage.
 */
export const MAST_HEALTH_PROBE_TARGET = 'kplr008462852'

/**
 * @description TESS target (bare TIC integer, the obscore `target_name`
 * form) used by the health check's TPF URL-derivation probe. Tabby's Star
 * again (TIC 185336364) — it has multiple 2-min-cadence sectors, so a
 * `-s_lc.fits` row is guaranteed in the TAP listing.
 */
export const TESS_TPF_HEALTH_PROBE_TARGET = '185336364'

/**
 * @description K2 target (ObsCore `target_name`) used by health check 10:
 * K2-22 = EPIC 201637175, one of the app's seeds, with a campaign-1
 * mission PDC long-cadence file (`ktwo201637175-c01_llc.fits`) served
 * through the MAST Download API (issue #35).
 */
export const K2_HEALTH_PROBE_TARGET = 'ktwo201637175'

/**
 * @description Derives a TESS Target Pixel File download URL from a TESS
 * PDC light-curve `access_url`. MAST's obscore view does NOT list TESS
 * `_tp.fits` products (confirmed 2026-07-10 — the listing carries `_lc`,
 * `_fast-lc` and DV rows only), but the SPOC naming convention is
 * deterministic: the TPF shares the light curve's full stem with suffix
 * `-s_tp.fits` instead of `-s_lc.fits`.
 *
 * ⚠ This is a DERIVED naming pattern, not a documented MAST contract.
 * It is now load-bearing: /api/centroid's TESS path discovers TPFs
 * through it (the health check watched it before the implementation
 * landed, so a convention change surfaces in the health report, not as
 * a silent 404 in production).
 * @param accessUrl TAP-provided `access_url` of a TESS `-s_lc.fits` row.
 * @returns Downloadable TPF URL via the MAST Download API, or null when
 * the input is not a TESS 2-min PDC light-curve URL.
 */
export function deriveTessTpfUrl(accessUrl: string): string | null {
  const uriMatch = accessUrl.match(/[?&]uri=([^&]+)/)
  const inner = uriMatch ? decodeURIComponent(uriMatch[1]) : accessUrl
  if (!inner.startsWith('mast:TESS/') || !inner.endsWith('-s_lc.fits')) return null
  const tpUri = inner.replace(/-s_lc\.fits$/, '-s_tp.fits')
  return `https://mast.stsci.edu/api/v0.1/Download/file?uri=${encodeURIComponent(tpUri)}`
}

/** @description Which SIMBAD front served an identity response. Labeled, never silent. */
export type SimbadHostId = 'cds' | 'cfa'

/** @description One SIMBAD front: its served-by id, a log label, and its TAP sync URL. */
export interface SimbadHost {
  id: SimbadHostId
  label: string
  syncUrl: string
}

/**
 * @description SIMBAD TAP fronts in the order /api/identity (and the
 * SIMBAD health check) try them: the CDS primary, then the CfA mirror.
 * Issue #39: CDS SIMBAD has served an HTML "Page unavailable" 404 since the
 * 2026-11-09 CDS incident; the CfA mirror answers the app's EXACT identity
 * ADQL with the same JSON envelope (measured 2026-12-07: 15/15 Hipparcos
 * stars resolved, ~0.17–0.56 s). Only the sync URL differs.
 */
export const SIMBAD_HOSTS: readonly SimbadHost[] = [
  { id: 'cds', label: 'CDS', syncUrl: 'https://simbad.cds.unistra.fr/simbad/sim-tap/sync' },
  { id: 'cfa', label: 'CfA', syncUrl: 'https://simbad.cfa.harvard.edu/simbad/sim-tap/sync' },
]

/** @description Base of the CDS SIMBAD synchronous TAP query service (the primary front). */
export const SIMBAD_TAP_SYNC_URL = SIMBAD_HOSTS[0].syncUrl

/**
 * @description Builds the SIMBAD TAP query URL that resolves one
 * identifier to the object's full cross-identification record: `main_id`
 * + `otype` + ICRS position from the `basic` table, and every known
 * identifier pipe-concatenated in the `ids` column. The `ident` join
 * matches ANY alias of the object, and SIMBAD's identifier matching is
 * whitespace-normalized (measured 2026-07-17: `KIC8462852` resolves
 * identically to `KIC 8462852`), so the app's un-spaced star ids are
 * passed verbatim. Shared by /api/identity (production) and the
 * external-health check (probe) so the two can never drift.
 *
 * A miss (object not in SIMBAD) is HTTP 200 with an empty `data` array.
 * A malformed query returns a VOTable XML error envelope
 * (`QUERY_STATUS=ERROR`) even with `FORMAT=json` — callers must treat a
 * JSON parse failure as an upstream/query error, not as data.
 *
 * Fair use (CDS policy, quoted in astroquery's SIMBAD docs): more than
 * ~5–10 queries/second gets the IP blacklisted for up to an hour. The
 * on-demand one-query-per-click pattern is far below this; any future
 * BATCH resolution must throttle to ≲2 concurrent with delays.
 * @param identifier Any SIMBAD-known identifier (e.g. `KIC8462852`,
 * `TIC 25155310`, `HIP 11767`). Single quotes are ADQL-escaped.
 * @param syncUrl TAP sync URL of the front to query; defaults to the CDS
 * primary. The query is identical on every front in `SIMBAD_HOSTS`.
 * @returns Fully-formed GET URL against `syncUrl`.
 */
export function simbadIdsQueryUrl(identifier: string, syncUrl: string = SIMBAD_TAP_SYNC_URL): string {
  const escaped = identifier.replace(/'/g, "''")
  const adql =
    'SELECT b.main_id, b.otype, b.ra, b.dec, ids.ids ' +
    'FROM basic AS b ' +
    'JOIN ids ON ids.oidref = b.oid ' +
    'JOIN ident ON ident.oidref = b.oid ' +
    `WHERE ident.id = '${escaped}'`
  const params = new URLSearchParams({
    REQUEST: 'doQuery',
    LANG: 'ADQL',
    FORMAT: 'json',
    QUERY: adql,
  })
  return `${syncUrl}?${params.toString()}`
}

/**
 * @description Identifier used by the health check's SIMBAD probe —
 * Tabby's Star in the app's own un-spaced id form, i.e. exactly what
 * /api/identity sends in production. Guaranteed present in SIMBAD with
 * a rich cross-id record (13 identifiers as of 2026-07-17).
 */
export const SIMBAD_HEALTH_PROBE_IDENTIFIER = 'KIC8462852'

/** @description Base of the ESA Gaia Archive synchronous TAP query service (primary). */
export const GAIA_TAP_SYNC_URL = 'https://gea.esac.esa.int/tap-server/tap/sync'

/**
 * @description Base of the AIP (Leibniz-Institut für Astrophysik Potsdam)
 * partner Gaia mirror's synchronous TAP service — the documented fallback
 * for the ESAC-outage failure mode C1 hit mid-session. It serves the
 * identical `gaiadr3.gaia_source` / `vari_classifier_result` schema; the
 * route swaps ONLY the base URL and labels the served-by front. Confirmed
 * during C1 to return byte-identical values for Tabby. Same `votable_plain`
 * / VOTable-parse path works against it.
 */
export const GAIA_AIP_TAP_SYNC_URL = 'https://gaia.aip.de/tap/sync'

/**
 * @description The exact `gaiadr3.gaia_source` columns the Gaia descriptive
 * engine consumes, by name. Kept as a shared constant so the query builder,
 * the VOTable parser's expected-column check, and the health check all agree
 * on one list — the VizieR lesson, applied to Gaia. Order is the SELECT
 * order; the parser locates each BY NAME, not by position.
 *
 * The set is exactly what C1.2's measured table needs, plus `rv_template_teff`
 * (required by the C1.3 four-part RV-variability criterion — it was measured
 * during C1 but not in the summary table). `phot_variable_flag` is the
 * NOT_AVAILABLE-trap column.
 */
export const GAIA_SOURCE_COLUMNS = [
  'source_id',
  'ra',
  'dec',
  'phot_g_mean_mag',
  'phot_bp_mean_mag',
  'phot_rp_mean_mag',
  'bp_rp',
  'phot_variable_flag',
  'ruwe',
  'astrometric_excess_noise',
  'ipd_frac_multi_peak',
  'non_single_star',
  'radial_velocity',
  'radial_velocity_error',
  'rv_nb_transits',
  'rv_template_teff',
  'rv_chisq_pvalue',
  'rv_renormalised_gof',
  'has_rvs',
  'has_epoch_photometry',
] as const

/**
 * @description Builds the Gaia Archive TAP query URL that fetches one
 * source's `gaia_source` row by `source_id` — the direct-lookup pattern
 * confirmed in C1.1 (we already hold the source_id from SIMBAD, so a cone
 * search would only re-introduce the ambiguity SIMBAD resolved).
 *
 * ⚠ Contract notes measured in C1/C2, load-bearing for the caller:
 *   - We request `FORMAT=votable_plain`, NOT `votable`. Measured 2026-07-21:
 *     ESAC's default VOTable serialization is `BINARY2` (base64-encoded
 *     typed columns with a null-mask), which is a heavy parse; `votable_plain`
 *     forces the human-readable `<TABLEDATA><TR><TD>` serialization the
 *     AIP mirror returned during C1. Both are valid VOTable — this just
 *     picks the tabular form so one small XML parser covers primary + mirror.
 *   - Gaia returns VOTable XML even when `FORMAT=json` is requested for an
 *     ERROR, and mirrors disagree on `FORMAT` handling — so we PARSE
 *     VOTable and never assume JSON.
 *   - An OUTAGE is served as HTTP 200 + an HTML downtime page, NOT a 5xx.
 *     The caller must body-sniff (does it parse as VOTable with our
 *     columns?) rather than trust the status code.
 * @param sourceId Gaia DR3 source_id (bare integer, as a string to avoid
 * JS number precision loss on the 19-digit id). Digits-only is enforced
 * by the route before this is called; also defensively stripped here.
 * @returns Fully-formed GET URL against `GAIA_TAP_SYNC_URL`.
 */
export function gaiaSourceQueryUrl(sourceId: string): string {
  const safe = String(sourceId).replace(/[^0-9]/g, '')
  const adql = `SELECT ${GAIA_SOURCE_COLUMNS.join(', ')} FROM gaiadr3.gaia_source WHERE source_id = ${safe}`
  const params = new URLSearchParams({
    REQUEST: 'doQuery',
    LANG: 'ADQL',
    FORMAT: 'votable_plain',
    QUERY: adql,
  })
  return `${GAIA_TAP_SYNC_URL}?${params.toString()}`
}

/** @description Columns fetched from `gaiadr3.vari_classifier_result` (bonus layer). */
export const GAIA_CLASSIFIER_COLUMNS = [
  'source_id',
  'classifier_name',
  'best_class_name',
  'best_class_score',
] as const

/**
 * @description Builds the Gaia TAP query for one source's
 * `vari_classifier_result` row — the ML variable-star classification. This
 * is the BONUS layer (C1.2): most sources are NOT in this table (only 1 of
 * C1's 4 test objects, HAT-P-7, is), so an empty result is the normal,
 * silent answer, never an error.
 * @param sourceId Gaia DR3 source_id (digits-only enforced).
 * @returns Fully-formed GET URL against `GAIA_TAP_SYNC_URL`.
 */
export function gaiaClassifierQueryUrl(sourceId: string): string {
  const safe = String(sourceId).replace(/[^0-9]/g, '')
  const adql = `SELECT ${GAIA_CLASSIFIER_COLUMNS.join(', ')} FROM gaiadr3.vari_classifier_result WHERE source_id = ${safe}`
  const params = new URLSearchParams({
    REQUEST: 'doQuery',
    LANG: 'ADQL',
    FORMAT: 'votable_plain',
    QUERY: adql,
  })
  return `${GAIA_TAP_SYNC_URL}?${params.toString()}`
}

/**
 * @description source_id used by the health check's Gaia probe — Tabby's
 * Star, exactly what the C1.4 identity chain produces for KIC 8462852.
 * Guaranteed present in `gaiadr3.gaia_source` with populated RUWE + RV
 * columns and `phot_variable_flag = NOT_AVAILABLE` (the trap value), so a
 * successful probe also confirms the columns the parser reads by name.
 */
export const GAIA_HEALTH_PROBE_SOURCE_ID = '2081900940499099136'
