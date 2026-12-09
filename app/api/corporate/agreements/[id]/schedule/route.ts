/**
 * Add the schedule to a CLIENT-ONLY agreement.
 *
 *   POST → same body as creating a full agreement (client fields, rooms,
 *          night pattern, pricing, and the preview's per-stay `stays` rows).
 *          Saves the schedule onto the existing agreement and inserts the
 *          stays it generates, as planned rows. Creates NOTHING in Beds24 —
 *          that stays the explicit …/create-bookings step, exactly like a
 *          freshly created agreement.
 *
 * Allowed only once: while the agreement has no schedule and no stays. After
 * that the schedule is fixed like any other agreement's (new agreement for a
 * new pattern). The client fields in the body are saved too — the wizard is
 * prefilled from the agreement, so unchanged ones are rewritten as they were;
 * no stay exists yet, so nothing needs pushing to Beds24.
 *
 * Auth: admin.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { generateStays } from '@/utils/corporateSchedule';
import { materialiseStays, parseAgreementInput, parseStayInputs } from '@/utils/corporateInput';
import { hasSchedule } from '@/utils/corporateShared';
import {
  clientInputToRow,
  getAgreement,
  getAgreementDetail,
  listStays,
  materialisedToStayRows,
  scheduleInputToRow,
  setAgreementSchedule,
} from '@/data-access/corporate';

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

  const [existing, existingStays] = await Promise.all([getAgreement(id), listStays(id)]);
  if (!existing) return NextResponse.json({ error: 'Agreement not found' }, { status: 404 });
  if (hasSchedule(existing) || existingStays.length > 0) {
    return NextResponse.json(
      { error: 'This agreement already has its stays — make a new agreement for a different pattern' },
      { status: 409 },
    );
  }
  if (existing.status === 'cancelled') {
    return NextResponse.json({ error: 'This agreement is cancelled' }, { status: 409 });
  }

  const parsed = parseAgreementInput(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const input = parsed.value;

  let occurrences;
  try {
    occurrences = generateStays({ startDate: input.startDate, endDate: input.endDate, nightWeekdays: input.nightWeekdays });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Invalid schedule' }, { status: 400 });
  }
  if (occurrences.length === 0) {
    return NextResponse.json(
      { error: 'This pattern produces no stays between the two dates — check the nights and the period' },
      { status: 400 },
    );
  }

  const rows = parseStayInputs((body as { stays?: unknown }).stays);
  if (!rows.ok) return NextResponse.json({ error: rows.error }, { status: 400 });
  const materialised = materialiseStays(input, occurrences, rows.value);
  if (!materialised.ok) return NextResponse.json({ error: materialised.error }, { status: 400 });

  try {
    const saved = await setAgreementSchedule(
      id,
      { ...clientInputToRow(input), ...scheduleInputToRow(input) },
      materialisedToStayRows(id, materialised.value),
    );
    if (!saved) {
      return NextResponse.json({ error: 'This agreement already has its stays' }, { status: 409 });
    }
  } catch (err) {
    console.error('[corporate] set schedule failed:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to save the stays — reload, they may already exist' },
      { status: 500 },
    );
  }

  const agreement = await getAgreementDetail(id);
  return NextResponse.json({ agreement });
}
