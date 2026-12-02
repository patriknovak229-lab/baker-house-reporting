import { NextResponse } from 'next/server';
import type { gmail_v1 } from 'googleapis';
import { requireAccess } from '@/utils/authGuard';
import { readAllSupplierInvoices } from '@/utils/supplierInvoicesStore';
import { readGmailScanLog, recordGmailScanOutcomes } from '@/data-access/gmailScanLog';
import {
  createInvoiceGmailClient,
  extractBodyText,
  linkedPdfFileName,
  messageHeaders,
  pdfAttachmentParts,
  resolveLinkedPdf,
  type MessagePart,
} from '@/utils/gmailInvoice';
import {
  GMAIL_SENDER_RULES,
  excludeRuleSendersQuery,
  gmailAfterQuery,
  groupLog,
  isIsoDate,
  isMessageSettled,
  openAttachments,
  senderQuery,
  summaryOutcome,
} from '@/utils/gmailScanPlan';
import {
  GMAIL_SCAN_DEFAULT_SINCE,
  GMAIL_WHOLE_MESSAGE,
  type GmailOutcomeEntry,
  type GmailRuleSkipped,
  type GmailScanItem,
  type GmailScanResponse,
  type GmailScanSkipped,
} from '@/types/gmailScan';

// Up to 150 emails opened, each possibly with link fetches
export const maxDuration = 300;

/** Emails opened per scan; the rest wait for the next scan */
const MAX_NEW_MESSAGES = 150;
/** Emails opened in parallel (Gmail allows far more; link fetches are the slow part) */
const CONCURRENCY = 5;

async function listMessageIds(gmail: gmail_v1.Gmail, q: string): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const res = await gmail.users.messages.list({ userId: 'me', q, maxResults: 500, pageToken });
    for (const m of res.data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return ids;
}

/** Map with at most `limit` calls in flight, results in input order */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * POST { since?: 'YYYY-MM-DD' } — list the invoice PDFs waiting in the Gmail
 * label. Only emails received on/after `since` (default GMAIL_SCAN_DEFAULT_SINCE)
 * and only items without an outcome in gmail_scan_log are offered, so each email
 * is handled once. Returns metadata only; the queue downloads each PDF from
 * /gmail-scan/pdf when it gets to it.
 */
export async function POST(request: Request) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const label = process.env.GMAIL_INVOICE_LABEL;
  if (!label) return NextResponse.json({ error: 'GMAIL_INVOICE_LABEL not configured' }, { status: 503 });

  const body = await request.json().catch(() => ({})) as { since?: unknown };
  const since = isIsoDate(body.since) ? body.since : GMAIL_SCAN_DEFAULT_SINCE;

  const client = await createInvoiceGmailClient();
  if ('error' in client) return NextResponse.json({ error: client.error }, { status: client.status });
  const { gmail, account } = client;

  // Only ids are listed here — cheap, even for a long label history
  const base = `label:${label} ${gmailAfterQuery(since)}`;
  const [mainIds, ...ruleIds] = await Promise.all([
    listMessageIds(gmail, `${base} ${excludeRuleSendersQuery()}`),
    ...GMAIL_SENDER_RULES.map((r) => listMessageIds(gmail, `${base} ${senderQuery(r.domains)}`)),
  ]);

  const allIds = [...new Set([...mainIds, ...ruleIds.flat()])];
  const [logRows, invoices] = await Promise.all([readGmailScanLog(allIds), readAllSupplierInvoices()]);
  const logged = groupLog(logRows);
  // Invoices saved before the log existed carry their Gmail message id
  const legacyImported = new Set(invoices.map((inv) => inv.gmailMessageId).filter((id): id is string => !!id));

  // Sender rules (Booking.com / Airbnb, Alza): settled on sight, reported as a count
  const ruleEntries: GmailOutcomeEntry[] = [];
  const ruleSkipped: GmailRuleSkipped[] = [];
  const claimed = new Set<string>();
  GMAIL_SENDER_RULES.forEach((rule, i) => {
    const fresh = ruleIds[i].filter((id) => !claimed.has(id) && !isMessageSettled(id, logged, legacyImported));
    fresh.forEach((id) => claimed.add(id));
    ruleEntries.push(...fresh.map((id) => ({
      messageId: id, itemKey: GMAIL_WHOLE_MESSAGE, outcome: rule.outcome, note: rule.label,
    })));
    if (fresh.length > 0) ruleSkipped.push({ ruleId: rule.id, label: rule.label, note: rule.note, count: fresh.length });
  });

  const open = mainIds.filter((id) => !isMessageSettled(id, logged, legacyImported));
  const batch = open.slice(0, MAX_NEW_MESSAGES);
  const notScanned = open.length - batch.length;

  const summaries: GmailOutcomeEntry[] = [];
  const results = await mapLimited(batch, CONCURRENCY, async (id) => {
    let message: gmail_v1.Schema$Message;
    try {
      message = (await gmail.users.messages.get({ userId: 'me', id, format: 'full' })).data;
    } catch {
      // One unreadable email must not fail the whole scan — it is offered again next time
      return { skipped: { messageId: id, subject: '(email could not be opened)', from: '', date: '', reason: 'unreachable' } satisfies GmailScanSkipped };
    }
    const payload = (message.payload ?? {}) as MessagePart;
    const { subject, from, date } = messageHeaders(payload);

    // Layer 1: PDF attachments — one item per attachment still without an outcome
    const attachments = pdfAttachmentParts(payload);
    if (attachments.length > 0) {
      const pending = openAttachments(id, attachments, logged);
      if (pending.length === 0) {
        // Every attachment was handled: settle the email so the scan stops opening it
        const outcome = summaryOutcome(id, logged);
        if (outcome) summaries.push({ messageId: id, itemKey: GMAIL_WHOLE_MESSAGE, outcome, subject, from });
      }
      return {
        items: pending.map((a): GmailScanItem => ({
          messageId: id, itemKey: a.fileName, subject, from, date,
          fileName: a.fileName, size: a.size, sourceType: 'email',
        })),
      };
    }

    // Layer 2: no attachment — the PDF behind a link in the body (Fakturoid, Stripe, portals)
    const linked = await resolveLinkedPdf(extractBodyText(payload));
    if ('pdf' in linked) {
      return {
        items: [{
          messageId: id, itemKey: GMAIL_WHOLE_MESSAGE, subject, from, date,
          fileName: linkedPdfFileName(linked.fileName, id), size: linked.pdf.length, sourceType: 'portal',
        } satisfies GmailScanItem],
      };
    }
    return { skipped: { messageId: id, subject, from, date, reason: linked.reason } satisfies GmailScanSkipped };
  });

  // Best-effort: if this write fails the same emails are just settled on the next scan
  try {
    await recordGmailScanOutcomes([...ruleEntries, ...summaries]);
  } catch (err) {
    console.error('[gmail-scan] failed to record rule/summary outcomes:', err);
  }

  const response: GmailScanResponse = {
    items: results.flatMap((r) => r.items ?? []),
    skipped: results.flatMap((r) => (r.skipped ? [r.skipped] : [])),
    ruleSkipped,
    notScanned,
    since,
    account,
  };
  return NextResponse.json(response);
}
