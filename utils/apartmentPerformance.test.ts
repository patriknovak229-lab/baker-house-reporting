import { describe, expect, it } from 'vitest';
import type { GrossProfitTotals } from '@/utils/grossProfit';
import {
  buildPerformanceView,
  emptyPerformanceFigures,
  figuresFromTotals,
  periodMonths,
  sanitizeInvestments,
  type InvestmentSettings,
  type PerformanceCell,
  type PerformanceResponse,
  type PerformanceRoomData,
} from './apartmentPerformance';

const MONTHS = ['2026-01', '2026-02', '2026-03'];

/** A cell with a given operational profit and long-term contract cost. */
function cell(month: string, op: number, opts: { subs?: number; reliable?: boolean; gbv?: number } = {}): PerformanceCell {
  const f = emptyPerformanceFigures();
  f.gbv = opts.gbv ?? op;
  f.netSales = op;
  f.operationalProfit = op;
  f.subscriptions = opts.subs ?? 0;
  f.grossProfit = op - (opts.subs ?? 0);
  return { ...f, month, reliable: opts.reliable ?? true };
}

function room(name: string, groupId: string, cells: PerformanceCell[]): PerformanceRoomData {
  return { room: name, typeLabel: name, groupId, bhaOwned: true, cells };
}

function data(rooms: PerformanceRoomData[], unallocated: PerformanceResponse['unallocated'] = []) {
  return { months: MONTHS, currentMonth: '2026-04', rooms, unallocated };
}

const inv = (rooms: InvestmentSettings['rooms']): InvestmentSettings => ({ rooms });

describe('figuresFromTotals', () => {
  it('puts stay-driven costs in Operational Profit and contracts between OP and GP', () => {
    const t = {
      gbv: 10_000, otaCommission: 1_500, paymentFees: 100, netSales: 8_400,
      cleaning: 500, laundry: 200, consumables: 100, wearTear: 50, misc: 25,
      subscriptions: 491, subscriptionBreakdown: [{ id: 'internet-tv', label: 'Internet + TV', amount: 491 }],
      grossProfit: 8_400 - 500 - 200 - 100 - 50 - 25 - 491,
    } as GrossProfitTotals;
    const f = figuresFromTotals(t);
    expect(f.operationalCosts).toBe(875);
    expect(f.operationalProfit).toBe(7_525);
    // Gross Profit is the engine's, untouched — and sits exactly one contract line below OP.
    expect(f.grossProfit).toBe(t.grossProfit);
    expect(f.operationalProfit - f.subscriptions).toBe(f.grossProfit);
  });
});

describe('sanitizeInvestments', () => {
  it('rounds, accepts spaced strings, drops unknown and empty apartments', () => {
    const s = sanitizeInvestments({
      rooms: {
        'K.201': { purchasePrice: '5 400 000', equipment: 350_000.4, startMonth: '2026-03' },
        'K.202': { purchasePrice: 0, equipment: 0, startMonth: '' },
        'X.999': { purchasePrice: 1, equipment: 1, startMonth: null },
      },
    });
    expect(s.rooms).toEqual({ 'K.201': { purchasePrice: 5_400_000, equipment: 350_000, startMonth: '2026-03' } });
  });

  it('rejects negative amounts and malformed months instead of storing a zero', () => {
    expect(() => sanitizeInvestments({ rooms: { 'K.201': { purchasePrice: -1, equipment: 0 } } })).toThrow(/positive/);
    expect(() => sanitizeInvestments({ rooms: { 'K.201': { purchasePrice: 1, equipment: 0, startMonth: '2026-13' } } })).toThrow(/YYYY-MM/);
  });
});

describe('periodMonths', () => {
  it('cuts a year out of the history, or returns it all', () => {
    const months = ['2025-12', '2026-01'];
    expect(periodMonths(months, { kind: 'year', year: 2026 })).toEqual(['2026-01']);
    expect(periodMonths(months, { kind: 'all' })).toEqual(months);
  });
});

describe('buildPerformanceView', () => {
  it('totals and averages only reliable months, and annualises yield on the investment', () => {
    const view = buildPerformanceView(
      data([room('K.201', '2kk', [cell('2026-01', 5_000, { reliable: false }), cell('2026-02', 10_000), cell('2026-03', 20_000)])]),
      inv({ 'K.201': { purchasePrice: 1_000_000, equipment: 200_000, startMonth: null } }),
      { kind: 'all' },
    );
    const k201 = view.groups.find((g) => g.group.key === 'group:2kk')!.rooms[0];
    expect(k201.total.operationalProfit).toBe(30_000);
    expect(k201.reliableCount).toBe(2);
    expect(k201.average.operationalProfit).toBe(15_000);
    // 12 × 30 000 ÷ (1 200 000 × 2 months)
    expect(k201.opYield).toBeCloseTo(0.15);
    expect(k201.cells[0]!.opYield).toBeNull(); // unreliable month: shown, not counted
    expect(k201.cells[1]!.opYield).toBeCloseTo(0.1);
  });

  it('starts yield at the first trading month without dropping earlier months from totals', () => {
    const view = buildPerformanceView(
      data([room('K.201', '2kk', [cell('2026-01', 10_000), cell('2026-02', 10_000), cell('2026-03', 40_000)])]),
      inv({ 'K.201': { purchasePrice: 1_200_000, equipment: 0, startMonth: '2026-03' } }),
      { kind: 'all' },
    );
    const k201 = view.groups.find((g) => g.group.key === 'group:2kk')!.rooms[0];
    expect(k201.total.operationalProfit).toBe(60_000);
    expect(k201.yieldMonths).toBe(1);
    expect(k201.opYield).toBeCloseTo(0.4); // 12 × 40 000 ÷ 1 200 000
  });

  it('weights a room type by the money in each apartment', () => {
    const view = buildPerformanceView(
      data([
        room('K.202', 'deluxe-1kk', [cell('2026-01', 10_000)]),
        room('K.203', 'deluxe-1kk', [cell('2026-01', 10_000)]),
      ]),
      inv({
        'K.202': { purchasePrice: 1_000_000, equipment: 0, startMonth: null },
        'K.203': { purchasePrice: 3_000_000, equipment: 0, startMonth: null },
      }),
      { kind: 'year', year: 2026 },
    );
    const deluxe = view.groups.find((g) => g.group.key === 'group:deluxe-1kk')!.group;
    expect(deluxe.investment).toBe(4_000_000);
    expect(deluxe.opYield).toBeCloseTo(0.06); // 12 × 20 000 ÷ 4 000 000, not the 0.08 a plain average would give
  });

  it('gross profit yield is below operational profit yield by exactly the contracts', () => {
    const view = buildPerformanceView(
      data([room('K.102', 'urban-1kk', [cell('2026-01', 12_000, { subs: 3_000 })])]),
      inv({ 'K.102': { purchasePrice: 1_440_000, equipment: 0, startMonth: null } }),
      { kind: 'all' },
    );
    const k102 = view.groups[0].rooms.find((r) => r.key === 'K.102')!;
    expect(k102.opYield).toBeCloseTo(0.1);
    expect(k102.gpYield).toBeCloseTo(0.075);
  });

  it('folds unallocated bookings into the room type and business, never into an apartment', () => {
    const view = buildPerformanceView(
      data(
        [room('K.202', 'deluxe-1kk', [cell('2026-01', 10_000)]), room('K.203', 'deluxe-1kk', [cell('2026-01', 10_000)])],
        [{ groupId: 'deluxe-1kk', label: '1KK Deluxe Studios', cells: [cell('2026-01', 4_000)] }],
      ),
      inv({ 'K.202': { purchasePrice: 2_400_000, equipment: 0, startMonth: null } }),
      { kind: 'all' },
    );
    const g = view.groups.find((x) => x.group.key === 'group:deluxe-1kk')!;
    expect(g.rooms.map((r) => r.total.operationalProfit)).toEqual([10_000, 10_000]);
    expect(g.group.total.operationalProfit).toBe(24_000);
    expect(g.group.unallocatedGbv).toBe(4_000);
    expect(view.business.total.operationalProfit).toBe(24_000);
    // K.203 has no investment: its profit is not set against K.202's money, the
    // unallocated booking is (the group has invested apartment-months).
    expect(g.group.missingInvestment).toEqual(['K.203']);
    expect(g.group.opYield).toBeCloseTo((12 * 14_000) / 2_400_000);
  });

  it('counts unallocated bookings only in months where an apartment of their type counts', () => {
    // Jan: both studios greyed (pre-reliable), only legacy virtual-room stays are "live".
    const view = buildPerformanceView(
      data(
        [
          room('K.202', 'deluxe-1kk', [cell('2026-01', 10_000, { reliable: false }), cell('2026-02', 10_000)]),
          room('K.203', 'deluxe-1kk', [cell('2026-01', 10_000, { reliable: false }), cell('2026-02', 10_000)]),
        ],
        [{ groupId: 'deluxe-1kk', label: '1KK Deluxe Studios', cells: [cell('2026-01', 5_000), cell('2026-02', 1_000)] }],
      ),
      inv({}),
      { kind: 'all' },
    );
    const deluxe = view.groups.find((g) => g.group.key === 'group:deluxe-1kk')!.group;
    expect(deluxe.cells[0]!.reliable).toBe(false);
    expect(deluxe.reliableCount).toBe(1);
    expect(deluxe.total.operationalProfit).toBe(21_000);
    expect(view.business.reliableCount).toBe(1);
    expect(view.business.total.operationalProfit).toBe(21_000);
  });

  it('keeps every aggregate Total equal to the sum of the Totals beneath it', () => {
    const view = buildPerformanceView(
      data([
        room('K.102', 'urban-1kk', [cell('2026-01', 1_000, { reliable: false }), cell('2026-02', 2_000), cell('2026-03', 3_000)]),
        room('K.201', '2kk', [cell('2026-01', 7_000), cell('2026-02', 8_000, { reliable: false }), cell('2026-03', 9_000)]),
      ]),
      inv({}),
      { kind: 'all' },
    );
    const roomsSum = view.groups.flatMap((g) => g.rooms).reduce((s, r) => s + r.total.grossProfit, 0);
    const groupsSum = view.groups.reduce((s, g) => s + g.group.total.grossProfit, 0);
    expect(roomsSum).toBe(21_000);
    expect(groupsSum).toBe(roomsSum);
    expect(view.business.total.grossProfit).toBe(roomsSum);
    expect(view.business.opYield).toBeNull(); // nothing invested yet
  });
});
