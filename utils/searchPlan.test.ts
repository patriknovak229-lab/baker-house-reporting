import { describe, expect, it } from 'vitest';
import type { NightMap } from '@/data-access/pricing/planSlots';
import { canSellStay, NO_RULES, planSearches, type StayRules } from '@/utils/searchPlan';

const UNITS = [
  { id: 'urban-1kk', shortStayNights: 2 },
  { id: 'deluxe-1kk', shortStayNights: 2 },
  { id: 'o308', shortStayNights: 3 },
  { id: 'k201', shortStayNights: 3 },
];

/** All four units open on every listed date, min stay 1, except where `closed` says otherwise. */
function nightMap(dates: string[], closed: Record<string, string[]> = {}, minStay: Record<string, number> = {}): NightMap {
  const map: NightMap = new Map();
  for (const u of UNITS) {
    map.set(
      u.id,
      new Map(dates.map((d) => [d, { sellable: !(closed[u.id] ?? []).includes(d), minStay: minStay[`${u.id}|${d}`] ?? 1 }])),
    );
  }
  return map;
}

const DATES = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03', '2027-01-04'];

describe('canSellStay', () => {
  it('honours a no-check-in day (1 Jan — no cleaners)', () => {
    const map = nightMap(DATES);
    const rules: StayRules = { noArrival: new Map([['deluxe-1kk', new Set(['2027-01-01'])]]), noDeparture: new Map() };
    expect(canSellStay(map, rules, 'deluxe-1kk', '2027-01-01', 2)).toBe(false);
    // staying THROUGH the day is fine — only arriving on it is not
    expect(canSellStay(map, rules, 'deluxe-1kk', '2026-12-31', 2)).toBe(true);
    expect(canSellStay(map, NO_RULES, 'deluxe-1kk', '2027-01-01', 2)).toBe(true);
  });

  it('honours a no-check-out day on the departure morning', () => {
    const map = nightMap(DATES);
    const rules: StayRules = { noArrival: new Map(), noDeparture: new Map([['k201', new Set(['2027-01-02'])]]) };
    expect(canSellStay(map, rules, 'k201', '2026-12-31', 2)).toBe(false); // leaves 2 Jan
    expect(canSellStay(map, rules, 'k201', '2026-12-31', 3)).toBe(true); // leaves 3 Jan
  });

  it('needs every night open and the min stay met', () => {
    const map = nightMap(DATES, { 'urban-1kk': ['2026-12-31'] }, { 'o308|2027-01-02': 3 });
    expect(canSellStay(map, NO_RULES, 'urban-1kk', '2026-12-30', 2)).toBe(false);
    expect(canSellStay(map, NO_RULES, 'o308', '2027-01-02', 2)).toBe(false);
    expect(canSellStay(map, NO_RULES, 'o308', '2027-01-02', 3)).toBe(true);
  });
});

describe('planSearches', () => {
  it('drops a check-in day that no open unit may arrive on', () => {
    const map = nightMap(DATES);
    const blockAll = new Map(UNITS.map((u) => [u.id, new Set(['2027-01-01'])]));
    const plan = planSearches('2026-12-29', map, UNITS, { noArrival: blockAll, noDeparture: new Map() }, 5);
    expect(plan.filter((p) => p.checkIn === '2027-01-01')).toEqual([]);
    expect(plan.some((p) => p.checkIn === '2026-12-31' && p.nights === 2 && p.adults === 2)).toBe(true);
  });

  it('lists 2n studios, 2n/4 adults 2BRs, and 1n gap nights close in', () => {
    const map = nightMap(DATES, { 'urban-1kk': ['2026-12-30'] });
    const plan = planSearches('2026-12-29', map, UNITS, NO_RULES, 1);
    expect(plan).toEqual([
      { checkIn: '2026-12-29', nights: 1, adults: 2, openUnits: ['urban-1kk'] },
      { checkIn: '2026-12-29', nights: 2, adults: 2, openUnits: ['deluxe-1kk'] },
      { checkIn: '2026-12-29', nights: 2, adults: 4, openUnits: ['o308', 'k201'] },
    ]);
  });
});
