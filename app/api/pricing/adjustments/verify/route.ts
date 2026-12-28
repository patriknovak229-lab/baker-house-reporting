/**
 * POST /api/pricing/adjustments/verify { batchId } — did the change reach
 * Beds24? Reads PriceLabs' push status and Beds24 price1 back (admin only).
 * Writes only the verification result to price_adjustments.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { verifyBatch } from '@/data-access/pricing/priceAdjustments';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const guard = await requireAccess('pricing', 'change');
  if ('error' in guard) return guard.error;

  let body: { batchId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  if (typeof body.batchId !== 'string' || !/^(cut|undo)-[\w-]{6,40}$/.test(body.batchId)) {
    return NextResponse.json({ error: 'batchId is required' }, { status: 400 });
  }
  try {
    return NextResponse.json({ rows: await verifyBatch(body.batchId) });
  } catch (err) {
    console.error('[pricing-adjustments] verify failed', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}
