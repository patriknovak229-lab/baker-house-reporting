/**
 * Gmail invoice scan — shared types for the scan route, the per-item PDF route,
 * the outcome log and the import modal.
 *
 * Every email the scan touches ends with exactly one outcome per item (a PDF
 * attachment, or the whole email when the invoice comes from a body link).
 * The scan only offers items without an outcome, so an email is looked at
 * once — not again on every scan.
 */

/** What happened to a scanned item — final, it is never offered again */
export type GmailScanOutcome =
  /** saved as a supplier invoice */
  | 'imported'
  /** the same invoice is already in the system (supplier + number, or date + amount) */
  | 'duplicate'
  /** cost booked from a settlement instead (Booking.com / Airbnb report, Stripe payouts) */
  | 'booked_elsewhere'
  /** supplier whose invoices are downloaded by hand from its portal (Alza) */
  | 'manual_download'
  /** dismissed by the user (not an invoice, uploaded by hand, …) */
  | 'dismissed';

export const GMAIL_SCAN_OUTCOMES: readonly GmailScanOutcome[] = [
  'imported', 'duplicate', 'booked_elsewhere', 'manual_download', 'dismissed',
];

/** Item key for an outcome about the whole email (link-based invoices, sender rules, dismissed emails) */
export const GMAIL_WHOLE_MESSAGE = '*';

/** First day the scan looks at by default — everything before it was handled before the outcome log existed */
export const GMAIL_SCAN_DEFAULT_SINCE = '2026-10-01';

/** One importable PDF found by the scan (bytes are fetched per item when it is processed) */
export interface GmailScanItem {
  messageId: string;
  /** Attachment file name, or GMAIL_WHOLE_MESSAGE for a PDF fetched from a body link */
  itemKey: string;
  subject: string;
  from: string;
  date: string;
  fileName: string;
  size: number;
  /** 'email' = real attachment, 'portal' = PDF behind a link in the email body */
  sourceType: 'email' | 'portal';
  /**
   * Set when the PDF sits in an unlabelled message of a labelled email's
   * conversation (e.g. the supplier's reply to our labelled request) —
   * messageId / subject above are the PDF's own message.
   */
  viaThread?: { messageId: string; subject: string };
}

/** Why an email produced no invoice PDF */
export type GmailSkipReason = 'no_pdf' | 'login' | 'expired' | 'unreachable' | 'not_pdf';

export interface GmailScanSkipped {
  messageId: string;
  subject: string;
  from: string;
  date: string;
  reason: GmailSkipReason;
}

/** Emails a sender rule took out of the scan (newly seen in this scan) */
export interface GmailRuleSkipped {
  ruleId: string;
  label: string;
  note: string;
  count: number;
}

export interface GmailScanResponse {
  items: GmailScanItem[];
  skipped: GmailScanSkipped[];
  ruleSkipped: GmailRuleSkipped[];
  /** Emails left for the next scan (per-scan cap) */
  notScanned: number;
  since: string;
  account?: string;
}

/** One outcome to record (POST /api/supplier-invoices/gmail-scan/log) */
export interface GmailOutcomeEntry {
  messageId: string;
  itemKey: string;
  outcome: GmailScanOutcome;
  invoiceId?: string;
  subject?: string;
  from?: string;
  note?: string;
}
