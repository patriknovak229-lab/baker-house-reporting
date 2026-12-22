/**
 * POST /api/corporate/agreements/[id]/stays — "Add reservation".
 *
 * Adds ONE stay to an existing agreement, outside its night pattern: the
 * company asks for extra nights, a second room for a colleague, an earlier
 * arrival… It becomes a planned stay of the same agreement, with the next
 * free seq, so it inherits everything the agreement decides:
 *
 *   - price: the agreement's own rule (flat rate × nights, or the web offer −
 *     the agreed discount), editable like any planned stay;
 *   - Beds24 booking: made by the usual …/create-bookings step — same
 *     corporate marker, Corporate flag, invoice notes and commission %;
 *   - invoices: every scheduled invoice bills all created stays of the
 *     agreement whose nights fall in its range, so the new one is picked up
 *     by the regular (e.g. monthly) invoice for its month.
 *
 * Body: { arrival, departure, roomId?, priceCzk?, listPriceCzk?, priceSource?,
 *         guestFirstName?, guestLastName?, guestPhone?, guestEmail? }
 *   departure = checkout morning. Guest fields override the agreement's
 *   default guest for this stay only.
 *
 * Creates NOTHING in Beds24 — the client calls …/create-bookings with the
 * returned stayId when the operator chose "Add & book".
 *
 * Only for an agreement with a schedule (a client-only one uses "Set up
 * stays"), and not for a cancelled one.
 *
 * Auth: corporate change (admin).
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { parseAddedStay } from '@/utils/corporateInput';
import { hasSchedule } from '@/utils/corporateShared';
import { getAgreementDetail, getAgreementDetailLive, insertStay, isUniqueViolation, materialisedToStayRows } from '@/data-access/corporate';

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, ctx: Ctx) {
  const guard = await requireAccess('corporate', 'change');
  if ('error' in guard) return guard.error;
  const { id } = await ctx.params;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const agreement = await getAgreementDetail(id);
  if (!agreement) return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
  if (agreement.status === 'cancelled') {
    return NextResponse.json({ error: 'This agreement is cancelled — reactivate it before adding reservations' }, { status: 409 });
  }
  if (!hasSchedule(agreement)) {
    return NextResponse.json(
      { error: 'This client has no stays yet — use "Set up stays" to agree the rooms and price first' },
      { status: 409 },
    );
  }

  const parsed = parseAddedStay(body, agreement);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // Stays are never renumbered: the new one takes the next seq after the highest.
  const seq = agreement.stays.reduce((max, s) => Math.max(max, s.seq), 0) + 1;
  const [row] = materialisedToStayRows(id, [{ ...parsed.value, seq }]);
  try {
    await insertStay(row);
  } catch (err) {
    if (isUniqueViolation(err)) {
      return NextResponse.json(
        { error: 'Another reservation was added to this agreement a moment ago — reload and try again' },
        { status: 409 },
      );
    }
    console.error('[corporate] add stay failed:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to save the reservation' }, { status: 500 });
  }

  const fresh = await getAgreementDetailLive(id);
  return NextResponse.json({ agreement: fresh, stayId: row.id });
}
