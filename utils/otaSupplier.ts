/**
 * Booking.com and Airbnb are paid through their settlement reports: importing a
 * report (Revenue → OTA settlements) books the gross revenue AND the commission
 * as a settlement-owned cost record. Their monthly commission invoices
 * (Booking "FAKTURA", Airbnb fee invoices) must therefore never become supplier
 * invoices of their own — they would count the commission twice.
 */

/** Supplier names that belong to an OTA channel */
export const OTA_SUPPLIER_RE = /booking[\s.]?com|airbnb/i;

/** VAT ids printed on OTA invoices (Booking.com B.V.) — catches a mis-read name */
const OTA_VAT_IDS = new Set(['NL805734958B01']);

export function isOtaSupplier(name?: string | null, icoOrVatId?: string | null): boolean {
  if (name && OTA_SUPPLIER_RE.test(name)) return true;
  const id = (icoOrVatId ?? '').replace(/\s/g, '').toUpperCase();
  return id !== '' && OTA_VAT_IDS.has(id);
}

/** Sender domains of OTA mail (commission invoices, statements) */
export const OTA_SENDER_DOMAINS = ['booking.com', 'airbnb.com'];
/** Gmail search fragments: match any OTA sender / exclude every OTA sender */
export const OTA_SENDERS_QUERY = `{${OTA_SENDER_DOMAINS.map((d) => `from:${d}`).join(' ')}}`;
export const NOT_OTA_SENDERS_QUERY = OTA_SENDER_DOMAINS.map((d) => `-from:${d}`).join(' ');

export const OTA_INVOICE_SKIP_MESSAGE =
  'Booking.com / Airbnb commission is booked from the settlement report (Revenue → OTA settlements), not as a supplier invoice.';

/**
 * Stripe's own fee invoices (Stripe Technology Europe / Stripe Payments Europe):
 * the fees are booked from each Stripe payout (bank reconciliation → Stripe
 * payout, `stripe-fee-<payoutId>`), so importing the invoice would count them
 * twice. Suppliers that merely BILL through Stripe (Anthropic, Vercel, …) carry
 * their own name on the invoice and are not matched.
 */
const STRIPE_FEE_SUPPLIER_RE = /^\s*stripe\b/i;

export const STRIPE_FEE_SKIP_MESSAGE =
  'Stripe fees are booked from each Stripe payout (Bank → Stripe payout), not as a supplier invoice.';

/**
 * Why an extracted document must not become a supplier invoice because its
 * cost is booked from a settlement — null when it can be imported. Import
 * queue only; isOtaSupplier stays the OTA-only check used by P&L and VAT.
 */
export function settlementSkipReason(name?: string | null, icoOrVatId?: string | null): string | null {
  if (isOtaSupplier(name, icoOrVatId)) return OTA_INVOICE_SKIP_MESSAGE;
  if (name && STRIPE_FEE_SUPPLIER_RE.test(name)) return STRIPE_FEE_SKIP_MESSAGE;
  return null;
}
