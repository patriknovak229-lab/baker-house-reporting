import { describe, expect, it } from 'vitest';
import {
  buildOverrideEntry,
  carriedFields,
  cutReason,
  hasNonPriceFields,
  isAppOverride,
  leftoverFloors,
  nightEconomics,
  planCut,
  priceMatches,
  targetPrice,
  validateCutRequest,
  validateRemoveRequest,
} from '@/utils/priceCut';

const UNITS = ['urban-1kk', 'deluxe-1kk', 'o308', 'k201'];
const TODAY = '2026-12-28';

describe('targetPrice', () => {
  it('cuts today’s price by the percent', () => {
    expect(targetPrice(1900, 'percent', -10)).toBe(1710);
    expect(targetPrice(2348, 'percent', -15)).toBe(1996);
  });
  it('uses the fixed value as is', () => {
    expect(targetPrice(1900, 'fixed', 1650)).toBe(1650);
  });
});

describe('buildOverrideEntry', () => {
  it('percent cut leaves the min price alone by default', () => {
    const e = buildOverrideEntry('2027-01-12', 'percent', -15, 5460, null, 'BH app: -15 %');
    expect(e).toEqual({
      date: '2027-01-12',
      price: '-15',
      price_type: 'percent',
      currency: 'CZK',
      reason: 'BH app: -15 %',
    });
  });

  it('percent cut below the min lowers that night’s floor to the target', () => {
    const e = buildOverrideEntry('2027-01-12', 'percent', -10, 1890, null, 'BH app: -10 %', 1890);
    expect(e).toMatchObject({ price: '-10', price_type: 'percent', min_price: 1890, min_price_type: 'fixed' });
  });

  it('drops the floor an earlier app cut pinned, keeps one set by hand', () => {
    const app = { date: '2027-01-01', price: '-15', price_type: 'percent', min_price: 4855, min_price_type: 'fixed', reason: 'BH app: -15 % by patrik' };
    expect(buildOverrideEntry('2027-01-01', 'percent', -15, 4689, app, 'BH app')).not.toHaveProperty('min_price');
    const hand = { date: '2027-01-01', price: '10', price_type: 'percent', min_price: 3000, min_price_type: 'fixed', reason: '' };
    expect(buildOverrideEntry('2027-01-01', 'percent', -15, 4689, hand, 'BH app')).toMatchObject({ min_price: 3000, min_price_type: 'fixed' });
    // …unless the cut goes below it.
    expect(buildOverrideEntry('2027-01-01', 'percent', -15, 2550, hand, 'BH app', 2550)).toMatchObject({ min_price: 2550 });
  });

  it('fixed cut sends the price as a string with the PMS currency', () => {
    const e = buildOverrideEntry('2027-01-12', 'fixed', 1650, 1650, null, 'r');
    expect(e).toMatchObject({ price: '1650', price_type: 'fixed', currency: 'CZK' });
    expect(e).not.toHaveProperty('min_price');
  });

  it('keeps a min stay and check-in rule set in PriceLabs, replaces the old price', () => {
    const existing = {
      date: '2027-01-12',
      price: '5',
      price_type: 'percent',
      min_stay: 2,
      check_in_check_out_enabled: '1',
      check_in: '1111100',
      check_out: '1111111',
      lead_time_expiry: -1,
      reason: 'by hand',
    };
    const e = buildOverrideEntry('2027-01-12', 'percent', -10, 1710, existing, 'BH app');
    expect(e).toMatchObject({ min_stay: 2, check_in_check_out_enabled: '1', check_in: '1111100', check_out: '1111111', price: '-10' });
    expect(e).not.toHaveProperty('lead_time_expiry');
    expect(e.reason).toBe('BH app');
  });
});

describe('carriedFields', () => {
  it('drops unset sentinels and half pairs', () => {
    expect(carriedFields({ date: 'd', min_stay: -1, max_price: 9000, check_in_check_out_enabled: '0', check_in: '1111111' })).toEqual({});
    expect(carriedFields({ date: 'd', max_price: 9000, max_price_type: 'fixed' })).toEqual({ max_price: 9000, max_price_type: 'fixed' });
  });
  it('an app cut (its own floor included) has nothing to carry, so the app may remove it', () => {
    expect(
      hasNonPriceFields({ date: 'd', price: '-10', price_type: 'percent', min_price: 1710, min_price_type: 'fixed', reason: 'BH app: -10 %' }),
    ).toBe(false);
    expect(hasNonPriceFields({ date: 'd', price: '-10', price_type: 'percent', min_stay: 2 })).toBe(true);
  });
  it('a floor set by hand in PriceLabs is kept, so the app will not remove it', () => {
    expect(hasNonPriceFields({ date: 'd', price: '-10', price_type: 'percent', min_price: 3000, min_price_type: 'fixed' })).toBe(true);
    expect(carriedFields({ date: 'd', min_price: 3000 })).toEqual({});
  });
});

describe('planCut', () => {
  const APP_15 = { date: '2027-01-01', price: '-15', price_type: 'percent', min_price: 4855, min_price_type: 'fixed', reason: 'BH app: -15 %' };

  it('a first cut on a night above the min: % of today’s price, floor untouched', () => {
    const p = planCut({ current: 6423, customized: 6423, minimum: 2100 }, 'percent', -15, null, 2100);
    expect(p).toEqual({ base: 6423, floor: 2100, target: 5460, lowersFloor: false });
  });

  it('re-cutting a night replaces the earlier cut instead of compounding (1 Jan 2027, Deluxe)', () => {
    // Live 29 Dec: customized 4689 includes the −15 %, the app floor 4855 pins the price.
    const p = planCut({ current: 4855, customized: 4689, minimum: 4855 }, 'percent', -15, APP_15, 2100);
    expect(p.base).toBe(5516);
    expect(p.floor).toBe(2100);
    expect(p.target).toBe(4689);
    expect(p.lowersFloor).toBe(false);
  });

  it('a night at the min: % of today’s price, and that night’s floor goes down with it', () => {
    const p = planCut({ current: 2100, customized: 1800, minimum: 2100 }, 'percent', -10, null, 2100);
    expect(p).toEqual({ base: 2100, floor: 2100, target: 1890, lowersFloor: true });
  });

  it('a cut that crosses the min from above lowers the floor to exactly the cut price', () => {
    const p = planCut({ current: 2300, customized: 2300, minimum: 2100 }, 'percent', -15, null, 2100);
    expect(p).toMatchObject({ target: 1955, lowersFloor: true });
  });

  it('a hand-set fixed price is not the base: the % counts from PriceLabs’ recommendation', () => {
    const hand = { date: '2026-12-31', price: '5000', price_type: 'fixed', reason: '' };
    const p = planCut({ current: 5000, customized: 6423, minimum: 2100 }, 'percent', -15, hand, 2100);
    expect(p.target).toBe(5460); // ≥ 5000 → the preview blocks it as "not lower than today's"
  });

  it('fixed never lowers the floor (fixed prices ignore the min)', () => {
    const p = planCut({ current: 2100, customized: 1800, minimum: 2100 }, 'fixed', 1700, null, 2100);
    expect(p).toMatchObject({ target: 1700, lowersFloor: false });
  });

  it('without a recommendation it falls back to today’s price', () => {
    expect(planCut({ current: 3000, customized: null, minimum: 2100 }, 'percent', -10, null, 2100).target).toBe(2700);
  });
});

describe('leftoverFloors', () => {
  it('flags a floor PriceLabs kept on a night the app wrote none', () => {
    const written = [
      { date: '2027-01-01', price: '-15', price_type: 'percent' },
      { date: '2027-01-02', price: '-15', price_type: 'percent', min_price: 1900, min_price_type: 'fixed' },
    ];
    const stored = [
      { date: '2027-01-01', price: '-15', price_type: 'percent', min_price: 4855, min_price_type: 'fixed' },
      { date: '2027-01-02', price: '-15', price_type: 'percent', min_price: 1900, min_price_type: 'fixed' },
    ];
    expect(leftoverFloors(written, stored)).toEqual([{ date: '2027-01-01', floor: 4855 }]);
    expect(leftoverFloors(written, [{ date: '2027-01-01', price: '-15', price_type: 'percent' }])).toEqual([]);
  });
});

describe('reason / ownership', () => {
  it('tags app overrides so they can be told from hand-made ones', () => {
    const r = cutReason('percent', -10, 'patrik@example.com', 'search #48');
    expect(r).toBe('BH app: -10 % by patrik — search #48');
    expect(isAppOverride({ reason: r })).toBe(true);
    expect(isAppOverride({ reason: 'DSO update' })).toBe(false);
  });
});

describe('nightEconomics', () => {
  it('Booking NR per night ≈ price1 × 0.967 and net after 19.3 % commission', () => {
    const e = nightEconomics(1900, 'urban-1kk');
    expect(e.bookingNightly).toBe(1838); // 1900 × 1.3 × 0.8 × 0.93
    expect(e.netNightly).toBe(1483);
    expect(e.contribution).toBe(1483 - 271);
  });
});

describe('priceMatches', () => {
  it('allows PriceLabs rounding (1 % or 2 Kč)', () => {
    expect(priceMatches(1710, 1710)).toBe(true);
    expect(priceMatches(1719, 1710)).toBe(true);
    expect(priceMatches(1900, 1710)).toBe(false);
    expect(priceMatches(null, 1710)).toBe(false);
  });
});

describe('validateCutRequest', () => {
  const ok = { unitIds: ['urban-1kk'], dates: ['2027-01-12', '2027-01-13'], mode: 'percent', value: -10, applyNow: true };
  it('accepts a normal cut', () => {
    const r = validateCutRequest(ok, TODAY, UNITS);
    expect('req' in r && r.req.dates).toEqual(['2027-01-12', '2027-01-13']);
  });
  it('refuses raises, huge cuts, past nights and unknown units', () => {
    expect(validateCutRequest({ ...ok, value: 5 }, TODAY, UNITS)).toHaveProperty('error');
    expect(validateCutRequest({ ...ok, value: -55 }, TODAY, UNITS)).toHaveProperty('error');
    expect(validateCutRequest({ ...ok, dates: ['2026-12-27'] }, TODAY, UNITS)).toHaveProperty('error');
    expect(validateCutRequest({ ...ok, unitIds: ['x'] }, TODAY, UNITS)).toHaveProperty('error');
    expect(validateCutRequest({ ...ok, mode: 'fixed', value: 12.5 }, TODAY, UNITS)).toHaveProperty('error');
  });
  it('dedupes and sorts nights', () => {
    const r = validateCutRequest({ ...ok, dates: ['2027-01-13', '2027-01-12', '2027-01-13'] }, TODAY, UNITS);
    expect('req' in r && r.req.dates).toEqual(['2027-01-12', '2027-01-13']);
  });
});

describe('validateRemoveRequest', () => {
  it('needs a known unit and future nights', () => {
    expect(validateRemoveRequest({ unitId: 'k201', dates: ['2027-01-12'] }, TODAY, UNITS)).toHaveProperty('req');
    expect(validateRemoveRequest({ unitId: 'k201', dates: ['2026-01-12'] }, TODAY, UNITS)).toHaveProperty('error');
  });
});
