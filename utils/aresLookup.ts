/**
 * Resolve a company's registered identity from its IČO via ARES — the Czech
 * state business register (ares.gov.cz). Public, free, no authentication.
 *
 * Why this exists: the invoice flow kept stranding requests on the one field
 * that is derivable from a field we already had. The worked example (Nov 2026,
 * BH-95886733) arrived with IČO, DIČ, address and email, and the extractor
 * returned a null company name — the guest had written it under the heading
 * "Fakturační adresa", with no s.r.o. suffix, and Booking.com had stripped a
 * URL out of the middle of it. The request then sat in awaiting-info for four
 * weeks with its ask quota already spent, while an IČO we already held would
 * have answered it in one call.
 *
 * It also produces a BETTER invoice than asking would: ARES returns the name
 * as registered, which is what belongs on a Czech tax document, rather than
 * the trading name or abbreviation a guest types from memory.
 *
 * Only Czech companies are in here. A Polish, German or Slovak customer has no
 * IČO, so callers must keep their existing path for those — see
 * `missingInvoiceFields`, which accepts a foreign VAT number as the identifier.
 */

/** Company identity as the register holds it. */
export interface AresCompany {
  /** Registered name, e.g. "Ukázka s.r.o.". Never empty. */
  companyName: string;
  /** Registered seat as one line, e.g. "Náměstí Svobody 1, 602 00 Brno". */
  companyAddress: string | null;
  /** VAT ID — only present when the company is VAT-registered. */
  dic: string | null;
  /** Dissolution date (YYYY-MM-DD) when the company no longer exists. */
  dissolvedOn: string | null;
}

const ARES_BASE =
  'https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty';

/** How long to wait on ARES before giving up. The invoice flow must never
 *  hang on a third-party register; a miss just leaves the field unfilled. */
const ARES_TIMEOUT_MS = 5_000;

/**
 * A Czech IČO is exactly 8 digits and may carry leading zeros ("01234567"),
 * which survive only as a string. Anything else — a foreign VAT number, a
 * truncated number, free text — is not for ARES.
 */
export function normaliseIco(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/g, '');
  if (!digits || digits.length > 8) return null;
  return digits.padStart(8, '0');
}

/**
 * Look the IČO up. Returns null for anything that isn't a clean answer — a
 * malformed IČO, an unknown one, a slow or failing register, a record with no
 * name. Never throws: the caller carries on with what it already had.
 */
export async function lookupCompanyByIco(
  ico: string | null | undefined,
): Promise<AresCompany | null> {
  const normalised = normaliseIco(ico);
  if (!normalised) return null;

  try {
    const res = await fetch(`${ARES_BASE}/${normalised}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(ARES_TIMEOUT_MS),
      cache: 'no-store',
    });
    // 404 = no such subject. Anything else non-OK is the register's problem.
    if (!res.ok) return null;
    return parseAresSubject(await res.json());
  } catch (err) {
    console.warn(
      `[aresLookup] ${normalised} lookup failed:`,
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/** Shape the one ARES record we care about. Exported for testing. */
export function parseAresSubject(payload: unknown): AresCompany | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;

  const companyName = typeof obj.obchodniJmeno === 'string' ? obj.obchodniJmeno.trim() : '';
  // A record without a name is useless to us — that is the field we came for.
  if (!companyName) return null;

  const sidlo = (obj.sidlo ?? {}) as Record<string, unknown>;
  const address =
    typeof sidlo.textovaAdresa === 'string' ? sidlo.textovaAdresa.trim() : '';

  const dic = typeof obj.dic === 'string' && obj.dic.trim() ? obj.dic.trim() : null;
  const dissolvedOn =
    typeof obj.datumZaniku === 'string' && obj.datumZaniku.trim()
      ? obj.datumZaniku.trim()
      : null;

  return {
    companyName,
    companyAddress: address || null,
    dic,
    dissolvedOn,
  };
}
