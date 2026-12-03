import { NextResponse } from 'next/server';
import { getConnectedDrive } from '@/utils/googleConnection';
import { requireAccess } from '@/utils/authGuard';
import type { SupplierInvoice } from '@/types/supplierInvoice';
import { readAllSupplierInvoices, writeAllSupplierInvoices } from '@/utils/supplierInvoicesStore';
import { normalizeInvoiceAmounts } from '@/utils/invoiceChecks';
import { isOtaSupplier, OTA_INVOICE_SKIP_MESSAGE } from '@/utils/otaSupplier';

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const { id } = await params;
  const updates = await request.json() as Partial<SupplierInvoice>;

  const invoices = await readAllSupplierInvoices();

  const idx = invoices.findIndex((inv) => inv.id === id);
  if (idx === -1) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const merged = { ...invoices[idx], ...updates, id };
  // Turning an invoice into an OTA one outside a settlement would double-count the commission
  if (isOtaSupplier(merged.supplierName, merged.supplierICO) && !merged.settlementGroupId
      && !isOtaSupplier(invoices[idx].supplierName, invoices[idx].supplierICO)) {
    return NextResponse.json({ code: 'ota_settlement', error: OTA_INVOICE_SKIP_MESSAGE }, { status: 422 });
  }

  invoices[idx] = normalizeInvoiceAmounts(merged);
  await writeAllSupplierInvoices(invoices);

  return NextResponse.json(invoices[idx]);
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const { id } = await params;

  const invoices = await readAllSupplierInvoices();

  const invoice = invoices.find((inv) => inv.id === id);
  if (!invoice) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  // Delete the PDF from Drive if one exists
  if (invoice.driveFileId) {
    try {
      const drive = await getConnectedDrive();
      await drive.files.delete({ fileId: invoice.driveFileId, supportsAllDrives: true });
    } catch (err) {
      // Non-fatal: log but still delete from Redis
      console.error('Drive file deletion failed:', err);
    }
  }

  await writeAllSupplierInvoices(invoices.filter((inv) => inv.id !== id));
  return NextResponse.json({ ok: true });
}
