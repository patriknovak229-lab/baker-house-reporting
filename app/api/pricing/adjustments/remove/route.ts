/**
 * POST /api/pricing/adjustments/remove — take a cut back (admin only).
 * { unitId, dates, applyNow }. Deletes the PriceLabs override for those nights
 * (only overrides that carry nothing but a price — a min-stay or check-in rule
 * on the same date is left for PriceLabs' own UI), then refresh + push.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { KNOWN_UNIT_IDS, removeCut } from '@/data-access/pricing/priceAdjustments';
import { validateRemoveRequest } from '@/utils/priceCut';
import { pragueToday } from '@/utils/periodUtils';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const guard = await requireAccess('pricing', 'change');
  if ('error' in guard) return guard.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = validateRemoveRequest(body, pragueToday(), KNOWN_UNIT_IDS);
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    const result = await removeCut(parsed.req, guard.email ?? null);
    console.log(`[pricing-adjustments] ${guard.email} removed ${parsed.req.unitId} ${parsed.req.dates.join(',')} → batch ${result.batchId}`);
    return NextResponse.json(result);
  } catch (err) {
    console.error('[pricing-adjustments] remove failed', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}
