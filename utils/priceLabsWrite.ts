/**
 * PriceLabs WRITES — the only code in the app that changes what guests pay.
 *
 * SERVER ONLY. Called exclusively from data-access/pricing/priceAdjustments.ts
 * (behind the admin-only /api/pricing/adjustments routes), which logs every
 * call in `price_adjustments` and enforces the guardrails in
 * data/priceCutConfig.ts. utils/priceLabs.ts stays read-only.
 *
 * API facts (developers.pricelabs.co, read 2026-12-28):
 *   POST   /v1/listings/{id}/overrides  {overrides:[…], pms}  — upsert per date;
 *          ALL-OR-NOTHING: one bad entry → 400 {date, error}, nothing saved.
 *          Saving does not reprice — that waits for the next refresh.
 *   DELETE /v1/listings/{id}/overrides  {overrides:[{date}], pms} — 200 echo or 204.
 *   POST   /v1/refresh_listing {listing_id, pms} — synchronous reprice, returns
 *          pricing_array (strings). 3 per listing per 24 h, 10 per account per minute.
 *   POST   /v1/push_prices {listing_id, pms} — "Sync Now" to Beds24; returns {id}.
 *          3 per listing per day, 30 per billing period; failed calls count.
 *   GET    /v1/push_price_status?id= — SUCCESS | INITIAL | CURRENT | API_FAILED_*.
 */
import { PRICE_CUT } from '@/data/priceCutConfig';
import { plNumber, priceLabsCall } from '@/utils/priceLabs';

export async function writeOverrides(listingId: string, overrides: Record<string, unknown>[]): Promise<void> {
  if (overrides.length === 0) return;
  await priceLabsCall<unknown>(`/listings/${encodeURIComponent(listingId)}/overrides`, {
    method: 'POST',
    body: JSON.stringify({ overrides, pms: PRICE_CUT.pms }),
  });
}

export async function deleteOverrides(listingId: string, dates: string[]): Promise<void> {
  if (dates.length === 0) return;
  // The docs promise either a 200 echo or an empty 204; on the empty body
  // priceLabsCall's res.json() throws a SyntaxError AFTER the delete succeeded.
  try {
    await priceLabsCall<unknown>(`/listings/${encodeURIComponent(listingId)}/overrides`, {
      method: 'DELETE',
      body: JSON.stringify({ overrides: dates.map((date) => ({ date })), pms: PRICE_CUT.pms }),
    });
  } catch (err) {
    // An empty 204 body fails JSON parsing AFTER a successful delete.
    if (err instanceof SyntaxError) return;
    throw err;
  }
}

/** Reprice now; returns PriceLabs' new price per date. */
export async function refreshListing(listingId: string): Promise<Map<string, number>> {
  const body = await priceLabsCall<{ pricing_array?: { date?: string; price?: string | number }[] }>(
    '/refresh_listing',
    { method: 'POST', body: JSON.stringify({ listing_id: listingId, pms: PRICE_CUT.pms }) },
  );
  const out = new Map<string, number>();
  for (const d of body.pricing_array ?? []) {
    const price = plNumber(d.price);
    if (typeof d.date === 'string' && price !== null) out.set(d.date.slice(0, 10), price);
  }
  return out;
}

/** "Sync Now" — push PriceLabs' prices to Beds24. Returns the job id for push_price_status. */
export async function pushPrices(listingId: string): Promise<string> {
  const body = await priceLabsCall<{ id?: number | string }>('/push_prices', {
    method: 'POST',
    body: JSON.stringify({ listing_id: listingId, pms: PRICE_CUT.pms }),
  });
  if (body.id === undefined || body.id === null) throw new Error('push_prices returned no job id');
  return String(body.id);
}

export async function pushPriceStatus(pushId: string): Promise<string> {
  const body = await priceLabsCall<{ status?: string }>(`/push_price_status?id=${encodeURIComponent(pushId)}`);
  return body.status ?? 'UNKNOWN';
}
