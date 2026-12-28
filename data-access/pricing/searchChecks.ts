/**
 * Booking.com search position — storage and the 14-day plan.
 *
 * Captures arrive from the operator's browser (utils/searchBookmarklet.ts →
 * /search-capture → POST /api/pricing/search) and are stored append-only.
 * The card shows, for every stay worth checking in the next 14 days, the
 * latest capture and the one before it.
 *
 * "Worth checking" mirrors how the apartments actually sell (Booking.com,
 * Mar–Dec 2026: 2 nights = 50 % of bookings, 3 nights 18 %, 1 night 13 %):
 *   - 2 nights · 2 adults when a studio can sell the stay,
 *   - 2 nights · 4 adults when a 2BR can sell it (3 nights when only a 3-night
 *     stay sells — the 2BRs carry seasonal min-stay 3),
 *   - 1 night · 2 adults within 7 days, on a single open night between bookings.
 * Availability comes from the PriceLabs snapshot (market_daily), like the
 * parity sweep planner.
 */
import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { searchChecks } from '@/lib/db/schema';
import { PARITY_UNITS } from '@/data/parityConfig';
import { loadNightMap, staySellablePerMarket, type NightMap } from '@/data-access/pricing/planSlots';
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

export const SEARCH_HORIZON_DAYS = 14;
const ONE_NIGHT_DAYS = 7;
/** Captures older than this before the stay are still shown, but nothing older is read. */
const READ_AHEAD_DAYS = 60;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

function nightOpen(map: NightMap, unitId: string, date: string): boolean {
  return map.get(unitId)?.get(date)?.sellable === true;
}

interface PlannedSearch {
  checkIn: string;
  nights: number;
  adults: number;
  openUnits: string[];
}

/** The searches that matter for the next `horizon` days, given the night map. */
export function planSearches(today: string, map: NightMap, horizon = SEARCH_HORIZON_DAYS): PlannedSearch[] {
  const studios = PARITY_UNITS.filter((u) => u.shortStayNights === 2).map((u) => u.id);
  const twoBeds = PARITY_UNITS.filter((u) => u.shortStayNights === 3).map((u) => u.id);
  const out: PlannedSearch[] = [];

  for (let lead = 0; lead < horizon; lead++) {
    const checkIn = addDays(today, lead);

    if (lead < ONE_NIGHT_DAYS) {
      // A single open night between two closed ones (or a closed next night):
      // only a 1-night stay can fill it.
      const gapUnits = PARITY_UNITS.map((u) => u.id).filter(
        (id) => staySellablePerMarket(map, id, checkIn, 1) && !nightOpen(map, id, addDays(checkIn, 1)),
      );
      if (gapUnits.length > 0) out.push({ checkIn, nights: 1, adults: 2, openUnits: gapUnits });
    }

    const studioOpen = studios.filter((id) => staySellablePerMarket(map, id, checkIn, 2));
    if (studioOpen.length > 0) out.push({ checkIn, nights: 2, adults: 2, openUnits: studioOpen });

    const twoBed2 = twoBeds.filter((id) => staySellablePerMarket(map, id, checkIn, 2));
    const twoBed3 = twoBeds.filter((id) => staySellablePerMarket(map, id, checkIn, 3));
    if (twoBed2.length > 0) out.push({ checkIn, nights: 2, adults: 4, openUnits: twoBed2 });
    else if (twoBed3.length > 0) out.push({ checkIn, nights: 3, adults: 4, openUnits: twoBed3 });
  }
  return out;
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
  const [map, rows] = await Promise.all([
    loadNightMap(today, addDays(today, SEARCH_HORIZON_DAYS + 3)),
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

  for (const p of planSearches(today, map)) push(p.checkIn, p.nights, p.adults, p.openUnits, true);
  // Stays captured by hand that the plan does not list (other lengths, later dates).
  for (const r of rows) {
    const open = PARITY_UNITS.map((u) => u.id).filter((id) => staySellablePerMarket(map, id, r.checkIn, r.nights));
    push(r.checkIn, r.nights, r.adults, open, false);
  }

  out.sort((a, b) => a.checkIn.localeCompare(b.checkIn) || a.adults - b.adults || a.nights - b.nights);
  return { today, rows: out, horizonDays: SEARCH_HORIZON_DAYS, generatedAt: new Date().toISOString() };
}
