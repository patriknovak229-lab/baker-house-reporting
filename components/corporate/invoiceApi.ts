/**
 * Client calls for corporate invoices — shared by the agreement's Invoices
 * panel and the "check invoice payment" panel on Transactions.
 */
import type { CorporateInvoice } from '@/utils/corporateInvoice';

export type InvoiceAction = 'issue' | 'send' | 'reschedule' | 'cancel' | 'void' | 'markPaid' | 'unmarkPaid' | 'snooze' | 'fileToDrive' | 'replace';

export interface ActionResult {
  invoice?: CorporateInvoice;
  deleted?: boolean;
  outcome?: 'sent' | 'deferred';
  notes?: string[];
  revenueError?: string | null;
  /** issue / send: the PDF could not be filed in Drive (the invoice itself is fine). */
  driveError?: string | null;
  /** fileToDrive: true = uploaded now, false = it was already there. */
  filed?: boolean;
  driveUrl?: string;
  /** replace: the old invoice, now void (null if voiding failed → voidError). */
  replaced?: CorporateInvoice | null;
  voidError?: string | null;
  /** replace: the new invoice was issued but the email failed. */
  sendError?: string | null;
}

async function json<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export async function invoiceAction(id: string, action: InvoiceAction, extra: Record<string, unknown> = {}): Promise<ActionResult> {
  const res = await fetch('/api/corporate/invoices/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, action, ...extra }),
  });
  return json<ActionResult>(res);
}

export async function listInvoices(agreementId: string): Promise<CorporateInvoice[]> {
  const res = await fetch(`/api/corporate/invoices?agreementId=${encodeURIComponent(agreementId)}`);
  return (await json<{ invoices: CorporateInvoice[] }>(res)).invoices;
}

export interface DriveCatchUp {
  filed: string[];
  pending: number;
  errors: string[];
}

let catchUp: Promise<DriveCatchUp | null> | null = null;

async function runDriveCatchUp(): Promise<DriveCatchUp> {
  const total: DriveCatchUp = { filed: [], pending: 0, errors: [] };
  // The server files a few per call (each renders a PDF); keep going while it makes progress.
  for (let round = 0; round < 5; round++) {
    const r = await json<DriveCatchUp>(await fetch('/api/corporate/invoices/drive', { method: 'POST' }));
    total.filed.push(...r.filed);
    total.pending = r.pending;
    total.errors = r.errors;
    if (r.filed.length === 0 || r.pending === 0) break;
  }
  return total;
}

/**
 * File every issued invoice that isn't in Drive yet — the ones the cron issued
 * while nobody was signed in. Runs once per page load however many callers
 * ask (the Corporate tab and each Invoices panel); never throws, null on failure.
 */
export function fileMissingInvoicesToDrive(): Promise<DriveCatchUp | null> {
  catchUp ??= runDriveCatchUp().catch((err) => {
    console.warn('[corporate] Drive catch-up failed:', err instanceof Error ? err.message : err);
    return null;
  });
  return catchUp;
}

/** The invoice as HTML in a new tab — the frozen document, or a watermarked preview while scheduled. */
export function openInvoiceHtml(id: string): void {
  window.open(`/api/corporate/invoices/document?id=${encodeURIComponent(id)}&format=html`, '_blank', 'noopener');
}

export async function downloadInvoicePdf(id: string): Promise<void> {
  const res = await fetch(`/api/corporate/invoices/document?id=${encodeURIComponent(id)}&format=pdf`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const match = (res.headers.get('Content-Disposition') ?? '').match(/filename="([^"]+)"/);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = match?.[1] ?? 'invoice.pdf';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** "25 Nov 2026" */
export function invoiceDate(ymd: string | null | undefined): string {
  if (!ymd) return '—';
  return new Date(`${ymd.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export function czkExact(n: number): string {
  return `${n.toLocaleString('cs-CZ', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} Kč`;
}
