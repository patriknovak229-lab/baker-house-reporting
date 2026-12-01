import { describe, it, expect } from 'vitest';
import { costLoggingStart, nightShareOf, stayMatcher, stayTurnovers, type CostedCell, type StayRef } from './turnoverAttribution';

const stay = (reservation: string, room: string, checkOut: string, extra: Partial<StayRef> = {}) => ({
  reservation,
  room,
  checkOut,
  ...extra,
});

describe('stayMatcher', () => {
  const a = stay('BH-1', 'K.103', '2026-10-18'); // moved K.106 → K.103 on 4 Oct
  const linked102 = stay('BH-2', 'K.102', '2026-06-22');
  const linked106 = stay('BH-2', 'K.106', '2026-06-22');
  const b = stay('BH-3', 'K.202', '2026-09-03');
  const match = stayMatcher([a, linked102, linked106, b]);

  it('follows the ledger: same room first, else the booking’s only row (the room it was moved out of)', () => {
    expect(match({ date: '2026-06-22', room: 'K.106', reservation: 'BH-2' })).toBe(linked106);
    expect(match({ date: '2026-10-04', room: 'K.106', reservation: 'BH-1' })).toBe(a);
    expect(match({ date: '2026-10-10', room: 'K.103', reservation: 'BH-1' })).toBe(a);
  });

  it('never re-routes a cell the ledger ties to a booking outside the list', () => {
    expect(match({ date: '2026-09-03', room: 'K.202', reservation: 'BH-OTHER' })).toBeNull();
  });

  it('falls back to the checkout on that date and room when the ledger names no booking', () => {
    expect(match({ date: '2026-09-03', room: 'K.202' })).toBe(b);
    expect(match({ date: '2026-09-03', room: 'K.202', reservation: null })).toBe(b);
    expect(match({ date: '2026-09-04', room: 'K.202' })).toBeNull();
  });
});

describe('costLoggingStart', () => {
  it('is the first of the month the first cost was logged', () => {
    expect(
      costLoggingStart([
        { date: '2026-03-14', room: 'K.102', amount: 0 },
        { date: '2026-03-20', room: 'K.102', amount: 700 },
        { date: '2026-04-02', room: 'K.103', amount: 700 },
      ]),
    ).toBe('2026-03-01');
    expect(costLoggingStart([])).toBeNull();
  });
});

describe('stayTurnovers', () => {
  const today = '2026-11-15';
  const unit = (s: { room: string }) => (s.room.startsWith('K.1') ? 'urban' : 'other');

  it('charges a past stay exactly its billed cells, mid-stay and moved-out-of room included', () => {
    const s = stay('BH-1', 'K.103', '2026-10-18');
    const cells: CostedCell[] = [
      { date: '2026-10-18', room: 'K.103', amount: 900 },
      { date: '2026-10-11', room: 'K.103', amount: 500, reservation: 'BH-1' },
      { date: '2026-10-04', room: 'K.106', amount: 700, reservation: 'BH-1' },
    ];
    const t = stayTurnovers({ stays: [s], cells, today, groupOf: unit }).byStay.get(s)!;
    expect(t).toEqual({ amount: 2100, estimated: false, checkoutCell: 900, otherCells: 1200 });
  });

  it('leaves a past checkout with nothing billed at zero — no top-up to the average', () => {
    const billed = stay('BH-1', 'K.102', '2026-10-05');
    const stayedOn = stay('BH-2', 'K.103', '2026-10-07');
    const r = stayTurnovers({
      stays: [billed, stayedOn],
      cells: [{ date: '2026-10-05', room: 'K.102', amount: 800 }],
      today,
      groupOf: unit,
    });
    expect(r.byStay.get(stayedOn)).toMatchObject({ amount: 0, estimated: false });
  });

  it('estimates a checkout still to come at its group’s average logged checkout, on top of what is already billed', () => {
    const past1 = stay('BH-1', 'K.102', '2026-10-05');
    const past2 = stay('BH-2', 'K.103', '2026-10-09');
    const ongoing = stay('BH-3', 'K.106', '2026-11-20');
    const r = stayTurnovers({
      stays: [past1, past2, ongoing],
      cells: [
        { date: '2026-10-05', room: 'K.102', amount: 800 },
        { date: '2026-10-09', room: 'K.103', amount: 1000 },
        { date: '2026-11-12', room: 'K.106', amount: 400, reservation: 'BH-3' }, // mid-stay, done
        { date: '2026-11-20', room: 'K.106', amount: 500 }, // pre-assigned cleaner only: ignored
      ],
      today,
      groupOf: unit,
    });
    expect(r.perCheckout.get('urban')).toEqual({ mean: 900, samples: 2 });
    expect(r.byStay.get(ongoing)).toMatchObject({ amount: 400 + 900, estimated: true });
  });

  it('estimates a stay that checked out before cost logging began (pre-Beds24)', () => {
    const legacy = stay('LG-1', 'K.102', '2026-01-20');
    const logged = stay('BH-1', 'K.102', '2026-03-10');
    const r = stayTurnovers({
      stays: [legacy, logged],
      cells: [{ date: '2026-03-10', room: 'K.102', amount: 700 }],
      today,
      groupOf: unit,
    });
    expect(r.trackedFrom).toBe('2026-03-01');
    expect(r.byStay.get(legacy)).toMatchObject({ amount: 700, estimated: true });
  });

  it('uses the overall average for a stay with no group, and reports cells that belong to no stay', () => {
    const vr = stay('BH-9', '1KK Urban Studios', '2026-11-30');
    const logged = stay('BH-1', 'K.102', '2026-10-05');
    const r = stayTurnovers({
      stays: [vr, logged],
      cells: [
        { date: '2026-10-05', room: 'K.102', amount: 800 },
        { date: '2026-10-06', room: 'K.106', amount: 300 },
      ],
      today,
      groupOf: (s) => (s.room.startsWith('K.') ? 'urban' : null),
    });
    expect(r.byStay.get(vr)).toMatchObject({ amount: 800, estimated: true });
    expect(r.unattributed).toEqual([{ date: '2026-10-06', room: 'K.106', amount: 300 }]);
  });
});

describe('nightShareOf (room costs under a channel filter)', () => {
  const rows = [
    { room: 'K.102', month: '2026-10', channel: 'Booking.com', nights: 24 },
    { room: 'K.102', month: '2026-10', channel: 'Airbnb', nights: 6 },
    { room: 'K.103', month: '2026-10', channel: 'Airbnb', nights: 10 },
    { room: 'K.102', month: '2026-11', channel: 'Booking.com', nights: 5 },
  ];

  it('splits a room’s month by the nights each channel sold in it', () => {
    expect(nightShareOf(rows, ['Booking.com'])('K.102', '2026-10')).toBeCloseTo(0.8, 10);
    expect(nightShareOf(rows, ['Airbnb'])('K.102', '2026-10')).toBeCloseTo(0.2, 10);
    expect(nightShareOf(rows, ['Booking.com', 'Airbnb'])('K.102', '2026-10')).toBe(1);
  });

  it('adds up to the whole cost across every channel', () => {
    const total = ['Booking.com', 'Airbnb'].reduce((s, ch) => s + nightShareOf(rows, [ch])('K.103', '2026-10'), 0);
    expect(total).toBeCloseTo(1, 10);
  });

  it('falls back to the month, then the window, for a room that sold nothing', () => {
    // K.106 sold nothing in October: October across all rooms is 24 / 40.
    expect(nightShareOf(rows, ['Booking.com'])('K.106', '2026-10')).toBeCloseTo(24 / 40, 10);
    // Nothing sold anywhere in December: the whole window, 29 / 45.
    expect(nightShareOf(rows, ['Booking.com'])('K.106', '2026-12')).toBeCloseTo(29 / 45, 10);
    expect(nightShareOf([], ['Booking.com'])('K.102', '2026-10')).toBe(0);
  });
});

