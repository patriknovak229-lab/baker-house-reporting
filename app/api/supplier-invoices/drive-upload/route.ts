import { NextResponse } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { connectedDriveOrResponse, driveErrorMessage } from '@/utils/googleConnection';
import { requireAccess } from '@/utils/authGuard';
import { Redis } from '@upstash/redis';
import { getOrCreateInvoiceFolder } from '@/utils/driveInvoice';

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

/** Sanitise a string for use in a Drive filename segment */
function safe(str: string): string {
  return str.replace(/[^a-zA-Z0-9\u00C0-\u024F\u0400-\u04FF._-]/g, '_').slice(0, 50);
}

export async function POST(request: Request) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  // Drive as the connected Google account (truthseeker), whoever is signed in
  const conn = await connectedDriveOrResponse();
  if ('response' in conn) return conn.response;
  const { drive } = conn;

  const formData = await request.formData();
  const file = formData.get('file') as File | null;
  const supplierName = (formData.get('supplierName') as string | null) ?? 'Unknown';
  const invoiceNumber = (formData.get('invoiceNumber') as string | null) ?? 'no-inv';
  const amountCZK = (formData.get('amountCZK') as string | null) ?? '0';
  const invoiceDate = (formData.get('invoiceDate') as string | null) ?? new Date().toISOString().slice(0, 10);

  if (!file) return NextResponse.json({ error: 'No file provided' }, { status: 400 });

  const bytes = await file.arrayBuffer();
  let buffer = Buffer.from(bytes);

  // Convert images to PDF so everything in Drive is a consistent PDF
  if (file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name)) {
    try {
      // Step 1: normalise to JPEG/PNG using sharp
      // This handles HEIC, HEIF, oversized images, and any format pdf-lib can't embed directly
      let imageBuffer: Buffer;
      let isPng = false;
      if (file.type === 'image/png') {
        // Keep PNG lossless; sharp pass-through
        imageBuffer = await sharp(buffer).png().toBuffer();
        isPng = true;
      } else {
        // HEIC, JPEG, WebP, TIFF, etc. → JPEG
        imageBuffer = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
      }

      // Step 2: embed in a single-page PDF via pdf-lib
      const pdfDoc = await PDFDocument.create();
      const embeddedImage = isPng
        ? await pdfDoc.embedPng(imageBuffer)
        : await pdfDoc.embedJpg(imageBuffer);
      const { width, height } = embeddedImage;
      const page = pdfDoc.addPage([width, height]);
      page.drawImage(embeddedImage, { x: 0, y: 0, width, height });
      buffer = Buffer.from(await pdfDoc.save());
    } catch (err) {
      console.error('Image→PDF conversion failed:', err);
      return NextResponse.json(
        { error: 'Could not convert image to PDF. Please try a JPEG or PNG file.' },
        { status: 422 },
      );
    }
  }

  // Build filename: YYYY-MM-DD_SupplierName_InvNo_AmountCZK.pdf
  const fileName = `${invoiceDate}_${safe(supplierName)}_${safe(invoiceNumber)}_${amountCZK}CZK.pdf`;

  try {
    // Get or auto-create the "Faktury Přijaté" inbox/archive folder
    const folderId = await getOrCreateInvoiceFolder(drive, redis);

    const { Readable } = await import('stream');
    const res = await drive.files.create({
      requestBody: {
        name: fileName,
        parents: [folderId],
        mimeType: 'application/pdf',
      },
      media: {
        mimeType: 'application/pdf',
        body: Readable.from(buffer),
      },
      fields: 'id,name,webViewLink',
      supportsAllDrives: true,
    });

    const { id, name, webViewLink } = res.data;
    return NextResponse.json({ fileId: id, fileName: name, driveUrl: webViewLink });
  } catch (err) {
    console.error('[drive-upload] failed:', err);
    return NextResponse.json({ error: driveErrorMessage(err) }, { status: 502 });
  }
}
