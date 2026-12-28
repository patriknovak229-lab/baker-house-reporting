/**
 * Booking.com search position — storage and the 14-day plan.
 *
 * Captures arrive from the operator's browser (utils/searchBookmarklet.ts →
 * /search-capture → POST /api/pricing/search) and are stored append-only.
 * The card shows, for every stay worth checking in the next 14 days (chosen by
 * utils/searchPlan.ts), the latest capture and the one before it.
 *
 * Inputs to the plan: availability + min stay from the PriceLabs snapshot
 * (market_daily, like the parity sweep), and the stay restrictions set on
 * Transactions (no check-in / no check-out — Beds24 calendar overrides), read
 * from the 5-minute cache /api/bookings/restrictions keeps, else live from
 * Beds24. If neither can be read the list is shown unfiltered (and says so)
 * rather than empty.
 */
import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { searchChecks } from '@/lib/db/schema';
import { PARITY_UNITS } from '@/data/parityConfig';
import { loadNightMap } from '@/data-access/pricing/planSlots';
import { getAccessToken } from '@/utils/beds24Auth';
import { BEDS24_API_BASE, getRedis } from '@/utils/beds24Reservations';
import {
  eachDay,
  overrideByDay,
  restrictionsForRoom,
  type CalendarOverrideEntry,
  type StayRestriction,
} from '@/utils/stayRestrictions';
import { canSellStay, NO_RULES, planSearches, SEARCH_HORIZON_DAYS, type StayRules } from '@/utils/searchPlan';
import { pragueToday } from '@/utils/periodUtils';
import {
  bookingSearchUrl,
  cleanPrices,
  summarizeSearch,
  type SearchCapturePayload,
  type SearchCaptureView,
  type SearchOurCard,
  type SearchPositionResponse,
  type SearchStayRow,
  type SearchTopCard,
} from '@/utils/searchPosition';

/** Captures older than this before the stay are still shown, but nothing older is read. */
const READ_AHEAD_DAYS = 60;
/** Written by GET /api/bookings/restrictions (5-minute cache of every stay restriction). */
const RESTRICTIONS_CACHE_KEY = 'baker:stay-restrictions-cache';

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/** No-check-in / no-check-out days per unit; `ok: false` when they could not be read. */
async function loadStayRules(from: string, to: string): Promise<{ rules: StayRules; ok: boolean }> {
  let list: StayRestriction[] | null = null;
  const redis = getRedis();
  if (redis) list = await redis.get<StayRestriction[]>(RESTRICTIONS_CACHE_KEY).catch(() => null);
  if (!list) {
    try {
      const token = await getAccessToken();
      const params = new URLSearchParams({ startDate: from, endDate: to, includeOverride: 'true' });
      for (const u of PARITY_UNITS) params.append('roomId', String(u.beds24RoomId));
      const res = await fetch(`${BEDS24_API_BASE}/inventory/rooms/calendar?${params}`, {
        headers: { token },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`Beds24 calendar ${res.status}`);
      const json = (await res.json()) as { data?: { roomId?: number; calendar?: CalendarOverrideEntry[] }[] };
      list = (json.data ?? []).flatMap((row) =>
        typeof row.roomId === 'number' ? restrictionsForRoom(row.roomId, overrideByDay(row.calendar ?? [])) : [],
      );
    } catch (err) {
      console.warn('[pricing-search] stay restrictions unreadable — plan not filtered:', err);
      return { rules: NO_RULES, ok: false };
    }
  }

  const rules: StayRules = { noArrival: new Map(), noDeparture: new Map() };
  const add = (m: Map<string, Set<string>>, unitId: string, days: string[]) => {
    const set = m.get(unitId) ?? new Set<string>();
    for (const d of days) set.add(d);
    m.set(unitId, set);
  };
  for (const r of list) {
    if (!r.effective) continue; // a flag on one physical unit of a virtual room restricts no sale
    const unitId = PARITY_UNITS.find((u) => u.beds24RoomId === r.roomId)?.id;
    if (!unitId) continue;
    const days = eachDay(r.from, r.to);
    if (r.kind === 'noCheckIn' || r.kind === 'noCheckInOrCheckOut') add(rules.noArrival, unitId, days);
    if (r.kind === 'noCheckOut' || r.kind === 'noCheckInOrCheckOut') add(rules.noDeparture, unitId, days);
  }
  return { rules, ok: true };
}

export async function saveSearchCapture(
  payload: SearchCapturePayload,
  capturedBy: string | null,
): Promise<{ id: number; duplicate: boolean }> {
  const nights = daysBetween(payload.checkIn, payload.checkOut);
  const capturedAt = new Date(payload.capturedAt);

  // Reloading /search-capture re-sends the same fragment — one capture, one row.
  const [existing] = await db
    .select({ id: searchChecks.id })
    .from(searchChecks)
    .where(
      and(
        eq(searchChecks.checkIn, payload.checkIn),
        eq(searchChecks.nights, nights),
        eq(searchChecks.adults, payload.adults),
        eq(searchChecks.capturedAt, capturedAt),
      ),
    )
    .limit(1);
  if (existing) return { id: existing.id, duplicate: true };

  const capturedDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(capturedAt);
  const [row] = await db
    .insert(searchChecks)
    .values({
      runId: `capture-${capturedAt.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}`,
      source: 'bookmarklet',
      capturedBy,
      checkIn: payload.checkIn,
      nights,
      adults: payload.adults,
      leadDays: daysBetween(capturedDay, payload.checkIn),
      fieldReported: payload.reported,
      fieldLoaded: payload.loaded,
      fieldPrices: payload.prices,
      aptPrices: payload.apt,
      ours: payload.ours,
      top: payload.top,
      featuredCount: payload.featured,
      capturedAt,
    })
    .returning({ id: searchChecks.id });
  return { id: row.id, duplicate: false };
}

type SearchCheckRow = typeof searchChecks.$inferSelect;

export function toCaptureView(row: SearchCheckRow): SearchCaptureView {
  const ours = (Array.isArray(row.ours) ? row.ours : []) as SearchOurCard[];
  return {
    id: row.id,
    capturedAt: row.capturedAt.toISOString(),
    capturedBy: row.capturedBy,
    fieldReported: row.fieldReported,
    fieldLoaded: row.fieldLoaded,
    featuredCount: row.featuredCount,
    ours,
    top: (Array.isArray(row.top) ? row.top : []) as SearchTopCard[],
    summary: summarizeSearch({
      nights: row.nights,
      fieldPrices: cleanPrices(row.fieldPrices),
      aptPrices: cleanPrices(row.aptPrices),
      ours,
      fieldReported: row.fieldReported,
      fieldLoaded: row.fieldLoaded,
    }),
  };
}

export async function readSearchPosition(): Promise<SearchPositionResponse> {
  const today = pragueToday();
  const [map, stayRules, rows] = await Promise.all([
    loadNightMap(today, addDays(today, SEARCH_HORIZON_DAYS + 3)),
    loadStayRules(today, addDays(today, SEARCH_HORIZON_DAYS + 3)),
    db
      .select()
      .from(searchChecks)
      .where(and(gte(searchChecks.checkIn, today), lte(searchChecks.checkIn, addDays(today, READ_AHEAD_DAYS))))
      .orderBy(desc(searchChecks.capturedAt)),
  ]);

  const key = (checkIn: string, nights: number, adults: number) => `${checkIn}|${nights}|${adults}`;
  const byStay = new Map<string, SearchCheckRow[]>();
  for (const r of rows) {
    const k = key(r.checkIn, r.nights, r.adults);
    const list = byStay.get(k) ?? [];
    list.push(r); // newest first — the query orders by capture time
    byStay.set(k, list);
  }

  const out: SearchStayRow[] = [];
  const seen = new Set<string>();
  const push = (checkIn: string, nights: number, adults: number, openUnits: string[], planned: boolean) => {
    const k = key(checkIn, nights, adults);
    if (seen.has(k)) return;
    seen.add(k);
    const captures = byStay.get(k) ?? [];
    const checkOut = addDays(checkIn, nights);
    out.push({
      checkIn,
      checkOut,
      nights,
      adults,
      openUnits,
      planned,
      bookingUrl: bookingSearchUrl(checkIn, checkOut, adults),
      latest: captures[0] ? toCaptureView(captures[0]) : null,
      previous: captures[1] ? toCaptureView(captures[1]) : null,
    });
  };

  for (const p of planSearches(today, map, PARITY_UNITS, stayRules.rules)) {
    push(p.checkIn, p.nights, p.adults, p.openUnits, true);
  }
  // Stays captured by hand that the plan does not list (other lengths, later dates).
  for (const r of rows) {
    const open = PARITY_UNITS.map((u) => u.id).filter((id) => canSellStay(map, stayRules.rules, id, r.checkIn, r.nights));
    push(r.checkIn, r.nights, r.adults, open, false);
  }

  out.sort((a, b) => a.checkIn.localeCompare(b.checkIn) || a.adults - b.adults || a.nights - b.nights);
  return {
    today,
    rows: out,
    horizonDays: SEARCH_HORIZON_DAYS,
    restrictionsRead: stayRules.ok,
    generatedAt: new Date().toISOString(),
  };
}
