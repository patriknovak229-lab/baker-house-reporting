/**
 * VAT section settings — one app_settings row (no migration needed).
 *
 * Holds what the records can't tell us: the VAT registration date, the
 * signer / contact for the XML headers, the OTAs' own tax-document numbers
 * per settlement, and the operator's decisions on flagged items.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { appSettings } from '@/lib/db/schema';
import type { OtaTaxDocument, VatAcknowledgement, VatConfig, VatDecision, VatFiling, VatFilingStatus, VatSettings } from '@/types/vat';
import { DEFAULT_VAT_CONFIG } from '@/utils/vat/config';
import { isValidIsoDate } from '@/utils/vat/czechCalendar';

const SETTING = 'vat-settings';
const DECISIONS: readonly VatDecision[] = ['merge', 'separate', 'include', 'exclude'];
const FILING_STATUSES: readonly VatFilingStatus[] = ['open', 'filed', 'not_required'];
const DATE_KEYS = ['payerFrom', 'identifiedFrom'] as const;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function defaultVatSettings(): VatSettings {
  return { config: { ...DEFAULT_VAT_CONFIG }, filings: {}, otaDocuments: {}, decisions: {}, acknowledged: {} };
}

/** Coerce anything stored / posted into a well-formed VatSettings. Throws on invalid values. */
export function sanitizeVatSettings(raw: unknown): VatSettings {
  const src = (raw ?? {}) as Partial<VatSettings>;
  const base = defaultVatSettings();
  const cfgIn = (src.config ?? {}) as Partial<VatConfig>;
  const config: VatConfig = { ...base.config };
  const writable = config as unknown as Record<string, string | null>;
  for (const key of Object.keys(base.config) as Array<keyof VatConfig>) {
    if ((DATE_KEYS as readonly string[]).includes(key)) continue;
    const v = cfgIn[key];
    if (typeof v === 'string') writable[key] = v.trim().slice(0, key === 'registrationNote' ? 500 : 255);
  }
  for (const key of DATE_KEYS) {
    const v = cfgIn[key];
    if (v === null || v === undefined || v === '') config[key] = null;
    else if (typeof v === 'string' && isValidIsoDate(v)) config[key] = v;
    else throw new Error(`${key} must be a date (YYYY-MM-DD) or empty`);
  }
  if (config.identifiedFrom && config.payerFrom && config.identifiedFrom >= config.payerFrom) {
    throw new Error('Identified person from must be before VAT payer from');
  }

  const filings: Record<string, VatFiling> = {};
  for (const [month, raw] of Object.entries(src.filings ?? {})) {
    if (!MONTH_RE.test(month) || !raw) continue;
    filings[month] = sanitizeFiling(month, raw);
  }

  const otaDocuments: Record<string, OtaTaxDocument[]> = {};
  for (const [groupId, docs] of Object.entries(src.otaDocuments ?? {})) {
    if (!Array.isArray(docs)) continue;
    const clean: OtaTaxDocument[] = [];
    for (const d of docs) {
      const doc = d as Partial<OtaTaxDocument>;
      const number = String(doc.number ?? '').trim();
      if (!number) continue;
      if (number.length > 60) throw new Error(`Document number “${number}” is longer than 60 characters`);
      if (!isValidIsoDate(doc.date ?? '')) throw new Error(`Document ${number}: date must be YYYY-MM-DD`);
      if (typeof doc.amountHal !== 'number' || !Number.isInteger(doc.amountHal)) {
        throw new Error(`Document ${number}: amount must be an integer number of haléře`);
      }
      clean.push({ number, date: doc.date!, amountHal: doc.amountHal });
    }
    if (clean.length > 0) otaDocuments[groupId] = clean;
  }

  const decisions: Record<string, VatDecision> = {};
  for (const [key, value] of Object.entries(src.decisions ?? {})) {
    if (DECISIONS.includes(value as VatDecision)) decisions[key] = value as VatDecision;
  }

  const acknowledged: Record<string, VatAcknowledgement> = {};
  for (const [key, value] of Object.entries(src.acknowledged ?? {})) {
    const a = value as Partial<VatAcknowledgement> | null;
    if (key.length <= 300 && a && typeof a.at === 'string' && typeof a.by === 'string') {
      acknowledged[key] = { at: a.at, by: a.by.slice(0, 255) };
    }
  }

  return { config, filings, otaDocuments, decisions, acknowledged, updatedAt: src.updatedAt, updatedBy: src.updatedBy };
}

/** One filing-register entry. Throws on a value that can't be right (bad date, fractional crowns). */
export function sanitizeFiling(month: string, raw: unknown): VatFiling {
  const f = raw as Partial<VatFiling>;
  const status = FILING_STATUSES.includes(f.status as VatFilingStatus) ? (f.status as VatFilingStatus) : 'open';
  const out: VatFiling = { status };
  if (f.payerType === 'I' || f.payerType === 'P') out.payerType = f.payerType;
  for (const key of ['dpSubmission', 'khSubmission'] as const) {
    const v = typeof f[key] === 'string' ? f[key]!.trim() : '';
    if (v.length > 40) throw new Error(`${month}: submission number is longer than 40 characters`);
    if (v) out[key] = v;
  }
  if (f.taxCzk !== undefined && f.taxCzk !== null && (f.taxCzk as unknown) !== '') {
    if (typeof f.taxCzk !== 'number' || !Number.isInteger(f.taxCzk)) throw new Error(`${month}: tax must be whole crowns`);
    out.taxCzk = f.taxCzk;
  }
  for (const key of ['filedOn', 'paidOn'] as const) {
    const v = f[key];
    if (v === undefined || v === null || v === '') continue;
    if (!isValidIsoDate(v)) throw new Error(`${month}: ${key} must be a date (YYYY-MM-DD)`);
    out[key] = v;
  }
  const note = typeof f.note === 'string' ? f.note.trim().slice(0, 500) : '';
  if (note) out.note = note;
  return out;
}

export async function readVatSettings(): Promise<VatSettings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SETTING)).limit(1);
  if (!row) return defaultVatSettings();
  try {
    return sanitizeVatSettings(row.value);
  } catch (err) {
    console.error('[vat] stored settings invalid, using defaults:', err);
    return defaultVatSettings();
  }
}

export async function writeVatSettings(next: VatSettings, by: string): Promise<VatSettings> {
  const value = { ...sanitizeVatSettings(next), updatedAt: new Date().toISOString(), updatedBy: by };
  await db
    .insert(appSettings)
    .values({ key: SETTING, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  return value;
}
