/**
 * The app's Google connection — the truthseeker.sro@gmail.com account linked
 * once on Accounting → Costs ("Connect Google"). It reads the invoice Gmail
 * label AND does every Drive operation (invoice PDFs, Drive scan, back-fill,
 * revenue / corporate filing, statements export), whoever is signed in.
 *
 * Before 3 Dec 2026 Drive ran on the signed-in user's own Google token. Since
 * accounting became admin-only, that token belonged to the admin's personal
 * account, without write access to truthseeker's folders, so every upload
 * failed. One connection = one Drive, independent of the operator.
 */
import { google } from 'googleapis';
import type { drive_v3, gmail_v1 } from 'googleapis';
import { NextResponse } from 'next/server';
import { readGmailInvoiceToken } from '@/utils/gmailInvoiceTokenStore';

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
/** What "Connect Google" asks for */
export const GOOGLE_CONNECTION_SCOPES = [GMAIL_READONLY_SCOPE, DRIVE_SCOPE];

/** Whether a granted-scope string (space-separated, as Google returns it) includes Drive */
export function hasDriveScope(scope: string | null | undefined): boolean {
  return (scope ?? '').split(/\s+/).includes(DRIVE_SCOPE);
}

export class GoogleConnectionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'GoogleConnectionError';
  }
}

const RECONNECT_HINT = 'Reconnect Google on Accounting → Costs.';

async function connectedAuth(needDrive: boolean) {
  const stored = await readGmailInvoiceToken();
  if (!stored?.refreshToken) {
    throw new GoogleConnectionError('Google (truthseeker) is not connected. Connect it on Accounting → Costs.', 401);
  }
  if (needDrive && !hasDriveScope(stored.scope)) {
    throw new GoogleConnectionError(`The Google connection has no Drive access yet. ${RECONNECT_HINT}`, 403);
  }
  const clientId = process.env.AUTH_GOOGLE_ID;
  const clientSecret = process.env.AUTH_GOOGLE_SECRET;
  if (!clientId || !clientSecret) throw new GoogleConnectionError('Google OAuth credentials not configured', 503);

  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: stored.refreshToken });
  try {
    await oauth2.getAccessToken();
  } catch {
    throw new GoogleConnectionError(`The Google connection has expired. ${RECONNECT_HINT}`, 401);
  }
  return { oauth2, account: stored.email };
}

/** Drive as the connected account; throws GoogleConnectionError */
export async function getConnectedDrive(): Promise<drive_v3.Drive> {
  const { oauth2 } = await connectedAuth(true);
  return google.drive({ version: 'v3', auth: oauth2 });
}

/** Gmail as the connected account; throws GoogleConnectionError */
export async function getConnectedGmail(): Promise<{ gmail: gmail_v1.Gmail; account?: string }> {
  const { oauth2, account } = await connectedAuth(false);
  return { gmail: google.gmail({ version: 'v1', auth: oauth2 }), account };
}

/** Route helper: the Drive client, or the JSON error response to return */
export async function connectedDriveOrResponse(): Promise<{ drive: drive_v3.Drive } | { response: NextResponse }> {
  try {
    return { drive: await getConnectedDrive() };
  } catch (err) {
    if (err instanceof GoogleConnectionError) {
      return { response: NextResponse.json({ error: err.message, code: 'google_connection' }, { status: err.status }) };
    }
    throw err;
  }
}

/** Readable reason for a failed Drive call */
export function driveErrorMessage(err: unknown): string {
  if (err instanceof GoogleConnectionError) return err.message;
  const e = err as { code?: unknown; status?: unknown; message?: unknown; response?: { status?: unknown } } | null;
  const status = Number(e?.code ?? e?.status ?? e?.response?.status);
  const detail = typeof e?.message === 'string' ? e.message : '';
  if (status === 401) return `The Google connection has expired. ${RECONNECT_HINT}`;
  if (status === 404) return 'Google Drive: folder or file not found for the connected account (truthseeker).';
  if (status === 403) return `Google Drive refused the request${detail ? ` (${detail})` : ''}.`;
  return detail ? `Google Drive: ${detail}` : 'Google Drive request failed.';
}
