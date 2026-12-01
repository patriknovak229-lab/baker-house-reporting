import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { decideRevenueChange, LedgerConflictError, listRevenueChanges } from '@/data-access/revenueLedgerSync';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** GET /api/revenue-ledger/changes — pending closed-month revenue changes (Transactions pill). */
export async function GET() {
  const guard = await requireAccess('accounting', 'view');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json({ pending: await listRevenueChanges('pending') });
  } catch (err) {
    console.error('[revenue-ledger/changes]', err);
    return NextResponse.json({ error: 'Could not load revenue changes' }, { status: 500 });
  }
}

/**
 * POST /api/revenue-ledger/changes { id, action: 'accept' | 'reject', note }
 * Admin only (accounting). Reject needs a reason; accept books the closed-month
 * difference into the current month.
 */
export async function POST(req: NextRequest) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;
  const body = (await req.json().catch(() => ({}))) as { id?: string; action?: string; note?: string };
  if (!body.id || (body.action !== 'accept' && body.action !== 'reject')) {
    return NextResponse.json({ error: 'id and action (accept | reject) are required' }, { status: 400 });
  }
  try {
    return NextResponse.json(
      await decideRevenueChange({ id: body.id, action: body.action, note: body.note ?? '', by: guard.email }),
    );
  } catch (err) {
    if (err instanceof LedgerConflictError) return NextResponse.json({ error: err.message }, { status: 409 });
    console.error('[revenue-ledger/changes]', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Decision failed' }, { status: 500 });
  }
}
