import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { createInvoiceGmailClient, fetchInvoicePdfForMessage } from '@/utils/gmailInvoice';

export const maxDuration = 60;

/** Vercel caps a function response at 4.5 MB; the extract route takes the same cap on the way in */
const MAX_RESPONSE_BYTES = 4.4 * 1024 * 1024;

/**
 * POST { messageId, itemKey } — the PDF of one Gmail scan item (an attachment
 * by file name, or '*' for the PDF behind the email's links). The import queue
 * calls this per item, so the scan itself never ships PDF bytes.
 */
export async function POST(request: Request) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const body = await request.json().catch(() => ({})) as { messageId?: unknown; itemKey?: unknown };
  const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : '';
  const itemKey = typeof body.itemKey === 'string' ? body.itemKey : '';
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(messageId) || !itemKey || itemKey.length > 300) {
    return NextResponse.json({ error: 'messageId and itemKey are required' }, { status: 400 });
  }

  const client = await createInvoiceGmailClient();
  if ('error' in client) return NextResponse.json({ error: client.error }, { status: client.status });

  let pdf: Awaited<ReturnType<typeof fetchInvoicePdfForMessage>>;
  try {
    pdf = await fetchInvoicePdfForMessage(client.gmail, messageId, itemKey);
  } catch (err) {
    console.error('[gmail-scan/pdf] fetch failed:', err);
    return NextResponse.json({ error: 'Could not read the email from Gmail' }, { status: 502 });
  }
  if (!pdf) return NextResponse.json({ error: 'The PDF is no longer available in this email' }, { status: 404 });
  if (pdf.buffer.length > MAX_RESPONSE_BYTES) {
    return NextResponse.json(
      { error: `PDF too large (${(pdf.buffer.length / 1024 / 1024).toFixed(1)} MB) — download it from Gmail and upload it` },
      { status: 413 },
    );
  }

  return new Response(new Uint8Array(pdf.buffer), {
    headers: {
      'Content-Type': 'application/pdf',
      'X-File-Name': encodeURIComponent(pdf.fileName),
      'Cache-Control': 'no-store',
    },
  });
}
