/**
 * Price cuts through PriceLabs — client-safe types and the pure rules.
 *
 * HOW A CUT BECOMES A PRICELABS OVERRIDE
 * ---------------------------------------
 * PriceLabs computes `customized` (its recommendation after customizations),
 * then clamps it to the listing's min price. A plain "−10 %" override applies to
 * the recommendation and is clamped by the same min — so on the many winter
 * nights already sitting at the min it would change nothing (37 of 72 open
 * unit-nights on 28 Dec).
 *
 * So "% off" is written as TWO fields on the date:
 *   price −10 (percent)  +  min_price = today's price × 0.9 (fixed, that date only)
 * Final = max(per-date floor, recommendation × 0.9) = today's price × 0.9 —
 * exactly the cut the operator asked for whether or not the min was binding,
 * and it still follows PriceLabs UP if demand rises. "Fixed price" writes a
 * fixed override (fixed overrides ignore the listing min).
 *
 * "Today's price" is PriceLabs' `price` for the night — what Beds24 holds after
 * the last push (checked against Beds24 on 69 nights, 28 Dec 2026). Its
 * `user_price` lags after a manual sync, so it is not used here.
 *
 * Fields an existing override already carries for the date (min stay,
 * check-in/out rules, max price, base price, lead-time expiry) are copied into
 * the new entry, so a cut never silently drops a restriction set in PriceLabs.
 */
import { PRICE_CUT, VARIABLE_COST_PER_NIGHT } from '@/data/priceCutConfig';

export type CutMode = 'percent' | 'fixed';

export interface CutRequest {
  unitIds: string[];
  dates: string[];
  mode: CutMode;
  /** −10 for 10 % off; the nightly price for fixed. */
  value: number;
  /** Refresh + push now (uses PriceLabs allowance) vs. let the nightly sync apply it. */
  applyNow: boolean;
  note: string;
}

export interface RemoveRequest {
  unitId: string;
  dates: string[];
  applyNow: boolean;
}

/** An override entry as PriceLabs returns it (GET) — every field optional. */
export interface PriceLabsOverride {
  date: string;
  price?: string | number | null;
  price_type?: string | null;
  currency?: string | null;
  min_price?: number | string | null;
  min_price_type?: string | null;
  max_price?: number | string | null;
  max_price_type?: string | null;
  base_price?: number | string | null;
  min_stay?: number | string | null;
  check_in_check_out_enabled?: string | null;
  check_in?: string | null;
  check_out?: string | null;
  lead_time_expiry?: number | string | null;
  reason?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A PriceLabs field that is really set ("-1", null, "" mean unset). */
function isSet(v: unknown): boolean {
  if (v === null || v === undefined || v === '') return false;
  const n = typeof v === 'string' ? Number(v) : v;
  return !(typeof n === 'number' && n === -1);
}

export function validateCutRequest(raw: unknown, today: string, knownUnits: string[]): { req: CutRequest } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'Empty request.' };
  const r = raw as Record<string, unknown>;
  const unitIds = Array.isArray(r.unitIds) ? [...new Set(r.unitIds.filter((u): u is string => typeof u === 'string'))] : [];
  if (unitIds.length === 0) return { error: 'Pick at least one apartment.' };
  const unknown = unitIds.filter((u) => !knownUnits.includes(u));
  if (unknown.length > 0) return { error: `Unknown apartment: ${unknown.join(', ')}` };

  const dates = Array.isArray(r.dates) ? [...new Set(r.dates.filter((d): d is string => typeof d === 'string' && ISO.test(d)))].sort() : [];
  if (dates.length === 0) return { error: 'Pick at least one night.' };
  if (dates.length > PRICE_CUT.maxDates) return { error: `At most ${PRICE_CUT.maxDates} nights at a time.` };
  if (dates[0] < today) return { error: 'Past nights cannot be repriced.' };
  if (dates[dates.length - 1] > addDays(today, PRICE_CUT.maxDaysAhead)) {
    return { error: `Only the next ${PRICE_CUT.maxDaysAhead} days.` };
  }

  const mode = r.mode === 'fixed' ? 'fixed' : r.mode === 'percent' ? 'percent' : null;
  if (!mode) return { error: 'mode must be percent or fixed.' };
  const value = typeof r.value === 'number' && Number.isFinite(r.value) ? r.value : NaN;
  if (mode === 'percent') {
    if (!(Number.isInteger(value) && value >= PRICE_CUT.minPercent && value <= PRICE_CUT.maxPercent)) {
      return { error: `% off must be a whole number between ${-PRICE_CUT.maxPercent} and ${-PRICE_CUT.minPercent}.` };
    }
  } else if (!(Number.isInteger(value) && value >= 100 && value <= 100_000)) {
    return { error: 'Fixed price must be a whole number of Kč.' };
  }

  const note = typeof r.note === 'string' ? r.note.trim().slice(0, 120) : '';
  return { req: { unitIds, dates, mode, value, applyNow: r.applyNow !== false, note } };
}

export function validateRemoveRequest(raw: unknown, today: string, knownUnits: string[]): { req: RemoveRequest } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'Empty request.' };
  const r = raw as Record<string, unknown>;
  if (typeof r.unitId !== 'string' || !knownUnits.includes(r.unitId)) return { error: 'Unknown apartment.' };
  const dates = Array.isArray(r.dates) ? [...new Set(r.dates.filter((d): d is string => typeof d === 'string' && ISO.test(d)))].sort() : [];
  if (dates.length === 0) return { error: 'Pick at least one night.' };
  if (dates.length > PRICE_CUT.maxDates) return { error: `At most ${PRICE_CUT.maxDates} nights at a time.` };
  if (dates[0] < today) return { error: 'Past nights cannot be changed.' };
  return { req: { unitId: r.unitId, dates, applyNow: r.applyNow !== false } };
}

/** The nightly price a cut should produce from today's price. */
export function targetPrice(current: number, mode: CutMode, value: number): number {
  return mode === 'fixed' ? Math.round(value) : Math.round(current * (1 + value / 100));
}

/** Fields of an existing override that are not about price and must survive a cut. */
const CARRY_FIELDS = [
  'min_stay',
  'check_in_check_out_enabled',
  'check_in',
  'check_out',
  'max_price',
  'max_price_type',
  'base_price',
  'lead_time_expiry',
] as const;

export function carriedFields(existing: PriceLabsOverride | null): Partial<PriceLabsOverride> {
  if (!existing) return {};
  const out: Record<string, unknown> = {};
  for (const f of CARRY_FIELDS) {
    const v = existing[f];
    if (!isSet(v)) continue;
    if (f === 'check_in_check_out_enabled' && String(v) !== '1') continue;
    out[f] = v;
  }
  // Check-in/out strings only mean something when the switch is on.
  if (out.check_in_check_out_enabled !== '1' && String(out.check_in_check_out_enabled) !== '1') {
    delete out.check_in;
    delete out.check_out;
    delete out.check_in_check_out_enabled;
  }
  // max_price without its type (or vice versa) would be rejected.
  if (!('max_price' in out) || !('max_price_type' in out)) {
    delete out.max_price;
    delete out.max_price_type;
  }
  return out as Partial<PriceLabsOverride>;
}

/** The entry to POST for one night. */
export function buildOverrideEntry(
  date: string,
  mode: CutMode,
  value: number,
  target: number,
  existing: PriceLabsOverride | null,
  reason: string,
): Record<string, unknown> {
  const base: Record<string, unknown> = { date, ...carriedFields(existing) };
  if (mode === 'percent') {
    return {
      ...base,
      price: String(value),
      price_type: 'percent',
      min_price: target,
      min_price_type: 'fixed',
      currency: PRICE_CUT.currency,
      reason,
    };
  }
  return { ...base, price: String(target), price_type: 'fixed', currency: PRICE_CUT.currency, reason };
}

export function cutReason(mode: CutMode, value: number, by: string | null, note: string): string {
  const what = mode === 'percent' ? `${value} %` : `fixed ${value} Kč`;
  const who = by ? ` by ${by.split('@')[0]}` : '';
  return `${PRICE_CUT.reasonPrefix}: ${what}${who}${note ? ` — ${note}` : ''}`.slice(0, 200);
}

export function isAppOverride(o: Pick<PriceLabsOverride, 'reason'> | null | undefined): boolean {
  return typeof o?.reason === 'string' && o.reason.startsWith(PRICE_CUT.reasonPrefix);
}

/** Does the override carry anything besides a price? Then removing it from the app would drop that too. */
export function hasNonPriceFields(o: PriceLabsOverride): boolean {
  return Object.keys(carriedFields(o)).length > 0;
}

/** One line for an existing override ("−10 % · floor 1,710 · min stay 2"). */
export function describeOverride(o: PriceLabsOverride): string {
  const parts: string[] = [];
  if (isSet(o.price) && o.price_type) {
    parts.push(o.price_type === 'fixed' ? `fixed ${Number(o.price).toLocaleString('cs-CZ')} Kč` : `${o.price} %`);
  }
  if (isSet(o.min_price)) parts.push(`floor ${Number(o.min_price).toLocaleString('cs-CZ')}${o.min_price_type && o.min_price_type !== 'fixed' ? ` (${o.min_price_type})` : ''}`);
  if (isSet(o.min_stay)) parts.push(`min stay ${o.min_stay}`);
  if (String(o.check_in_check_out_enabled) === '1') parts.push('check-in/out rules');
  if (isSet(o.lead_time_expiry)) parts.push(`expires ${o.lead_time_expiry} d before`);
  return parts.join(' · ') || 'override';
}

export interface NightEconomics {
  /** Booking.com non-refundable guest price per night (2+ night stays). */
  bookingNightly: number;
  /** What reaches us per night after Booking.com's commission. */
  netNightly: number;
  variableCost: number;
  /** Net minus variable cost — what selling the night adds. */
  contribution: number;
}

export function nightEconomics(price1: number, unitId: string): NightEconomics {
  const bookingNightly = Math.round(price1 * PRICE_CUT.bookingNrFactor);
  const netNightly = Math.round(bookingNightly * (1 - PRICE_CUT.bookingCommission));
  const variableCost = VARIABLE_COST_PER_NIGHT[unitId] ?? 0;
  return { bookingNightly, netNightly, variableCost, contribution: netNightly - variableCost };
}

/** Beds24 price1 matches the expected nightly price (PriceLabs rounds). */
export function priceMatches(actual: number | null, expected: number | null): boolean {
  if (actual === null || expected === null) return false;
  return Math.abs(actual - expected) <= Math.max(2, expected * PRICE_CUT.verifyTolerance);
}

// ── Shapes the API returns ───────────────────────────────────────────────────

export interface CutPreviewRow {
  unitId: string;
  unitLabel: string;
  date: string;
  /** Booked or closed nights are listed but never written. */
  sellable: boolean;
  /** PriceLabs' price now = what Beds24 holds after the last push. */
  current: number | null;
  /** PriceLabs' recommendation before the min clamp. */
  recommended: number | null;
  minPrice: number | null;
  /** Today's price is the listing min (a plain % override would do nothing). */
  atFloor: boolean;
  existing: { text: string; byApp: boolean } | null;
  target: number | null;
  before: NightEconomics | null;
  after: NightEconomics | null;
  warnings: string[];
  /** Set when this night will NOT be written, with the reason. */
  blocked: string | null;
}

export interface ListingBudget {
  unitId: string;
  refreshesToday: number;
  pushesToday: number;
  pushesThisMonth: number;
}

export interface CutPreviewResponse {
  rows: CutPreviewRow[];
  budget: ListingBudget[];
  errors: string[];
}

export interface ListingStep {
  unitId: string;
  overrides: 'ok' | 'error' | 'skipped';
  refresh: 'ok' | 'error' | 'skipped';
  push: 'ok' | 'error' | 'skipped';
  pushId: string | null;
  message: string | null;
}

export interface CutApplyResponse {
  batchId: string;
  written: number;
  steps: ListingStep[];
  rows: AdjustmentLogRow[];
}

export interface AdjustmentLogRow {
  id: number;
  batchId: string;
  action: 'cut' | 'remove';
  unitId: string;
  stayDate: string;
  mode: CutMode | null;
  value: number | null;
  priceBefore: number | null;
  priceTarget: number | null;
  priceAfter: number | null;
  beds24After: number | null;
  status: string;
  pushStatus: string | null;
  error: string | null;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface ActiveOverrideRow {
  unitId: string;
  unitLabel: string;
  date: string;
  text: string;
  byApp: boolean;
  /** Removing from the app would also drop non-price fields — done in PriceLabs instead. */
  removable: boolean;
  reason: string | null;
  updatedAt: string | null;
}

export interface AdjustmentsResponse {
  active: ActiveOverrideRow[];
  log: AdjustmentLogRow[];
  budget: ListingBudget[];
  errors: string[];
  generatedAt: string;
}

/** A cut the app made that is still in force (latest app action on that night). */
export interface ActiveCut {
  unitId: string;
  date: string;
  mode: CutMode | null;
  value: number | null;
  /** Nightly price before the cut. */
  before: number | null;
  /** Nightly price after it (PriceLabs' repriced figure, else the target). */
  after: number | null;
  /** price_adjustments status: saved / repriced / pushed / verified. */
  status: string;
  createdAt: string;
  createdBy: string | null;
}

export interface ActiveCutsResponse {
  cuts: ActiveCut[];
}

/** "−15 %" / "fixed 4 500 Kč". */
export function cutLabel(c: Pick<ActiveCut, 'mode' | 'value'>): string {
  if (c.value === null) return 'cut';
  return c.mode === 'fixed' ? `fixed ${c.value.toLocaleString('cs-CZ')} Kč` : `−${Math.abs(c.value)} %`;
}
