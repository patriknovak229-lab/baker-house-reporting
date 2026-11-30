import type { drive_v3 } from 'googleapis';
import type { Redis } from '@upstash/redis';

// Supplier-invoice inbox/archive = "Faktury Přijaté" inside the Truthseeker Drive
// parent folder the accountant set up. (Replaces the old name-searched
// "Baker House - Faktury" folder; fresh cache key so the switch is clean.)
const INVOICE_PARENT_ID = '1kAnzfDCteZwfav1x9CjeGjj-r4krXNdt';
const FOLDER_NAME = 'Faktury Přijaté';
const FOLDER_CACHE_KEY = 'baker:drive-faktury-prijate-id';

/** Sanitise a string for use in a Drive filename segment */
function safe(str: string): string {
  return str.replace(/[^a-zA-Z0-9À-ɏЀ-ӿ._-]/g, '_').slice(0, 50);
}

/** Canonical invoice PDF filename (YYYY-MM-DD_Supplier_InvNo_AmountCZK.pdf). */
export function invoiceFileName(invoiceDate: string, name: string, invoiceNumber: string, amountCZK: number): string {
  return `${invoiceDate}_${safe(name)}_${safe(invoiceNumber)}_${Math.round(amountCZK)}CZK.pdf`;
}

/** Extract a Drive file id from a webViewLink (…/file/d/<id>/… or …?id=<id>). */
export function parseDriveFileId(url?: string): string | null {
  if (!url) return null;
  const m = url.match(/\/d\/([a-zA-Z0-9_-]+)/) ?? url.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

/** Get or create the shared invoices folder, caching the ID in Redis */
/** Lowercase + strip diacritics so "Faktury Přijaté" == "Faktury Prijate". */
function normName(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

export async function getOrCreateInvoiceFolder(drive: drive_v3.Drive, redis: Redis): Promise<string> {
  const cached = await redis.get<string>(FOLDER_CACHE_KEY);
  if (cached) return cached;

  // List the parent's subfolders and match the "Přijaté/Prijate" (received = costs)
  // one diacritic-insensitively — robust to exactly how the folder was named, and
  // never picks the "Vydané" (issued/revenue) sibling.
  const search = await drive.files.list({
    q: `'${INVOICE_PARENT_ID}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id,name)',
    spaces: 'drive',
    pageSize: 100,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const match = (search.data.files ?? []).find((f) => normName(f.name ?? '').includes('prijat'));
  if (match?.id) {
    await redis.set(FOLDER_CACHE_KEY, match.id);
    return match.id;
  }

  // Not found — create the canonical folder under the parent
  const folder = await drive.files.create({
    requestBody: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', parents: [INVOICE_PARENT_ID] },
    fields: 'id',
    supportsAllDrives: true,
  });
  const id = folder.data.id!;
  await redis.set(FOLDER_CACHE_KEY, id);
  return id;
}

// Issued (revenue) invoices — guest and corporate — go to "Baker House - Příjmy",
// found by name in the signed-in user's Drive (or created there), id cached.
const REVENUE_FOLDER_NAME = 'Baker House - Příjmy';
const REVENUE_FOLDER_CACHE_KEY = 'baker:drive-revenue-folder-id';

export async function getOrCreateRevenueFolder(drive: drive_v3.Drive, redis: Redis): Promise<string> {
  const cached = await redis.get<string>(REVENUE_FOLDER_CACHE_KEY);
  if (cached) return cached;

  const search = await drive.files.list({
    q: `name='${REVENUE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id)',
    spaces: 'drive',
  });
  if (search.data.files?.length) {
    const id = search.data.files[0].id!;
    await redis.set(REVENUE_FOLDER_CACHE_KEY, id);
    return id;
  }

  const folder = await drive.files.create({
    requestBody: { name: REVENUE_FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' },
    fields: 'id',
  });
  const id = folder.data.id!;
  await redis.set(REVENUE_FOLDER_CACHE_KEY, id);
  return id;
}

export interface InvoiceDriveMeta {
  supplierName: string;
  invoiceNumber: string;
  amountCZK: number;
  invoiceDate: string;
}

/**
 * Upload an invoice PDF buffer to the shared Drive folder, using the same
 * filename convention as the interactive upload route
 * (YYYY-MM-DD_Supplier_InvNo_AmountCZK.pdf).
 */
export async function uploadInvoicePdfToDrive(
  drive: drive_v3.Drive,
  redis: Redis,
  pdfBuffer: Buffer,
  meta: InvoiceDriveMeta,
): Promise<{ fileId: string; fileName: string; driveUrl: string }> {
  const folderId = await getOrCreateInvoiceFolder(drive, redis);
  const fileName = invoiceFileName(meta.invoiceDate, meta.supplierName, meta.invoiceNumber, meta.amountCZK);

  const { Readable } = await import('stream');
  const readable = Readable.from(pdfBuffer);

  const res = await drive.files.create({
    requestBody: { name: fileName, parents: [folderId], mimeType: 'application/pdf' },
    media: { mimeType: 'application/pdf', body: readable },
    fields: 'id,name,webViewLink',
  });

  return {
    fileId: res.data.id ?? '',
    fileName: res.data.name ?? fileName,
    driveUrl: res.data.webViewLink ?? '',
  };
}

/** Find or create a named subfolder under a parent folder. Returns its id + link. */
export async function getOrCreateSubfolder(
  drive: drive_v3.Drive,
  parentId: string,
  name: string,
): Promise<{ id: string; webViewLink: string }> {
  const escaped = name.replace(/'/g, "\\'");
  const search = await drive.files.list({
    q: `name='${escaped}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`,
    fields: 'files(id,webViewLink)',
    spaces: 'drive',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const found = search.data.files?.[0];
  if (found?.id) {
    return { id: found.id, webViewLink: found.webViewLink ?? `https://drive.google.com/drive/folders/${found.id}` };
  }

  const folder = await drive.files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
    fields: 'id,webViewLink',
    supportsAllDrives: true,
  });
  const id = folder.data.id!;
  return { id, webViewLink: folder.data.webViewLink ?? `https://drive.google.com/drive/folders/${id}` };
}

/** Set of existing (non-trashed) file names directly inside a folder. */
export async function listFolderFileNames(drive: drive_v3.Drive, folderId: string): Promise<Set<string>> {
  const names = new Set<string>();
  let pageToken: string | undefined;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and trashed=false`,
      fields: 'nextPageToken, files(name)',
      spaces: 'drive',
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    for (const f of res.data.files ?? []) if (f.name) names.add(f.name);
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return names;
}

/** Copy an existing Drive file into a folder under a given name. Returns the new file id. */
export async function copyFileToFolder(
  drive: drive_v3.Drive,
  sourceFileId: string,
  name: string,
  parentId: string,
): Promise<string> {
  const res = await drive.files.copy({
    fileId: sourceFileId,
    requestBody: { name, parents: [parentId] },
    fields: 'id',
    supportsAllDrives: true,
  });
  return res.data.id ?? '';
}
