/**
 * Run the revenue ledger's WRITE paths against the real database — and roll
 * them back. Read-only in effect.
 *
 *   npx tsx scripts/verify/revenue-ledger-writes.ts
 *
 * One db.batch (a single transaction on neon-http):
 *   1. pretend Dec 2025 – Oct 2026 are closed (revenue_months rows);
 *   2. a sync plan on real bookings with two simulated edits: a December stay
 *      (open months only → silent update) and an Oct→Nov stay (touches a
 *      closed month → pending change);
 *   3. accepting a change on a second Oct→Nov stay (adjustment booked into the
 *      current month, basis v+1, November nights rewritten);
 *   4. an assertion that raises `division by zero` ONLY if every expected row
 *      is there — any other error means a write went wrong. `--negative`
 *      deliberately expects one adjustment too many: it must FAIL, naming it.
 * The batch therefore always fails, so nothing persists; the script then
 * checks the ledger is exactly as before.
 */
import '../_loadEnv';

process.env.READ_CLEANING_DATA = 'postgres';
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';
process.env.STORE_COMMISSION_SETTLEMENTS = 'postgres';

import { randomUUID } from 'node:crypto';

async function main() {
  const { sql } = await import('drizzle-orm');
  type BatchItem = import('drizzle-orm/batch').BatchItem<'pg'>;
  const { db } = await import('@/lib/db');
  const { revenueChanges, revenueMonths } = await import('@/lib/db/schema');
  const perf = await import('@/data-access/analytics/performance');
  const { hashRevenueInputs } = await import('@/data-access/revenueLedger');
  const { readLedgerState, syncStatements, acceptStatements, currentLedgerMonth } = await import('@/data-access/revenueLedgerSync');
  const { planLedgerSync, planAccept, basisFieldDiff, closedMonthDelta, emptyBookingState } = await import('@/utils/revenueLedgerSync');
  const { revenueBasisInputs, ledgerNightsFor } = await import('@/utils/revenueLedger');
  type Reservation = import('@/types/reservation').Reservation;

  const counts = async () =>
    ((await db.execute(sql`SELECT
        (SELECT count(*) FROM revenue_months)::int AS months,
        (SELECT count(*) FROM revenue_basis)::int AS basis,
        (SELECT count(*) FROM revenue_nights)::int AS nights,
        (SELECT count(*) FROM revenue_changes)::int AS changes,
        (SELECT count(*) FROM revenue_adjustments)::int AS adjustments`)) as unknown as { rows: Record<string, number>[] }).rows[0];

  const before = await counts();
  if (before.months !== 0) throw new Error('A month is already closed — this check assumes none is; adapt it before running.');

  const [{ reservations }, state] = await Promise.all([perf.loadArchiveReservations(), readLedgerState()]);
  const closed = new Set<string>();
  for (let m = '2025-12'; m <= '2026-10'; ) {
    closed.add(m);
    const [y, mm] = m.split('-').map(Number);
    m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
  }
  const sim = { closedMonths: closed, bookings: state.bookings };
  const currentMonth = currentLedgerMonth();

  const plainStay = (r: Reservation) =>
    !r.isBlackout && !r.isCancelled && !r.linkedRooms && !r.roomSegments && !r.stayShortened && r.price > 0 && !r.reservationNumber.startsWith('LG-');
  const straddlers = reservations.filter((r) => plainStay(r) && r.checkInDate >= '2026-10-01' && r.checkInDate < '2026-11-01' && r.checkOutDate > '2026-11-01');
  const future = reservations.find((r) => plainStay(r) && r.checkInDate >= '2026-12-02');
  if (straddlers.length < 2 || !future) {
    throw new Error(`Need two Oct→Nov stays and one stay from 2 Dec on; found ${straddlers.length} and ${future ? 1 : 0}`);
  }
  const [a, b] = straddlers;
  console.log(`using ${a.reservationNumber} (sync → change), ${b.reservationNumber} (accept), ${future.reservationNumber} (silent)`);

  // 2. sync plan with two simulated edits
  const plan = planLedgerSync(sim, [{ ...a, price: a.price + 1000 }, { ...future, price: future.price + 500 }], hashRevenueInputs);
  if (plan.changes.length !== 1 || plan.silent.length !== 1) {
    throw new Error(`unexpected plan: ${plan.changes.length} changes, ${plan.silent.length} silent`);
  }
  const silent = plan.silent[0];

  // 3. a pending change on b, then accept it
  const bState = state.bookings.get(b.reservationNumber) ?? emptyBookingState();
  const bAfter = revenueBasisInputs({ ...b, price: b.price + 2000 });
  const bDelta = closedMonthDelta(ledgerNightsFor({ ...b, price: b.price + 2000 }), bState, closed);
  const changeId = randomUUID();
  const changeRow = {
    id: changeId,
    reservationNumber: b.reservationNumber,
    source: 'beds24',
    basisVersionFrom: bState.basis?.version ?? 0,
    inputsAfter: bAfter,
    inputsHashAfter: hashRevenueInputs(bAfter),
    fieldDiff: basisFieldDiff(bState.basis?.inputs ?? null, bAfter),
    delta: bDelta,
  };
  const accept = planAccept({ reservationNumber: b.reservationNumber, inputsAfter: bAfter, booking: bState, closedMonths: closed, currentMonth });
  const { statements: acceptSt } = acceptStatements({ change: changeRow, plan: accept, note: 'write check', by: 'write-check' });
  // --negative: expect one adjustment too many, to prove a failing check is caught.
  const expectedAdj = accept.adjustments.length + (process.argv.includes('--negative') ? 1 : 0);
  const silentNights = silent.openNights.length;
  const bNovNights = accept.openNights.length;
  console.log(`expect: silent v${silent.version} with ${silentNights} nights · change on ${a.reservationNumber} · accept → ${expectedAdj} adjustment(s), v${accept.version}, ${bNovNights} open nights`);

  const checks = [
    ['silent basis', sql`(SELECT count(*) FROM revenue_basis WHERE reservation_number = ${silent.reservationNumber} AND version = ${silent.version}) = 1`],
    ['silent nights', sql`(SELECT count(*) FROM revenue_nights WHERE reservation_number = ${silent.reservationNumber} AND basis_version = ${silent.version}) = ${silentNights}`],
    ['pending change', sql`(SELECT count(*) FROM revenue_changes WHERE reservation_number = ${a.reservationNumber} AND status = 'pending') = 1`],
    ['adjustments', sql`(SELECT count(*) FROM revenue_adjustments WHERE change_id = ${changeId} AND booked_month = ${currentMonth}) = ${expectedAdj}`],
    ['accepted basis', sql`(SELECT count(*) FROM revenue_basis WHERE reservation_number = ${b.reservationNumber} AND version = ${accept.version}) = 1`],
    ['accepted nights', sql`(SELECT count(*) FROM revenue_nights WHERE reservation_number = ${b.reservationNumber} AND basis_version = ${accept.version}) = ${bNovNights}`],
    ['change accepted', sql`(SELECT status FROM revenue_changes WHERE id = ${changeId}) = 'accepted'`],
  ] as const;
  // Raises `division by zero` only when every check holds; otherwise the
  // error text names the checks that failed.
  const all = sql.join(checks.map(([, c]) => sql`(${c})`), sql` AND `);
  const failed = sql.join(checks.map(([name, c]) => sql`CASE WHEN (${c}) THEN '' ELSE ${name + '; '} END`), sql` || `);
  // Both branches must be evaluated at RUN time: a constant `1 / 0` or
  // `'text'::int` is folded while Postgres plans or parses the query, which
  // would raise whatever the checks say. Hence the subquery divisor.
  const assertion = sql`SELECT CASE WHEN ${all}
    THEN 1 / (SELECT count(*)::int * 0 FROM revenue_months)
    ELSE ('failed: ' || ${failed})::int END`;

  const statements: BatchItem[] = [
    db.insert(revenueMonths).values([...closed].map((month) => ({ month, status: 'closed' as const, closedBy: 'write-check' }))),
    ...syncStatements(plan, 'write-check'),
    db.insert(revenueChanges).values(changeRow),
    ...acceptSt,
    db.execute(assertion) as unknown as BatchItem,
  ];

  let verdict = '';
  try {
    await db.batch(statements as [BatchItem, ...BatchItem[]]);
    verdict = '✗ the batch committed — this must never happen';
  } catch (err) {
    const msg = String((err as { cause?: Error }).cause?.message ?? (err as Error).message);
    verdict = /division by zero/.test(msg) ? '✓ every write landed as expected (then rolled back)' : `✗ a write went wrong: ${msg}`;
  }
  console.log(verdict);

  const after = await counts();
  const same = JSON.stringify(after) === JSON.stringify(before);
  console.log(same ? `✓ nothing persisted (${JSON.stringify(after)})` : `✗ ledger changed: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
  process.exit(verdict.startsWith('✓') && same ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
