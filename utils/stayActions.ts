/**
 * The four stay-impacting actions in the drawer's Cancellation section:
 *
 *   Guest cancellation — a DIRECT guest cancelled with us (refund + Beds24
 *                        cancel + email; app/api/bookings/guest-cancel)
 *   Host cancellation  — WE cancel the booking, exactly as done by hand in
 *                        Beds24 (app/api/bookings/host-cancel)
 *   Non-arrival        — guest won't come and can't cancel on the OTA: cancel +
 *                        channel-lock in Beds24 to resell, still charged
 *   Shortened stay     — guest drops nights: move the dates, resell the nights
 *
 * Pure and shared, so the drawer's buttons and the routes can't disagree about
 * when an action makes sense. Each blocker is the hover text of a disabled
 * button — written for the operator, not as an error code.
 */
import type { Reservation } from "@/types/reservation";
import { isDirectChannel } from "./guestCancellation";
import { nonArrivalBlockReason } from "./nonArrival";

export type StayActionKind = "guestCancel" | "hostCancel" | "nonArrival" | "shorten";

export const STAY_ACTION_KINDS: readonly StayActionKind[] = ["guestCancel", "hostCancel", "nonArrival", "shorten"];

export interface StayActionContext {
  /** Prague calendar day, YYYY-MM-DD. */
  today: string;
  /** May refund guests (roles: refunds/change) — the guest cancellation moves money. */
  canRefund: boolean;
  /** May change bookings in Beds24 (roles: transactions/change). */
  canEditBookings: boolean;
}

type StayFields = Pick<
  Reservation,
  "channel" | "checkInDate" | "checkOutDate" | "numberOfNights" | "isCancelled" | "isBlackout" | "nonArrival"
>;

const ADMINS_ONLY = "Admins only";

/**
 * Why each action can't be used on this booking, or null when it can. The state
 * of the booking is checked before the operator's role, because "already
 * cancelled" explains more than "admins only".
 */
export function stayActionBlockers(r: StayFields, ctx: StayActionContext): Record<StayActionKind, string | null> {
  const over = r.checkOutDate < ctx.today ? "The stay is over" : null;
  const gone = r.isBlackout
    ? "A blackout, not a guest booking"
    : r.nonArrival
      ? "Marked as a non-arrival"
      : r.isCancelled
        ? "Already cancelled"
        : null;

  const guestCancel =
    gone ??
    (!isDirectChannel(r.channel)
      ? `${r.channel} guests cancel on ${r.channel} — the cancellation reaches us from there`
      : over) ??
    (ctx.canRefund ? null : ADMINS_ONLY);

  const hostCancel = gone ?? over ?? (ctx.canEditBookings ? null : ADMINS_ONLY);

  const nonArrival =
    (r.nonArrival ? "Already marked as a non-arrival" : nonArrivalBlockReason(r)) ??
    (ctx.canEditBookings ? null : ADMINS_ONLY);

  const shorten =
    gone ??
    (r.checkOutDate <= ctx.today
      ? "The stay is over"
      : r.numberOfNights <= 1
        ? "A one-night stay can't be shortened — use a cancellation or non-arrival"
        : null) ??
    (ctx.canEditBookings ? null : ADMINS_ONLY);

  return { guestCancel, hostCancel, nonArrival, shorten };
}

/** True when the operator may use at least one action — else the row is hidden. */
export function anyStayActionAllowed(ctx: Pick<StayActionContext, "canRefund" | "canEditBookings">): boolean {
  return ctx.canRefund || ctx.canEditBookings;
}

// ── Host cancellation: which Beds24 bookings go ──────────────────────────────

export interface Beds24BookingRow {
  id: number;
  status: string;
  arrival: string;
  departure: string;
}

/**
 * The Beds24 bookings a host cancellation cancels: the reservation's own
 * booking, every apartment the drawer shows for it (Booking.com sells N rooms
 * as N bookings, merged into one row here), and the members of its Beds24
 * booking group that share its dates — the same rule as the guest
 * cancellation. Bookings already cancelled, and blackouts, are left alone.
 */
export function hostCancelTargets(
  primary: Beds24BookingRow,
  fetched: readonly Beds24BookingRow[],
  opts: { apartmentIds: readonly number[]; groupIds: readonly number[] },
): number[] {
  const apartments = new Set(opts.apartmentIds);
  const group = new Set(opts.groupIds);
  const out = [primary.id];
  for (const b of fetched) {
    if (b.id === primary.id || out.includes(b.id)) continue;
    if (b.status === "cancelled" || b.status === "black") continue;
    const sameStay = b.arrival === primary.arrival && b.departure === primary.departure;
    if (apartments.has(b.id) || (group.has(b.id) && sameStay)) out.push(b.id);
  }
  return out;
}
