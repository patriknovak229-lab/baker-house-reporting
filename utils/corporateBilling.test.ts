import { describe, it, expect } from 'vitest';
import { agreementBilling, type BillingInvoice, type BillingStay } from './corporateBilling';
import type { CorporateInvoiceLine } from './corporateInvoice';

// MITEA on 2026-12-22: Urban as booked, Deluxe shortened in Beds24 to 12 Jan at 55 000 Kč.
const urban: BillingStay = { id: 'CS-1', status: 'created', arrival: '2026-12-09', departure: '2026-12-18', nights: 9, priceCzk: 16321 };
const deluxe: BillingStay = { id: 'CS-2', status: 'created', arrival: '2026-12-18', departure: '2027-01-12', nights: 25, priceCzk: 55000 };

const line = (stayId: string, nights: number, amountCzk: number): CorporateInvoiceLine => ({
  stayId,
  seq: stayId === 'CS-1' ? 1 : 2,
  reservationNumber: null,
  roomId: 0,
  guestName: '',
  from: '',
  until: '',
  nights,
  amountCzk,
  stayArrival: '',
  stayDeparture: '',
  stayNights: 0,
  stayPriceCzk: 0,
  source: 'beds24',
});

// December billed while Deluxe was still 73 nights / 143 485 Kč → its 14 nights = 27 518.
const dec: BillingInvoice = {
  id: 'CI-dec',
  status: 'paid',
  invoiceNumber: 'INV-C2026-001',
  amountCzk: 43839,
  lines: [line('CS-1', 9, 16321), line('CS-2', 14, 27518)],
  periodFrom: '2026-12-01',
  periodTo: '2026-12-31',
  dueDate: '2026-11-30',
};
// January billed after the change: 55 000 − round(55 000 × 14 / 25) = 24 200.
const jan: BillingInvoice = {
  id: 'CI-jan',
  status: 'sent',
  invoiceNumber: 'INV-C2026-002',
  amountCzk: 24200,
  lines: [line('CS-2', 11, 24200)],
  periodFrom: '2027-01-01',
  periodTo: '2027-01-31',
  dueDate: '2026-12-31',
};
const feb: BillingInvoice = {
  id: 'CI-feb',
  status: 'scheduled',
  invoiceNumber: null,
  amountCzk: null,
  lines: null,
  periodFrom: '2027-02-01',
  periodTo: '2027-02-28',
  dueDate: '2027-01-31',
};

describe('agreementBilling', () => {
  const b = agreementBilling([urban, deluxe], [dec, jan, feb], '2026-12-22');

  it('totals booked, invoiced, paid and outstanding', () => {
    expect(b).toMatchObject({
      bookedCzk: 71321,
      invoicedCzk: 68039,
      invoicedCount: 2,
      paidCzk: 43839,
      paidCount: 1,
      outstandingCzk: 24200,
      outstandingCount: 1,
      overdueCzk: 0,
      overdueCount: 0,
      scheduledCount: 1,
      notInvoicedCzk: 3282,
    });
  });

  it('splits it per stay from the invoice lines', () => {
    expect(b.byStay['CS-1']).toEqual({ invoicedNights: 9, invoicedCzk: 16321, paidCzk: 16321, scheduledNights: 0, gapCzk: 0 });
    expect(b.byStay['CS-2']).toEqual({ invoicedNights: 25, invoicedCzk: 51718, paidCzk: 27518, scheduledNights: 0, gapCzk: 3282 });
  });

  it('flags the fully invoiced stay whose total no longer matches Beds24', () => {
    expect(b.mismatched).toEqual(['CS-2']);
  });

  it('flags a scheduled invoice with no booked night left', () => {
    expect(b.emptyScheduled).toEqual(['CI-feb']);
  });

  it('counts overdue from the day after the due date', () => {
    expect(agreementBilling([urban, deluxe], [dec, jan], '2026-12-31').overdueCount).toBe(0);
    expect(agreementBilling([urban, deluxe], [dec, jan], '2027-01-01')).toMatchObject({ overdueCount: 1, overdueCzk: 24200 });
  });

  it('has no verdict on a stay with nights still to invoice', () => {
    const long = { ...deluxe, departure: '2027-03-01', nights: 73, priceCzk: 143485 };
    const r = agreementBilling([urban, long], [dec, feb], '2026-12-22');
    expect(r.byStay['CS-2']).toMatchObject({ invoicedNights: 14, gapCzk: null, scheduledNights: 28 });
    expect(r.mismatched).toEqual([]);
    expect(r.emptyScheduled).toEqual([]);
    expect(r.notInvoicedCzk).toBe(143485 + 16321 - 43839);
  });

  it('flags money invoiced on a stay cancelled since', () => {
    const r = agreementBilling([{ ...urban, status: 'cancelled' }], [dec], '2026-12-22');
    expect(r.byStay['CS-1'].gapCzk).toBe(-16321);
    expect(r.mismatched).toEqual(['CS-1']);
    expect(r.bookedCzk).toBe(0);
  });

  it('ignores void invoices and planned stays', () => {
    const r = agreementBilling(
      [urban, { ...deluxe, status: 'planned' }],
      [{ ...dec, status: 'void' }],
      '2026-12-22',
    );
    expect(r).toMatchObject({ invoicedCzk: 0, invoicedCount: 0, bookedCzk: 16321, notInvoicedCzk: 16321, mismatched: [] });
    expect(r.byStay['CS-2'].gapCzk).toBeNull();
  });
});
