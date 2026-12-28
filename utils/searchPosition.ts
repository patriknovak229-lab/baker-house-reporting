/**
 * Booking.com search position — client-safe types and the pure maths.
 *
 * A capture is one logged-out Booking.com search (Brno, given dates and party)
 * read by the bookmarklet in the operator's browser: every card's stay price,
 * where our card ranks in the default sort, and what our card charges. The
 * server stores it as-is (search_checks); everything below derives the
 * position from the stored arrays, so the thresholds can change later without
 * a new capture.
 */

/** Booking.com destination id of Brno (city). */
export const BRNO_DEST_ID = '-542184';

/** Below this many apartment-like cards, positions fall back to the whole field. */
export const MIN_APT_FIELD = 15;

/** Share of the field cheaper than us at/above which a stay counts as overpriced. */
export const OVERPRICED_SHARE = 0.75;
/** …and at/above which it is "above the median". */
export const ABOVE_MEDIAN_SHARE = 0.5;

export interface SearchOurCard {
  /** 1-based position in Booking's default sort ("Our top picks"). */
  rank: number;
  title: string;
  /** The unit Booking recommends on our card for this party ("Deluxe Studio"). */
  unitName: string | null;
  /** Best-effort mapping of unitName to a PARITY_UNITS id; '2br' when it cannot tell O.308 from K.201. */
  unitHint: string | null;
  /** Stay total in CZK as the card shows it. */
  price: number | null;
  originalPrice: number | null;
  featured: boolean;
  score: number | null;
  /** Deal badges on our card ("Getaway Deal", "Genius"). */
  labels: string[];
}

export interface SearchTopCard {
  rank: number;
  title: string;
  price: number | null;
  featured: boolean;
  apt: boolean;
}

/** What the bookmarklet sends (in the URL fragment of /search-capture). */
export interface SearchCapturePayload {
  v: 1;
  url: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  reported: number | null;
  loaded: number;
  prices: number[];
  apt: number[];
  ours: SearchOurCard[];
  top: SearchTopCard[];
  featured: number;
  capturedAt: string;
}

export type SearchVerdict = 'competitive' | 'above-median' | 'overpriced' | 'not-listed';

export interface SearchSummary {
  fieldSize: number;
  /** Which field the shares below were measured against. */
  basis: 'apartments' | 'all';
  median: number | null;
  p25: number | null;
  p75: number | null;
  allMedian: number | null;
  aptMedian: number | null;
  /** Our cheapest card. */
  ourPrice: number | null;
  ourRank: number | null;
  ourUnit: string | null;
  ourFeatured: boolean;
  /** Share of the basis field strictly cheaper than our price (0 = cheapest). */
  shareCheaper: number | null;
  /** Share of every priced card strictly cheaper than us. */
  allShareCheaper: number | null;
  /** Our price ÷ basis median. */
  vsMedian: number | null;
  /** Nightly price that would put us at the basis median (stay total ÷ nights). */
  medianNightly: number | null;
  verdict: SearchVerdict;
  /** Cards loaded < reported count — the field is a partial read. */
  partial: boolean;
}

/** Nearest-rank percentile of an ascending array; null when empty. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

/** Share of `sorted` strictly below `price` (0–1); null when there is no field. */
export function shareBelow(sorted: number[], price: number): number | null {
  if (sorted.length === 0) return null;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < price) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

/** Positive integer stay prices, ascending. Anything else is dropped. */
export function cleanPrices(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 2_000_000)
    .map((n) => Math.round(n))
    .sort((a, b) => a - b);
}

export function verdictFor(shareCheaper: number | null): Exclude<SearchVerdict, 'not-listed'> {
  if (shareCheaper === null) return 'competitive';
  if (shareCheaper >= OVERPRICED_SHARE) return 'overpriced';
  if (shareCheaper >= ABOVE_MEDIAN_SHARE) return 'above-median';
  return 'competitive';
}

export function summarizeSearch(input: {
  nights: number;
  fieldPrices: number[];
  aptPrices: number[];
  ours: SearchOurCard[];
  fieldReported: number | null;
  fieldLoaded: number | null;
}): SearchSummary {
  const all = cleanPrices(input.fieldPrices);
  const apt = cleanPrices(input.aptPrices);
  const useApt = apt.length >= MIN_APT_FIELD;
  const basis = useApt ? apt : all;

  const priced = input.ours.filter((o) => o.price !== null && o.price > 0);
  const best = priced.length > 0 ? [...priced].sort((a, b) => a.price! - b.price!)[0] : null;
  const topRanked = input.ours.length > 0 ? [...input.ours].sort((a, b) => a.rank - b.rank)[0] : null;

  const median = percentile(basis, 0.5);
  const ourPrice = best?.price ?? null;
  const shareCheaper = ourPrice === null ? null : shareBelow(basis, ourPrice);

  return {
    fieldSize: all.length,
    basis: useApt ? 'apartments' : 'all',
    median,
    p25: percentile(basis, 0.25),
    p75: percentile(basis, 0.75),
    allMedian: percentile(all, 0.5),
    aptMedian: percentile(apt, 0.5),
    ourPrice,
    ourRank: topRanked?.rank ?? null,
    ourUnit: best?.unitName ?? topRanked?.unitName ?? null,
    ourFeatured: input.ours.some((o) => o.featured),
    shareCheaper,
    allShareCheaper: ourPrice === null ? null : shareBelow(all, ourPrice),
    vsMedian: ourPrice !== null && median ? ourPrice / median : null,
    medianNightly: median === null ? null : Math.round(median / Math.max(1, input.nights)),
    verdict: input.ours.length === 0 || ourPrice === null ? 'not-listed' : verdictFor(shareCheaper),
    partial:
      input.fieldReported !== null && input.fieldLoaded !== null && input.fieldLoaded < input.fieldReported * 0.95,
  };
}

/** Our card's recommended unit name → PARITY_UNITS id (best effort). */
export function unitHintFromName(name: string | null | undefined): string | null {
  if (!name) return null;
  if (/terrace/i.test(name)) return 'urban-1kk';
  if (/deluxe studio|studio deluxe/i.test(name)) return 'deluxe-1kk';
  if (/two.?bedroom|2.?bedroom/i.test(name)) return '2br';
  return null;
}

export function bookingSearchUrl(checkIn: string, checkOut: string, adults: number): string {
  const params = new URLSearchParams({
    ss: 'Brno',
    dest_id: BRNO_DEST_ID,
    dest_type: 'city',
    checkin: checkIn,
    checkout: checkOut,
    group_adults: String(adults),
    no_rooms: '1',
    group_children: '0',
    selected_currency: 'CZK',
  });
  return `https://www.booking.com/searchresults.en-gb.html?${params.toString()}`;
}

/** One row of the Search position card. */
export interface SearchStayRow {
  checkIn: string;
  checkOut: string;
  nights: number;
  adults: number;
  /** Why this stay is on the list: open units per the PriceLabs snapshot. */
  openUnits: string[];
  /** True when the stay came from the 14-day plan (false = only an older capture). */
  planned: boolean;
  bookingUrl: string;
  latest: SearchCaptureView | null;
  previous: SearchCaptureView | null;
}

export interface SearchCaptureView {
  id: number;
  capturedAt: string;
  capturedBy: string | null;
  fieldReported: number | null;
  fieldLoaded: number | null;
  featuredCount: number | null;
  summary: SearchSummary;
  ours: SearchOurCard[];
  top: SearchTopCard[];
}

export interface SearchPositionResponse {
  today: string;
  rows: SearchStayRow[];
  /** The plan's horizon in days. */
  horizonDays: number;
  /** False when the no-check-in/out restrictions could not be read — the list is then unfiltered. */
  restrictionsRead: boolean;
  generatedAt: string;
}

/** Validate and normalise a bookmarklet payload; returns an error string when unusable. */
export function parseCapturePayload(raw: unknown): { payload: SearchCapturePayload } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'Empty capture.' };
  const r = raw as Record<string, unknown>;
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof r.checkIn !== 'string' || !iso.test(r.checkIn)) return { error: 'Capture has no check-in date.' };
  if (typeof r.checkOut !== 'string' || !iso.test(r.checkOut)) return { error: 'Capture has no check-out date.' };
  const nights = Math.round((Date.parse(`${r.checkOut}T00:00:00Z`) - Date.parse(`${r.checkIn}T00:00:00Z`)) / 86_400_000);
  if (!(nights >= 1 && nights <= 30)) return { error: 'Stay length must be 1–30 nights.' };
  const adults = typeof r.adults === 'number' ? Math.round(r.adults) : NaN;
  if (!(adults >= 1 && adults <= 12)) return { error: 'Party size must be 1–12 adults.' };
  const prices = cleanPrices(r.prices);
  if (prices.length === 0) return { error: 'No prices on the page — were results loaded?' };
  if (prices.length > 3000) return { error: 'Too many results.' };

  const str = (v: unknown, max = 160): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : null);

  const ours: SearchOurCard[] = (Array.isArray(r.ours) ? r.ours : []).slice(0, 5).map((o) => {
    const c = (o ?? {}) as Record<string, unknown>;
    const unitName = str(c.unitName) || null;
    return {
      rank: num(c.rank) ?? 0,
      title: str(c.title),
      unitName,
      unitHint: unitHintFromName(unitName),
      price: num(c.price),
      originalPrice: num(c.originalPrice),
      featured: c.featured === true,
      score: typeof c.score === 'number' && Number.isFinite(c.score) ? c.score : null,
      labels: (Array.isArray(c.labels) ? c.labels : []).map((l) => str(l, 40)).filter(Boolean).slice(0, 8),
    };
  });
  const top: SearchTopCard[] = (Array.isArray(r.top) ? r.top : []).slice(0, 20).map((o) => {
    const c = (o ?? {}) as Record<string, unknown>;
    return { rank: num(c.rank) ?? 0, title: str(c.title), price: num(c.price), featured: c.featured === true, apt: c.apt === true };
  });
  const capturedAt = typeof r.capturedAt === 'string' && !Number.isNaN(Date.parse(r.capturedAt)) ? r.capturedAt : new Date().toISOString();

  return {
    payload: {
      v: 1,
      url: str(r.url, 600),
      checkIn: r.checkIn,
      checkOut: r.checkOut,
      adults,
      reported: num(r.reported),
      loaded: num(r.loaded) ?? prices.length,
      prices,
      apt: cleanPrices(r.apt),
      ours,
      top,
      featured: num(r.featured) ?? 0,
      capturedAt,
    },
  };
}
