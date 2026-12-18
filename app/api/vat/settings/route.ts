import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { readVatSettings, sanitizeVatSettings, writeVatSettings } from '@/data-access/vatSettings';
import type { OtaTaxDocument, VatConfig, VatDecision, VatFiling } from '@/types/vat';

// GET /api/vat/settings — registration dates, filing identity + register, OTA document numbers, flag decisions.
export async function GET() {
  const guard = await requireAccess('accounting', 'view');
  if ('error' in guard) return guard.error;
  return NextResponse.json(await readVatSettings());
}

interface SettingsPatch {
  config?: Partial<VatConfig>;
  /** 'YYYY-MM' → the month's filing record; null removes it. */
  filings?: Record<string, VatFiling | null>;
  /** groupId → documents; null or [] removes the entry. */
  otaDocuments?: Record<string, OtaTaxDocument[] | null>;
  /** decision key → decision; null resets to the engine default. */
  decisions?: Record<string, VatDecision | null>;
  /** flag ack key → true confirms the flag is OK, null/false undoes it. */
  acknowledged?: Record<string, boolean | null>;
}

// PATCH-style PUT: merges into the stored settings so two edits can't clobber each other.
// Admin only (accounting mutations are admin-only).
export async function PUT(req: NextRequest) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;
  let patch: SettingsPatch;
  try {
    patch = (await req.json()) as SettingsPatch;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  try {
    const current = await readVatSettings();
    const filings = { ...current.filings };
    for (const [month, filing] of Object.entries(patch.filings ?? {})) {
      if (filing === null) delete filings[month];
      else filings[month] = filing;
    }
    const otaDocuments = { ...current.otaDocuments };
    for (const [groupId, docs] of Object.entries(patch.otaDocuments ?? {})) {
      if (!docs || docs.length === 0) delete otaDocuments[groupId];
      else otaDocuments[groupId] = docs;
    }
    const decisions = { ...current.decisions };
    for (const [key, decision] of Object.entries(patch.decisions ?? {})) {
      if (decision === null) delete decisions[key];
      else decisions[key] = decision;
    }
    const acknowledged = { ...current.acknowledged };
    for (const [key, ok] of Object.entries(patch.acknowledged ?? {})) {
      if (ok) acknowledged[key] = { at: new Date().toISOString(), by: guard.email };
      else delete acknowledged[key];
    }
    const merged = sanitizeVatSettings({
      config: { ...current.config, ...(patch.config ?? {}) },
      filings,
      otaDocuments,
      decisions,
      acknowledged,
    });
    return NextResponse.json(await writeVatSettings(merged, guard.email));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Invalid settings' }, { status: 400 });
  }
}
