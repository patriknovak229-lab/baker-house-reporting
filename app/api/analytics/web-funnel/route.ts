/**
 * GET /api/analytics/web-funnel?from&to
 *
 * The rental site's own anonymous funnel counts, real Direct-Web bookings and the GA4
 * traffic-source sample, all on the EVENT-date basis. ADMIN ONLY (new tabs default to
 * admin). Room and channel filters do not apply: the funnel is the website's, and the
 * beacons carry Beds24 room ids rather than physical rooms.
 *
 * Postgres only — see `data-access/analytics/webFunnel.ts`.
 */
import { NextResponse } from 'next/server';
import { readWebFunnel } from '@/data-access/analytics/webFunnel';
import { readGoogleLanding } from '@/data-access/analytics/googleLanding';
import { analyticsError, parseAnalyticsRequest } from '../scope';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request: Request) {
  const parsed = await parseAnalyticsRequest(request);
  if ('error' in parsed) return parsed.error;
  try {
    const { from, to } = parsed.scope;
    const [funnel, google] = await Promise.all([
      readWebFunnel(from, to, parsed.todayIso),
      // Own try: a Redis hiccup must not take the whole web-funnel tab down.
      readGoogleLanding(from, to, parsed.todayIso).catch((err) => {
        console.error('[web-funnel] google landing read failed:', err);
        return undefined;
      }),
    ]);
    return NextResponse.json({ ...funnel, google });
  } catch (err) {
    return analyticsError(err);
  }
}
