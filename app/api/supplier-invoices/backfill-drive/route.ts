import { NextResponse } from 'next/server';
import { Redis } from '@upstash/redis';
import { connectedDriveOrResponse } from '@/utils/googleConnection';
import { requireAccess } from '@/utils/authGuard';
import { createInvoiceGmailClient, fetchInvoicePdfForMessage } from '@/utils/gmailInvoice';
import { uploadInvoicePdfToDrive } from '@/utils/driveInvoice';
import { readAllSupplierInvoices, writeAllSupplierInvoices } from '@/utils/supplierInvoicesStore';

function getRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  return new Redis({ url, token });
}

/**
 * POST /api/supplier-invoices/backfill-drive
 * For every saved invoice that has a Gmail message but no Drive copy, re-fetch
 * the PDF from Gmail and upload it to the shared Drive folder. Used to recover
 * invoices whose Drive upload silently failed (e.g. expired Google sign-in).
 */
export async function POST() {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const redis = getRedis();
  if (!redis) return NextResponse.json({ error: 'Redis not configured' }, { status: 503 });

  const invoices = await readAllSupplierInvoices();
  const targets = invoices.filter((inv) => !inv.driveUrl && inv.gmailMessageId);

  if (targets.length === 0) {
    return NextResponse.json({ scanned: 0, updated: 0, failed: [] });
  }

  // Drive as the connected Google account (truthseeker), whoever is signed in
  const conn = await connectedDriveOrResponse();
  if ('response' in conn) return conn.response;
  const { drive } = conn;

  // Gmail client for the connected invoice account
  const gmailResult = await createInvoiceGmailClient();
  if ('error' in gmailResult) {
    return NextResponse.json({ error: gmailResult.error }, { status: gmailResult.status });
  }
  const { gmail } = gmailResult;

  let updated = 0;
  const failed: Array<{ id: string; supplierName: string; reason: string }> = [];

  for (const inv of targets) {
    try {
      const pdf = await fetchInvoicePdfForMessage(gmail, inv.gmailMessageId!);
      if (!pdf) {
        failed.push({
          id: inv.id,
          supplierName: inv.supplierName,
          reason: 'No PDF in the Gmail message (a portal download link may have expired).',
        });
        continue;
      }
      const d = await uploadInvoicePdfToDrive(drive, redis, pdf.buffer, {
        supplierName: inv.supplierName,
        invoiceNumber: inv.invoiceNumber,
        amountCZK: inv.amountCZK,
        invoiceDate: inv.invoiceDate,
      });
      // Mutates the object in `invoices` (same reference) so the set() below persists it
      inv.driveFileId = d.fileId;
      inv.driveFileName = d.fileName;
      inv.driveUrl = d.driveUrl;
      updated++;
    } catch (e) {
      failed.push({
        id: inv.id,
        supplierName: inv.supplierName,
        reason: e instanceof Error ? e.message : 'Upload failed',
      });
    }
  }

  if (updated > 0) {
    await writeAllSupplierInvoices(invoices);
  }

  return NextResponse.json({ scanned: targets.length, updated, failed });
}
