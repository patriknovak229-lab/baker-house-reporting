/**
 * Payment status reconciliation — runs whenever a Stripe payment changes state
 * (webhook fires, manual "check Stripe" click) and decides whether to overlay
 * a paymentStatusOverride on the reservation.
 *
 * Background: derivePayment() in /api/bookings reads the Beds24 deposit field
 * to decide Paid/Partially Paid/Unpaid. Phone bookings created by the operator
 * with a payment link don't update the Beds24 deposit on payment — only the
 * reporting app's AdditionalPayment record flips to "paid". Without this
 * reconciliation, those reservations stay stuck at "Unpaid" in the drawer.
 *
 * Strategy: sum every paid AdditionalPayment for the reservation, compare to
 * the booking's total price (fetched from Beds24), and write a local override
 * to baker:reservation-overrides only when there's something to overlay.
 *
 * Manual overrides win — if a human already set paymentStatusOverride to
 * something, we leave it alone (they may have refunded, etc.).
 */

import type { PaymentStatus } from '@/types/reservation';
import { getAccessToken } from '@/utils/beds24Auth';
import { compactInvoiceItems, derivePayment, type Beds24Booking } from '@/utils/beds24Reservations';
import type { AdditionalPayment } from '@/types/additionalPayment';
import { readAllAdditionalPayments } from '@/utils/additionalPaymentsStore';
import { netPaidOnBooking, reservationsOf } from '@/utils/paymentAllocations';
import { readAllReservationOverrides, writeAllReservationOverrides } from '@/utils/reservationOverridesStore';

const BEDS24_API_BASE = 'https://beds24.com/api/v2';

interface LocalFields {
  paymentStatusOverride?: PaymentStatus | null;
  paymentStatusOverrideAuto?: boolean;
  // other fields exist but we don't read/write them here — we only modify the
  // payment override and pass everything else through unchanged.
  [key: string]: unknown;
}

/**
 * Fetch a single booking from Beds24 by booking ID: its total price and the
 * amount Beds24 itself already counts as paid (derivePayment — the same rule
 * the drawer's default status uses: deposit, gateway payment lines for Google,
 * full price for pre-paid OTAs). A web booking's Stripe checkout lands here,
 * NOT in AdditionalPayments.
 * Returns null if the booking can't be fetched or has no price.
 */
async function fetchBookingAmounts(
  bookingId: string | number,
): Promise<{ price: number; recordedPaid: number } | null> {
  const id = String(bookingId).replace(/^BH-/, '');
  if (!/^\d+$/.test(id)) return null;

  try {
    const token = await getAccessToken();
    const res = await fetch(`${BEDS24_API_BASE}/bookings?id=${id}&includeInvoiceItems=true`, {
      headers: { token },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const json = await res.json();
    const data = json?.data ?? json;
    const raw = (Array.isArray(data) ? data[0] : data) as Beds24Booking | undefined;
    if (!raw) return null;
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price <= 0) return null;
    const { amountPaid } = derivePayment(compactInvoiceItems(raw));
    return { price, recordedPaid: Number.isFinite(amountPaid) ? amountPaid : 0 };
  } catch {
    return null;
  }
}

/**
 * Decide a payment status from what the guest has paid vs the booking price.
 *  - no paid AdditionalPayments          → null (nothing to overlay)
 *  - Beds24 alone already covers price   → null (default status is already Paid;
 *    an extra such as an early check-in link must never downgrade it)
 *  - links + Beds24-recorded >= price    → "Paid"
 *  - otherwise                           → "Partially Paid"
 *
 * Links and the Beds24 amount are added: they are separate money (web
 * checkout vs payment links). Double counting could only happen if someone
 * also typed a link payment into Beds24 by hand, and then it errs toward Paid.
 * Allow a 1 Kč rounding tolerance in case Stripe haléř conversion drifts.
 */
export function decideStatus(
  linksPaid: number,
  bookingPrice: number,
  recordedPaid = 0,
): PaymentStatus | null {
  if (linksPaid <= 0) return null;
  if (recordedPaid + 1 >= bookingPrice) return null;
  if (linksPaid + recordedPaid + 1 >= bookingPrice) return 'Paid';
  return 'Partially Paid';
}

/**
 * Recompute paymentStatusOverride for a reservation based on Stripe payment
 * state. Idempotent — safe to call multiple times. No-op if there are no paid
 * AdditionalPayments for this reservation.
 *
 * Manual override safety: see nextOverrideAction — only our own (auto-tagged)
 * override, an empty one or a stale "Unpaid" is ever replaced.
 */
export async function recomputePaymentOverride(
  reservationNumber: string,
): Promise<{ applied: boolean; status: PaymentStatus | null; paidSum: number; bookingPrice: number | null }> {
  const [allPayments, overrides, amounts] = await Promise.all([
    readAllAdditionalPayments(),
    readAllReservationOverrides<LocalFields>(),
    fetchBookingAmounts(reservationNumber),
  ]);
  const bookingPrice = amounts?.price ?? null;

  // Sum net paid (amount minus successful/pending refunds) across all
  // AdditionalPayments for this reservation. A fully-refunded payment
  // contributes 0; partially-refunded contributes the remainder. Also
  // include 'partially-refunded' and 'refunded' statuses (a refunded
  // payment was once paid — the refund is reflected in the subtraction).
  // A combined (linked-stay) payment counts only this booking's share —
  // utils/paymentAllocations.
  const paidSum = netPaidOnBooking(allPayments, reservationNumber);

  if (bookingPrice === null) {
    // Can't fetch price → can't decide. Leave override untouched.
    return { applied: false, status: null, paidSum, bookingPrice: null };
  }

  const newStatus = decideStatus(paidSum, bookingPrice, amounts?.recordedPaid ?? 0);
  const current = overrides[reservationNumber] ?? {};
  const action = nextOverrideAction(
    current.paymentStatusOverride ?? null,
    current.paymentStatusOverrideAuto === true,
    newStatus,
  );

  if (action === 'keep') {
    return { applied: false, status: current.paymentStatusOverride ?? null, paidSum, bookingPrice };
  }

  const next: LocalFields = { ...current };
  if (action === 'clear') {
    delete next.paymentStatusOverride;
    delete next.paymentStatusOverrideAuto;
  } else {
    next.paymentStatusOverride = newStatus;
    next.paymentStatusOverrideAuto = true;
  }
  overrides[reservationNumber] = next;
  await writeAllReservationOverrides(overrides);

  return { applied: true, status: action === 'clear' ? null : newStatus, paidSum, bookingPrice };
}

/**
 * What to do with the stored override, given the status the payments call for.
 *  - a person's override (not auto, and not "Unpaid") is never touched — they
 *    may have refunded off-platform, recorded a chargeback, etc.
 *  - our own earlier (auto) override is corrected, or cleared when the default
 *    Beds24-derived status is right again (newStatus null)
 *  - nothing stored, or a stale "Unpaid" → write ours
 * Overrides written before fdc8bff carry no auto tag and count as a person's.
 */
export function nextOverrideAction(
  currentOverride: PaymentStatus | null,
  currentIsAuto: boolean,
  newStatus: PaymentStatus | null,
): 'keep' | 'write' | 'clear' {
  const replaceable = currentOverride === null || currentOverride === 'Unpaid' || currentIsAuto;
  if (!replaceable) return 'keep';
  if (newStatus === null) return currentIsAuto ? 'clear' : 'keep';
  if (currentOverride === newStatus && currentIsAuto) return 'keep';
  return 'write';
}

/**
 * Recompute every booking a payment covers (one for a normal link, each
 * booking of a linked stay for a combined one). Errors are logged per booking
 * so one failing Beds24 lookup doesn't skip the rest.
 */
export async function recomputeForPayment(
  payment: Pick<AdditionalPayment, 'reservationNumber' | 'amountCzk' | 'allocations'>,
): Promise<void> {
  for (const rn of reservationsOf(payment)) {
    if (!rn) continue;
    try {
      await recomputePaymentOverride(rn);
    } catch (err) {
      console.error(`[paymentReconcile] recompute failed for ${rn}:`, err);
    }
  }
}
