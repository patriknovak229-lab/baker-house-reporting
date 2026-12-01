/**
 * Shared test bookings for the revenue-ledger tests — one of each revenue
 * shape the engine handles. Test-only (imported by *.test.ts files).
 */
import type { Reservation } from '@/types/reservation';

function nightsOf(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function res(over: Partial<Reservation> & Pick<Reservation, 'checkInDate' | 'checkOutDate'>): Reservation {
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

export const FIXTURES: Reservation[] = [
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
