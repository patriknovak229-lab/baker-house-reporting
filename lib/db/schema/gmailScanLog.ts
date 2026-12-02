import { pgTable, text, timestamp, primaryKey } from 'drizzle-orm/pg-core';
import type { GmailScanOutcome } from '../../../types/gmailScan';

/**
 * What the Gmail invoice scan did with each email — one row per item (a PDF
 * attachment by file name, or '*' for the whole email). The scan offers only
 * items without a row, so an email is handled once instead of coming back on
 * every scan. Postgres-only (new domain, no Redis path).
 */
export const gmailScanLog = pgTable(
  'gmail_scan_log',
  {
    messageId: text('message_id').notNull(),
    itemKey: text('item_key').notNull(),
    outcome: text('outcome').$type<GmailScanOutcome>().notNull(),
    /** Saved invoice (imported) or the invoice it duplicates */
    invoiceId: text('invoice_id'),
    subject: text('subject'),
    fromAddress: text('from_address'),
    note: text('note'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.itemKey] })],
);

export type GmailScanLogRow = typeof gmailScanLog.$inferSelect;
export type GmailScanLogInsert = typeof gmailScanLog.$inferInsert;
