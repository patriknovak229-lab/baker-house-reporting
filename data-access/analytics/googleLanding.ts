/**
 * Google Hotels → Beds24 booking page: our own landing counts (Redis, written by
 * /api/public/google-landing) next to the Google Ads bookings Beds24 wrote
 * (bookings_mirror, channel "Google"). Event-date basis, like the web funnel.
 *
 * Redis is read directly (no nightly copy): the counts are tiny and the keys live
 * 400 days. Counting started 2026-11-30, so earlier days are left out.
 */
import { sql } from 'drizzle-orm';
import { getRedis } from '@/utils/beds24Reservations';
import {
  landingDayFromHash,
  landingDayKey,
  landingRecordsKey,
  type GoogleLandingResponse,
  type LandingRecord,
} from '@/utils/googleLanding';
import { dayList } from '@/utils/webFunnel';
import { n, query } from './shared';

/** First day the Beds24 page script could beacon. */
export const GOOGLE_LANDING_SINCE = '2026-11-30';

export async function readGoogleLanding(from: string, to: string, todayIso: string): Promise<GoogleLandingResponse> {
  const start = from < GOOGLE_LANDING_SINCE ? GOOGLE_LANDING_SINCE : from;
  const end = to > todayIso ? todayIso : to;
  const days = start <= end ? dayList(start, end) : [];
  const redis = getRedis();
  if (!redis || days.length === 0) {
    return { since: GOOGLE_LANDING_SINCE, configured: !!redis, days: [], recent: [] };
  }

  const pipe = redis.pipeline();
  for (const d of days) pipe.hgetall(landingDayKey(d));
  for (const d of days) pipe.lrange(landingRecordsKey(d), 0, -1);
  const [results, bookingRows] = await Promise.all([
    pipe.exec() as Promise<unknown[]>,
    /* Every Google Ads row Beds24 wrote = the guest pressed Confirm Booking.
       Cancelled covers both unpaid checkouts and later cancellations/refunds. */
    query<{ day: string; written: number; kept: number }>(sql`
      SELECT b.reservation_date::text AS day,
             COUNT(*)::int AS written,
             COUNT(*) FILTER (WHERE b.is_cancelled = false)::int AS kept
      FROM bookings_mirror b
      WHERE b.source = 'beds24-booking'
        AND b.channel = 'Google'
        AND b.is_blackout = false
        AND b.reservation_date BETWEEN ${start}::date AND ${end}::date
      GROUP BY b.reservation_date
    `),
  ]);
  const byDay = new Map(bookingRows.map((r) => [r.day, r]));

  const out = days.map((d, i) => {
    const b = byDay.get(d);
    return {
      ...landingDayFromHash(d, results[i] as Record<string, unknown> | null),
      written: n(b?.written),
      kept: n(b?.kept),
    };
  });

  const recent: (LandingRecord & { day: string })[] = [];
  for (let i = days.length - 1; i >= 0 && recent.length < 50; i--) {
    const list = (results[days.length + i] as unknown[] | null) ?? [];
    for (let j = list.length - 1; j >= 0 && recent.length < 50; j--) {
      const raw = list[j];
      const rec = (typeof raw === 'string' ? JSON.parse(raw) : raw) as LandingRecord;
      recent.push({ ...rec, day: days[i] });
    }
  }
  return { since: GOOGLE_LANDING_SINCE, configured: true, days: out, recent };
}
