import type { Issue, NonArrival, Reservation } from "@/types/reservation";
import { reservationApartments } from "@/utils/reservationApartments";

/**
 * Why a booking can't be marked as a non-arrival, or null when it can. Shared
 * by the drawer (hides the action) and POST /api/bookings/non-arrival (rejects
 * it), so the two can't drift apart.
 *
 * A booking that is ALREADY cancelled in Beds24 isn't a non-arrival: the guest
 * cancelled, or Beds24 saved an unpaid checkout already cancelled (BH-95080626).
 * Marking one would put its full price back into revenue. An existing
 * non-arrival is cancelled by design, so it stays allowed — re-running the
 * action only re-asserts the channel lock.
 */
export function nonArrivalBlockReason(booking: {
  isCancelled?: boolean;
  isBlackout?: boolean;
  nonArrival?: NonArrival | null;
}): string | null {
  if (booking.isBlackout) return "Blackouts can't be marked as non-arrival";
  if (booking.isCancelled && !booking.nonArrival) {
    return "This booking is already cancelled in Beds24, so it can't be marked as a non-arrival";
  }
  return null;
}

/** One apartment of a multi-apartment reservation, as the non-arrival picker offers it. */
export interface NonArrivalApartment {
  /** The apartment's own Beds24 booking, "BH-<id>" — the one that gets cancelled. */
  reservationNumber: string;
  room: string;
  /** That booking's own price — what the apartment's non-arrival is counted from. */
  priceCzk: number;
}

/**
 * The apartments a non-arrival can be marked on one at a time, or null when the
 * reservation must be handled as a whole.
 *
 * Booking.com sells N rooms as N bookings, each with its own price
 * (`linkedRoomShares`); the app merges them under the master's number. Marking
 * the merged row would cancel only the MASTER's booking in Beds24 — whichever
 * apartment that is — and snapshot the whole group's price as the original
 * (BH-95634311: one couple of four didn't come, K.203 had to be resold). So for
 * these the operator picks apartments, and each is cancelled and flagged under
 * its own booking number at its own price: once cancelled it drops out of the
 * merge and shows as its own row, where the flag is read.
 *
 * Null without per-apartment prices (an Airbnb package's master carries the
 * whole price, its subs none) — there the old whole-reservation action stays.
 */
export function nonArrivalApartments(
  r: Pick<Reservation, "reservationNumber" | "room" | "linkedRooms" | "apartmentReservationNumbers" | "linkedRoomShares" | "price">,
): NonArrivalApartment[] | null {
  const apartments = reservationApartments(r);
  const shares = r.linkedRoomShares;
  if (apartments.length < 2 || !shares || shares.length !== apartments.length) return null;
  return apartments.map((a, i) => ({
    reservationNumber: a.reservationNumber,
    room: a.room,
    priceCzk: Math.round(r.price * shares[i] * 100) / 100,
  }));
}

/** The checkout-dated task that asks for the final net price. */
export function nonArrivalTaskId(reservationNumber: string): string {
  return `na-price-${reservationNumber}`;
}

/**
 * One booking's override entry with the non-arrival flag added: the flag, the
 * net price seeded at the original, and the checkout task. Every other field is
 * kept. An entry already flagged is returned unchanged, so a retry can't reset
 * a net price the operator has since set.
 */
export function withNonArrivalFlag<T extends { nonArrival?: NonArrival | null; issues?: Issue[] }>(
  entry: T | undefined,
  flag: { flaggedAt: string; flaggedBy: string; originalPriceCzk: number; reservationNumber: string; checkOutDate: string },
): T & { nonArrival: NonArrival; nonArrivalNetPriceCzk?: number | null } {
  const base = (entry ?? {}) as T & { nonArrival?: NonArrival | null; nonArrivalNetPriceCzk?: number | null };
  if (base.nonArrival) return base as T & { nonArrival: NonArrival };
  const taskId = nonArrivalTaskId(flag.reservationNumber);
  const issues = base.issues ?? [];
  return {
    ...base,
    nonArrival: { flaggedAt: flag.flaggedAt, flaggedBy: flag.flaggedBy, originalPriceCzk: flag.originalPriceCzk },
    nonArrivalNetPriceCzk: flag.originalPriceCzk,
    issues: issues.some((i) => i.id === taskId)
      ? issues
      : [
          ...issues,
          {
            id: taskId,
            category: "problem" as const,
            text: "Non-arrival: set the final price after the channel refund",
            actionableDate: flag.checkOutDate,
            resolved: false,
            createdAt: flag.flaggedAt,
          },
        ],
  };
}
