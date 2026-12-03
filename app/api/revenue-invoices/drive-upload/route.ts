import { NextResponse } from 'next/server';
import { google, type drive_v3 } from 'googleapis';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { connectedDriveOrResponse, driveErrorMessage } from '@/utils/googleConnection';
import { requireAccess } from '@/utils/authGuard';
import { Redis } from '@upstash/redis';
import { readAllRevenueInvoices, writeAllRevenueInvoices } from '@/utils/revenueInvoicesStore';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const FOLDER_CACHE_KEY = 'baker:drive-revenue-folder-id';
const FOLDER_NAME      = 'Baker House - Příjmy';

function safe(str: string): string {
  return str.replace(/[^a-zA-Z0-9\u00C0-\u024F\u0400-\u04FF._-]/g, '_').slice(0, 50);
}

async function getOrCreateFolder(drive: ReturnType<typeof google.drive>): Promise<string> {
  const cached = await redis.get<string>(FOLDER_CACHE_KEY);
  if (cached) return cached;

  const search = await drive.files.list({
    q: `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id,name)',
    spaces: 'drive',
  });

  if (search.data.files && search.data.files.length > 0) {
    const id = search.data.files[0].id!;
    await redis.set(FOLDER_CACHE_KEY, id);
    return id;
  }

  const folder = await drive.files.create({
    requestBody: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id',
  });
  const id = folder.data.id!;
  await redis.set(FOLDER_CACHE_KEY, id);
  return id;
}

export async function POST(request: Request) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  // Drive as the connected Google account (truthseeker), whoever is signed in
  const conn = await connectedDriveOrResponse();
  if ('response' in conn) return conn.response;
  const { drive } = conn;

  const formData  = await request.formData();
  const file        = formData.get('file') as File | null;
  const invoiceId   = formData.get('invoiceId') as string | null;
  const clientName  = (formData.get('clientName')  as string | null) ?? 'Unknown';
  const invoiceNumber = (formData.get('invoiceNumber') as string | null) ?? 'no-inv';
  const amountCZK   = (formData.get('amountCZK')   as string | null) ?? '0';
  const invoiceDate = (formData.get('invoiceDate')  as string | null) ?? new Date().toISOString().slice(0, 10);

  if (!file) return NextResponse.json({ error: 'No file provided' }, { status: 400 });

  const bytes = await file.arrayBuffer();
  let buffer = Buffer.from(bytes);

  // Convert images → PDF (same logic as costs route)
  if (file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name)) {
    try {
      let imageBuffer: Buffer;
      let isPng = false;
      if (file.type === 'image/png') {
        imageBuffer = await sharp(buffer).png().toBuffer();
        isPng = true;
      } else {
        imageBuffer = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
      }
      const pdfDoc = await PDFDocument.create();
      const embeddedImage = isPng ? await pdfDoc.embedPng(imageBuffer) : await pdfDoc.embedJpg(imageBuffer);
      const { width, height } = embeddedImage;
      const page = pdfDoc.addPage([width, height]);
      page.drawImage(embeddedImage, { x: 0, y: 0, width, height });
      buffer = Buffer.from(await pdfDoc.save());
    } catch (err) {
      console.error('Image→PDF conversion failed:', err);
      return NextResponse.json({ error: 'Could not convert image to PDF.' }, { status: 422 });
    }
  }

  const fileName = `${invoiceDate}_${safe(clientName)}_${safe(invoiceNumber)}_${amountCZK}CZK.pdf`;

  let created: drive_v3.Schema$File;
  try {
    const folderId = await getOrCreateFolder(drive);
    const { Readable } = await import('stream');
    created = (await drive.files.create({
      requestBody: { name: fileName, parents: [folderId], mimeType: 'application/pdf' },
      media: { mimeType: 'application/pdf', body: Readable.from(buffer) },
      fields: 'id,name,webViewLink',
    })).data;
  } catch (err) {
    console.error('[revenue drive-upload] failed:', err);
    return NextResponse.json({ error: driveErrorMessage(err) }, { status: 502 });
  }

  const { id, name, webViewLink } = created;

  // If invoiceId provided, persist drive fields back to the store
  if (invoiceId) {
    const invoices = await readAllRevenueInvoices();
    const idx = invoices.findIndex((i) => i.id === invoiceId);
    if (idx >= 0) {
      invoices[idx] = { ...invoices[idx], driveFileId: id!, driveFileName: name!, driveUrl: webViewLink! };
      await writeAllRevenueInvoices(invoices);
      return NextResponse.json({ fileId: id, fileName: name, driveUrl: webViewLink, invoice: invoices[idx] });
    }
  }

  return NextResponse.json({ fileId: id, fileName: name, driveUrl: webViewLink });
}
