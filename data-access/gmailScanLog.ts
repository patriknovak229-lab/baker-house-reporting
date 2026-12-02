/**
 * Postgres repository for the Gmail invoice scan outcome log
 * (lib/db/schema/gmailScanLog.ts). Postgres-only — a new domain, no Redis path.
 */
import { inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { gmailScanLog } from '@/lib/db/schema';
import type { GmailScanLogRow } from '@/lib/db/schema/gmailScanLog';
import type { GmailOutcomeEntry } from '@/types/gmailScan';

/** Postgres caps bound parameters; read the log in slices of message ids */
const READ_CHUNK = 1000;

/** Log rows for these Gmail messages */
export async function readGmailScanLog(messageIds: string[]): Promise<GmailScanLogRow[]> {
  const rows: GmailScanLogRow[] = [];
  for (let i = 0; i < messageIds.length; i += READ_CHUNK) {
    const chunk = messageIds.slice(i, i + READ_CHUNK);
    if (chunk.length === 0) continue;
    rows.push(...await db.select().from(gmailScanLog).where(inArray(gmailScanLog.messageId, chunk)));
  }
  return rows;
}

/** Record outcomes; a later outcome for the same item replaces the earlier one */
export async function recordGmailScanOutcomes(entries: GmailOutcomeEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await db
    .insert(gmailScanLog)
    .values(entries.map((e) => ({
      messageId: e.messageId,
      itemKey: e.itemKey,
      outcome: e.outcome,
      invoiceId: e.invoiceId ?? null,
      subject: e.subject?.slice(0, 300) ?? null,
      fromAddress: e.from?.slice(0, 300) ?? null,
      note: e.note?.slice(0, 300) ?? null,
    })))
    .onConflictDoUpdate({
      target: [gmailScanLog.messageId, gmailScanLog.itemKey],
      set: {
        outcome: sql`excluded.outcome`,
        invoiceId: sql`excluded.invoice_id`,
        note: sql`excluded.note`,
        subject: sql`coalesce(excluded.subject, ${gmailScanLog.subject})`,
        fromAddress: sql`coalesce(excluded.from_address, ${gmailScanLog.fromAddress})`,
        decidedAt: sql`now()`,
      },
    });
}
