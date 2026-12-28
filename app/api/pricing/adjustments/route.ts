/**
 * Price cuts through PriceLabs (admin only).
 *
 * GET  — overrides currently set in PriceLabs (ours and hand-made), the log of
 *        app changes, and today's refresh/push allowance per apartment.
 * POST — apply a cut: { unitIds, dates, mode: 'percent'|'fixed', value,
 *        applyNow, note }. Writes PriceLabs date overrides, then (applyNow)
 *        refresh + Sync Now. See data-access/pricing/priceAdjustments.ts.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { applyCut, KNOWN_UNIT_IDS, readAdjustments } from '@/data-access/pricing/priceAdjustments';
import { priceLabsConfigured } from '@/utils/priceLabs';
import { validateCutRequest } from '@/utils/priceCut';
import { pragueToday } from '@/utils/periodUtils';

export const dynamic = 'force-dynamic';
// Up to four listings × (read + write + synchronous refresh + push).
export const maxDuration = 300;

export async function GET() {
  const guard = await requireAccess('pricing', 'view');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json(await readAdjustments());
  } catch (err) {
    console.error('[pricing-adjustments]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const guard = await requireAccess('pricing', 'change');
  if ('error' in guard) return guard.error;
  if (!priceLabsConfigured()) return NextResponse.json({ error: 'PRICELABS_API_KEY is not set.' }, { status: 503 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = validateCutRequest(body, pragueToday(), KNOWN_UNIT_IDS);
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    const result = await applyCut(parsed.req, guard.email ?? null);
    console.log(
      `[pricing-adjustments] ${guard.email} cut ${parsed.req.unitIds.join(',')} ${parsed.req.dates.join(',')} ${parsed.req.mode} ${parsed.req.value} → batch ${result.batchId}, ${result.written} night(s)`,
    );
    return NextResponse.json(result);
  } catch (err) {
    console.error('[pricing-adjustments] apply failed', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}
