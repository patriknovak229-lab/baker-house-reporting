/**
 * Corporate stays ↔ their live Beds24 bookings.
 *
 * A corporate stay row records the booking as the app CREATED it — dates,
 * nights, room type and the agreed price. After that Beds24 is the truth:
 * shortening, extending, re-pricing or moving the booking all happen there
 * (docs/corporate.md §4), and the invoices already bill Beds24's dates and
 * price (utils/corporateInvoiceService.ts). The Corporate tab used to show the
 * frozen row, so a shortened stay still read "73 nights, 143 485 Kč".
 *
 * This overlays each created stay with its booking as the bookings mirror
 * (bookings_mirror, refreshed on every Beds24 sync) last saw it: the stay's
 * dates, nights, price and room type become Beds24's, a booking cancelled in
 * Beds24 reads as cancelled, and `beds24.agreed` keeps what was created so the
 * change is visible. Nothing is written — the stored row stays the agreed
 * terms, so the comparison is always against the original.
 *
 * Pure: the caller reads the mirror (data-access/corporate.ts).
 */
import { SELLABLE_UNITS } from './stayRequest';
import type { CorporateStay, StayBeds24, StayBeds24Change } from './corporateShared';

/** The booking fields the overlay needs, as the bookings mirror holds them. */
export interface LiveBooking {
  reservationNumber: string;
  /** Physical unit name ("K.202"); a VR/unallocated booking may carry a type name. */
  room: string;
  checkInDate: string | null;
  checkOutDate: string | null;
  nights: number;
  price: number;
  cancelled: boolean;
  syncedAt: string | null;
  modifiedAt: string | null;
}

const UNIT_TO_SELLABLE = new Map<string, number>(
  SELLABLE_UNITS.flatMap((s) => s.units.map((u) => [u, s.roomId] as [string, number])),
);

/** The sellable room type a physical unit sells under, or null for an unknown name. */
export function sellableRoomIdForUnit(unit: string): number | null {
  return UNIT_TO_SELLABLE.get(unit.trim()) ?? null;
}

type OverlayStay = Pick<CorporateStay, 'status' | 'reservationNumber' | 'arrival' | 'departure' | 'nights' | 'priceCzk' | 'roomId'> & {
  beds24?: StayBeds24 | null;
};

/**
 * Each stay with its live booking laid over it. Only CREATED stays with a
 * mirrored booking change; everything else comes back as it was. A booking
 * with no usable dates (a degraded mirror row) keeps the stored dates.
 */
export function applyLiveBookings<T extends OverlayStay>(stays: T[], live: Map<string, LiveBooking>): T[] {
  return stays.map((stay) => {
    if (stay.status !== 'created' || !stay.reservationNumber) return stay;
    const b = live.get(stay.reservationNumber);
    if (!b) return stay;
    const agreed = { arrival: stay.arrival, departure: stay.departure, nights: stay.nights, priceCzk: stay.priceCzk, roomId: stay.roomId };
    const unitType = sellableRoomIdForUnit(b.room);
    const unit = unitType !== null ? b.room.trim() : null;

    if (b.cancelled) {
      // Cancelled straight in Beds24 (not through this app) reads as cancelled:
      // off the totals, no Cancel / cleaning actions. Its price there is 0, so
      // the stay keeps the agreed figures. The stored row still says 'created'.
      return {
        ...stay,
        status: 'cancelled',
        beds24: { unit, cancelled: true, syncedAt: b.syncedAt, modifiedAt: b.modifiedAt, changes: ['cancelled'], agreed },
      };
    }

    const datesKnown = !!b.checkInDate && !!b.checkOutDate && b.checkInDate < b.checkOutDate;
    const arrival = datesKnown ? b.checkInDate! : stay.arrival;
    const departure = datesKnown ? b.checkOutDate! : stay.departure;
    const nights = datesKnown ? b.nights : stay.nights;
    const priceCzk = Number.isFinite(b.price) ? Math.round(b.price) : stay.priceCzk;
    const roomId = unitType ?? stay.roomId;

    const changes: StayBeds24Change[] = [];
    if (arrival !== stay.arrival || departure !== stay.departure) changes.push('dates');
    const agreedPrice = stay.priceCzk === null ? null : Math.round(stay.priceCzk);
    if (priceCzk !== agreedPrice) changes.push('price');
    if (roomId !== stay.roomId) changes.push('room');

    const beds24: StayBeds24 = {
      unit,
      cancelled: false,
      syncedAt: b.syncedAt,
      modifiedAt: b.modifiedAt,
      changes,
      agreed: changes.length > 0 ? agreed : null,
    };
    return { ...stay, arrival, departure, nights, priceCzk, roomId, beds24 };
  });
}

/** Reservation numbers of the stays the overlay can look up. */
export function liveLookupNumbers(stays: Pick<CorporateStay, 'status' | 'reservationNumber'>[]): string[] {
  return [...new Set(stays.filter((s) => s.status === 'created' && s.reservationNumber).map((s) => s.reservationNumber!))];
}

/** "dates, price" → "dates and price" — for the row note. */
export function describeChanges(changes: StayBeds24Change[]): string {
  const words = changes.filter((c) => c !== 'cancelled');
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}
