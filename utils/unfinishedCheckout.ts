/**
 * A Beds24 booking-page checkout the guest never paid for.
 *
 * The Beds24 booking page (where Google Hotel Ads guests land) takes the full
 * deposit through the Stripe gateway, and the property is set to cancel on
 * non-payment. Beds24 writes such a booking straight away with
 * status "cancelled" and NO cancelTime — nobody ever cancelled a live booking,
 * the guest just didn't finish paying. A real cancellation always carries a
 * cancelTime.
 *
 * Seen on BH-95080626 (2026-10-22, Google Ads): created 13:11:20 already
 * cancelled, modifiedTime = bookingTime, no payment invoice item, deposit =
 * the requested 100 %. Older booking-page tests (BH-83844200, BH-84169792) have
 * the same shape.
 *
 * Only bookings created within `windowMs` qualify — an old booking with a
 * missing cancelTime is a different, unexplained case and keeps the normal
 * cancellation alert.
 */
export function isUnfinishedCheckout(
  b: { status?: string; cancelTime?: string | null; bookingTime?: string | null },
  now: number,
  windowMs: number,
): boolean {
  if (b.status !== "cancelled" && b.status !== "canceled") return false;
  if (b.cancelTime) return false;
  if (!b.bookingTime) return false;
  const age = now - new Date(b.bookingTime).getTime();
  return age >= 0 && age <= windowMs;
}

/**
 * How long a parked unpaid checkout waits before we decide it was abandoned.
 *
 * Beds24 writes the booking as "cancelled, no cancelTime" the moment the guest
 * reaches the Stripe step and flips it to new/confirmed only once the payment
 * lands. BH-96978615 (2026-11-30, Google Ads test) was written 14:05:06 and
 * paid 14:06:08, but the "Booking not completed" alert had already gone out in
 * between. So the alert waits this long and re-reads the booking first.
 */
export const UNFINISHED_CHECKOUT_GRACE_MS = 15 * 60 * 1000;

/** Give up on a parked checkout we still can't resolve after this long. */
export const UNFINISHED_CHECKOUT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type UnfinishedCheckoutVerdict = "wait" | "alert" | "drop";

/**
 * Decide what to do with a parked checkout, given its CURRENT Beds24 state.
 * `b` is undefined when Beds24 no longer returns the booking.
 * - drop:  the guest paid (status moved on, or a payment line exists), it turned
 *          into a real cancellation (cancelTime set), it vanished, or it is too old.
 * - wait:  still unpaid but inside the grace period.
 * - alert: still unpaid after the grace period — the guest really left.
 */
export function unfinishedCheckoutVerdict(
  b:
    | { status?: string; cancelTime?: string | null; bookingTime?: string | null; paymentsReceived?: number }
    | undefined,
  parkedBookingTimeMs: number,
  now: number,
): UnfinishedCheckoutVerdict {
  const age = now - parkedBookingTimeMs;
  if (!b) return age > UNFINISHED_CHECKOUT_MAX_AGE_MS ? "drop" : "wait";
  if (b.status !== "cancelled" && b.status !== "canceled") return "drop";
  if (b.cancelTime) return "drop";
  if ((b.paymentsReceived ?? 0) > 0) return "drop";
  if (age > UNFINISHED_CHECKOUT_MAX_AGE_MS) return "drop";
  return age >= UNFINISHED_CHECKOUT_GRACE_MS ? "alert" : "wait";
}
