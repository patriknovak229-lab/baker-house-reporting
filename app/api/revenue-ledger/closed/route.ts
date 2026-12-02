import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { readClosedRevenueMonths } from '@/data-access/revenueLedgerSync';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/revenue-ledger/closed — every closed month with its frozen
 * per-apartment revenue. The Commission cards and the annual overview show a
 * closed month from these figures, so it no longer depends on the loaded
 * booking window (P3 of docs/durable-revenue-plan.md).
 */
export async function GET() {
  const guard = await requireAccess('accounting', 'view');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json({ months: await readClosedRevenueMonths() });
  } catch (err) {
    console.error('[revenue-ledger/closed]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to read closed months' }, { status: 500 });
  }
}
