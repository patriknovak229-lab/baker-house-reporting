/**
 * VAT regime per month and the state of its filing — pure, shared by the UI
 * and the engine.
 *
 * Truthseeker's path: identified person (§ 6h) → VAT payer (§ 6f). The
 * registration dates come from the tax office's decisions and live in the VAT
 * settings (`identifiedFrom`, `payerFrom`); what was actually filed lives in
 * the filing register (`settings.filings`).
 */
import type { VatConfig, VatFiling } from '@/types/vat';
import { addDays, daysBetween, filingDeadline, monthEnd, monthStart, nextMonth } from './czechCalendar';

export type VatRegime = 'none' | 'identified' | 'payer' | 'transition';

export interface MonthRegime {
  regime: VatRegime;
  /** First payer day when it falls inside the month (transition or first partial payer period). */
  payerFromInMonth: string | null;
  /** A control statement (DPHKH1) is due — VAT-payer days in the month. */
  khRequired: boolean;
  /** A VAT return (DPHDP3) is expected for the month. */
  dpExpected: boolean;
  /** typ_platce of the return; null for a transition month (the accountant decides how to split it). */
  payerType: 'I' | 'P' | null;
}

type RegimeConfig = Pick<VatConfig, 'payerFrom' | 'identifiedFrom'>;

export function monthRegime(month: string, cfg: RegimeConfig): MonthRegime {
  const start = monthStart(month);
  const end = monthEnd(month);
  const payerFrom = cfg.payerFrom && cfg.payerFrom <= end ? cfg.payerFrom : null;
  if (payerFrom && payerFrom <= start) {
    return { regime: 'payer', payerFromInMonth: null, khRequired: true, dpExpected: true, payerType: 'P' };
  }
  // Identified-person status runs from identifiedFrom until the day before payerFrom.
  const identified = !!cfg.identifiedFrom && cfg.identifiedFrom <= end;
  if (payerFrom) {
    return identified
      ? { regime: 'transition', payerFromInMonth: payerFrom, khRequired: true, dpExpected: true, payerType: null }
      : { regime: 'payer', payerFromInMonth: payerFrom, khRequired: true, dpExpected: true, payerType: 'P' };
  }
  if (identified) {
    return { regime: 'identified', payerFromInMonth: null, khRequired: false, dpExpected: true, payerType: 'I' };
  }
  return { regime: 'none', payerFromInMonth: null, khRequired: false, dpExpected: false, payerType: null };
}

/** Last day of identified-person status (the day before the payer registration), if known. */
export function identifiedUntil(cfg: RegimeConfig): string | null {
  return cfg.identifiedFrom && cfg.payerFrom ? addDays(cfg.payerFrom, -1) : null;
}

export type FilingState =
  | 'closed'       // filed + paid (+ control statement when due), or nothing to file
  | 'unpaid'       // filed, tax not paid yet
  | 'kh_missing'   // return filed, control statement not recorded
  | 'overdue'      // not filed and the deadline passed
  | 'open'         // period over, not filed yet
  | 'in_progress'  // the month hasn't ended
  | 'upcoming'     // the month hasn't started
  | 'none';        // no VAT obligation in this month

export interface MonthFilingState {
  state: FilingState;
  deadline: string;
  /** Days from today to the deadline (negative = past). */
  daysLeft: number;
}

export function filingState(
  month: string,
  regime: MonthRegime,
  filing: VatFiling | undefined,
  today: string,
): MonthFilingState {
  const deadline = filingDeadline(month);
  const daysLeft = daysBetween(today, deadline);
  const base = { deadline, daysLeft };
  if (filing?.status === 'not_required') return { state: 'closed', ...base };
  if (!regime.dpExpected) return { state: 'none', ...base };
  if (today < monthStart(month)) return { state: 'upcoming', ...base };
  if (filing?.status === 'filed') {
    if ((filing.taxCzk ?? 0) > 0 && !filing.paidOn) return { state: 'unpaid', ...base };
    if (regime.khRequired && !filing.khSubmission) return { state: 'kh_missing', ...base };
    return { state: 'closed', ...base };
  }
  if (today <= monthEnd(month)) return { state: 'in_progress', ...base };
  return { state: daysLeft < 0 ? 'overdue' : 'open', ...base };
}

export interface OpenObligation {
  month: string;
  regime: MonthRegime;
  filing: VatFiling | undefined;
  state: MonthFilingState;
}

/**
 * Every month since the first registration whose return still needs action
 * (not filed, unpaid, control statement missing), earliest deadline first.
 * Includes the running month, so its deadline shows up before it ends.
 */
export function openObligations(
  cfg: RegimeConfig,
  filings: Record<string, VatFiling>,
  today: string,
): OpenObligation[] {
  const first = [cfg.identifiedFrom, cfg.payerFrom].filter((d): d is string => !!d).sort()[0];
  if (!first) return [];
  const out: OpenObligation[] = [];
  const current = today.slice(0, 7);
  for (let m = first.slice(0, 7); m <= current; m = nextMonth(m)) {
    const regime = monthRegime(m, cfg);
    const state = filingState(m, regime, filings[m], today);
    if (state.state !== 'closed' && state.state !== 'none') out.push({ month: m, regime, filing: filings[m], state });
  }
  return out.sort((a, b) => a.state.deadline.localeCompare(b.state.deadline));
}

const PRAGUE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' });

/** Today's date in Prague as 'YYYY-MM-DD' (browser- and server-safe). */
export function pragueTodayIso(now = new Date()): string {
  return PRAGUE_DATE.format(now);
}
