/**
 * Reply templates for the multi-turn invoice request flow. Separate file
 * from `messageAutoReplyTemplates.ts` because the invoice flow has its
 * own shape (variable missing-field list, dynamic checkout date) and
 * its own translation needs.
 *
 * All templates authored in English with {PLACEHOLDERS}, translated to
 * the guest's detected language via utils/googleTranslate.ts, then
 * placeholders substituted AFTER translation so literal values
 * (company name, email address, ICO digits, dates) stay untouched.
 * Sign-off "— Zuzana" appended after substitution.
 */

import { translateText } from '@/utils/googleTranslate';
import { formalGreeting } from '@/utils/greeting';
import { invoiceFieldsToAskFor, type InvoiceMandatoryField } from '@/utils/invoiceUtils';
import type { InvoiceConfirmationKind } from '@/utils/invoiceAutoSendRules';

const SIGN_OFF = '\n\n— Zuzana';

/** Alias of the shared rule's field names — one vocabulary end to end. */
export type InvoiceMandatory = InvoiceMandatoryField;

/**
 * Ask the guest for missing mandatory fields. The list is built dynamically
 * from `missing` so we never ask for something we already have. Email
 * always carries the generic "we are not getting the email" note per
 * operator instruction — no channel-specific wording.
 */
export async function renderMissingFieldsReply(
  firstName: string,
  missing: InvoiceMandatory[],
  language: string,
): Promise<string> {
  // Not every missing field is worth asking for — a company name usually
  // arrives with the IČO, via the register.
  const bullets = invoiceFieldsToAskFor(missing)
    .map((f) => `• ${labelForField(f)}`)
    .join('\n');

  // Build EN template — the guest's name goes in inline before
  // translation so it flows naturally in the translated sentence.
  const safeName = firstName || 'there';
  // Greeting prepended OUTSIDE translation — Google Translate `format:'text'`
  // mangles in-string placeholders even with unusual delimiters.
  const template =
    `${safeName}! Thank you for the invoice request. To prepare it we still need:\n\n` +
    `{BULLETS}\n\n` +
    `Please reply with these in one message and we'll take care of the rest.`;

  let body = template.replace('{BULLETS}', bullets);
  body = await translateIfNeeded(body, language);
  return `${formalGreeting(language)} ${body}${SIGN_OFF}`;
}

/**
 * English source (pre-translation) of the confirmation. Pure, unit-tested.
 * 'after-checkout' is for late requests: no date, because the stay is over and
 * the invoice goes out on the next cron run (or from the operator when held).
 */
export function invoiceConfirmationTemplate(
  firstName: string,
  kind: InvoiceConfirmationKind,
): string {
  const safeName = firstName || 'there';
  return kind === 'after-checkout'
    ? `${safeName}! Thank you, we have everything we need. We will send the invoice to {EMAIL} shortly.`
    : `${safeName}! Thank you, we have everything we need. The invoice will be sent to {EMAIL} after your checkout on {DATE}.`;
}

/**
 * Confirm to the guest that we have what we need: before checkout the invoice
 * "will be sent after your checkout on X", after checkout "shortly" (see
 * invoiceConfirmationKind). The email + date are substituted AFTER
 * translation so they're never mangled.
 */
export async function renderInvoiceConfirmation(
  firstName: string,
  email: string,
  checkoutDate: string,
  language: string,
  kind: InvoiceConfirmationKind = 'before-checkout',
): Promise<string> {
  // Greeting prepended OUTSIDE translation (see renderMissingFieldsReply
  // for the why). Name stays in the body so vocative inflection works.
  const template = invoiceConfirmationTemplate(firstName, kind);

  let body = await translateIfNeeded(template, language);
  body = body
    .replace(/\{EMAIL\}/g, email)
    .replace(/\{DATE\}/g, formatDate(checkoutDate, language));
  return `${formalGreeting(language)} ${body}${SIGN_OFF}`;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function labelForField(field: InvoiceMandatory): string {
  // EN labels — translated together with the rest of the message via
  // translateIfNeeded. Phrased deliberately so machine translation
  // produces natural Czech/Slovak/German output.
  switch (field) {
    case 'companyName':
      return 'Company name';
    case 'companyId':
      // IČO for Czech/Slovak companies; foreign companies have no IČO, so the
      // VAT number is offered in the same breath rather than in a later ask.
      return 'Company ID (IČO), or your VAT number if the company is not Czech';
    case 'email':
      // Per operator instruction: generic phrasing, no channel name
      return 'Your email address (we are not getting it from the booking)';
  }
}

async function translateIfNeeded(text: string, language: string): Promise<string> {
  const lang = (language || '').toLowerCase();
  if (!lang || lang === 'en') return text;
  try {
    const result = await translateText(text, lang);
    return result?.translatedText ?? text;
  } catch (err) {
    console.warn(
      '[invoiceReplyTemplates] translation failed, falling back to EN:',
      err instanceof Error ? err.message : err,
    );
    return text;
  }
}

function formatDate(yyyymmdd: string, language: string): string {
  if (!yyyymmdd) return '';
  const d = new Date(yyyymmdd + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return yyyymmdd;
  const locale = language.toLowerCase() === 'cs' ? 'cs-CZ' : 'en-GB';
  return d.toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' });
}
