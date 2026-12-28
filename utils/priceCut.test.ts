import { describe, expect, it } from 'vitest';
import {
  buildOverrideEntry,
  carriedFields,
  cutReason,
  hasNonPriceFields,
  isAppOverride,
  nightEconomics,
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
  it('percent cut also lowers that night’s floor to the target, so it lands at the min price', () => {
    const e = buildOverrideEntry('2027-01-12', 'percent', -10, 1710, null, 'BH app: -10 %');
    expect(e).toEqual({
      date: '2027-01-12',
      price: '-10',
      price_type: 'percent',
      min_price: 1710,
      min_price_type: 'fixed',
      currency: 'CZK',
      reason: 'BH app: -10 %',
    });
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
  it('a price-only override has nothing to carry, so the app may remove it', () => {
    expect(hasNonPriceFields({ date: 'd', price: '-10', price_type: 'percent', min_price: 1710, min_price_type: 'fixed' })).toBe(false);
    expect(hasNonPriceFields({ date: 'd', price: '-10', price_type: 'percent', min_stay: 2 })).toBe(true);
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
