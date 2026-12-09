import { describe, it, expect } from 'vitest';
import type { Reservation } from '@/types/reservation';
import {
  CAPACITY_NIGHTS,
  buildCapacitySnapshot,
  freeGuestsPerNight,
  stayCapacity,
  totalGuests,
  totalUnits,
  windowFrom,
} from './capacityBoard';

let seq = 0;
function res(over: Partial<Reservation>): Reservation {
  seq += 1;
  return {
    reservationNumber: `BH-${2000 + seq}`,
    firstName: 'Guest',
    lastName: String(seq),
    room: 'K.102',
    checkInDate: '2026-12-10',
    checkOutDate: '2026-12-12',
    ...over,
  } as Reservation;
}

const TODAY = '2026-12-10';
const NOW = new Date('2026-12-10T05:00:00Z');
const build = (list: Reservation[], nights = 5) => buildCapacitySnapshot(list, { today: TODAY, now: NOW, nights });
const type = (s: ReturnType<typeof build>, key: string) => s.types.find((t) => t.key === key)!;

describe('buildCapacitySnapshot', () => {
  it('groups the inventory into three client types: 7 apartments, 18 guests', () => {
    const s = build([]);
    expect(s.types.map((t) => [t.key, t.label, t.units, t.sleeps])).toEqual([
      ['urban-1kk', '1KK Urban', 3, 2],
      ['deluxe-1kk', '1KK Deluxe', 2, 2],
      ['deluxe-2kk', '2KK Deluxe', 2, 4],
    ]);
    expect(totalUnits(s)).toBe(7);
    expect(totalGuests(s)).toBe(18);
    expect(s.nights).toEqual(['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']);
    expect(s.builtOn).toBe(TODAY);
    expect(s.builtAt).toBe(NOW.toISOString());
  });

  it('defaults to 90 nights', () => {
    expect(buildCapacitySnapshot([], { today: TODAY, now: NOW }).nights).toHaveLength(CAPACITY_NIGHTS);
    expect(CAPACITY_NIGHTS).toBe(90);
  });

  it('counts a stay on its nights only (checkout morning is free)', () => {
    const s = build([res({ room: 'K.103', checkInDate: '2026-12-11', checkOutDate: '2026-12-13' })]);
    expect(type(s, 'urban-1kk').free).toEqual([3, 2, 2, 3, 3]);
    expect(type(s, 'urban-1kk').unitFree[1]).toEqual([true, false, false, true, true]); // K.103
  });

  it('merges K.201 and O.308 into one 2KK row', () => {
    const s = build([
      res({ room: 'K.201', checkInDate: '2026-12-10', checkOutDate: '2026-12-15' }),
      res({ room: 'O.308', checkInDate: '2026-12-12', checkOutDate: '2026-12-13' }),
    ]);
    expect(type(s, 'deluxe-2kk').free).toEqual([1, 1, 0, 1, 1]);
  });

  it('holds blackouts and frees cancellations', () => {
    const s = build([
      res({ room: 'K.202', isBlackout: true, firstName: '', lastName: '', checkInDate: '2026-12-10', checkOutDate: '2026-12-15' }),
      res({ room: 'K.203', isCancelled: true, checkInDate: '2026-12-10', checkOutDate: '2026-12-15' }),
    ]);
    expect(type(s, 'deluxe-1kk').free).toEqual([1, 1, 1, 1, 1]);
  });

  it('lets an unassigned booking take one free unit of its type', () => {
    const s = build([res({ room: '1KK Urban Studios', isUnallocatedVR: true, checkInDate: '2026-12-10', checkOutDate: '2026-12-11' })]);
    const urban = type(s, 'urban-1kk');
    expect(urban.free).toEqual([2, 3, 3, 3, 3]);
    expect(urban.unallocated).toEqual([1, 0, 0, 0, 0]);
    expect(urban.unitFree.every((row) => row[0])).toBe(true); // no unit known to be taken
  });

  it('carries nothing that identifies a guest, booking or apartment', () => {
    const s = build([res({ room: 'K.201', firstName: 'Jan', lastName: 'Novák', reservationNumber: 'BH-123' })]);
    const json = JSON.stringify(s);
    for (const leak of ['Jan', 'Novák', 'BH-123', 'K.201', 'O.308', 'K.10']) expect(json).not.toContain(leak);
  });
});

describe('stayCapacity', () => {
  it('counts only apartments free on every night of the stay', () => {
    const s = build([
      res({ room: 'K.102', checkInDate: '2026-12-10', checkOutDate: '2026-12-11' }),
      res({ room: 'K.103', checkInDate: '2026-12-13', checkOutDate: '2026-12-14' }),
    ]);
    const urban = stayCapacity(s, '2026-12-10', '2026-12-15').find((c) => c.key === 'urban-1kk')!;
    // K.106 is free throughout; K.102 and K.103 each have one booked night,
    // but on every night at least two units are free.
    expect(urban).toEqual({ key: 'urban-1kk', wholeStayUnits: 1, minNightlyUnits: 2 });
  });

  it('excludes the departure night', () => {
    const s = build([res({ room: 'K.201', checkInDate: '2026-12-12', checkOutDate: '2026-12-14' })]);
    const twoKk = (a: string, d: string) => stayCapacity(s, a, d).find((c) => c.key === 'deluxe-2kk')!.wholeStayUnits;
    expect(twoKk('2026-12-10', '2026-12-12')).toBe(2);
    expect(twoKk('2026-12-10', '2026-12-13')).toBe(1);
  });

  it('subtracts the busiest night of unassigned bookings', () => {
    const s = build([
      res({ room: '1KK Urban Studios', isUnallocatedVR: true, checkInDate: '2026-12-11', checkOutDate: '2026-12-12' }),
      res({ room: '1KK Urban Studios', isUnallocatedVR: true, checkInDate: '2026-12-11', checkOutDate: '2026-12-12' }),
    ]);
    const urban = stayCapacity(s, '2026-12-10', '2026-12-13').find((c) => c.key === 'urban-1kk')!;
    expect(urban.wholeStayUnits).toBe(1);
    expect(urban.minNightlyUnits).toBe(1);
  });

  it('returns zeros for an empty stay', () => {
    const s = build([]);
    expect(stayCapacity(s, '2026-12-12', '2026-12-12').every((c) => c.wholeStayUnits === 0 && c.minNightlyUnits === 0)).toBe(true);
  });
});

describe('windowFrom / freeGuestsPerNight', () => {
  it('drops nights that are already over', () => {
    const s = build([res({ room: 'K.201', checkInDate: '2026-12-10', checkOutDate: '2026-12-11' })]);
    const w = windowFrom(s, '2026-12-12');
    expect(w.nights).toEqual(['2026-12-12', '2026-12-13', '2026-12-14']);
    expect(type(w, 'deluxe-2kk').free).toEqual([2, 2, 2]);
    expect(type(w, 'deluxe-2kk').unitFree.every((row) => row.length === 3)).toBe(true);
    expect(windowFrom(s, TODAY)).toBe(s);
    expect(windowFrom(s, '2027-01-01').nights).toEqual([]);
  });

  it('adds up free guest places per night', () => {
    const s = build([res({ room: 'K.201', checkInDate: '2026-12-10', checkOutDate: '2026-12-11' })]);
    expect(freeGuestsPerNight(s)).toEqual([14, 18, 18, 18, 18]);
  });
});
