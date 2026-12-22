/**
 * SERVER ONLY. The corporate invoice as a document and an email: HTML/PDF
 * rendering, sending to the company's invoice address, filing the PDF in
 * Drive, and the cron step (09:00 UTC = 10:00 Prague) that issues + emails
 * the scheduled ones.
 *
 * Split from utils/corporateInvoiceService.ts because this half reaches
 * headless Chromium (generatePDF): every route importing it must be listed in
 * CHROMIUM_ROUTES (next.config.ts), and utils/pdfTracing.test.ts checks that.
 */
import QRCodeLib from 'qrcode';
import type { drive_v3 } from 'googleapis';
import { getAgreementDetail } from '@/data-access/corporate';
import { getInvoice, listDueScheduledInvoices, listInvoicesByStatus, updateInvoice } from '@/data-access/corporateInvoices';
import { getRedis } from '@/utils/beds24Reservations';
import { getOrCreateRevenueFolder, invoiceFileName } from '@/utils/driveInvoice';
import { GoogleConnectionError, getConnectedDrive } from '@/utils/googleConnection';
import { readAllRevenueInvoices } from '@/utils/revenueInvoicesStore';
import { generatePDF } from '@/utils/pdfGenerate';
import { sendMailWithRetry } from '@/utils/invoiceSend';
import { escapeHtml, invoiceAlertChatId, sendTechnicalAlert, sendTelegram } from '@/utils/telegram';
import { buildCorporateInvoiceHTML, corporateSpdString } from '@/utils/corporateInvoiceHtml';
import { monthLabel, type CorporateInvoice } from '@/utils/corporateInvoice';
import {
  InvoiceError,
  billToFromAgreement,
  describePeriod,
  issueInvoice,
  loadReservationsByNumber,
  previewInvoice,
  revenueIdFor,
  upsertRevenueRecord,
} from '@/utils/corporateInvoiceService';
import { formatStayDate } from '@/utils/corporateShared';
import { offerDate } from '@/utils/corporateOfferHtml';

// ─── Rendering + sending ─────────────────────────────────────────────────────

export async function renderIssuedInvoiceHtml(inv: CorporateInvoice): Promise<string> {
  if (!inv.invoiceNumber || !inv.lines || !inv.billTo || inv.amountCzk === null) throw new InvoiceError('Invoice is not issued yet');
  const qrDataUrl = inv.includePaymentDetails
    ? await QRCodeLib.toDataURL(corporateSpdString(inv.invoiceNumber, inv.amountCzk), { width: 200, margin: 1, errorCorrectionLevel: 'M' })
    : null;
  return buildCorporateInvoiceHTML({
    invoiceNumber: inv.invoiceNumber,
    issueDate: inv.issueDate,
    dueDate: inv.dueDate,
    periodFrom: inv.periodFrom,
    periodTo: inv.periodTo,
    billedMonth: inv.billedMonth,
    agreementId: inv.agreementId,
    billTo: inv.billTo,
    lines: inv.lines,
    totalCzk: inv.amountCzk,
    payment: inv.includePaymentDetails ? { qrDataUrl } : null,
  });
}

/** HTML preview of a scheduled invoice as it would be issued today (watermarked). */
export async function renderDraftInvoiceHtml(inv: CorporateInvoice, today: string): Promise<string> {
  const agreement = await getAgreementDetail(inv.agreementId);
  if (!agreement) throw new InvoiceError('Agreement not found', 404);
  const preview = await previewInvoice(agreement, inv.periodFrom, inv.periodTo);
  return buildCorporateInvoiceHTML({
    invoiceNumber: 'INV-C—',
    issueDate: inv.issueDate < today ? today : inv.issueDate,
    dueDate: inv.dueDate,
    periodFrom: inv.periodFrom,
    periodTo: inv.periodTo,
    billedMonth: inv.billedMonth,
    agreementId: inv.agreementId,
    billTo: billToFromAgreement(agreement),
    lines: preview.lines,
    totalCzk: preview.totalCzk,
    payment: inv.includePaymentDetails ? { qrDataUrl: null } : null,
    draft: true,
  });
}

function fileSlug(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'invoice';
}

export function invoiceFilename(inv: CorporateInvoice): string {
  return `${inv.invoiceNumber ?? 'invoice'}_${fileSlug(inv.billTo?.companyName ?? '')}.pdf`;
}

export async function renderInvoicePdf(inv: CorporateInvoice): Promise<Buffer> {
  return generatePDF(await renderIssuedInvoiceHtml(inv));
}

/** "21. 12. 2026" — for the Czech sentences. */
function czDate(ymd: string): string {
  const [y, m, d] = ymd.slice(0, 10).split('-').map(Number);
  return `${d}. ${m}. ${y}`;
}

function emailText(inv: CorporateInvoice): string {
  const period = describePeriod(inv);
  const amount = `${(inv.amountCzk ?? 0).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kč`;
  const due = offerDate(inv.dueDate);
  const replaces = inv.billTo?.replaces;
  return [
    'Dobrý den,',
    '',
    `v příloze zasíláme fakturu č. ${inv.invoiceNumber} za ubytování (${period}) na částku ${amount}, splatnou ${due}.`,
    replaces
      ? `Tato faktura nahrazuje fakturu č. ${replaces.invoiceNumber} ze dne ${czDate(replaces.issueDate)}, která se tímto ruší. Původní fakturu prosím nehraďte.`
      : '',
    inv.includePaymentDetails ? `Platební údaje a QR kód najdete na faktuře (variabilní symbol ${inv.invoiceNumber?.replace(/\D/g, '')}).` : '',
    '',
    'Děkujeme za spolupráci.',
    '',
    '—',
    '',
    'Hello,',
    '',
    `Please find attached invoice ${inv.invoiceNumber} for accommodation (${period}), amount ${amount}, due ${due}.`,
    replaces
      ? `This invoice replaces invoice ${replaces.invoiceNumber} of ${offerDate(replaces.issueDate)}, which is hereby cancelled. Please do not pay the original invoice.`
      : '',
    inv.includePaymentDetails ? `Payment details and a QR code are on the invoice (variable symbol ${inv.invoiceNumber?.replace(/\D/g, '')}).` : '',
    '',
    'Thank you for your business.',
    '',
    'Patrik & Zuzana',
    'Baker House Apartments',
    'https://www.bakerhouseapartments.cz',
  ]
    .filter((l, i, arr) => !(l === '' && arr[i - 1] === ''))
    .join('\n');
}

/**
 * Email an ISSUED invoice to the company's invoice address (or `to`). Records
 * sent/deferred on the invoice; a genuine failure is saved as `error` and
 * rethrown. A paid invoice can be re-sent (copy) without changing its status.
 */
export async function sendInvoice(
  invoiceId: string,
  opts: { to?: string | null } = {},
): Promise<{ invoice: CorporateInvoice; outcome: 'sent' | 'deferred'; deferral?: string; pdf: Buffer }> {
  const inv = await getInvoice(invoiceId);
  if (!inv) throw new InvoiceError('Invoice not found', 404);
  if (!inv.invoiceNumber || !inv.billTo || inv.status === 'scheduled') throw new InvoiceError('Issue the invoice before sending it');
  if (inv.status === 'void') throw new InvoiceError('This invoice is void');
  const to = (opts.to ?? inv.billTo.billingEmail).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new InvoiceError('No valid invoice email to send to');

  try {
    const pdf = await renderInvoicePdf(inv);
    const result = await sendMailWithRetry({
      to,
      messageId: `<${inv.invoiceNumber}-${Date.now()}@bakerhouseapartments.cz>`,
      subject: inv.billTo?.replaces
        ? `Faktura / Invoice ${inv.invoiceNumber} (nahrazuje / replaces ${inv.billTo.replaces.invoiceNumber}) – Baker House Apartments`
        : `Faktura / Invoice ${inv.invoiceNumber} – Baker House Apartments`,
      text: emailText(inv),
      attachments: [{ filename: invoiceFilename(inv), content: pdf, contentType: 'application/pdf' }],
      label: inv.invoiceNumber,
    });
    const updated = await updateInvoice(inv.id, {
      status: inv.status === 'paid' ? 'paid' : 'sent',
      sentAt: new Date(),
      sentTo: to,
      sendCount: inv.sendCount + 1,
      error: result.outcome === 'deferred' ? `Mail server deferred the acknowledgement (likely delivered): ${result.deferral ?? ''}`.slice(0, 500) : null,
    });
    return { invoice: updated ?? inv, outcome: result.outcome, deferral: result.deferral, pdf };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await updateInvoice(inv.id, { error: `Send failed: ${reason}`.slice(0, 500) }).catch(() => {});
    throw new InvoiceError(`Send failed: ${reason}`, 502);
  }
}

// ─── Filing the PDF in Drive ─────────────────────────────────────────────────

/**
 * Drive as the connected Google account (truthseeker — utils/googleConnection),
 * whoever is signed in. Invoices the cron issues are still filed by the next
 * Corporate tab visit (filePendingInvoicesToDrive).
 */
async function connectedDrive(): Promise<drive_v3.Drive> {
  try {
    return await getConnectedDrive();
  } catch (err) {
    if (err instanceof GoogleConnectionError) throw new InvoiceError(err.message, err.status);
    throw err;
  }
}

export type DriveFiling =
  | { outcome: 'filed'; url: string; fileName: string }
  | { outcome: 'already'; url: string }
  | { outcome: 'busy' };

const DRIVE_LOCK_TTL_S = 120;
const driveLink = (fileId: string, url?: string | null) => url || `https://drive.google.com/file/d/${fileId}/view`;

/**
 * File an issued invoice's PDF to "Baker House - Příjmy" (next to the guest
 * invoices) and record it on the invoice's revenue record — which is what
 * Statements → invoice folder copies for the accountant.
 *
 * Idempotent: an invoice already filed is left alone. A short Redis lock keeps
 * two tabs (or the panel and the Corporate-tab catch-up) from uploading the
 * same invoice twice; the "already filed?" check runs inside it. `pdf` reuses
 * the PDF just rendered for the email; `drive` reuses a client across a batch.
 */
export async function fileInvoiceToDrive(
  invoiceId: string,
  opts: { pdf?: Buffer; drive?: drive_v3.Drive } = {},
): Promise<DriveFiling> {
  const redis = getRedis();
  if (!redis) throw new InvoiceError('Redis is not configured', 500);
  const lockKey = `baker:corporate-invoice-drive-lock:${invoiceId}`;
  if ((await redis.set(lockKey, '1', { nx: true, ex: DRIVE_LOCK_TTL_S })) !== 'OK') return { outcome: 'busy' };
  try {
    const inv = await getInvoice(invoiceId);
    if (!inv) throw new InvoiceError('Invoice not found', 404);
    if (!inv.invoiceNumber || !inv.billTo || inv.status === 'scheduled') throw new InvoiceError('Issue the invoice before filing it');
    if (inv.status === 'void') throw new InvoiceError('This invoice is void');

    const record = (await readAllRevenueInvoices()).find((r) => r.id === revenueIdFor(inv.id));
    if (record?.driveFileId) return { outcome: 'already', url: driveLink(record.driveFileId, record.driveUrl) };

    const drive = opts.drive ?? (await connectedDrive());
    const pdf = opts.pdf ?? (await renderInvoicePdf(inv));
    const folderId = await getOrCreateRevenueFolder(drive, redis);
    const name = invoiceFileName(inv.issueDate, inv.billTo.companyName, inv.invoiceNumber, inv.amountCzk ?? 0);
    const { Readable } = await import('stream');
    const res = await drive.files.create({
      requestBody: { name, parents: [folderId], mimeType: 'application/pdf' },
      media: { mimeType: 'application/pdf', body: Readable.from(pdf) },
      fields: 'id,name,webViewLink',
    });
    const fileId = res.data.id;
    if (!fileId) throw new InvoiceError('Drive did not return a file id', 502);
    const file = { fileId, fileName: res.data.name ?? name, url: driveLink(fileId, res.data.webViewLink) };
    await upsertRevenueRecord(inv, file);
    return { outcome: 'filed', url: file.url, fileName: file.fileName };
  } finally {
    await redis.del(lockKey).catch(() => {});
  }
}

/** After issuing/sending from the browser: file the PDF, report a problem, never throw. */
export async function tryFileInvoiceToDrive(invoiceId: string, pdf?: Buffer): Promise<string | null> {
  try {
    await fileInvoiceToDrive(invoiceId, { pdf });
    return null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[corporate-invoice] Drive filing for ${invoiceId} failed:`, reason);
    return reason;
  }
}

/**
 * Catch-up: file every issued/sent/paid invoice that has no PDF in Drive yet,
 * at most `max` per call (each one renders a PDF in headless Chromium). The
 * Corporate tab calls this on load, so cron-issued invoices are filed the next
 * time someone opens it.
 */
export async function filePendingInvoicesToDrive(max = 3): Promise<{ filed: string[]; pending: number; errors: string[] }> {
  const [invoices, revenue] = await Promise.all([listInvoicesByStatus(['issued', 'sent', 'paid']), readAllRevenueInvoices()]);
  const filedIds = new Set(revenue.filter((r) => r.driveFileId).map((r) => r.id));
  const todo = invoices.filter((i) => i.invoiceNumber && !filedIds.has(revenueIdFor(i.id)));
  if (todo.length === 0) return { filed: [], pending: 0, errors: [] };

  const drive = await connectedDrive();
  const filed: string[] = [];
  const errors: string[] = [];
  for (const inv of todo.slice(0, max)) {
    try {
      const r = await fileInvoiceToDrive(inv.id, { drive });
      if (r.outcome === 'filed') filed.push(inv.invoiceNumber!);
    } catch (err) {
      errors.push(`${inv.invoiceNumber}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { filed, pending: todo.length - filed.length, errors };
}

// ─── Cron step (called from /api/cron/send-due-invoices) ────────────────────

export interface CorporateCronResult {
  due: number;
  sent: number;
  deferred: number;
  held: number;
  failed: number;
  details: string[];
}

/**
 * Issue + email every scheduled invoice whose issue date has come. Never
 * throws: the guest-invoice cron it piggybacks on must not be affected. One
 * Telegram summary when anything happened.
 */
export async function sendDueCorporateInvoices(today: string): Promise<CorporateCronResult> {
  const result: CorporateCronResult = { due: 0, sent: 0, deferred: 0, held: 0, failed: 0, details: [] };
  let due: CorporateInvoice[];
  try {
    due = await listDueScheduledInvoices(today);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    result.failed += 1;
    result.details.push(`could not list scheduled invoices: ${reason}`);
    await sendTechnicalAlert(`⚠️ Corporate invoices: could not read the schedule — ${escapeHtml(reason)}`).catch(() => {});
    return result;
  }
  result.due = due.length;
  if (due.length === 0) return result;

  const reservations = await loadReservationsByNumber();
  const lines: string[] = [];
  for (const inv of due) {
    const what = `${inv.billedMonth ? monthLabel(inv.billedMonth) : `${inv.periodFrom} → ${inv.periodTo}`} · ${inv.agreementId}`;
    try {
      const issued = await issueInvoice(inv.id, { today, reservations, requireVerified: true, requireBooked: true });
      const sent = await sendInvoice(issued.invoice.id);
      if (sent.outcome === 'deferred') result.deferred += 1;
      result.sent += 1;
      const company = issued.invoice.billTo?.companyName ?? '';
      lines.push(
        `✅ <b>${escapeHtml(issued.invoice.invoiceNumber ?? '')}</b> ${escapeHtml(company)} — ${escapeHtml(what)} · ${(issued.invoice.amountCzk ?? 0).toLocaleString('cs-CZ')} Kč, due ${formatStayDate(issued.invoice.dueDate)} → ${escapeHtml(sent.invoice.sentTo ?? '')}` +
          (issued.preview.notes.length > 0 ? `\n   ${issued.preview.notes.map(escapeHtml).join('\n   ')}` : '') +
          (issued.revenueError ? `\n   ⚠️ revenue record failed: ${escapeHtml(issued.revenueError)}` : ''),
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const current = await getInvoice(inv.id).catch(() => null);
      // Numbered but not emailed → it's 'issued' now; the operator sends it from the panel.
      if (current?.invoiceNumber) {
        result.failed += 1;
        lines.push(`⚠️ <b>${escapeHtml(current.invoiceNumber)}</b> issued but NOT sent — ${escapeHtml(what)}: ${escapeHtml(reason)}`);
      } else {
        result.held += 1;
        // Remember why, once — the row shows it and the next run retries.
        if (current && current.error !== reason) await updateInvoice(inv.id, { error: reason.slice(0, 500) }).catch(() => {});
        if (!current || current.error !== reason) lines.push(`⏸ Held — ${escapeHtml(what)}: ${escapeHtml(reason)}`);
      }
      result.details.push(`${inv.id}: ${reason}`);
    }
  }

  if (lines.length > 0) {
    const msg = `🧾 <b>Corporate invoices</b> (${today})\n${lines.join('\n')}`;
    const ok = await sendTelegram(msg, { chatId: invoiceAlertChatId() }).catch(() => false);
    if (!ok) await sendTechnicalAlert(msg).catch(() => {});
  }
  return result;
}
