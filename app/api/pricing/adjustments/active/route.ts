/**
 * GET /api/pricing/adjustments/active — the app's price cuts still in force,
 * per apartment-night, for the cut markers on the Radar tables. Postgres only.
 */
import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { readActiveCuts } from '@/data-access/pricing/priceAdjustments';

export const dynamic = 'force-dynamic';

export async function GET() {
  const guard = await requireAccess('pricing', 'view');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json({ cuts: await readActiveCuts() });
  } catch (err) {
    console.error('[pricing-adjustments] active cuts failed', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown error' }, { status: 500 });
  }
}
