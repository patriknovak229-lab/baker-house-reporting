/**
 * Google Hotels → Beds24 booking page landings, counted by us.
 *
 * WHY: Google's free booking link ("Official site" price on Google Hotels/Maps)
 * sends guests to the Beds24 booking page, not to our website. Clicks on that
 * link are reported only in Hotel Center, which belongs to Beds24 (our Google
 * account gets "Error retrieving account"). So a tiny script in the Beds24
 * page's "BODY bottom" field (beds24-theme/body-bottom.html) beacons here
 * whenever the page was opened from Google (apisource / source = 58).
 *
 * Anonymous by design, like the website funnel (utils/webFunnel.ts): no cookies
 * set by us, no visitor/session id, no IP, no user agent stored. The only browser
 * storage is a per-tab sessionStorage flag on beds24.com so one Google visit
 * counts as ONE landing even when the guest reloads or comes back from step 2.
 *
 * Steps:
 *   land    — page 1 opened from Google (once per browser tab)
 *   details — guest-details form reached (the guest clicked Book)
 * The next steps come from Beds24 itself: a Google Ads booking is written when
 * the guest presses Confirm Booking (unpaid at first), and it is paid or left.
 *
 * REDIS (reporting Upstash)
 *   baker:google-landing:d:{YYYY-MM-DD}  HASH  counters for one Prague day
 *   baker:google-landing:s:{YYYY-MM-DD}  LIST  one JSON record per landing (capped)
 *   baker:google-landing:rl:{epochMin}   STR   site-wide beacons per minute
 * Counter fields: `{step}` · `{step}|lang={xx}` · `land|priced={0|1|2|3+}`
 *   · `land|toppriced={0|1}` · `_dropped|{bot|origin|invalid|rate|cap}`
 */

export const LANDING_STEPS = ['land', 'details'] as const;
export type LandingStep = (typeof LANDING_STEPS)[number];

export const LANDING_PREFIX = 'baker:google-landing';
/** Long enough to compare a whole season; the counts are tiny. */
export const LANDING_TTL_SECONDS = 400 * 24 * 3600;
export const MAX_LANDING_RECORDS_PER_DAY = 1000;
export const MAX_LANDING_EVENTS_PER_DAY = 5000;
export const MAX_LANDING_EVENTS_PER_MINUTE = 120;
export const MAX_LANDING_BODY_BYTES = 1024;
/** The only pages allowed to beacon here. */
export const LANDING_ALLOWED_ORIGINS = ['https://beds24.com', 'https://www.beds24.com'];

/** Wire format, short keys. Everything but `s` is optional. */
export type LandingBeacon = {
  s: LandingStep;
  /** Check-in / check-out as Google sent them, YYYY-MM-DD. */
  a?: string;
  d?: string;
  /** Adults. */
  ad?: number;
  /** Rooms showing a bookable price on page 1. */
  o?: number;
  /** 1 = the room Google advertised (toproom) shows a price. */
  t?: 0 | 1;
  /** Booking-page language. */
  l?: string;
};

/** Stored per landing — no time of day, no id. */
export type LandingRecord = { a: string; d: string; ad: number; o: number; t?: 0 | 1; l?: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function isoToUtcMs(iso: string): number | null {
  if (!ISO_DATE.test(iso)) return null;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === iso ? ms : null;
}

function intInRange(value: unknown, min: number, max: number): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return undefined;
  const i = Math.round(n);
  return i >= min && i <= max ? i : undefined;
}

/** Today's date in Prague — the day a landing is counted under. */
export function landingDay(at: Date = new Date()): string {
  return at.toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
}

/** Same crawler list idea as the website funnel; the UA is matched, never stored. */
const BOT_UA =
  /bot\b|bot\/|crawl|spider|slurp|mediapartners|adsbot|google-inspectiontool|facebookexternalhit|headless|phantom|puppeteer|playwright|selenium|lighthouse|pagespeed|python|curl\/|wget|httpclient|okhttp|go-http|java\/|axios|node-fetch|undici|postman|scrapy/i;

export function isLandingBot(ua: string | null | undefined): boolean {
  if (!ua || ua.trim().length < 10) return true;
  return BOT_UA.test(ua);
}

export type LandingSanitize = { ok: true; beacon: LandingBeacon } | { ok: false };

/** Field-by-field whitelist: nothing free-form can reach storage. */
export function sanitizeLanding(raw: unknown, todayIso: string): LandingSanitize {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const src = raw as Record<string, unknown>;
  if (typeof src.s !== 'string' || !(LANDING_STEPS as readonly string[]).includes(src.s)) return { ok: false };
  const out: LandingBeacon = { s: src.s as LandingStep };

  const todayMs = isoToUtcMs(todayIso);
  const aMs = typeof src.a === 'string' ? isoToUtcMs(src.a) : null;
  const dMs = typeof src.d === 'string' ? isoToUtcMs(src.d) : null;
  if (todayMs != null && aMs != null && dMs != null) {
    const nights = (dMs - aMs) / DAY_MS;
    const lead = (aMs - todayMs) / DAY_MS;
    if (nights >= 1 && nights <= 60 && lead >= -1 && lead <= 800) {
      out.a = src.a as string;
      out.d = src.d as string;
    }
  }
  const ad = intInRange(src.ad, 1, 20);
  if (ad != null) out.ad = ad;
  const o = intInRange(src.o, 0, 20);
  if (o != null) out.o = o;
  if (src.t === 1 || src.t === 0) out.t = src.t;
  if (typeof src.l === 'string' && /^[a-z]{2}$/.test(src.l)) out.l = src.l;
  return { ok: true, beacon: out };
}

/** HINCRBY increments for one accepted beacon. */
export function landingIncrements(b: LandingBeacon): Record<string, number> {
  const inc: Record<string, number> = { [b.s]: 1 };
  if (b.l) inc[`${b.s}|lang=${b.l}`] = 1;
  if (b.s === 'land') {
    if (b.o != null) inc[`land|priced=${b.o >= 3 ? '3+' : b.o}`] = 1;
    if (b.t != null) inc[`land|toppriced=${b.t}`] = 1;
  }
  return inc;
}

export function landingRecord(b: LandingBeacon): LandingRecord | null {
  if (b.s !== 'land' || !b.a || !b.d) return null;
  const rec: LandingRecord = { a: b.a, d: b.d, ad: b.ad ?? 0, o: b.o ?? 0 };
  if (b.t != null) rec.t = b.t;
  if (b.l) rec.l = b.l;
  return rec;
}

export const landingDayKey = (day: string) => `${LANDING_PREFIX}:d:${day}`;
export const landingRecordsKey = (day: string) => `${LANDING_PREFIX}:s:${day}`;
export const landingRateKey = (at: Date = new Date()) =>
  `${LANDING_PREFIX}:rl:${Math.floor(at.getTime() / 60_000)}`;

/** One day as the analytics card shows it. */
export type GoogleLandingDay = {
  day: string;
  land: number;
  details: number;
  /** Landings where page 1 showed no bookable price at all. */
  noPrice: number;
  /** Landings where the room Google advertised showed no price. */
  topNoPrice: number;
  dropped: number;
};

export function landingDayFromHash(day: string, h: Record<string, unknown> | null): GoogleLandingDay {
  const n = (k: string) => Number(h?.[k] ?? 0) || 0;
  let dropped = 0;
  for (const [k, v] of Object.entries(h ?? {})) if (k.startsWith('_dropped|')) dropped += Number(v) || 0;
  return {
    day,
    land: n('land'),
    details: n('details'),
    noPrice: n('land|priced=0'),
    topNoPrice: n('land|toppriced=0'),
    dropped,
  };
}

export interface GoogleLandingResponse {
  since: string;
  configured: boolean;
  /** Per day: our landing counts + Google Ads bookings Beds24 wrote (written) and kept (not cancelled). */
  days: (GoogleLandingDay & { written: number; kept: number })[];
  /** Latest landings first, at most 50: what Google guests looked at. */
  recent: (LandingRecord & { day: string })[];
}
