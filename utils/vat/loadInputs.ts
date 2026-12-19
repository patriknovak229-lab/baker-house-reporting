/**
 * Server-side loader + service for the VAT section.
 *
 * Reads the same stores the P&L and reconciliation use (so the VAT numbers sit
 * on the same records), normalises them into the pure engine's input
 * (haléře, Prague-local dates), and exposes month / overview computations to
 * the API routes.
 */
import { readAllSupplierInvoices } from '@/utils/supplierInvoicesStore';
import { readAllRevenueInvoices } from '@/utils/revenueInvoicesStore';
import { readAllSettlementGroups } from '@/utils/settlementGroupsStore';
import { readAllStripePayments } from '@/utils/stripePaymentsStore';
import { readAllAdditionalPayments } from '@/utils/additionalPaymentsStore';
import { readAllBankTransactions } from '@/utils/bankTransactionsStore';
import { isReportSettlement } from '@/types/settlementGroup';
import type { VatBooksThrough, VatMonthResult, VatOverview, VatOverviewMonth, VatSettings } from '@/types/vat';
import { readVatSettings } from '@/data-access/vatSettings';
import { db } from '@/lib/db';
import { bookingsMirror } from '@/lib/db/schema';
import { toHal } from './money';
import {
  type InReservation, type InRefund, type InRevenueInvoice, type InSettlement, type InStripePayment, type InSupplierInvoice,
  type RevenueBuild, type VatEngineInput, buildRevenue, computeThreshold, computeVatMonth, overviewMonth, sumFigures, thresholdFlags,
} from './engine';
import { monthStart, nextMonth } from './czechCalendar';
import { loadFxLookup } from './cnb';
import { applyAcknowledgements } from './acknowledge';

const PRAGUE_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit' });

/** ISO timestamp → the calendar date in Prague (a 23:30 UTC payment on the 30th is the 1st locally). */
export function pragueDate(isoTimestamp: string): string {
  return PRAGUE_DATE.format(new Date(isoTimestamp));
}

export function pragueToday(): string {
  return PRAGUE_DATE.format(new Date());
}

const STAY_RE = /(\d{4}-\d{2}-\d{2})\s*(?:→|->|–|-)\s*(\d{4}-\d{2}-\d{2})/;

export interface VatData {
  settings: VatSettings;
  input: Omit<VatEngineInput, 'month' | 'today'>;
  revenue: RevenueBuild;
  /** Warnings about the data sources themselves (e.g. booking data unavailable). */
  sourceWarnings: string[];
  booksThrough: VatBooksThrough;
  /** First month with a sale or a purchase in the books ('YYYY-MM'), null when there is none. */
  firstMonth: string | null;
}

const latest = (dates: Array<string | null | undefined>, today: string): string | null =>
  dates.reduce<string | null>((max, d) => (d && d <= today && (!max || d > max) ? d : max), null);

async function loadReservations(warnings: string[]): Promise<Record<string, InReservation>> {
  try {
    const rows = await db
      .select({
        reservationNumber: bookingsMirror.reservationNumber,
        channel: bookingsMirror.channel,
        checkIn: bookingsMirror.checkInDate,
        checkOut: bookingsMirror.checkOutDate,
        isCancelled: bookingsMirror.isCancelled,
        status: bookingsMirror.status,
      })
      .from(bookingsMirror);
    const out: Record<string, InReservation> = {};
    for (const r of rows) {
      out[r.reservationNumber] = {
        channel: r.channel,
        checkIn: r.checkIn ?? null,
        checkOut: r.checkOut ?? null,
        cancelled: r.isCancelled || r.status === 'cancelled',
      };
    }
    return out;
  } catch (err) {
    console.error('[vat] bookings mirror unavailable:', err);
    warnings.push('Booking data (stay dates, channels) could not be loaded — direct sales fall back to payment / invoice dates.');
    return {};
  }
}

export async function loadVatData(): Promise<VatData> {
  const sourceWarnings: string[] = [];
  const [supplier, revenue, groups, stripe, additional, bank, settings, reservations] = await Promise.all([
    readAllSupplierInvoices(),
    readAllRevenueInvoices(),
    readAllSettlementGroups(),
    readAllStripePayments(),
    readAllAdditionalPayments(),
    readAllBankTransactions(),
    readVatSettings(),
    loadReservations(sourceWarnings),
  ]);

  const bankDate = new Map<string, string>();
  for (const tx of bank ?? []) if (tx.direction === 'credit') bankDate.set(tx.id, tx.date);

  const settlements: InSettlement[] = (groups ?? []).filter(isReportSettlement).map((g) => ({
    id: g.id,
    name: g.name,
    source: g.source === 'booking' || g.source === 'airbnb' ? g.source : 'other',
    periodStart: g.periodStart ?? null,
    periodEnd: g.periodEnd ?? null,
    grossHal: g.grossAmount === undefined || g.grossAmount === null ? null : toHal(g.grossAmount),
    commissionHal: g.commissionAmount === undefined || g.commissionAmount === null ? null : toHal(g.commissionAmount),
    adjustmentsHal: g.adjustmentsAmount === undefined || g.adjustmentsAmount === null ? null : toHal(g.adjustmentsAmount),
  }));

  const revenueInvoices: InRevenueInvoice[] = (revenue ?? []).map((r) => ({
    id: r.id,
    number: r.invoiceNumber,
    date: r.invoiceDate,
    amountHal: toHal(r.amountCZK),
    category: r.category,
    sourceType: r.sourceType,
    reservationNumber: r.reservationNumber?.trim() || null,
    clientName: r.clientName?.trim() || null,
    guestName: r.guestName?.trim() || null,
    settlementGroupId: r.settlementGroupId ?? null,
    paidDate: r.bankTransactionId ? bankDate.get(r.bankTransactionId) ?? null : null,
  }));

  const stripePayments: InStripePayment[] = (stripe ?? []).map((p) => {
    const stay = STAY_RE.exec(p.description ?? '');
    return {
      sessionId: p.sessionId,
      description: p.description ?? '',
      amountHal: toHal(p.amountCzk),
      reservationNumber: p.reservationNumber && /^BH-\d+$/.test(p.reservationNumber) ? p.reservationNumber : null,
      paidDate: pragueDate(p.paidAt),
      // Pay-later charges have no Checkout session; the engine keys them
      // `paylater_live_<pi>` / `paylater_test_<pi>` (utils/webPayments/engine).
      live: p.sessionId.startsWith('cs_live_') || p.sessionId.startsWith('paylater_live_'),
      stayFrom: stay?.[1] ?? null,
      stayTo: stay?.[2] ?? null,
    };
  });

  const refunds: InRefund[] = [];
  for (const ap of additional ?? []) {
    for (const rf of ap.refunds ?? []) {
      if (rf.status !== 'succeeded') continue;
      refunds.push({
        id: rf.id,
        reservationNumber: ap.reservationNumber || null,
        amountHal: toHal(rf.amountCzk),
        date: pragueDate(rf.refundedAt),
        description: ap.description ?? '',
      });
    }
  }

  const supplierInvoices: InSupplierInvoice[] = (supplier ?? []).map((s) => ({
    id: s.id,
    supplierName: s.supplierName ?? '',
    supplierIco: s.supplierICO ?? null,
    invoiceNumber: s.invoiceNumber ?? '',
    date: s.duzpDate || s.invoiceDate,
    invoiceDate: s.invoiceDate,
    dueDate: s.dueDate ?? null,
    currency: (s.invoiceCurrency || 'CZK').toUpperCase(),
    amountMinor: toHal(s.amountCZK),
    vatMinor: toHal(s.vatAmountCZK ?? 0),
    breakdown: s.vatBreakdown?.map((r) => ({ rate: Number(r.rate), baseMinor: toHal(r.base ?? 0), vatMinor: toHal(r.vat ?? 0) })) ?? null,
    category: s.category,
    creditNote: s.documentType === 'credit_note',
    status: s.status,
    settlementGroupId: s.settlementGroupId ?? null,
    paid: s.status === 'reconciled' || !!s.bankTransactionId || (s.settlementTransactionIds?.length ?? 0) > 0,
  }));

  const fx = await loadFxLookup(supplierInvoices.filter((s) => s.currency !== 'CZK').map((s) => s.date));

  const input: Omit<VatEngineInput, 'month' | 'today'> = {
    settings, settlements, revenueInvoices, stripePayments, refunds, reservations, supplierInvoices, fx,
  };
  const revenueBuild = buildRevenue(input);
  const today = pragueToday();
  const booksThrough: VatBooksThrough = {
    purchases: latest(supplierInvoices.map((s) => s.date), today),
    sales: latest(revenueBuild.items.map((i) => i.taxPoint), today),
    otaSettlements: latest(settlements.filter((s) => s.source !== 'other').map((s) => s.periodEnd), today),
  };
  const firstDay = [...revenueBuild.items.map((i) => i.taxPoint), ...supplierInvoices.map((s) => s.date)]
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()[0];
  return { settings, input, revenue: revenueBuild, sourceWarnings, booksThrough, firstMonth: firstDay?.slice(0, 7) ?? null };
}

/** One month, ready for the UI / exports (threshold + data-source flags included). */
export function monthResult(data: VatData, month: string, today = pragueToday()): VatMonthResult {
  const r = computeVatMonth({ ...data.input, month, today }, data.revenue);
  const threshold = computeThreshold(data.revenue, Number(month.slice(0, 4)));
  const cfg = data.settings.config;
  const extra = thresholdFlags(threshold, cfg.payerFrom, !!cfg.payerDecisionRef);
  for (const w of data.sourceWarnings) extra.push({ code: 'DATA_SOURCE', severity: 'warning', title: w });
  const order = { error: 0, warning: 1, info: 2 } as const;
  r.flags = [...extra, ...r.flags].sort((a, b) => order[a.severity] - order[b.severity]);
  applyAcknowledgements(r.flags, data.settings.acknowledged);
  r.booksThrough = data.booksThrough;
  r.generatedAt = new Date().toISOString();
  return r;
}

/**
 * The year view plus totals over the whole history. Every figure is full VAT
 * as a VAT payer — a what-if before the registration date, real after it.
 */
export function overview(data: VatData, year: number, today = pragueToday()): VatOverview {
  const cache = new Map<string, VatOverviewMonth>();
  const row = (month: string): VatOverviewMonth => {
    let hit = cache.get(month);
    if (!hit) {
      // Same computation as the month view (incl. flags) so the counts always agree
      const r = monthResult(data, month, today);
      hit = overviewMonth(r, r.periodStart === monthStart(month) ? r : wholeMonth(data, month, today));
      cache.set(month, hit);
    }
    return hit;
  };

  const months = Array.from({ length: 12 }, (_, i) => row(`${year}-${String(i + 1).padStart(2, '0')}`));
  const current = today.slice(0, 7);
  const first = data.firstMonth;
  let history: VatOverview['history'] = null;
  if (first && first <= current) {
    const span: VatOverviewMonth[] = [];
    for (let m = first; m <= current; m = nextMonth(m)) span.push(row(m));
    history = { from: first, to: current, totals: sumFigures(span), real: sumFigures(span.map((x) => x.real)) };
  }
  const firstYear = Math.min(Number((first ?? current).slice(0, 4)), year);
  const lastYear = Math.max(Number(current.slice(0, 4)), year);
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => firstYear + i);

  return { year, months, yearTotals: sumFigures(months), yearReal: sumFigures(months.map((m) => m.real)), history, years, payerFrom: data.settings.config.payerFrom };
}

/** A month computed over every calendar day as a VAT payer (ignores a mid-month registration date). */
function wholeMonth(data: VatData, month: string, today: string) {
  const settings = { ...data.settings, config: { ...data.settings.config, payerFrom: null } };
  return computeVatMonth({ ...data.input, settings, month, today }, data.revenue);
}
