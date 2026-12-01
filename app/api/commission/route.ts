import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { requireAccess } from '@/utils/authGuard';
import type { CommissionSettlement } from '@/types/commissionSettlement';
import { negativePayableWarning, type ComputedSettlement } from '@/utils/commissionCalc';
import { getCommissionUnit } from '@/utils/commissionConfig';
import { readAllCommissionSettlements, writeAllCommissionSettlements } from '@/utils/commissionSettlementsStore';
import { isRevenueMonthClosed } from '@/data-access/revenueLedgerSync';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export function settlementId(unitId: string, month: string): string {
  return `settle-${unitId}-${month}`;
}

// GET /api/commission — list all issued settlements
export async function GET() {
  const guard = await requireAccess('accounting', 'view');
  if ('error' in guard) return guard.error;

  const settlements = await readAllCommissionSettlements();
  return NextResponse.json(settlements);
}

// POST /api/commission — issue (persist) a settlement snapshot.
// Body is a ComputedSettlement; server stamps id/status/createdAt/createdBy.
// Re-issuing the same unit+month overwrites the prior snapshot (unless it is
// already reconciled to a bank payout, which is protected).
export async function POST(req: NextRequest) {
  const guard = await requireAccess('accounting', 'change');
  if ('error' in guard) return guard.error;

  const session = await auth();
  const createdBy = session?.user?.email ?? guard.email ?? 'unknown';

  const body = (await req.json()) as ComputedSettlement & {
    force?: boolean;
    acknowledgeNegative?: boolean;
  };
  if (!body?.unitId || !body?.month) {
    return NextResponse.json({ error: 'unitId and month are required' }, { status: 400 });
  }

  /**
   * Only units with an external owner settle. The Commission page now shows a
   * card for every apartment, BHA-owned ones included, and this route persists
   * the client's body verbatim — so the "no statement for an owner-less room"
   * rule has to live here, not just in the hidden Issue button.
   */
  if (!getCommissionUnit(body.unitId)) {
    return NextResponse.json(
      { error: `${body.unitId} is BHA-owned — there is no owner to issue a settlement to.` },
      { status: 400 },
    );
  }

  /**
   * Owner statements are issued only from a CLOSED revenue month (decision D2,
   * docs/durable-revenue-plan.md). From the close on, the month's revenue can
   * change only through an admin-approved adjustment booked into a later
   * month, so an issued statement always matches the closed ledger.
   */
  if (!(await isRevenueMonthClosed(body.month))) {
    return NextResponse.json(
      {
        error: `Close ${body.month} first (the "Close month" card at the top of Commission). Statements are issued from a closed month only.`,
        code: 'month-open',
      },
      { status: 409 },
    );
  }

  const existing = await readAllCommissionSettlements();
  const id = settlementId(body.unitId, body.month);
  const prior = existing.find((s) => s.id === id);

  if (prior && prior.status === 'reconciled' && !body.force) {
    return NextResponse.json(
      { error: 'A reconciled settlement already exists for this apartment and month. Unlink it from the bank before re-issuing.', code: 'reconciled' },
      { status: 409 },
    );
  }

  /**
   * Negative-payable guard — see `negativePayableWarning` for why this warns
   * rather than bans. Enforced server-side because this endpoint persists the
   * CLIENT's computed body verbatim: a UI-only check would be bypassable and
   * wouldn't survive a stale tab.
   */
  const negative = negativePayableWarning(body);
  if (negative && !body.acknowledgeNegative) {
    return NextResponse.json({ error: negative.message, code: negative.code }, { status: 409 });
  }

  // Strip the transport-only flags so neither is persisted into the snapshot.
  const { force: _force, acknowledgeNegative: _ack, ...computed } = body;
  void _force;
  void _ack;

  const settlement: CommissionSettlement = {
    ...computed,
    id,
    status: 'issued',
    // preserve a prior bank link only if forcing a recompute of a non-reconciled one
    bankTransactionId: undefined,
    reconciledAt: undefined,
    createdAt: new Date().toISOString(),
    createdBy,
  };

  const next = prior
    ? existing.map((s) => (s.id === id ? settlement : s))
    : [...existing, settlement];

  await writeAllCommissionSettlements(next);
  return NextResponse.json(settlement);
}
