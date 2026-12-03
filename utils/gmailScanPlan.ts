/**
 * Pure planning for the Gmail invoice scan: which emails to look at (start
 * date, sender rules) and which items are still open (outcome log). No I/O —
 * the scan route does the Gmail / Postgres calls.
 */
import { GMAIL_WHOLE_MESSAGE, type GmailScanOutcome } from '@/types/gmailScan';
import { OTA_SENDER_DOMAINS } from '@/utils/otaSupplier';

/** Senders whose emails never go through invoice extraction */
export interface GmailSenderRule {
  id: string;
  label: string;
  domains: string[];
  outcome: Extract<GmailScanOutcome, 'booked_elsewhere' | 'manual_download'>;
  /** Shown in the import modal next to the count */
  note: string;
}

export const GMAIL_SENDER_RULES: GmailSenderRule[] = [
  {
    id: 'ota',
    label: 'Booking.com / Airbnb',
    domains: OTA_SENDER_DOMAINS,
    outcome: 'booked_elsewhere',
    note: 'their commission is booked from the settlement report (Revenue → OTA settlements).',
  },
  {
    id: 'alza',
    label: 'Alza',
    domains: ['alza.cz'],
    outcome: 'manual_download',
    note: 'their download links expire — download the invoices from Moje Alza → Objednávky and upload them.',
  },
];

/** Gmail search fragment matching any of the domains */
export function senderQuery(domains: string[]): string {
  return `{${domains.map((d) => `from:${d}`).join(' ')}}`;
}

/** Gmail search fragment excluding every rule's senders */
export function excludeRuleSendersQuery(rules: GmailSenderRule[] = GMAIL_SENDER_RULES): string {
  return rules.flatMap((r) => r.domains).map((d) => `-from:${d}`).join(' ');
}

export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/**
 * Gmail `after:` for "received on or after this day (Prague)". Epoch seconds
 * are exact, unlike `after:YYYY/MM/DD` which Gmail reads in Pacific time.
 * Midnight UTC−2 h covers Prague in summer; in winter it starts an hour early,
 * which only adds the evening before.
 */
export function gmailAfterQuery(since: string): string {
  const epoch = Math.floor((Date.parse(`${since}T00:00:00Z`) - 2 * 3600_000) / 1000);
  return `after:${epoch}`;
}

/** Item keys with an outcome, per message */
export type LoggedItems = Map<string, Map<string, GmailScanOutcome>>;

export function groupLog(rows: Array<{ messageId: string; itemKey: string; outcome: GmailScanOutcome }>): LoggedItems {
  const map: LoggedItems = new Map();
  for (const r of rows) {
    const items = map.get(r.messageId) ?? new Map<string, GmailScanOutcome>();
    items.set(r.itemKey, r.outcome);
    map.set(r.messageId, items);
  }
  return map;
}

/**
 * Settled without opening the email: the whole email has an outcome, or (from
 * before the log existed) a saved invoice points at it and the log knows
 * nothing about it.
 */
export function isMessageSettled(messageId: string, logged: LoggedItems, legacyImported: Set<string>): boolean {
  const items = logged.get(messageId);
  if (items?.has(GMAIL_WHOLE_MESSAGE)) return true;
  return !items && legacyImported.has(messageId);
}

/** Attachments of an email still without an outcome */
export function openAttachments<T extends { fileName: string }>(messageId: string, attachments: T[], logged: LoggedItems): T[] {
  const items = logged.get(messageId);
  return items ? attachments.filter((a) => !items.has(a.fileName)) : attachments;
}

const OUTCOME_WEIGHT: Record<GmailScanOutcome, number> = {
  imported: 5, duplicate: 4, booked_elsewhere: 3, manual_download: 2, dismissed: 1,
};

/**
 * Whole-email summary once every attachment has an outcome — recorded so the
 * scan stops opening the email. The strongest outcome wins (imported first).
 */
export function summaryOutcome(messageId: string, logged: LoggedItems): GmailScanOutcome | null {
  const items = logged.get(messageId);
  if (!items || items.size === 0) return null;
  return strongestOutcome([...items.values()]);
}

/** The outcome that best describes several items (imported > duplicate > … > dismissed) */
export function strongestOutcome(outcomes: GmailScanOutcome[]): GmailScanOutcome | null {
  return [...outcomes].sort((a, b) => OUTCOME_WEIGHT[b] - OUTCOME_WEIGHT[a])[0] ?? null;
}

/**
 * Split a conversation's PDFs (see threadSiblingPdfs) into those still without
 * an outcome and, when there are none left, the outcome that settles the
 * labelled email that led to them. A PDF is settled by its own item outcome, a
 * whole-message outcome on its message, or (from before the log) a saved
 * invoice pointing at its message.
 */
export function planThreadPdfs<T extends { messageId: string; fileName: string }>(
  pdfs: T[],
  logged: LoggedItems,
  legacyImported: Set<string>,
): { open: T[]; settled: GmailScanOutcome | null } {
  const open: T[] = [];
  const done: GmailScanOutcome[] = [];
  for (const pdf of pdfs) {
    const items = logged.get(pdf.messageId);
    const outcome = items?.get(GMAIL_WHOLE_MESSAGE)
      ?? items?.get(pdf.fileName)
      ?? (!items && legacyImported.has(pdf.messageId) ? 'imported' : undefined);
    if (outcome) done.push(outcome);
    else open.push(pdf);
  }
  return { open, settled: open.length === 0 ? strongestOutcome(done) : null };
}
