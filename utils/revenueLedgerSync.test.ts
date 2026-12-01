import { describe, it, expect } from 'vitest';
import type { Reservation } from '@/types/reservation';
import { canonicalJson, ledgerNightsFor, revenueBasisInputs, type LedgerNight } from './revenueLedger';
import {
  classifyChange,
  closedMonthDelta,
  emptyBookingState,
  nightsFromInputs,
  planAccept,
  planLedgerSync,
  type BookingLedgerState,
  type LedgerState,
  type StoredNight,
} from './revenueLedgerSync';
import { FIXTURES, res } from './revenueLedger.fixtures';

const hash = (inputs: unknown) => canonicalJson(inputs);
const stored = (n: LedgerNight): StoredNight => ({
  apartment: n.apartment,
  stayDate: n.stayDate,
  month: n.month,
  gbv: n.gbv,
  otaCommission: n.otaCommission,
  paymentFee: n.paymentFee,
});

/** The ledger as the backfill would leave it for these reservations. */
function ledgerOf(reservations: Reservation[], closed: string[] = []): LedgerState {
  const bookings = new Map<string, BookingLedgerState>();
  for (const r of reservations) {
    const inputs = revenueBasisInputs(r);
    bookings.set(r.reservationNumber, {
      ...emptyBookingState(),
      basis: { version: 1, inputs, inputsHash: hash(inputs) },
      nights: ledgerNightsFor(r).map(stored),
    });
  }
  return { closedMonths: new Set(closed), bookings };
}

const sum = (lines: { gbv: number }[]) => lines.reduce((s, l) => s + l.gbv, 0);

describe('basis inputs are enough to recompute a booking', () => {
  for (const r of FIXTURES) {
    it(`${r.reservationNumber}: nights from stored inputs == nights from the reservation`, () => {
      expect(nightsFromInputs(r.reservationNumber, revenueBasisInputs(r))).toEqual(ledgerNightsFor(r));
    });
  }
});

describe('planLedgerSync', () => {
  // 29 Oct → 3 Nov, 10 000 Kč: 3 nights in October, 2 in November.
  const plain = () => res({ reservationNumber: 'BH-plain', checkInDate: '2026-10-29', checkOutDate: '2026-11-03' });

  it('does nothing when the live data equals the basis', () => {
    const plan = planLedgerSync(ledgerOf([plain()], ['2026-10']), [plain()], hash);
    expect(plan).toMatchObject({ silent: [], changes: [], supersede: [], unchanged: 1 });
  });

  it('updates silently when only open months move', () => {
    const before = res({ reservationNumber: 'BH-open', checkInDate: '2026-11-20', checkOutDate: '2026-11-25' });
    const after = { ...before, price: 12_000 };
    const plan = planLedgerSync(ledgerOf([before], ['2026-10']), [after], hash);
    expect(plan.changes).toEqual([]);
    expect(plan.silent).toHaveLength(1);
    expect(plan.silent[0]).toMatchObject({ version: 2, replaceMonths: ['2026-11'], isNew: false });
    expect(sum(plan.silent[0].openNights)).toBeCloseTo(12_000, 6);
  });

  it('adds a brand-new open-month booking as version 1', () => {
    const plan = planLedgerSync(ledgerOf([], ['2026-10']), [plain()], hash);
    // A new booking with October nights touches a closed month → a change, not silent.
    expect(plan.silent).toEqual([]);
    expect(plan.changes[0]).toMatchObject({ basisVersionFrom: 0, reservationNumber: 'BH-plain' });
    expect(sum(plan.changes[0].delta)).toBeCloseTo(6_000, 6);

    const fresh = res({ reservationNumber: 'BH-new', checkInDate: '2026-12-10', checkOutDate: '2026-12-12' });
    const plan2 = planLedgerSync(ledgerOf([], ['2026-10']), [fresh], hash);
    expect(plan2.silent[0]).toMatchObject({ version: 1, isNew: true, replaceMonths: ['2026-12'] });
  });

  it('queues a change when a closed month would move, and touches nothing', () => {
    const plan = planLedgerSync(ledgerOf([plain()], ['2026-10']), [{ ...plain(), price: 9_000 }], hash);
    expect(plan.silent).toEqual([]);
    expect(plan.changes).toHaveLength(1);
    const c = plan.changes[0];
    expect(c.source).toBe('beds24');
    expect(c.basisVersionFrom).toBe(1);
    expect(c.fieldDiff.map((f) => f.field)).toEqual(['price']);
    // October's 3 of 5 nights lose 3/5 of 1 000 Kč.
    expect(c.delta).toHaveLength(1);
    expect(c.delta[0]).toMatchObject({ month: '2026-10', apartment: 'K.201' });
    expect(c.delta[0].gbv).toBeCloseTo(-600, 6);
  });

  it('never re-raises a rejected state, but does raise a further change', () => {
    const state = ledgerOf([plain()], ['2026-10']);
    const rejected = { ...plain(), price: 9_000 };
    state.bookings.get('BH-plain')!.rejectedHashes.add(hash(revenueBasisInputs(rejected)));
    expect(planLedgerSync(state, [rejected], hash)).toMatchObject({ changes: [], heldRejected: 1 });
    expect(planLedgerSync(state, [{ ...plain(), price: 8_000 }], hash).changes).toHaveLength(1);
  });

  it('keeps one pending change per booking: same state is left alone, a newer one supersedes it', () => {
    const state = ledgerOf([plain()], ['2026-10']);
    const pendingState = { ...plain(), price: 9_000 };
    state.bookings.get('BH-plain')!.pending = { id: 'chg-1', inputsHashAfter: hash(revenueBasisInputs(pendingState)) };

    expect(planLedgerSync(state, [pendingState], hash)).toMatchObject({ changes: [], supersede: [], alreadyPending: 1 });

    const newer = planLedgerSync(state, [{ ...plain(), price: 8_000 }], hash);
    expect(newer.supersede).toEqual([{ id: 'chg-1', reservationNumber: 'BH-plain', why: 'changed again since detected' }]);
    expect(newer.changes).toHaveLength(1);

    const reverted = planLedgerSync(state, [plain()], hash);
    expect(reverted.supersede.map((s) => s.id)).toEqual(['chg-1']);
    expect(reverted.changes).toEqual([]);
  });

  it('ignores blackouts and bookings missing from the inputs', () => {
    const state = ledgerOf([plain()], ['2026-10']);
    const black = res({ reservationNumber: 'BH-black', checkInDate: '2026-10-01', checkOutDate: '2026-10-03', isBlackout: true });
    expect(planLedgerSync(state, [black], hash)).toMatchObject({ silent: [], changes: [], supersede: [], unchanged: 0 });
  });

  it('files overlay, room-move, engine and Stripe-fee changes under their own source', () => {
    expect(classifyChange([{ field: 'platformRefund', before: null, after: {} }], 'Booking.com')).toBe('overlay');
    expect(classifyChange([{ field: 'roomSegments', before: null, after: [] }], 'Booking.com')).toBe('room-move');
    expect(classifyChange([{ field: 'engineVersion', before: 1, after: 2 }, { field: 'price', before: 1, after: 2 }], 'Airbnb')).toBe('engine');
    expect(classifyChange([{ field: 'paymentChargeAmount', before: 0, after: 41 }], 'Direct-Web')).toBe('stripe-fee');
    expect(classifyChange([{ field: 'paymentChargeAmount', before: 0, after: 41 }], 'Booking.com')).toBe('beds24');
  });
});

describe('planAccept', () => {
  const plain = () => res({ reservationNumber: 'BH-plain', checkInDate: '2026-10-29', checkOutDate: '2026-11-03' });

  it('books the closed-month difference into the current month and moves the open nights', () => {
    const state = ledgerOf([plain()], ['2026-10']);
    const after = revenueBasisInputs({ ...plain(), price: 9_000 });
    const p = planAccept({
      reservationNumber: 'BH-plain',
      inputsAfter: after,
      booking: state.bookings.get('BH-plain')!,
      closedMonths: state.closedMonths,
      currentMonth: '2026-12',
    });
    expect(p.version).toBe(2);
    expect(p.adjustments).toHaveLength(1);
    expect(p.adjustments[0]).toMatchObject({ month: '2026-10', bookedMonth: '2026-12', apartment: 'K.201' });
    expect(p.adjustments[0].gbv).toBeCloseTo(-600, 6);
    expect(p.replaceMonths).toEqual(['2026-11']);
    expect(sum(p.openNights)).toBeCloseTo(3_600, 6); // November's 2 of 5 nights at 9 000
  });

  it('does not book an earlier accepted difference twice', () => {
    const state = ledgerOf([plain()], ['2026-10']);
    const b = state.bookings.get('BH-plain')!;
    const first = revenueBasisInputs({ ...plain(), price: 9_000 });
    const a1 = planAccept({ reservationNumber: 'BH-plain', inputsAfter: first, booking: b, closedMonths: state.closedMonths, currentMonth: '2026-12' });
    // What the database holds after accepting: closed nights unchanged, the
    // adjustment, basis v2 and November recomputed.
    b.adjustments.push(...a1.adjustments.map((a) => ({ apartment: a.apartment, relatesToMonth: a.month, gbv: a.gbv, otaCommission: a.otaCommission, paymentFee: a.paymentFee })));
    b.basis = { version: 2, inputs: first, inputsHash: hash(first) };
    b.nights = [...b.nights.filter((n) => n.month === '2026-10'), ...a1.openNights.map(stored)];

    // The same state again: nothing to do.
    expect(planLedgerSync(state, [{ ...plain(), price: 9_000 }], hash)).toMatchObject({ changes: [], silent: [], unchanged: 1 });

    // A second change: only its own increment (9 000 → 8 000) is a difference.
    const second = planLedgerSync(state, [{ ...plain(), price: 8_000 }], hash);
    expect(second.changes[0].delta[0].gbv).toBeCloseTo(-600, 6);
    expect(sum(closedMonthDelta(ledgerLike(8_000), b, state.closedMonths))).toBeCloseTo(-600, 6);
  });

  it('refuses to book into a closed month', () => {
    const state = ledgerOf([plain()], ['2026-10', '2026-11']);
    expect(() =>
      planAccept({
        reservationNumber: 'BH-plain',
        inputsAfter: revenueBasisInputs(plain()),
        booking: state.bookings.get('BH-plain')!,
        closedMonths: state.closedMonths,
        currentMonth: '2026-11',
      }),
    ).toThrow(/closed/);
  });

  function ledgerLike(price: number): LedgerNight[] {
    return ledgerNightsFor({ ...plain(), price });
  }
});
