import { beforeEach, describe, expect, it, vi } from 'vitest';

const readToken = vi.fn();
vi.mock('@/utils/gmailInvoiceTokenStore', () => ({ readGmailInvoiceToken: () => readToken() }));

import {
  DRIVE_SCOPE,
  GMAIL_READONLY_SCOPE,
  GoogleConnectionError,
  driveErrorMessage,
  getConnectedDrive,
  hasDriveScope,
} from './googleConnection';

describe('hasDriveScope', () => {
  it('reads the space-separated scope string Google returns', () => {
    expect(hasDriveScope(`${GMAIL_READONLY_SCOPE} ${DRIVE_SCOPE}`)).toBe(true);
    expect(hasDriveScope(GMAIL_READONLY_SCOPE)).toBe(false);
    // drive.file is not enough: the scan reads files the phone / user dropped in
    expect(hasDriveScope('https://www.googleapis.com/auth/drive.file')).toBe(false);
    expect(hasDriveScope(undefined)).toBe(false);
  });
});

describe('getConnectedDrive', () => {
  beforeEach(() => readToken.mockReset());

  it('asks to connect when there is no stored connection', async () => {
    readToken.mockResolvedValue(null);
    await expect(getConnectedDrive()).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/not connected/) });
  });

  it('asks to reconnect when the stored connection predates Drive access (Gmail-only grant)', async () => {
    readToken.mockResolvedValue({ refreshToken: 'r', email: 'x@example.com', connectedAt: '2026-12-02T10:00:00Z' });
    const err = await getConnectedDrive().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleConnectionError);
    expect((err as GoogleConnectionError).status).toBe(403);
    expect((err as Error).message).toMatch(/no Drive access yet/);
  });
});

describe('driveErrorMessage', () => {
  it('turns Google API errors into a readable reason', () => {
    expect(driveErrorMessage({ code: 404, message: 'File not found: abc' })).toMatch(/not found for the connected account/);
    expect(driveErrorMessage({ code: 403, message: 'The user does not have sufficient permissions' }))
      .toBe('Google Drive refused the request (The user does not have sufficient permissions).');
    expect(driveErrorMessage({ response: { status: 401 } })).toMatch(/expired/);
    expect(driveErrorMessage(new GoogleConnectionError('Google (truthseeker) is not connected.', 401)))
      .toBe('Google (truthseeker) is not connected.');
  });
});
