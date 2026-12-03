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
  threadSiblingPdfs,
  type MessagePart,
  type ThreadPdf,
} from '@/utils/gmailInvoice';
import {
  GMAIL_SENDER_RULES,
  excludeRuleSendersQuery,
  gmailAfterQuery,
  groupLog,
  isIsoDate,
  isMessageSettled,
  openAttachments,
  planThreadPdfs,
  senderQuery,
  summaryOutcome,
  type LoggedItems,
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

/** The invoice label's id (message labelIds carry ids, the env var holds the name); null if not found */
async function findLabelId(gmail: gmail_v1.Gmail, name: string): Promise<string | null> {
  try {
    const labels = (await gmail.users.labels.list({ userId: 'me' })).data.labels ?? [];
    return labels.find((l) => l.name?.toLowerCase() === name.toLowerCase())?.id ?? null;
  } catch {
    return null;
  }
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
 *
 * Per email: (1) its PDF attachments; (2) if none, PDFs in the other,
 * unlabelled messages of its conversation; (3) else a PDF behind a body link;
 * else it is listed as skipped — or settled, when its conversation's PDFs
 * have all been handled.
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
  const labelIdPromise = findLabelId(gmail, label);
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

  // Conversations of labelled emails without a PDF — fetched once per thread.
  // Messages the scan reads by themselves (listed, or carrying the label even
  // before `since`) are never offered a second time from a conversation.
  const labelId = await labelIdPromise;
  const listedIds = new Set(allIds);
  const scannedOnItsOwn = (messageId: string, labelIds: string[]) =>
    listedIds.has(messageId) || (labelId != null && labelIds.includes(labelId));
  const conversations = new Map<string, Promise<{ pdfs: ThreadPdf[]; logged: LoggedItems }>>();
  const conversationPdfs = (threadId: string) => {
    let entry = conversations.get(threadId);
    if (!entry) {
      entry = (async () => {
        try {
          const thread = (await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'full' })).data;
          const messages = (thread.messages ?? []) as Array<{ id?: string | null; labelIds?: string[] | null; payload?: MessagePart | null }>;
          const pdfs = threadSiblingPdfs(messages, scannedOnItsOwn);
          const logged = pdfs.length > 0 ? groupLog(await readGmailScanLog([...new Set(pdfs.map((p) => p.messageId))])) : new Map();
          return { pdfs, logged };
        } catch {
          // An unreadable conversation only means no extra PDFs this time
          return { pdfs: [], logged: new Map() };
        }
      })();
      conversations.set(threadId, entry);
    }
    return entry;
  };

  const summaries: GmailOutcomeEntry[] = [];
  const results = await mapLimited(batch, CONCURRENCY, async (id): Promise<{ items?: GmailScanItem[]; skipped?: GmailScanSkipped }> => {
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

    // Layer 2: no attachment here — the invoice may sit in another message of the
    // conversation (Gmail labels each message: the supplier's reply to our
    // labelled request is often unlabelled). Offered under that message's own id.
    const conversation = message.threadId
      ? await conversationPdfs(message.threadId).then(({ pdfs, logged: threadLogged }) => planThreadPdfs(pdfs, threadLogged, legacyImported))
      : { open: [] as ThreadPdf[], settled: null };
    if (conversation.open.length > 0) {
      return {
        items: conversation.open.map((p): GmailScanItem => ({
          messageId: p.messageId, itemKey: p.fileName, subject: p.subject, from: p.from, date: p.date,
          fileName: p.fileName, size: p.size, sourceType: 'email', viaThread: { messageId: id, subject },
        })),
      };
    }

    // Layer 3: the PDF behind a link in the body (Fakturoid, Stripe, portals)
    const linked = await resolveLinkedPdf(extractBodyText(payload));
    if ('pdf' in linked) {
      return {
        items: [{
          messageId: id, itemKey: GMAIL_WHOLE_MESSAGE, subject, from, date,
          fileName: linkedPdfFileName(linked.fileName, id), size: linked.pdf.length, sourceType: 'portal',
        } satisfies GmailScanItem],
      };
    }

    // Nothing of its own, and every PDF of its conversation already has an
    // outcome: settle it so it stops showing up as "no PDF"
    if (conversation.settled) {
      summaries.push({
        messageId: id, itemKey: GMAIL_WHOLE_MESSAGE, outcome: conversation.settled, subject, from,
        note: 'invoice in the conversation already handled',
      });
      return {};
    }
    return { skipped: { messageId: id, subject, from, date, reason: linked.reason } satisfies GmailScanSkipped };
  });

  // Two labelled emails of one conversation lead to the same PDFs — offer them once
  const offered = new Set<string>();
  const items = results.flatMap((r) => r.items ?? []).filter((it) => {
    const key = `${it.messageId}|${it.itemKey}`;
    if (offered.has(key)) return false;
    offered.add(key);
    return true;
  });

  // Best-effort: if this write fails the same emails are just settled on the next scan
  try {
    await recordGmailScanOutcomes([...ruleEntries, ...summaries]);
  } catch (err) {
    console.error('[gmail-scan] failed to record rule/summary outcomes:', err);
  }

  const response: GmailScanResponse = {
    items,
    skipped: results.flatMap((r) => (r.skipped ? [r.skipped] : [])),
    ruleSkipped,
    notScanned,
    since,
    account,
  };
  return NextResponse.json(response);
}
