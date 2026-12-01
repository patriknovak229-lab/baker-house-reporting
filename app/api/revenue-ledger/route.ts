import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import {
  closeRevenueMonth,
  LedgerConflictError,
  revenueMonthOverview,
  syncRevenueLedger,
} from '@/data-access/revenueLedgerSync';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
// A sync rebuilds every booking from the archive (a few seconds today).
export const maxDuration = 60;

function fail(err: unknown) {
  if (err instanceof LedgerConflictError) return NextResponse.json({ error: err.message }, { status: 409 });
  console.error('[revenue-ledger]', err);
  return NextResponse.json({ error: err instanceof Error ? err.message : 'Revenue ledger failed' }, { status: 500 });
}

/**
 * GET /api/revenue-ledger?month=YYYY-MM — the month's close status, checklist
 * blockers, per-apartment totals and the pending changes (Commission tab card).
 */
export async function GET(req: NextRequest) {
  const guard = await requireAccess('accounting', 'view');
  if ('error' in guard) return guard.error;
  const month = req.nextUrl.searchParams.get('month') ?? '';
  try {
    return NextResponse.json(await revenueMonthOverview(month));
  } catch (err) {
    return fail(err);
  }
}

/**
 * POST /api/revenue-ledger
 *   { action: 'sync' }                                        — "Re-check now"
 *   { action: 'close', month, note?, refundsConfirmed: true } — close a month for good
 */
export async function POST(req: NextRequest) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;
  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    month?: string;
    note?: string;
    refundsConfirmed?: boolean;
  };
  try {
    if (body.action === 'sync') return NextResponse.json(await syncRevenueLedger({ by: guard.email }));
    if (body.action === 'close') {
      if (!body.month) return NextResponse.json({ error: 'month is required' }, { status: 400 });
      return NextResponse.json(
        await closeRevenueMonth({
          month: body.month,
          by: guard.email,
          note: body.note ?? '',
          refundsConfirmed: body.refundsConfirmed === true,
        }),
      );
    }
    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return fail(err);
  }
}
