/**
 * Corporate agreements — collection.
 *
 *   GET  → every agreement with its stay roll-up (the Corporate tab list).
 *   POST → save a new agreement AND the stays its pattern generates, with the
 *          operator's per-row choices from the preview (room, price, guest,
 *          include/skip). Creates NOTHING in Beds24 — that is a second,
 *          explicit step (…/[id]/create-bookings), so a saved agreement with
 *          planned stays is always safe to look at.
 *
 *          `clientOnly: true` saves just the client (company, billing,
 *          contacts, default guest, commission) with NO schedule and no
 *          stays; the schedule is added later with …/[id]/schedule.
 *
 * The server regenerates the schedule from the pattern rather than trusting
 * the client's dates: rows are matched to generated stays by seq, so the
 * client can choose and price a stay but never invent one.
 *
 * Auth: admin.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { generateStays } from '@/utils/corporateSchedule';
import { materialiseStays, parseAgreementInput, parseClientInput, parseStayInputs } from '@/utils/corporateInput';
import {
  clientInputToRow,
  getAgreementDetail,
  insertAgreementWithStays,
  listAgreements,
  materialisedToStayRows,
  newAgreementId,
  scheduleInputToRow,
} from '@/data-access/corporate';
import type { CorporateAgreementInsert } from '@/lib/db/schema/corporate';

export async function GET() {
  const guard = await requireAccess('corporate', 'view');
  if ('error' in guard) return guard.error;
  try {
    const agreements = await listAgreements({ live: true });
    return NextResponse.json({ agreements });
  } catch (err) {
    console.error('[corporate] list failed:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to load agreements' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const guard = await requireAccess('corporate', 'change');
  if ('error' in guard) return guard.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if ((body as { clientOnly?: unknown } | null)?.clientOnly === true) {
    const client = parseClientInput(body);
    if (!client.ok) return NextResponse.json({ error: client.error }, { status: 400 });
    const id = newAgreementId();
    try {
      // roomIds / nightWeekdays are NOT NULL jsonb: [] marks "no schedule yet",
      // together with null dates and pricing (see hasSchedule()).
      await insertAgreementWithStays(
        { id, ...clientInputToRow(client.value), roomIds: [], nightWeekdays: [], status: 'draft', createdBy: guard.email },
        [],
      );
    } catch (err) {
      console.error('[corporate] insert (client only) failed:', err);
      return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to save the client' }, { status: 500 });
    }
    const agreement = await getAgreementDetail(id);
    return NextResponse.json({ agreement }, { status: 201 });
  }

  const parsed = parseAgreementInput(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const input = parsed.value;

  let occurrences;
  try {
    occurrences = generateStays({
      startDate: input.startDate,
      endDate: input.endDate,
      nightWeekdays: input.nightWeekdays,
    });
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

  const id = newAgreementId();
  const agreementRow: CorporateAgreementInsert = {
    id,
    ...clientInputToRow(input),
    ...scheduleInputToRow(input),
    status: 'draft',
    createdBy: guard.email,
  };
  const stayRows = materialisedToStayRows(id, materialised.value);

  try {
    await insertAgreementWithStays(agreementRow, stayRows);
  } catch (err) {
    console.error('[corporate] insert failed:', err);
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Failed to save the agreement' }, { status: 500 });
  }

  const agreement = await getAgreementDetail(id);
  return NextResponse.json({ agreement }, { status: 201 });
}
