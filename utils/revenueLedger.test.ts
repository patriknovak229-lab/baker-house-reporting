import { describe, it, expect } from 'vitest';
import type { Room } from '@/types/reservation';
import {
  canonicalJson,
  ledgerNightsFor,
  revenueBasisInputs,
  totalsByMonthApartment,
  type LedgerNight,
} from './revenueLedger';
import { roomsGrossProfit, type VariableCostBundle } from './commissionCalc';
import { FIXTURES, res } from './revenueLedger.fixtures';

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
