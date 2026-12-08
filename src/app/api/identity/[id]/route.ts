import { NextResponse } from 'next/server'
import { resolveIdentity, SAFE_LOOKUP, type IdentityResponse } from '@/lib/identityResolver'

/**
 * @description GET /api/identity/[id] — resolves a SIMBAD
 * cross-identification record (KIC/TIC/EPIC/HIP/Gaia DR3/2MASS/Tycho ids
 * + common names) on demand. Proxies the CDS SIMBAD TAP service (CORS +
 * the engine-never-networks rule) through the shared `simbadIdsQueryUrl`
 * builder, with a schema-versioned disk cache.
 *
 * The `[id]` segment is any SIMBAD lookup key — an app star id
 * (`KIC8462852`, the phase-B3-mechanism-(a) panel path) OR a free-text
 * name (`Boyajian's Star`, the mechanism-(b) search path). One route
 * serves both because the underlying ADQL joins SIMBAD's `ident`
 * table, which matches ANY alias: upstream, an id and a name are the
 * same query. Callers differ only in how they interpret the result —
 * the panel wants the names, the search box wants the cross-ids.
 *
 * The resolution itself (30-day schema-versioned disk cache, cached
 * misses, stale-on-outage fallback, CDS → CfA mirror fallback with
 * `servedBy`) lives in `@/lib/identityResolver`, shared in-process with
 * /api/lightcurve's identity-first resolution (issue #37). This handler
 * only validates the key and serializes the result.
 */

/**
 * @description Route handler. Rejects an unsafe lookup key with 400
 * before any network or disk touch, otherwise returns the shared
 * resolver's result verbatim: fresh cache → `cached`; live fetch → `real`;
 * every front failed → expired entry with `stale: true`, else
 * `unavailable`.
 * @param _req Request (unused).
 * @param ctx Route context carrying the dynamic `id` segment.
 * @returns JSON `IdentityResponse`.
 */
export async function GET(
  _req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  const tag = `[identity ${id}]`

  if (!SAFE_LOOKUP.test(id)) {
    return NextResponse.json<IdentityResponse>(
      { source: 'unavailable', identity: null, fetchedAt: 0, error: 'invalid lookup key' },
      { status: 400 },
    )
  }

  return NextResponse.json<IdentityResponse>(await resolveIdentity(id, tag))
}
