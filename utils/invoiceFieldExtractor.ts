/**
 * Extract invoice fields from a free-form guest message via Claude Haiku.
 *
 * The existing `utils/invoiceRequestParser.ts` uses regex/keyword heuristics
 * tuned to Booking.com's auto-template in Czech/Slovak — reliable for that
 * specific shape but brittle for everything else. This LLM extractor handles
 * the messy real-world cases:
 *   - "Hi, please send the invoice to ABC s.r.o., our IČO is 12345678,
 *      email fakturace@abc.cz, thanks!"
 *   - "Naše firma se jmenuje XY Trade, sídlíme na Václavské náměstí 25,
 *      IČO máme 87654321"
 *   - Replies to the missing-fields ask: "IČO is 12345678" or just "12345678"
 *
 * Returns whatever fields can be extracted; nulls for the rest. Caller
 * merges with what's already known, preserving non-null prior values.
 */

import Anthropic from '@anthropic-ai/sdk';
import { missingInvoiceFields, type InvoiceMandatoryField } from '@/utils/invoiceUtils';
import { lookupCompanyByIco } from '@/utils/aresLookup';

export interface ExtractedInvoiceFields {
  companyName: string | null;
  companyAddress: string | null;
  /** 8-digit Czech/Slovak company ID. */
  ico: string | null;
  /** Tax / VAT ID of any country, e.g. "CZ12345678", "PL5251985295", "DE366335248". */
  dic: string | null;
  email: string | null;
  /** true when the SAME message also asks about / requests something beyond the
   *  invoice (parking, check-in, access, amenities, a complaint, …). Signals the
   *  caller to NOT auto-reply and surface the message to the operator instead. */
  hasOtherRequests: boolean;
}

const EMPTY: ExtractedInvoiceFields = {
  companyName: null,
  companyAddress: null,
  ico: null,
  dic: null,
  email: null,
  hasOtherRequests: false,
};

const SYSTEM_PROMPT = `You extract invoice-related billing details from a guest message at a hotel in Brno, Czech Republic.

Identify ONLY these fields if present:
- companyName       — the legal entity name (often ends with "s.r.o.", "a.s.", "Ltd", "GmbH", etc.). Strip any "[link removed]" artifacts.
- companyAddress    — physical billing address; null when only a single town name is given without a street.
- ico               — Czech/Slovak company ID, ALWAYS exactly 8 digits. Strip any prefix/suffix. Foreign companies do NOT have one — leave null rather than putting a VAT number here.
- dic               — Tax/VAT ID of ANY country, not just Czech. Czech "CZ…", Slovak "SK…", but equally "PL5251985295", "DE366335248", "ATU12345678", "GB123456789". Keep the country prefix and drop the spaces.
- email             — a real email address ending in @domain.tld. Ignore @stayforlong.com, @guest.booking.com, @guest.airbnb.com (those are channel-conduit aliases, not real).
- hasOtherRequests  — a BOOLEAN. true when, BEYOND the invoice/billing details, the SAME message also asks a question or makes a request about anything else (parking, check-in / check-out, directions, access / accessibility, the apartment, amenities, a complaint, an extra service, …). false when the message is ONLY about the invoice/billing (company details, "please send me an invoice", or a thank-you/acknowledgement for the invoice). When in doubt and the message clearly contains an unrelated question → true.

Output ONLY a single JSON object on one line, no preamble:
{"companyName": "...", "companyAddress": "...", "ico": "...", "dic": "...", "email": "...", "hasOtherRequests": false}

Use null (not empty string) for any field not clearly present in the message. Never guess — if uncertain, return null. Don't infer a company name from a personal name.`;

let cachedClient: Anthropic | null = null;
function getClient(): Anthropic {
  if (cachedClient) return cachedClient;
  cachedClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return cachedClient;
}

/**
 * Extract invoice fields from the message. Returns all-nulls when the API key
 * is missing or the call fails — caller treats that as "nothing extracted"
 * rather than failing the whole flow. The email is backstopped by a plain
 * pattern match either way (see `backfillEmailFromText`).
 */
export async function extractInvoiceFields(
  guestMessage: string,
): Promise<ExtractedInvoiceFields> {
  if (!guestMessage.trim()) return { ...EMPTY };
  return backfillEmailFromText(await extractWithModel(guestMessage), guestMessage);
}

async function extractWithModel(guestMessage: string): Promise<ExtractedInvoiceFields> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn('[invoiceFieldExtractor] ANTHROPIC_API_KEY not set — returning empty');
    return { ...EMPTY };
  }

  try {
    const client = getClient();
    const response = await client.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 200,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: guestMessage.slice(0, 3000) }],
    });

    const block = response.content[0];
    if (!block || block.type !== 'text') return { ...EMPTY };
    return parseJson(block.text);
  } catch (err) {
    console.error('[invoiceFieldExtractor] failed:', err instanceof Error ? err.message : err);
    return { ...EMPTY };
  }
}

const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

/**
 * Fill a missing email from the message text itself. The model is the only
 * reader of the guest's reply, and a reply that was nothing but an address
 * came back without one (Nov 2026) — whether the model judged a context-free
 * address not to be billing data or the call failed (both look identical:
 * all-null fields). An email is the one field a pattern reads reliably, so it
 * never depends on the model. Only fills a gap — an address the model did pick
 * out wins — and the same channel-conduit filter applies, so
 * @guest.booking.com etc. are still skipped.
 */
export function backfillEmailFromText(
  fields: ExtractedInvoiceFields,
  text: string,
): ExtractedInvoiceFields {
  if (fields.email) return fields;
  for (const match of text.match(EMAIL_IN_TEXT) ?? []) {
    const email = cleanEmail(match);
    if (email) return { ...fields, email };
  }
  return fields;
}

/**
 * Fill the company's identity from the Czech business register when we hold an
 * IČO. Run after extraction and merging, before deciding whether a request is
 * complete.
 *
 * ARES WINS over whatever the guest typed for name, address and DIČ. The IČO is
 * the entity's identifier, and the register's version is the one a Czech tax
 * document is supposed to carry — guests type trading names, abbreviations and
 * names mangled by Booking.com's URL stripping. What the guest wrote survives
 * only where the register has nothing (and as the fallback when ARES is
 * unreachable, since a failed lookup returns the fields untouched).
 *
 * No-ops without an IČO, which is every foreign customer: they are identified
 * by a VAT number ARES does not carry, so their details stay as extracted.
 */
export async function enrichFieldsFromAres(
  fields: ExtractedInvoiceFields,
): Promise<ExtractedInvoiceFields> {
  if (!fields.ico) return fields;

  const company = await lookupCompanyByIco(fields.ico);
  if (!company) return fields;

  if (company.dissolvedOn) {
    console.warn(
      `[invoiceFieldExtractor] IČO ${fields.ico} (${company.companyName}) was dissolved on ${company.dissolvedOn} — invoicing it anyway, operator should check`,
    );
  }
  if (fields.companyName && fields.companyName !== company.companyName) {
    console.log(
      `[invoiceFieldExtractor] IČO ${fields.ico}: using registered name "${company.companyName}" over "${fields.companyName}" as given`,
    );
  }

  return {
    ...fields,
    companyName: company.companyName,
    companyAddress: company.companyAddress ?? fields.companyAddress,
    dic: company.dic ?? fields.dic,
  };
}

/**
 * Merge newly extracted fields into an existing record, preserving any
 * non-null prior values. Used when a follow-up message adds details on
 * top of what was extracted from the original invoice request.
 */
export function mergeInvoiceFields(
  prior: ExtractedInvoiceFields,
  next: ExtractedInvoiceFields,
): ExtractedInvoiceFields {
  return {
    companyName: prior.companyName ?? next.companyName,
    companyAddress: prior.companyAddress ?? next.companyAddress,
    ico: prior.ico ?? next.ico,
    dic: prior.dic ?? next.dic,
    email: prior.email ?? next.email,
    // Per-message property (not a stored field): keep the current message's.
    hasOtherRequests: next.hasOtherRequests,
  };
}

/**
 * Mandatory fields per operator policy. Thin re-export of the shared rule in
 * `utils/invoiceUtils` — the drawer and the send cron apply the same one, so
 * the definition of "complete" can't drift between the pipeline and the UI.
 */
export function missingMandatoryFields(
  fields: ExtractedInvoiceFields,
): InvoiceMandatoryField[] {
  return missingInvoiceFields(fields);
}

function parseJson(raw: string): ExtractedInvoiceFields {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return { ...EMPTY };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return { ...EMPTY };
  }
  if (!parsed || typeof parsed !== 'object') return { ...EMPTY };
  const obj = parsed as Record<string, unknown>;
  return {
    companyName: cleanString(obj.companyName),
    companyAddress: cleanString(obj.companyAddress),
    ico: cleanIco(obj.ico),
    dic: cleanVat(obj.dic),
    email: cleanEmail(obj.email),
    hasOtherRequests: obj.hasOtherRequests === true,
  };
}

function cleanString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\[link removed\]/gi, '').replace(/\s{2,}/g, ' ').trim();
  return s.length > 0 ? s : null;
}

function cleanIco(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  // ICO is exactly 8 digits — strip everything else, then verify length
  const digits = String(v).replace(/\D/g, '');
  return digits.length === 8 ? digits : null;
}

/**
 * Normalise a VAT / tax ID from any country: uppercase, drop the spaces and
 * dots guests type ("DE 366 335 248" → "DE366335248"). Kept permissive on the
 * country prefix — we bill companies from all over the EU and can't enumerate
 * every national format. Requires at least one letter-or-digit run of 6+ chars
 * so a stray word doesn't land in the field.
 */
function cleanVat(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).toUpperCase().replace(/[\s.\-/]/g, '').trim();
  if (!/^[A-Z]{0,3}[0-9A-Z]{6,15}$/.test(s)) return null;
  return s;
}

function cleanEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return null;
  // Reject channel-conduit aliases — LLM is told but we double-check
  if (/@(?:guest\.booking\.com|guest\.airbnb\.com|stayforlong\.com)$/i.test(s)) {
    return null;
  }
  return s;
}

/**
 * Exported guard so other modules (e.g. autoCompleteInvoiceRequest) can
 * apply the same OTA-conduit rejection when falling back to alternative
 * email sources like reservation.additionalEmail.
 */
export function sanitizeInvoiceEmail(v: unknown): string | null {
  return cleanEmail(v);
}
