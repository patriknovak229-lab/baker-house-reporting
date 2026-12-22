import { describe, it, expect } from 'vitest';
import { applyLiveBookings, describeChanges, liveLookupNumbers, sellableRoomIdForUnit, type LiveBooking } from './corporateLiveStays';
import { summariseStays, type CorporateStay } from './corporateShared';

type Stay = Pick<CorporateStay, 'id' | 'status' | 'reservationNumber' | 'arrival' | 'departure' | 'nights' | 'priceCzk' | 'roomId'> & {
  beds24?: CorporateStay['beds24'];
};

const URBAN = 679714;
const DELUXE = 648816;

// MITEA as created on 2026-11-25.
const urban: Stay = {
  id: 'CS-1',
  status: 'created',
  reservationNumber: 'BH-96733231',
  arrival: '2026-12-09',
  departure: '2026-12-18',
  nights: 9,
  priceCzk: 16321,
  roomId: URBAN,
};
const deluxe: Stay = {
  id: 'CS-2',
  status: 'created',
  reservationNumber: 'BH-96733484',
  arrival: '2026-12-18',
  departure: '2027-03-01',
  nights: 73,
  priceCzk: 143485,
  roomId: DELUXE,
};

const booking = (over: Partial<LiveBooking> & Pick<LiveBooking, 'reservationNumber'>): LiveBooking => ({
  room: 'K.202',
  checkInDate: '2026-12-18',
  checkOutDate: '2027-03-01',
  nights: 73,
  price: 143485,
  cancelled: false,
  syncedAt: '2026-12-22T08:43:49.189Z',
  modifiedAt: '2026-11-25T12:00:00.000Z',
  ...over,
});

const live = (...rows: LiveBooking[]) => new Map(rows.map((r) => [r.reservationNumber, r]));

describe('applyLiveBookings', () => {
  it('follows a stay shortened and re-priced in Beds24, keeping what was agreed', () => {
    const [out] = applyLiveBookings(
      [deluxe],
      live(booking({ reservationNumber: 'BH-96733484', checkOutDate: '2027-01-12', nights: 25, price: 55000, modifiedAt: '2026-12-18T12:52:19.000Z' })),
    );
    expect(out).toMatchObject({ arrival: '2026-12-18', departure: '2027-01-12', nights: 25, priceCzk: 55000, roomId: DELUXE, status: 'created' });
    expect(out.beds24).toMatchObject({
      unit: 'K.202',
      cancelled: false,
      changes: ['dates', 'price'],
      agreed: { arrival: '2026-12-18', departure: '2027-03-01', nights: 73, priceCzk: 143485, roomId: DELUXE },
    });
  });

  it('reports no change (and no agreed copy) when Beds24 still matches', () => {
    const [out] = applyLiveBookings([urban], live(booking({ reservationNumber: 'BH-96733231', room: 'K.102', checkInDate: '2026-12-09', checkOutDate: '2026-12-18', nights: 9, price: 16321 })));
    expect(out.beds24).toMatchObject({ unit: 'K.102', changes: [], agreed: null });
    expect(out.priceCzk).toBe(16321);
  });

  it('notices a move to another room type', () => {
    const [out] = applyLiveBookings([deluxe], live(booking({ reservationNumber: 'BH-96733484', room: 'K.103' })));
    expect(out.roomId).toBe(URBAN);
    expect(out.beds24?.changes).toEqual(['room']);
    expect(out.beds24?.agreed?.roomId).toBe(DELUXE);
  });

  it('keeps the type while the booking sits unallocated on the virtual room', () => {
    const [out] = applyLiveBookings([deluxe], live(booking({ reservationNumber: 'BH-96733484', room: '1KK Deluxe Studios' })));
    expect(out.roomId).toBe(DELUXE);
    expect(out.beds24).toMatchObject({ unit: null, changes: [] });
  });

  it('reads a booking cancelled in Beds24 as cancelled, with the agreed figures (Beds24 says 0 Kč)', () => {
    const [out] = applyLiveBookings([deluxe], live(booking({ reservationNumber: 'BH-96733484', cancelled: true, price: 0 })));
    expect(out.status).toBe('cancelled');
    expect(out.priceCzk).toBe(143485);
    expect(out.beds24).toMatchObject({ cancelled: true, changes: ['cancelled'] });
    expect(summariseStays([out]).cancelled).toBe(1);
  });

  it('keeps the stored dates when the mirror row has none', () => {
    const [out] = applyLiveBookings([deluxe], live(booking({ reservationNumber: 'BH-96733484', checkInDate: null, checkOutDate: null, nights: 0, price: 143485 })));
    expect(out).toMatchObject({ arrival: '2026-12-18', departure: '2027-03-01', nights: 73 });
    expect(out.beds24?.changes).toEqual([]);
  });

  it('leaves planned stays and bookings missing from the mirror alone', () => {
    const planned: Stay = { ...deluxe, id: 'CS-3', status: 'planned', reservationNumber: null };
    const out = applyLiveBookings([planned, urban], live());
    expect(out[0]).toBe(planned);
    expect(out[1]).toBe(urban);
  });

  it('moves the roll-up with Beds24', () => {
    const stays = applyLiveBookings(
      [urban, deluxe],
      live(booking({ reservationNumber: 'BH-96733484', checkOutDate: '2027-01-12', nights: 25, price: 55000 })),
    );
    expect(summariseStays(stays)).toMatchObject({ nights: 34, priceCzk: 71321, lastDeparture: '2027-01-12' });
  });
});

describe('helpers', () => {
  it('maps units to their sellable type', () => {
    expect(sellableRoomIdForUnit('K.202')).toBe(DELUXE);
    expect(sellableRoomIdForUnit('K.106')).toBe(URBAN);
    expect(sellableRoomIdForUnit('K.201')).toBe(656437);
    expect(sellableRoomIdForUnit('nowhere')).toBeNull();
  });

  it('looks up created stays only, once each', () => {
    expect(liveLookupNumbers([urban, deluxe, { ...deluxe, status: 'planned' }, { ...urban }])).toEqual(['BH-96733231', 'BH-96733484']);
  });

  it('describes changes in words', () => {
    expect(describeChanges(['dates'])).toBe('dates');
    expect(describeChanges(['dates', 'price'])).toBe('dates and price');
    expect(describeChanges(['dates', 'price', 'room'])).toBe('dates, price and room');
    expect(describeChanges(['cancelled'])).toBe('');
  });
});
