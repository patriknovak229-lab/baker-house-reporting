import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { recordGmailScanOutcomes } from '@/data-access/gmailScanLog';
import { GMAIL_SCAN_OUTCOMES, type GmailOutcomeEntry, type GmailScanOutcome } from '@/types/gmailScan';

const MAX_ENTRIES = 500;

/**
 * POST { entries: GmailOutcomeEntry[] } — record what happened to Gmail scan
 * items (imported, duplicate, booked elsewhere, dismissed). Items with an
 * outcome are never offered by the scan again.
 */
export async function POST(request: Request) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const body = await request.json().catch(() => ({})) as { entries?: unknown };
  if (!Array.isArray(body.entries) || body.entries.length === 0 || body.entries.length > MAX_ENTRIES) {
    return NextResponse.json({ error: `entries must be a list of 1–${MAX_ENTRIES} outcomes` }, { status: 400 });
  }

  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const entries: GmailOutcomeEntry[] = [];
  for (const raw of body.entries as Array<Record<string, unknown>>) {
    const messageId = str(raw?.messageId);
    const itemKey = str(raw?.itemKey);
    const outcome = raw?.outcome as GmailScanOutcome;
    if (!messageId || !itemKey || !GMAIL_SCAN_OUTCOMES.includes(outcome)) {
      return NextResponse.json({ error: 'Each entry needs messageId, itemKey and a valid outcome' }, { status: 400 });
    }
    entries.push({
      messageId, itemKey, outcome,
      invoiceId: str(raw.invoiceId), subject: str(raw.subject), from: str(raw.from), note: str(raw.note),
    });
  }

  await recordGmailScanOutcomes(entries);
  return NextResponse.json({ ok: true, recorded: entries.length });
}
