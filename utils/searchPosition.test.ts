import { describe, expect, it } from 'vitest';
import {
  bookingSearchUrl,
  parseCapturePayload,
  percentile,
  shareBelow,
  summarizeSearch,
  unitHintFromName,
  type SearchOurCard,
} from '@/utils/searchPosition';
import { searchBookmarkletHref } from '@/utils/searchBookmarklet';

const card = (over: Partial<SearchOurCard>): SearchOurCard => ({
  rank: 42,
  title: 'Baker House Apartments',
  unitName: 'Apartment with Terrace',
  unitHint: 'urban-1kk',
  price: 3869,
  originalPrice: null,
  featured: false,
  score: 9.1,
  labels: [],
  ...over,
});

describe('percentile / shareBelow', () => {
  const sorted = [1000, 2000, 3000, 4000];
  it('nearest-rank percentiles', () => {
    expect(percentile(sorted, 0.5)).toBe(2000);
    expect(percentile(sorted, 0.75)).toBe(3000);
    expect(percentile([], 0.5)).toBeNull();
  });
  it('share strictly cheaper', () => {
    expect(shareBelow(sorted, 3000)).toBe(0.5);
    expect(shareBelow(sorted, 999)).toBe(0);
    expect(shareBelow(sorted, 5000)).toBe(1);
  });
});

describe('summarizeSearch', () => {
  const field = Array.from({ length: 100 }, (_, i) => 2000 + i * 40); // 2000 … 5960
  it('measures against apartments when there are enough of them', () => {
    const apt = field.filter((_, i) => i % 2 === 0); // 50 cards
    const s = summarizeSearch({ nights: 2, fieldPrices: field, aptPrices: apt, ours: [card({})], fieldReported: 100, fieldLoaded: 100 });
    expect(s.basis).toBe('apartments');
    expect(s.ourRank).toBe(42);
    expect(s.shareCheaper).toBeCloseTo(0.48, 2);
    expect(s.verdict).toBe('competitive');
    expect(s.partial).toBe(false);
  });
  it('flags overpriced at 75 % of the field cheaper', () => {
    const s = summarizeSearch({ nights: 2, fieldPrices: field, aptPrices: [], ours: [card({ price: 5200 })], fieldReported: 337, fieldLoaded: 100 });
    expect(s.basis).toBe('all');
    expect(s.verdict).toBe('overpriced');
    expect(s.partial).toBe(true);
    expect(s.medianNightly).toBe(Math.round(percentile(field, 0.5)! / 2));
  });
  it('not listed when our card is missing', () => {
    expect(summarizeSearch({ nights: 1, fieldPrices: field, aptPrices: [], ours: [], fieldReported: null, fieldLoaded: null }).verdict).toBe('not-listed');
  });
  it('uses our cheapest card when Booking shows two', () => {
    const s = summarizeSearch({ nights: 2, fieldPrices: field, aptPrices: [], ours: [card({ rank: 10, price: 5000 }), card({ rank: 30, price: 3000 })], fieldReported: 100, fieldLoaded: 100 });
    expect(s.ourPrice).toBe(3000);
    expect(s.ourRank).toBe(10);
  });
});

describe('parseCapturePayload', () => {
  const good = {
    v: 1,
    url: 'https://www.booking.com/searchresults.en-gb.html?…',
    checkIn: '2027-01-12',
    checkOut: '2027-01-14',
    adults: 2,
    reported: 389,
    loaded: 389,
    prices: [4159, 3869, 'x', -5, 2500],
    apt: [3869, 4000],
    ours: [{ rank: 42, title: 'Baker House Apartments', unitName: 'Apartment with Terrace', price: 3869, featured: false, labels: ['Getaway Deal'] }],
    top: [{ rank: 1, title: 'Hotel A', price: 3000, featured: true, apt: false }],
    featured: 3,
    capturedAt: '2026-12-28T19:35:00.000Z',
  };
  it('cleans and sorts prices, maps the unit', () => {
    const r = parseCapturePayload(good);
    if (!('payload' in r)) throw new Error(r.error);
    expect(r.payload.prices).toEqual([2500, 3869, 4159]);
    expect(r.payload.ours[0].unitHint).toBe('urban-1kk');
  });
  it('refuses captures without prices or dates', () => {
    expect(parseCapturePayload({ ...good, prices: [] })).toHaveProperty('error');
    expect(parseCapturePayload({ ...good, checkIn: '12.1.2027' })).toHaveProperty('error');
    expect(parseCapturePayload({ ...good, checkOut: '2027-03-30' })).toHaveProperty('error');
  });
});

describe('unit hints and URLs', () => {
  it('maps Booking unit names', () => {
    expect(unitHintFromName('Studio with Terrace')).toBe('urban-1kk');
    expect(unitHintFromName('Deluxe Studio')).toBe('deluxe-1kk');
    expect(unitHintFromName('Two-Bedroom Deluxe Apartment with Balcony')).toBe('2br');
    expect(unitHintFromName('Something else')).toBeNull();
  });
  it('builds the Brno search URL', () => {
    const u = new URL(bookingSearchUrl('2027-01-12', '2027-01-14', 4));
    expect(u.searchParams.get('dest_id')).toBe('-542184');
    expect(u.searchParams.get('group_adults')).toBe('4');
    expect(u.searchParams.get('selected_currency')).toBe('CZK');
  });
});

describe('bookmarklet', () => {
  it('is valid JavaScript once the bookmark URL is decoded, and targets the app origin', () => {
    const href = searchBookmarkletHref('https://reporting.example.cz/');
    expect(href.startsWith('javascript:')).toBe(true);
    const code = decodeURIComponent(href.slice('javascript:'.length));
    expect(code).toContain("const APP = 'https://reporting.example.cz'");
    expect(() => new Function(code)).not.toThrow();
  });
});
