/**
 * POST /api/pricing/adjustments/preview — what a cut WOULD do (admin only).
 * Same body as POST /api/pricing/adjustments; reads PriceLabs, writes nothing.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { KNOWN_UNIT_IDS, previewCut } from '@/data-access/pricing/priceAdjustments';
import { validateCutRequest } from '@/utils/priceCut';
import { pragueToday } from '@/utils/periodUtils';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const guard = await requireAccess('pricing', 'change');
  if ('error' in guard) return guard.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = validateCutRequest(body, pragueToday(), KNOWN_UNIT_IDS);
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    return NextResponse.json(await previewCut(parsed.req));
  } catch (err) {
    console.error('[pricing-adjustments] preview failed', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}
