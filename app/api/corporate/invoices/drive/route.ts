/**
 * POST /api/corporate/invoices/drive — file issued corporate invoices' PDFs to
 * Drive ("Baker House - Příjmy", next to the guest invoices) that aren't there
 * yet. Called by the Corporate tab on load: the 10:00 cron issues and emails
 * invoices but has no Google sign-in, so its invoices are filed here, on the
 * next visit. At most a few per call — each renders a PDF.
 *
 * Returns { filed: invoice numbers, pending: still not filed, errors }.
 * A user without a Google token gets 401 (nothing to do for them).
 *
 * In CHROMIUM_ROUTES (next.config.ts): renders PDFs.
 * Auth: corporate change.
 */
import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { InvoiceError } from '@/utils/corporateInvoiceService';
import { filePendingInvoicesToDrive } from '@/utils/corporateInvoiceSend';

export const maxDuration = 60;

export async function POST() {
  const guard = await requireAccess('corporate', 'change');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json(await filePendingInvoicesToDrive());
  } catch (err) {
    const status = err instanceof InvoiceError ? err.status : 500;
    console.error('[corporate-invoice] Drive catch-up failed:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Drive filing failed' }, { status });
  }
}
