import { describe, it, expect } from 'vitest';
import type { Reservation, Room } from '@/types/reservation';
import {
  canonicalJson,
  ledgerNightsFor,
  revenueBasisInputs,
  totalsByMonthApartment,
  type LedgerNight,
} from './revenueLedger';
import { roomsGrossProfit, type VariableCostBundle } from './commissionCalc';

/**
 * The ledger must book exactly what Commission and Performance book today.
 * The strongest check is the one the backfill relies on: for every month and
 * apartment, Σ ledger nights == roomsGrossProfit's revenue lines (the function
 * computeSettlement itself calls) on the same reservations.
 */

const NO_COSTS: VariableCostBundle = {
  byDateRoom: {},
  subscriptionItems: [],
  manualCleaningKeys: [],
  noLaundryKeys: [],
  dismissedCleaningKeys: [],
};

function nightsOf(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function res(over: Partial<Reservation> & Pick<Reservation, 'checkInDate' | 'checkOutDate'>): Reservation {
  return {
    reservationNumber: 'BH-1',
    room: 'K.201',
    channel: 'Booking.com',
    numberOfNights: nightsOf(over.checkInDate, over.checkOutDate),
    price: 10_000,
    commissionAmount: 1_700,
    paymentChargeAmount: 120,
    amountPaid: 10_000,
    paymentStatus: 'Paid',
    firstName: 'Jana',
    lastName: 'Nováková',
    email: 'jana@example.com',
    phone: '+420 777 000 000',
    ...over,
  } as unknown as Reservation;
}

const FIXTURES: Reservation[] = [
  // Ordinary stay crossing a month end.
  res({ reservationNumber: 'BH-plain', checkInDate: '2026-10-29', checkOutDate: '2026-11-03' }),
  // Package: two apartments priced on their own.
  res({
    reservationNumber: 'BH-package',
    room: 'O.308 + K.201',
    linkedRooms: ['O.308', 'K.201'],
    linkedRoomShares: [0.6, 0.4],
    checkInDate: '2026-10-10',
    checkOutDate: '2026-10-13',
    price: 10_188.78,
    commissionAmount: 1_732.09,
  }),
  // Mid-stay move across the month boundary.
  res({
    reservationNumber: 'BH-move',
    room: 'K.106',
    channel: 'Direct-Web',
    checkInDate: '2026-09-28',
    checkOutDate: '2026-10-18',
    price: 20_000,
    commissionAmount: 0,
    paymentChargeAmount: 410,
    roomSegments: [
      { room: 'K.106', from: '2026-09-28', to: '2026-10-04', nights: 6, share: 6 / 20 },
      { room: 'K.103', from: '2026-10-04', to: '2026-10-18', nights: 14, share: 14 / 20 },
    ],
  }),
  // Shortened stay: unused nights keep their money on the original dates, and
  // a recorded refund comes off the trimmed nights first.
  res({
    reservationNumber: 'BH-short',
    room: 'K.103',
    channel: 'Direct-Web',
    checkInDate: '2026-09-27',
    checkOutDate: '2026-10-03',
    price: 48_735.6,
    commissionAmount: 0,
    paymentChargeAmount: 0,
    stayShortened: {
      shortenedAt: '2026-10-04T16:10:57.407Z',
      shortenedBy: 'ops@example.com',
      fromArrival: '2026-09-27',
      fromDeparture: '2026-10-25',
      toArrival: '2026-09-27',
      toDeparture: '2026-10-03',
      nightsRemoved: 22,
      originalPriceCzk: 48_735.6,
    },
    platformRefund: {
      amountCzk: 12_183.92,
      refundedAt: '2026-10-22',
      flaggedAt: '2026-10-22T10:00:00Z',
      flaggedBy: 'ops@example.com',
      originalPriceCzk: 48_735.6,
    },
  }),
  // Non-arrival at a net retained price (no commission, no fee).
  res({
    reservationNumber: 'BH-noshow',
    room: 'O.308',
    checkInDate: '2026-07-22',
    checkOutDate: '2026-07-24',
    status: 'cancelled',
    isCancelled: true,
    nonArrival: { flaggedAt: '2026-07-20T00:00:00Z', flaggedBy: 'ops@example.com', originalPriceCzk: 10_000 },
    nonArrivalNetPriceCzk: 7_500,
  }),
  // Cancellation with a retained fee.
  res({
    reservationNumber: 'BH-fee',
    room: 'O.308',
    checkInDate: '2026-11-27',
    checkOutDate: '2026-11-30',
    status: 'cancelled',
    isCancelled: true,
    cancellationFee: {
      amountCzk: 12_313.99,
      commissionCzk: 2_093.38,
      paymentChargeCzk: 0,
      flaggedAt: '2026-11-27T12:00:00Z',
      flaggedBy: 'ops@example.com',
    },
  }),
  // Partial platform refund on an ordinary stay.
  res({
    reservationNumber: 'BH-refund',
    room: 'K.202',
    checkInDate: '2026-08-20',
    checkOutDate: '2026-08-24',
    price: 8_743.68,
    commissionAmount: 1_684.06,
    platformRefund: {
      amountCzk: 2_500,
      refundedAt: '2026-08-27',
      flaggedAt: '2026-08-30T00:00:00Z',
      flaggedBy: 'ops@example.com',
      originalPriceCzk: 8_743.68,
    },
  }),
  // Earn nothing: plain cancellation, blackout, refunded.
  res({ reservationNumber: 'BH-cancel', checkInDate: '2026-10-01', checkOutDate: '2026-10-05', isCancelled: true, status: 'cancelled' }),
  res({ reservationNumber: 'BH-black', checkInDate: '2026-10-01', checkOutDate: '2026-10-05', isBlackout: true, price: 0 }),
  res({ reservationNumber: 'BH-refunded', checkInDate: '2026-10-06', checkOutDate: '2026-10-08', paymentStatus: 'Refunded' }),
];

const ROOMS: Room[] = ['K.102', 'K.103', 'K.106', 'K.201', 'K.202', 'K.203', 'O.308'] as Room[];
const MONTHS = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];

describe('ledger = engine', () => {
  const nights: LedgerNight[] = FIXTURES.flatMap(ledgerNightsFor);
  const totals = totalsByMonthApartment(nights);

  for (const month of MONTHS) {
    for (const room of ROOMS) {
      it(`${month} ${room}: Σ nights equals roomsGrossProfit revenue`, () => {
        const engine = roomsGrossProfit([room], month, FIXTURES, NO_COSTS);
        const ledger = totals.get(`${month}|${room}`) ?? { gbv: 0, otaCommission: 0, paymentFee: 0, netSales: 0 };
        expect(ledger.gbv).toBeCloseTo(engine.gbv, 6);
        expect(ledger.otaCommission).toBeCloseTo(engine.otaCommission, 6);
        expect(ledger.paymentFee).toBeCloseTo(engine.paymentFees, 6);
        expect(ledger.netSales).toBeCloseTo(engine.netSales, 6);
      });
    }
  }

  it('books a whole booking exactly once', () => {
    const plain = ledgerNightsFor(FIXTURES[0]);
    expect(plain.reduce((s, n) => s + n.gbv, 0)).toBeCloseTo(10_000, 9);
    expect(plain.map((n) => n.stayDate)).toEqual(['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02']);
    expect(plain.every((n) => n.kind === 'stay' && n.stayNight)).toBe(true);
  });
});

describe('row shapes', () => {
  const byId = (id: string) => ledgerNightsFor(FIXTURES.find((r) => r.reservationNumber === id)!);

  it('splits a package by its apartment shares', () => {
    const rows = byId('BH-package');
    const o308 = rows.filter((n) => n.apartment === 'O.308').reduce((s, n) => s + n.gbv, 0);
    const k201 = rows.filter((n) => n.apartment === 'K.201').reduce((s, n) => s + n.gbv, 0);
    expect(o308 + k201).toBeCloseTo(10_188.78, 6);
    expect(o308 / (o308 + k201)).toBeCloseTo(0.6, 3);
  });

  it('follows a mid-stay move to the other apartment', () => {
    const rows = byId('BH-move');
    expect(rows.filter((n) => n.apartment === 'K.106')).toHaveLength(6);
    expect(rows.filter((n) => n.apartment === 'K.103')).toHaveLength(14);
    expect(rows.reduce((s, n) => s + n.gbv, 0)).toBeCloseTo(20_000, 6);
  });

  it('keeps a shortened stay’s unused nights on their original dates', () => {
    const rows = byId('BH-short');
    const unused = rows.filter((n) => n.kind === 'unused');
    expect(rows.filter((n) => n.kind === 'stay')).toHaveLength(6);
    expect(unused).toHaveLength(22);
    expect(unused.every((n) => !n.stayNight)).toBe(true);
    expect(rows.reduce((s, n) => s + n.gbv, 0)).toBeCloseTo(48_735.6 - 12_183.92, 6);
  });

  it('marks non-arrivals and retained fees, with their own money', () => {
    const noshow = byId('BH-noshow');
    expect(noshow.every((n) => n.kind === 'non-arrival')).toBe(true);
    expect(noshow.reduce((s, n) => s + n.gbv, 0)).toBeCloseTo(7_500, 6);
    expect(noshow.reduce((s, n) => s + n.otaCommission + n.paymentFee, 0)).toBe(0);

    const fee = byId('BH-fee');
    expect(fee.every((n) => n.kind === 'cancellation-fee')).toBe(true);
    expect(fee.reduce((s, n) => s + n.gbv, 0)).toBeCloseTo(12_313.99, 6);
    expect(fee.reduce((s, n) => s + n.otaCommission, 0)).toBeCloseTo(2_093.38, 6);
  });

  it('writes nothing for bookings that earn nothing', () => {
    expect(byId('BH-cancel')).toEqual([]);
    expect(byId('BH-black')).toEqual([]);
    expect(byId('BH-refunded')).toEqual([]);
  });

  it('tags pre-Beds24 stays as legacy', () => {
    const rows = ledgerNightsFor(res({ reservationNumber: 'LG-BCOM-123', checkInDate: '2026-01-10', checkOutDate: '2026-01-12' }));
    expect(rows.map((n) => n.kind)).toEqual(['legacy', 'legacy']);
  });
});

describe('basis inputs', () => {
  it('carries no guest PII or operator free text', () => {
    const inputs = canonicalJson(revenueBasisInputs(FIXTURES.find((r) => r.reservationNumber === 'BH-short')!));
    for (const needle of ['Jana', 'Nováková', 'jana@example.com', '777', 'ops@example.com']) {
      expect(inputs).not.toContain(needle);
    }
  });

  it('does not change when only who/when of an overlay changes', () => {
    const base = FIXTURES.find((r) => r.reservationNumber === 'BH-refund')!;
    const again = { ...base, platformRefund: { ...base.platformRefund!, flaggedAt: '2026-12-01T00:00:00Z', flaggedBy: 'x@example.com', reason: 'typo fixed' } };
    expect(canonicalJson(revenueBasisInputs(again))).toBe(canonicalJson(revenueBasisInputs(base)));
  });

  it('changes when the money changes', () => {
    const base = FIXTURES[0];
    expect(canonicalJson(revenueBasisInputs({ ...base, price: 9_000 }))).not.toBe(canonicalJson(revenueBasisInputs(base)));
  });

  it('canonical JSON ignores key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });
});
