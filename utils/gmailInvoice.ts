import type { gmail_v1 } from 'googleapis';
import { GoogleConnectionError, getConnectedGmail } from '@/utils/googleConnection';
import { GMAIL_WHOLE_MESSAGE, type GmailSkipReason } from '@/types/gmailScan';

export type MessagePart = {
  mimeType?: string | null;
  body?: { data?: string | null; attachmentId?: string | null; size?: number | null } | null;
  filename?: string | null;
  parts?: MessagePart[] | null;
  headers?: Array<{ name?: string | null; value?: string | null }> | null;
};

/** Recursively decode email body text (HTML preferred over plain text) */
export function extractBodyText(part: MessagePart): string {
  if (part.body?.data) {
    try {
      const b64 = part.body.data.replace(/-/g, '+').replace(/_/g, '/');
      return Buffer.from(b64, 'base64').toString('utf-8');
    } catch { return ''; }
  }
  const sub = part.parts ?? [];
  const html = sub.find((p) => p.mimeType === 'text/html');
  if (html) return extractBodyText(html);
  const plain = sub.find((p) => p.mimeType === 'text/plain');
  if (plain) return extractBodyText(plain);
  for (const p of sub) {
    const text = extractBodyText(p);
    if (text) return text;
  }
  return '';
}

/** Subject / From / Date of a message */
export function messageHeaders(payload: MessagePart | null | undefined): { subject: string; from: string; date: string } {
  const headers = payload?.headers ?? [];
  const get = (name: string) => headers.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
  return { subject: get('subject') || '(no subject)', from: get('from'), date: get('date') };
}

// ── PDF attachments ─────────────────────────────────────────────────────────

export interface PdfAttachmentPart {
  fileName: string;
  attachmentId: string | null;
  /** Small attachments can come inline (base64url) instead of by attachment id */
  inlineData: string | null;
  size: number;
}

/**
 * Every PDF attachment of a message, at any depth (forwarded emails nest them),
 * one per file name — the file name is the item key in the scan log.
 */
export function pdfAttachmentParts(payload: MessagePart | null | undefined): PdfAttachmentPart[] {
  const out: PdfAttachmentPart[] = [];
  const seen = new Set<string>();
  const walk = (p: MessagePart | null | undefined) => {
    if (!p) return;
    const name = p.filename?.trim();
    const isPdf = !!name && (name.toLowerCase().endsWith('.pdf') || p.mimeType === 'application/pdf');
    if (isPdf && name && !seen.has(name) && (p.body?.attachmentId || p.body?.data)) {
      seen.add(name);
      out.push({
        fileName: name,
        attachmentId: p.body?.attachmentId ?? null,
        inlineData: p.body?.attachmentId ? null : p.body?.data ?? null,
        size: p.body?.size ?? 0,
      });
    }
    for (const child of p.parts ?? []) walk(child);
  };
  walk(payload);
  return out;
}

/** A PDF attachment of another message in a labelled email's conversation */
export interface ThreadPdf extends PdfAttachmentPart {
  messageId: string;
  subject: string;
  from: string;
  date: string;
}

/** Messages that never carry an importable invoice */
const NOT_IN_MAILBOX = ['TRASH', 'SPAM', 'DRAFT'];

/**
 * PDFs in the OTHER messages of a conversation. Gmail labels each message
 * separately (the conversation view shows the union), so a supplier's reply
 * carrying the invoice is often unlabelled while our own request in the same
 * thread is. `scannedOnItsOwn` excludes messages the scan already reads by
 * themselves (labelled / listed) — including the email being looked at.
 */
export function threadSiblingPdfs(
  messages: Array<{ id?: string | null; labelIds?: string[] | null; payload?: MessagePart | null }>,
  scannedOnItsOwn: (messageId: string, labelIds: string[]) => boolean,
): ThreadPdf[] {
  const out: ThreadPdf[] = [];
  for (const m of messages) {
    const labels = m.labelIds ?? [];
    if (!m.id || scannedOnItsOwn(m.id, labels) || labels.some((l) => NOT_IN_MAILBOX.includes(l))) continue;
    const headers = messageHeaders(m.payload);
    for (const part of pdfAttachmentParts(m.payload)) out.push({ ...part, messageId: m.id, ...headers });
  }
  return out;
}

function base64UrlToBuffer(data: string): Buffer {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function downloadAttachment(gmail: gmail_v1.Gmail, messageId: string, part: PdfAttachmentPart): Promise<Buffer | null> {
  if (part.inlineData) return base64UrlToBuffer(part.inlineData);
  if (!part.attachmentId) return null;
  const res = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: part.attachmentId });
  return res.data.data ? base64UrlToBuffer(res.data.data) : null;
}

// ── Invoice links in the email body ─────────────────────────────────────────

export interface BodyLink { url: string; text: string }

/** Decode the HTML entities that show up inside href attributes */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&#x2F;|&#47;/gi, '/')
    .replace(/&#x3D;|&#61;/gi, '=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;

/** Links in an email body: `<a href>` with their text, plus bare URLs (plain-text mails) */
export function extractLinks(body: string): BodyLink[] {
  const links: BodyLink[] = [];
  const seen = new Set<string>();
  const add = (raw: string, text: string) => {
    const url = decodeEntities(raw.trim());
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    links.push({ url, text: decodeEntities(stripTags(text)).slice(0, 200) });
  };
  for (const m of body.matchAll(ANCHOR_RE)) add(m[2], m[3]);
  for (const m of body.matchAll(/https?:\/\/[^\s"'<>)\\\]]+/gi)) add(m[0].replace(/[.,;:!?]+$/, ''), '');
  return links;
}

/** Links never fetched: unsubscribe / preferences / social / app stores */
const NEVER_FOLLOW = /unsubscribe|odhl[aá][sš]|opt-?out|preferen|nastaven[ií]|privacy|gdpr|facebook\.com|instagram\.com|twitter\.com|\/\/x\.com|linkedin\.com|youtube\.com|apps\.apple\.com|play\.google\.com/i;
const NOT_A_DOCUMENT = /\.(png|jpe?g|gif|svg|webp|ico|css|js)(?:[?#]|$)/i;
const INVOICE_WORDS = /faktur|invoice|doklad|receipt|[uú][cč]tenk|st[aá]hn|download|pdf/i;
const RECEIPT_WORDS = /receipt|[uú][cč]tenk/i;

/** Only public web hosts — never localhost, private names or bare IP addresses */
export function isFetchableUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || /\.(localhost|local|internal)$/.test(h)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith('[') || h.includes(':')) return false;
  return h.includes('.');
}

/**
 * Direct PDF link for a known invoicing platform's web-page link:
 * - Fakturoid public invoice `app.fakturoid.cz/<account>/p/<token>/<number>` → same URL + `.pdf`
 *   (verified 2 Dec 2026 on a real invoice: the page is HTML, the `.pdf` variant is the PDF)
 * - Stripe hosted invoice `invoice.stripe.com/i/<acct>/<token>` → `pay.stripe.com/invoice/<acct>/<token>/pdf`
 */
export function platformPdfUrl(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.hostname === 'app.fakturoid.cz' && /^\/[^/]+\/p\/[^/]+\/[^/.]+\/?$/.test(u.pathname)) {
    return `${u.origin}${u.pathname.replace(/\/$/, '')}.pdf`;
  }
  const stripe = u.hostname === 'invoice.stripe.com' ? u.pathname.match(/^\/i\/(acct_[^/]+)\/([^/]+?)\/?$/) : null;
  if (stripe) return `https://pay.stripe.com/invoice/${stripe[1]}/${stripe[2]}/pdf`;
  return null;
}

/** Whether a URL itself points at a PDF: `….pdf`, `…/pdf` (Stripe), `?format=pdf`, `?x=download…` */
export function looksLikePdfUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (/\.pdf$/i.test(u.pathname) || /\/pdf\/?$/i.test(u.pathname)) return true;
  for (const [key, value] of u.searchParams) {
    if (/^(pdf|download)/i.test(value)) return true;
    if (/^(format|type|output)$/i.test(key) && /pdf/i.test(value)) return true;
  }
  return false;
}

/**
 * Links worth fetching for an invoice PDF, best first: known-platform rewrites,
 * then links that are PDFs themselves, then invoice-looking links (their page
 * may link the PDF). Receipts rank below invoices (Stripe mails carry both).
 */
export function invoiceLinkCandidates(links: BodyLink[], max = 5): string[] {
  const scored = new Map<string, number>();
  const put = (url: string, score: number) => {
    if ((scored.get(url) ?? -Infinity) < score) scored.set(url, score);
  };
  for (const { url, text } of links) {
    if (!isFetchableUrl(url) || NEVER_FOLLOW.test(url) || NEVER_FOLLOW.test(text) || NOT_A_DOCUMENT.test(url)) continue;
    const words = `${url} ${text}`;
    const receipt = /receipt/i.test(url) || (RECEIPT_WORDS.test(text) && !/faktur|invoice/i.test(text)) ? -5 : 0;
    const platform = platformPdfUrl(url);
    if (platform) put(platform, 100 + receipt);
    if (looksLikePdfUrl(url)) put(url, 80 + (INVOICE_WORDS.test(words) ? 10 : 0) + receipt);
    else if (INVOICE_WORDS.test(words)) put(url, 40 + receipt);
  }
  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([url]) => url);
}

/** PDF links on an HTML page (e.g. an invoice portal's "Stáhnout PDF" button), best first */
export function pdfLinksInHtml(html: string, pageUrl: string): string[] {
  const scored = new Map<string, number>();
  for (const m of html.matchAll(ANCHOR_RE)) {
    let url: string;
    try { url = new URL(decodeEntities(m[2].trim()), pageUrl).toString(); } catch { continue; }
    const text = decodeEntities(stripTags(m[3]));
    if (!isFetchableUrl(url) || NEVER_FOLLOW.test(url) || NOT_A_DOCUMENT.test(url)) continue;
    const score = looksLikePdfUrl(url) ? 2 : /pdf/i.test(`${url} ${text}`) && INVOICE_WORDS.test(`${url} ${text}`) ? 1 : 0;
    if (score > 0 && (scored.get(url) ?? 0) < score) scored.set(url, score);
  }
  return [...scored.entries()].sort((a, b) => b[1] - a[1]).map(([url]) => url);
}

/** File name from Content-Disposition, else from the URL (null when neither names a PDF) */
export function pdfFileNameFrom(contentDisposition: string | null, url: string): string | null {
  if (contentDisposition) {
    const star = contentDisposition.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
    if (star) { try { return decodeURIComponent(star[1].trim().replace(/"/g, '')); } catch { /* fall through */ } }
    const plain = contentDisposition.match(/filename\s*=\s*"?([^";]+)"?/);
    if (plain) return plain[1].trim();
  }
  try {
    const last = new URL(url).pathname.split('/').pop() ?? '';
    return /\.pdf$/i.test(last) ? decodeURIComponent(last) : null;
  } catch { return null; }
}

/** Most informative first, when an email's links fail for different reasons */
const REASON_PRIORITY: GmailSkipReason[] = ['login', 'expired', 'unreachable', 'not_pdf', 'no_pdf'];

/** Largest PDF we accept from a link (the extract route takes far less anyway) */
const MAX_PDF_BYTES = 15 * 1024 * 1024;

type FetchResult =
  | { pdf: Buffer; fileName: string | null }
  | { reason: GmailSkipReason; html?: string; finalUrl: string };

/**
 * HTTP-GET a URL: the PDF bytes, or why not — a login page (auth-gated portal
 * such as the Alza account), an expired link (404/410), an unreachable host /
 * timeout, or some other non-PDF response. An HTML page is handed back so the
 * caller can look for a PDF link on it.
 */
export async function tryFetchPdf(url: string, timeoutMs = 8_000): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; InvoiceBot/1.0)',
        Accept: 'application/pdf,text/html;q=0.9,*/*;q=0.8',
      },
    });
    const finalUrl = res.url || url;
    if (res.status === 401 || res.status === 403) return { reason: 'login', finalUrl };
    if (res.status === 404 || res.status === 410) return { reason: 'expired', finalUrl };
    if (!res.ok) return { reason: 'unreachable', finalUrl };
    if (Number(res.headers.get('content-length') ?? 0) > MAX_PDF_BYTES) return { reason: 'not_pdf', finalUrl };
    const buf = Buffer.from(await res.arrayBuffer());
    // PDF magic bytes — rejects HTML pages that answer 200
    if (buf.subarray(0, 4).toString('ascii') === '%PDF') {
      return { pdf: buf, fileName: pdfFileNameFrom(res.headers.get('content-disposition'), finalUrl) };
    }
    if ((res.headers.get('content-type') ?? '').includes('text/html')) {
      const html = buf.toString('utf-8');
      const isLogin = /type\s*=\s*["']?password|p[rř]ihl[aá][sš]|sign[\s-]?in|log[\s-]?in/i.test(html);
      return { reason: isLogin ? 'login' : 'not_pdf', html, finalUrl };
    }
    return { reason: 'not_pdf', finalUrl };
  } catch {
    return { reason: 'unreachable', finalUrl: url };
  } finally {
    clearTimeout(timer);
  }
}

/** Link fetches allowed per email (each up to the fetch timeout) */
const MAX_LINK_FETCHES = 6;

/**
 * Find the invoice PDF behind the links of an email body: try the candidates
 * best first; when one opens a web page, follow a PDF link on that page once.
 */
export async function resolveLinkedPdf(
  bodyText: string,
): Promise<{ pdf: Buffer; fileName: string | null } | { reason: GmailSkipReason }> {
  const candidates = invoiceLinkCandidates(extractLinks(bodyText));
  if (candidates.length === 0) return { reason: 'no_pdf' };
  const reasons: GmailSkipReason[] = [];
  const tried = new Set<string>();
  let fetches = 0;
  const attempt = async (url: string) => {
    tried.add(url);
    fetches++;
    return tryFetchPdf(url);
  };
  for (const url of candidates) {
    if (fetches >= MAX_LINK_FETCHES) break;
    if (tried.has(url)) continue;
    const result = await attempt(url);
    if ('pdf' in result) return result;
    if (result.html) {
      for (const inner of pdfLinksInHtml(result.html, result.finalUrl).slice(0, 2)) {
        if (fetches >= MAX_LINK_FETCHES || tried.has(inner)) continue;
        const innerResult = await attempt(inner);
        if ('pdf' in innerResult) return innerResult;
        reasons.push(innerResult.reason);
      }
    }
    reasons.push(result.reason);
  }
  return { reason: REASON_PRIORITY.find((r) => reasons.includes(r)) ?? 'no_pdf' };
}

/** File name for a PDF fetched from a link */
export function linkedPdfFileName(fileName: string | null, messageId: string): string {
  if (fileName && /\.pdf$/i.test(fileName)) return fileName;
  return `invoice-${messageId}.pdf`;
}

// ── Gmail client ────────────────────────────────────────────────────────────

/**
 * Gmail client for the connected Google account (utils/googleConnection).
 * Returns a structured error when it isn't connected or can't be refreshed.
 */
export async function createInvoiceGmailClient(): Promise<
  { gmail: gmail_v1.Gmail; account?: string } | { error: string; status: number }
> {
  try {
    return await getConnectedGmail();
  } catch (err) {
    if (err instanceof GoogleConnectionError) return { error: err.message, status: err.status };
    throw err;
  }
}

/**
 * Fetch an invoice PDF from a Gmail message.
 * - `itemKey` = an attachment file name → that attachment
 * - `itemKey` = GMAIL_WHOLE_MESSAGE → the PDF behind the body links
 * - no `itemKey` → the first PDF attachment, else the body links (Drive back-fill)
 * Returns null when nothing yields a PDF.
 */
export async function fetchInvoicePdfForMessage(
  gmail: gmail_v1.Gmail,
  messageId: string,
  itemKey?: string,
): Promise<{ fileName: string; buffer: Buffer } | null> {
  const msgRes = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' });
  const payload = (msgRes.data.payload ?? {}) as MessagePart;
  const parts = pdfAttachmentParts(payload);

  if (itemKey !== GMAIL_WHOLE_MESSAGE) {
    const part = itemKey ? parts.find((p) => p.fileName === itemKey) : parts[0];
    if (part) {
      const buffer = await downloadAttachment(gmail, messageId, part);
      return buffer ? { fileName: part.fileName, buffer } : null;
    }
    if (itemKey) return null;
  }

  const linked = await resolveLinkedPdf(extractBodyText(payload));
  if ('pdf' in linked) return { fileName: linkedPdfFileName(linked.fileName, messageId), buffer: linked.pdf };
  return null;
}
