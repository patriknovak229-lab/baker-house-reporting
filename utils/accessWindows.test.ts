import { describe, it, expect } from 'vitest';
import type { Reservation } from '@/types/reservation';
import { accessDaysForRoom, accessBand, formatMinutes, formatDuration } from './accessWindows';

let seq = 0;
function stay(checkIn: string, checkOut: string, extra: Partial<Reservation> = {}): Reservation {
  seq += 1;
  return {
    reservationNumber: `BH-${seq}`,
    room: 'K.102',
    checkInDate: checkIn,
    checkOutDate: checkOut,
    paymentStatus: 'Paid',
    channel: 'Booking.com',
    reservationDate: '2026-11-01',
    ...extra,
  } as Reservation;
}
const late = { perkOverrides: { lateCheckout: true } };
const early = { perkOverrides: { earlyCheckIn: true } };

/** The free window as "HH:MM–HH:MM", or null. */
function windows(reservations: Reservation[], days: string[], room = 'K.102') {
  return accessDaysForRoom(reservations, room, days).map((d) =>
    d.free ? `${formatMinutes(d.free.from)}–${formatMinutes(d.free.to)}` : null,
  );
}

describe('accessDaysForRoom', () => {
  it('standard turnover is 10:30–15:00; mid-stay days have no access', () => {
    const res = [stay('2026-12-01', '2026-12-04'), stay('2026-12-04', '2026-12-06')];
    expect(windows(res, ['2026-12-02', '2026-12-04', '2026-12-05'])).toEqual([null, '10:30–15:00', null]);
  });

  it('late checkout starts the window at 12:00, early check-in ends it at 13:30', () => {
    const res = [stay('2026-12-01', '2026-12-04', late), stay('2026-12-04', '2026-12-06', early)];
    expect(windows(res, ['2026-12-04'])).toEqual(['12:00–13:30']);
    const [d] = accessDaysForRoom(res, 'K.102', ['2026-12-04']);
    expect(d.lateCheckout).toBe(true);
    expect(d.earlyCheckIn).toBe(true);
    expect(accessBand(d)).toBe('tight');
  });

  it('a gap between stays: 10:30–24:00, then whole days, then 00:00–15:00', () => {
    const res = [stay('2026-12-01', '2026-12-03'), stay('2026-12-06', '2026-12-08')];
    expect(windows(res, ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'])).toEqual([
      '10:30–24:00',
      '00:00–24:00',
      '00:00–24:00',
      '00:00–15:00',
    ]);
  });

  it('cancelled, non-arrival, refunded and blackout stays put no guest in the room', () => {
    const blackout = stay('2026-12-10', '2026-12-12', { isBlackout: true });
    const res = [
      stay('2026-12-10', '2026-12-12', { isCancelled: true }),
      stay('2026-12-10', '2026-12-12', { nonArrival: { flaggedAt: '', flaggedBy: '', originalPriceCzk: 0 } }),
      stay('2026-12-10', '2026-12-12', { paymentStatus: 'Refunded' }),
      blackout,
    ];
    expect(windows(res, ['2026-12-11'])).toEqual(['00:00–24:00']);
    expect(accessDaysForRoom(res, 'K.102', ['2026-12-11'])[0].blackout).toBe(blackout);
  });

  it('a multi-apartment stay holds every one of its rooms', () => {
    const res = [stay('2026-12-01', '2026-12-03', { room: 'K.202 + K.203', linkedRooms: ['K.202', 'K.203'] })];
    expect(windows(res, ['2026-12-02'], 'K.203')).toEqual([null]);
    expect(windows(res, ['2026-12-02'], 'K.102')).toEqual(['00:00–24:00']);
  });
});

describe('accessBand', () => {
  const band = (res: Reservation[], date: string) => accessBand(accessDaysForRoom(res, 'K.102', [date])[0]);
  it('grades windows by how usable they are', () => {
    expect(band([], '2026-12-01')).toBe('full');
    expect(band([stay('2026-12-01', '2026-12-03')], '2026-12-03')).toBe('long'); // 10:30–24:00
    expect(band([stay('2026-12-01', '2026-12-03'), stay('2026-12-03', '2026-12-05')], '2026-12-03')).toBe('turnover');
    expect(band([stay('2026-12-01', '2026-12-03', late), stay('2026-12-03', '2026-12-05')], '2026-12-03')).toBe('turnover'); // 3h
    expect(band([stay('2026-12-01', '2026-12-04')], '2026-12-02')).toBe('none');
  });
});

describe('formatting', () => {
  it('prints times and durations', () => {
    expect(formatMinutes(1440)).toBe('24:00');
    expect(formatMinutes(630)).toBe('10:30');
    expect(formatDuration(270)).toBe('4h 30m');
    expect(formatDuration(1440)).toBe('24h');
  });
});
