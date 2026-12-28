/**
 * Which Booking.com searches are worth capturing in the next 14 days — pure, so
 * it is testable without a database (data-access/pricing/searchChecks.ts loads
 * the inputs).
 *
 * "Worth checking" mirrors how the apartments sell on Booking.com (Mar–Dec
 * 2026: 2 nights = 50 % of bookings, 3 nights 18 %, 1 night 13 %):
 *   - 2 nights · 2 adults when a studio can sell the stay,
 *   - 2 nights · 4 adults when a 2BR can sell it (3 nights when only a 3-night
 *     stay sells — the 2BRs carry seasonal min-stay 3),
 *   - 1 night · 2 adults within 7 days, on a single open night between bookings.
 *
 * A unit "can sell" a stay when every night is open in the PriceLabs snapshot,
 * the check-in's min stay allows the length, AND the stay restrictions set on
 * Transactions (Beds24 calendar overrides) allow it: no "no check-in" on the
 * arrival day and no "no check-out" on the departure day. Without the last
 * part a day like 1 Jan 2027 (no check-in — no cleaners) showed up as
 * "Not listed" on Booking, which was the rule working, not a price problem.
 */
import type { NightMap } from '@/data-access/pricing/planSlots';

export const SEARCH_HORIZON_DAYS = 14;
const ONE_NIGHT_DAYS = 7;

export interface StayRules {
  /** unit id → days nobody may ARRIVE (noCheckIn, noCheckInOrCheckOut). */
  noArrival: Map<string, Set<string>>;
  /** unit id → days nobody may LEAVE (noCheckOut, noCheckInOrCheckOut). */
  noDeparture: Map<string, Set<string>>;
}

export const NO_RULES: StayRules = { noArrival: new Map(), noDeparture: new Map() };

export interface PlannedSearch {
  checkIn: string;
  nights: number;
  adults: number;
  openUnits: string[];
}

export interface SearchPlanUnit {
  id: string;
  /** 2 = studio (2-adult searches), 3 = 2BR (4-adult searches). */
  shortStayNights: number;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function nightOpen(map: NightMap, unitId: string, date: string): boolean {
  return map.get(unitId)?.get(date)?.sellable === true;
}

/** Every night open, min stay met, and the arrival/departure days allowed. */
export function canSellStay(map: NightMap, rules: StayRules, unitId: string, checkIn: string, nights: number): boolean {
  for (let n = 0; n < nights; n++) if (!nightOpen(map, unitId, addDays(checkIn, n))) return false;
  if ((map.get(unitId)?.get(checkIn)?.minStay ?? 1) > nights) return false;
  if (rules.noArrival.get(unitId)?.has(checkIn)) return false;
  if (rules.noDeparture.get(unitId)?.has(addDays(checkIn, nights))) return false;
  return true;
}

export function planSearches(
  today: string,
  map: NightMap,
  units: readonly SearchPlanUnit[],
  rules: StayRules = NO_RULES,
  horizon = SEARCH_HORIZON_DAYS,
): PlannedSearch[] {
  const studios = units.filter((u) => u.shortStayNights === 2).map((u) => u.id);
  const twoBeds = units.filter((u) => u.shortStayNights === 3).map((u) => u.id);
  const all = units.map((u) => u.id);
  const out: PlannedSearch[] = [];

  for (let lead = 0; lead < horizon; lead++) {
    const checkIn = addDays(today, lead);

    if (lead < ONE_NIGHT_DAYS) {
      // A single open night (the next one closed): only a 1-night stay fills it.
      const gapUnits = all.filter(
        (id) => canSellStay(map, rules, id, checkIn, 1) && !nightOpen(map, id, addDays(checkIn, 1)),
      );
      if (gapUnits.length > 0) out.push({ checkIn, nights: 1, adults: 2, openUnits: gapUnits });
    }

    const studioOpen = studios.filter((id) => canSellStay(map, rules, id, checkIn, 2));
    if (studioOpen.length > 0) out.push({ checkIn, nights: 2, adults: 2, openUnits: studioOpen });

    const twoBed2 = twoBeds.filter((id) => canSellStay(map, rules, id, checkIn, 2));
    const twoBed3 = twoBeds.filter((id) => canSellStay(map, rules, id, checkIn, 3));
    if (twoBed2.length > 0) out.push({ checkIn, nights: 2, adults: 4, openUnits: twoBed2 });
    else if (twoBed3.length > 0) out.push({ checkIn, nights: 3, adults: 4, openUnits: twoBed3 });
  }
  return out;
}
