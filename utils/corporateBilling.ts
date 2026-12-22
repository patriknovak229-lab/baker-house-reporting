/**
 * Corporate billing roll-up — what each stay and the whole client stand at:
 * booked in Beds24, invoiced, paid, outstanding, overdue.
 *
 * Pure. Fed with the agreement's stays as the API hands them out (already
 * overlaid with the live Beds24 booking, utils/corporateLiveStays.ts) and the
 * agreement's invoices (with their frozen lines). Invoice lines carry the stay
 * id, nights and amount, so a stay's invoiced total is the sum of its lines on
 * every numbered, non-void invoice — the same lines paidByReservation sums for
 * the Transactions payment state.
 *
 * The one thing it judges: a stay whose every night is already on an issued
 * invoice, but whose invoiced total differs from its Beds24 price. That happens
 * when the booking changes after a month was invoiced (shortened, re-priced,
 * cancelled) — the issued lines are frozen and the next invoice only bills its
 * own nights, so nothing else would ever notice the difference.
 */
import { claimsNights, type CorporateInvoice } from './corporateInvoice';
import { addDays, nightsBetween } from './corporateSchedule';
import { countsTowardsAgreement, type CorporateStay } from './corporateShared';

export type BillingInvoice = Pick<
  CorporateInvoice,
  'id' | 'status' | 'invoiceNumber' | 'amountCzk' | 'lines' | 'periodFrom' | 'periodTo' | 'dueDate'
>;

export type BillingStay = Pick<CorporateStay, 'id' | 'status' | 'arrival' | 'departure' | 'nights' | 'priceCzk'>;

export interface StayBilling {
  /** Nights of this stay on numbered, non-void invoices. */
  invoicedNights: number;
  invoicedCzk: number;
  /** The part of invoicedCzk on PAID invoices. */
  paidCzk: number;
  /** Nights a still-scheduled invoice will bill (amount fixed when it is issued). */
  scheduledNights: number;
  /**
   * Booked price − invoiced, once every night of the stay is on an issued
   * invoice; null before that. > 0 = less invoiced than Beds24 says, < 0 = more
   * (e.g. cancelled or cheaper after its months were invoiced).
   */
  gapCzk: number | null;
}

export interface AgreementBilling {
  /** Live Beds24 price of the created, not cancelled stays. */
  bookedCzk: number;
  invoicedCzk: number;
  invoicedCount: number;
  paidCzk: number;
  paidCount: number;
  /** Issued or sent, not paid yet. */
  outstandingCzk: number;
  outstandingCount: number;
  /** The part of outstanding past its due date. */
  overdueCzk: number;
  overdueCount: number;
  scheduledCount: number;
  /** Booked − invoiced, floored at 0: what upcoming invoices still have to bill. */
  notInvoicedCzk: number;
  byStay: Record<string, StayBilling>;
  /** Scheduled invoices whose period no longer holds a booked or planned night. */
  emptyScheduled: string[];
  /** Stays fully invoiced at a total that differs from their booked price (|gap| ≥ 1 Kč). */
  mismatched: string[];
}

const isIssued = (i: BillingInvoice) => !!i.invoiceNumber && i.status !== 'scheduled' && claimsNights(i.status);

/** Nights of [arrival, departure) that fall on the inclusive night range [from, to]. */
function nightsInRange(arrival: string, departure: string, from: string, to: string): number {
  const start = arrival > from ? arrival : from;
  const endExclusive = departure < addDays(to, 1) ? departure : addDays(to, 1);
  return start < endExclusive ? nightsBetween(start, endExclusive) : 0;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function agreementBilling(stays: BillingStay[], invoices: BillingInvoice[], today: string): AgreementBilling {
  const byStay: Record<string, StayBilling> = {};
  for (const s of stays) byStay[s.id] = { invoicedNights: 0, invoicedCzk: 0, paidCzk: 0, scheduledNights: 0, gapCzk: null };

  const out: AgreementBilling = {
    bookedCzk: 0,
    invoicedCzk: 0,
    invoicedCount: 0,
    paidCzk: 0,
    paidCount: 0,
    outstandingCzk: 0,
    outstandingCount: 0,
    overdueCzk: 0,
    overdueCount: 0,
    scheduledCount: 0,
    notInvoicedCzk: 0,
    byStay,
    emptyScheduled: [],
    mismatched: [],
  };

  for (const inv of invoices) {
    if (inv.status === 'scheduled') {
      out.scheduledCount += 1;
      let nights = 0;
      for (const s of stays) {
        if (!countsTowardsAgreement(s.status)) continue;
        const n = nightsInRange(s.arrival, s.departure, inv.periodFrom, inv.periodTo);
        byStay[s.id].scheduledNights += n;
        nights += n;
      }
      if (nights === 0) out.emptyScheduled.push(inv.id);
      continue;
    }
    if (!isIssued(inv)) continue;
    const amount = inv.amountCzk ?? 0;
    out.invoicedCzk += amount;
    out.invoicedCount += 1;
    if (inv.status === 'paid') {
      out.paidCzk += amount;
      out.paidCount += 1;
    } else {
      out.outstandingCzk += amount;
      out.outstandingCount += 1;
      if (inv.dueDate < today) {
        out.overdueCzk += amount;
        out.overdueCount += 1;
      }
    }
    for (const line of inv.lines ?? []) {
      const b = byStay[line.stayId];
      if (!b) continue;
      b.invoicedNights += line.nights;
      b.invoicedCzk += line.amountCzk;
      if (inv.status === 'paid') b.paidCzk += line.amountCzk;
    }
  }

  for (const s of stays) {
    const b = byStay[s.id];
    b.invoicedCzk = round(b.invoicedCzk);
    b.paidCzk = round(b.paidCzk);
    const counts = countsTowardsAgreement(s.status);
    const booked = s.status === 'created' ? (s.priceCzk ?? 0) : 0;
    out.bookedCzk += booked;
    // A planned/failed stay isn't billed yet; one never invoiced has nothing to compare.
    if (s.status !== 'created' && b.invoicedCzk === 0) continue;
    const nights = counts ? s.nights : 0;
    if (b.invoicedNights >= nights && (b.invoicedNights > 0 || b.invoicedCzk !== 0)) {
      b.gapCzk = round(booked - b.invoicedCzk);
      if (Math.abs(b.gapCzk) >= 1) out.mismatched.push(s.id);
    }
  }

  out.bookedCzk = round(out.bookedCzk);
  out.invoicedCzk = round(out.invoicedCzk);
  out.paidCzk = round(out.paidCzk);
  out.outstandingCzk = round(out.outstandingCzk);
  out.overdueCzk = round(out.overdueCzk);
  out.notInvoicedCzk = Math.max(0, round(out.bookedCzk - out.invoicedCzk));
  return out;
}
