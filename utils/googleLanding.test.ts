import { describe, expect, it } from 'vitest';
import {
  isLandingBot,
  landingDayFromHash,
  landingIncrements,
  landingRecord,
  sanitizeLanding,
} from './googleLanding';

const today = '2026-11-30';

describe('sanitizeLanding', () => {
  it('keeps a real page-1 landing (the 15–16 Dec Urban check)', () => {
    const r = sanitizeLanding({ s: 'land', a: '2026-12-15', d: '2026-12-16', ad: 2, o: 1, t: 1, l: 'en' }, today);
    expect(r).toEqual({ ok: true, beacon: { s: 'land', a: '2026-12-15', d: '2026-12-16', ad: 2, o: 1, t: 1, l: 'en' } });
  });

  it('rejects unknown steps and non-objects', () => {
    expect(sanitizeLanding({ s: 'purchase' }, today).ok).toBe(false);
    expect(sanitizeLanding('land', today).ok).toBe(false);
    expect(sanitizeLanding(null, today).ok).toBe(false);
  });

  it('drops free-form and nonsense fields but keeps the step', () => {
    const r = sanitizeLanding(
      { s: 'details', a: '2026-12-16', d: '2026-12-15', ad: 99, o: -1, t: 5, l: 'english', email: 'x@y.z' },
      today,
    );
    expect(r).toEqual({ ok: true, beacon: { s: 'details' } });
  });

  it('rejects impossible dates', () => {
    const r = sanitizeLanding({ s: 'land', a: '2026-02-31', d: '2026-03-02' }, today);
    expect(r).toEqual({ ok: true, beacon: { s: 'land' } });
  });
});

describe('counters and records', () => {
  it('counts priced rooms in buckets and the advertised room', () => {
    expect(landingIncrements({ s: 'land', o: 0, t: 0, l: 'cs' })).toEqual({
      land: 1,
      'land|lang=cs': 1,
      'land|priced=0': 1,
      'land|toppriced=0': 1,
    });
    expect(landingIncrements({ s: 'land', o: 4 })).toEqual({ land: 1, 'land|priced=3+': 1 });
    expect(landingIncrements({ s: 'details', o: 0 })).toEqual({ details: 1 });
  });

  it('stores a record only for landings with dates', () => {
    expect(landingRecord({ s: 'land', a: '2026-12-15', d: '2026-12-16', o: 1 })).toEqual({
      a: '2026-12-15',
      d: '2026-12-16',
      ad: 0,
      o: 1,
    });
    expect(landingRecord({ s: 'land' })).toBeNull();
    expect(landingRecord({ s: 'details', a: '2026-12-15', d: '2026-12-16' })).toBeNull();
  });

  it('reads a day hash back', () => {
    expect(
      landingDayFromHash('2026-11-30', {
        land: '3',
        details: 1,
        'land|priced=0': 1,
        'land|toppriced=0': 2,
        '_dropped|bot': 4,
        '_dropped|origin': 1,
      }),
    ).toEqual({ day: '2026-11-30', land: 3, details: 1, noPrice: 1, topNoPrice: 2, dropped: 5 });
    expect(landingDayFromHash('2026-11-30', null).land).toBe(0);
  });
});

describe('isLandingBot', () => {
  it('drops crawlers and empty agents, keeps browsers', () => {
    expect(isLandingBot('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(isLandingBot('AdsBot-Google (+http://www.google.com/adsbot.html)')).toBe(true);
    expect(isLandingBot('')).toBe(true);
    expect(
      isLandingBot('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile Safari/604.1'),
    ).toBe(false);
  });
});
