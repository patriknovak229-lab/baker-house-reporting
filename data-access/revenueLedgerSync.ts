/**
 * Revenue ledger — sync, change decisions and the month close (P2 of
 * docs/durable-revenue-plan.md). Server-only. The decisions themselves are
 * made by the pure planners in utils/revenueLedgerSync.ts; this module loads
 * the stored state, runs them and writes the result, each operation as ONE
 * db.batch (a single transaction on neon-http) so nothing is half-written.
 *
 * NOTE: local dev talks to the production database. A sync from a local
 * machine writes real rows — which is why it refuses to run unless the
 * overlays and Stripe payments are read from Postgres, as in production
 * (locally they default to a frozen Redis copy and would read as changes).
 */
import { randomUUID } from 'node:crypto';
import type { BatchItem } from 'drizzle-orm/batch';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { appSettings, revenueAdjustments, revenueBasis, revenueChanges, revenueMonths, revenueNights } from '@/lib/db/schema';
import type { RevenueChangeRow } from '@/lib/db/schema/revenueLedger';
import { readsFromPostgres } from '@/lib/dataStore';
import { loadArchiveReservations } from '@/data-access/analytics/performance';
import { hashRevenueInputs, toNightInsert } from '@/data-access/revenueLedger';
import { isLegacyReservation, type RevenueBasisInputs } from '@/utils/revenueLedger';
import {
  describeFieldDiff,
  emptyBookingState,
  planAccept,
  planLedgerSync,
  type AcceptPlan,
  type BookingLedgerState,
  type SyncPlan,
  type DeltaLine,
  type FieldChange,
  type LedgerState,
} from '@/utils/revenueLedgerSync';
import { ANNUAL_UNITS } from '@/utils/commissionConfig';
import type { ApartmentTotals, ClosedRevenueMonth, LedgerSyncResult, RevenueChangeView, RevenueMonthOverview } from '@/types/revenueLedger';

export type { ApartmentTotals, ClosedRevenueMonth, LedgerSyncResult, RevenueChangeView, RevenueMonthOverview };
import { pragueToday } from '@/utils/periodUtils';

const SYNC_SETTING = 'revenue-ledger-sync';
const PHYSICAL_ROOMS = new Set<string>(ANNUAL_UNITS.map((u) => u.room));

type Batch = [BatchItem<'pg'>, ...BatchItem<'pg'>[]];
const rowsOf = <T,>(r: unknown): T[] => ((r as { rows?: T[] }).rows ?? (r as T[]));
const num = (v: unknown) => Number(v ?? 0);

export function currentLedgerMonth(): string {
  return pragueToday().slice(0, 7);
}

function requireProductionReads() {
  if (!readsFromPostgres('reservationOverrides') || !readsFromPostgres('additionalPayments')) {
    throw new Error(
      'Revenue ledger sync refused: overlays / Stripe payments are not read from Postgres here ' +
        '(set STORE_RESERVATION_OVERRIDES=postgres and STORE_ADDITIONAL_PAYMENTS=postgres). ' +
        'Reading the frozen Redis copy would file false changes against the production ledger.',
    );
  }
}

// ── Stored state ─────────────────────────────────────────────────────────────

export async function readClosedMonths(): Promise<Set<string>> {
  const rows = await db.select({ month: revenueMonths.month }).from(revenueMonths).where(eq(revenueMonths.status, 'closed'));
  return new Set(rows.map((r) => r.month));
}

/** jsonb numbers arrive as numbers; coerce anyway so a string can't slip into a sum. */
function closedTotals(raw: unknown): Record<string, ApartmentTotals> {
  const out: Record<string, ApartmentTotals> = {};
  for (const [apartment, t] of Object.entries((raw ?? {}) as Record<string, Partial<ApartmentTotals>>)) {
    out[apartment] = {
      gbv: num(t.gbv),
      otaCommission: num(t.otaCommission),
      paymentFee: num(t.paymentFee),
      netSales: num(t.netSales),
      stayNights: num(t.stayNights),
      adjustments: num(t.adjustments),
    };
  }
  return out;
}

/**
 * Every closed month with its frozen totals, oldest first — what the Commission
 * readers show for a closed month (P3). Straight from revenue_months: the row
 * the close wrote and the guard trigger keeps unchangeable, never recomputed.
 */
export async function readClosedRevenueMonths(month?: string): Promise<ClosedRevenueMonth[]> {
  const where = month
    ? and(eq(revenueMonths.status, 'closed'), eq(revenueMonths.month, month))
    : eq(revenueMonths.status, 'closed');
  const rows = await db
    .select({ month: revenueMonths.month, closedAt: revenueMonths.closedAt, closedBy: revenueMonths.closedBy, totals: revenueMonths.totals })
    .from(revenueMonths)
    .where(where)
    .orderBy(revenueMonths.month);
  return rows.map((r) => ({
    month: r.month,
    closedAt: r.closedAt ? r.closedAt.toISOString() : '',
    closedBy: r.closedBy,
    totals: closedTotals(r.totals),
  }));
}

/** Everything the planners need, for every booking (or just one). */
export async function readLedgerState(reservationNumber?: string): Promise<LedgerState> {
  const only = reservationNumber ? sql`WHERE reservation_number = ${reservationNumber}` : sql``;
  const [closedMonths, basisRows, nightRows, adjRows, changeRows] = await Promise.all([
    readClosedMonths(),
    db.execute(sql`
      SELECT DISTINCT ON (reservation_number) reservation_number, version, inputs, inputs_hash
      FROM revenue_basis ${only} ORDER BY reservation_number, version DESC`),
    db.execute(sql`
      SELECT reservation_number, apartment, stay_date::text AS stay_date, month, gbv::text, ota_commission::text, payment_fee::text
      FROM revenue_nights ${only}`),
    db.execute(sql`
      SELECT reservation_number, apartment, relates_to_month, gbv::text, ota_commission::text, payment_fee::text
      FROM revenue_adjustments ${only}`),
    db.execute(sql`
      SELECT id, reservation_number, status, inputs_hash_after
      FROM revenue_changes
      ${reservationNumber ? sql`WHERE reservation_number = ${reservationNumber} AND` : sql`WHERE`} status IN ('pending', 'rejected')`),
  ]);

  const bookings = new Map<string, BookingLedgerState>();
  const get = (rn: string) => bookings.get(rn) ?? bookings.set(rn, emptyBookingState()).get(rn)!;
  for (const r of rowsOf<{ reservation_number: string; version: number; inputs: RevenueBasisInputs; inputs_hash: string }>(basisRows)) {
    get(r.reservation_number).basis = { version: Number(r.version), inputs: r.inputs, inputsHash: r.inputs_hash };
  }
  for (const r of rowsOf<Record<string, string>>(nightRows)) {
    get(r.reservation_number).nights.push({
      apartment: r.apartment,
      stayDate: r.stay_date,
      month: r.month,
      gbv: num(r.gbv),
      otaCommission: num(r.ota_commission),
      paymentFee: num(r.payment_fee),
    });
  }
  for (const r of rowsOf<Record<string, string>>(adjRows)) {
    get(r.reservation_number).adjustments.push({
      apartment: r.apartment,
      relatesToMonth: r.relates_to_month,
      gbv: num(r.gbv),
      otaCommission: num(r.ota_commission),
      paymentFee: num(r.payment_fee),
    });
  }
  for (const r of rowsOf<{ id: string; reservation_number: string; status: string; inputs_hash_after: string }>(changeRows)) {
    const b = get(r.reservation_number);
    if (r.status === 'pending') b.pending = { id: r.id, inputsHashAfter: r.inputs_hash_after };
    else b.rejectedHashes.add(r.inputs_hash_after);
  }
  return { closedMonths, bookings };
}

// ── Sync ─────────────────────────────────────────────────────────────────────

/**
 * The writes a sync plan needs, in the order the one-pending-per-booking index
 * requires. Exported so scripts/verify/revenue-ledger-writes.ts can run them
 * inside a transaction that is always rolled back.
 */
export function syncStatements(plan: SyncPlan, by: string): BatchItem<'pg'>[] {
  const statements: BatchItem<'pg'>[] = [];
  // Supersede first: the one-pending-per-booking index must be free before a
  // newer change for the same booking is inserted below.
  for (const s of plan.supersede) {
    statements.push(
      db
        .update(revenueChanges)
        .set({ status: 'superseded', decidedAt: new Date(), decidedBy: 'sync', decisionNote: s.why })
        .where(and(eq(revenueChanges.id, s.id), eq(revenueChanges.status, 'pending'))),
    );
  }
  for (const u of plan.silent) {
    statements.push(
      db.insert(revenueBasis).values({
        reservationNumber: u.reservationNumber,
        version: u.version,
        inputs: u.inputs,
        inputsHash: u.inputsHash,
        gbv: String(u.totals.gbv),
        otaCommission: String(u.totals.otaCommission),
        paymentFee: String(u.totals.paymentFee),
        reason: u.isNew ? 'new booking' : 'sync: open months only',
        createdBy: by,
      }),
    );
    if (u.replaceMonths.length > 0) {
      statements.push(
        db
          .delete(revenueNights)
          .where(and(eq(revenueNights.reservationNumber, u.reservationNumber), inArray(revenueNights.month, u.replaceMonths))),
      );
    }
    if (u.openNights.length > 0) {
      statements.push(db.insert(revenueNights).values(u.openNights.map((n) => toNightInsert(n, u.version))));
    }
  }
  for (const c of plan.changes) {
    statements.push(
      db.insert(revenueChanges).values({
        id: randomUUID(),
        reservationNumber: c.reservationNumber,
        source: c.source,
        basisVersionFrom: c.basisVersionFrom,
        inputsAfter: c.inputsAfter,
        inputsHashAfter: c.inputsHashAfter,
        fieldDiff: c.fieldDiff,
        delta: c.delta,
      }),
    );
  }
  return statements;
}

/**
 * Bring the ledger up to date with the bookings archive: silent updates for
 * open months, a pending change for anything that would move a closed month.
 */
export async function syncRevenueLedger(opts: { by: string }): Promise<LedgerSyncResult> {
  requireProductionReads();
  const [{ reservations }, state] = await Promise.all([loadArchiveReservations(), readLedgerState()]);
  const plan = planLedgerSync(state, reservations, hashRevenueInputs);

  const statements = syncStatements(plan, opts.by);
  if (statements.length > 0) await db.batch(statements as Batch);

  const pendingTotal = num(
    rowsOf<{ n: string }>(await db.execute(sql`SELECT count(*)::text AS n FROM revenue_changes WHERE status = 'pending'`))[0]?.n,
  );
  const result: LedgerSyncResult = {
    at: new Date().toISOString(),
    by: opts.by,
    reservations: reservations.length,
    unchanged: plan.unchanged,
    updated: plan.silent.filter((u) => !u.isNew).length,
    added: plan.silent.filter((u) => u.isNew).length,
    newChanges: plan.changes.length,
    superseded: plan.supersede.length,
    heldRejected: plan.heldRejected,
    alreadyPending: plan.alreadyPending,
    pendingTotal,
  };
  await db
    .insert(appSettings)
    .values({ key: SYNC_SETTING, value: result, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: result, updatedAt: new Date() } });
  return result;
}

export async function readLastLedgerSync(): Promise<LedgerSyncResult | null> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SYNC_SETTING)).limit(1);
  return (row?.value as LedgerSyncResult | undefined) ?? null;
}

// ── Changes ──────────────────────────────────────────────────────────────────

export async function listRevenueChanges(status: 'pending' | 'all' = 'pending'): Promise<RevenueChangeView[]> {
  const rows = await db
    .select()
    .from(revenueChanges)
    .where(status === 'pending' ? eq(revenueChanges.status, 'pending') : sql`true`)
    .orderBy(sql`${revenueChanges.detectedAt} DESC`)
    .limit(status === 'pending' ? 500 : 200);
  return rows.map((r) => {
    const inputs = r.inputsAfter as RevenueBasisInputs;
    const delta = r.delta as DeltaLine[];
    return {
      id: r.id,
      reservationNumber: r.reservationNumber,
      detectedAt: r.detectedAt.toISOString(),
      source: r.source,
      status: r.status,
      basisVersionFrom: r.basisVersionFrom,
      channel: inputs.channel,
      room: inputs.room,
      checkInDate: inputs.checkInDate,
      checkOutDate: inputs.checkOutDate,
      fieldDiff: r.fieldDiff as FieldChange[],
      delta,
      totalGbv: delta.reduce((s, d) => s + d.gbv, 0),
      totalNetSales: delta.reduce((s, d) => s + d.gbv - d.otaCommission - d.paymentFee, 0),
      decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
      decidedBy: r.decidedBy,
      decisionNote: r.decisionNote,
    };
  });
}

/**
 * The writes that accept one pending change. Exported for the rolled-back
 * write check (scripts/verify/revenue-ledger-writes.ts).
 */
export function acceptStatements(args: {
  change: Pick<RevenueChangeRow, 'id' | 'reservationNumber' | 'source' | 'fieldDiff' | 'inputsAfter' | 'inputsHashAfter'>;
  plan: AcceptPlan;
  note: string;
  by: string;
}): { statements: BatchItem<'pg'>[]; adjustmentIds: string[] } {
  const { change, plan, note, by } = args;
  const inputsAfter = change.inputsAfter as RevenueBasisInputs;
  const reason = `accepted ${change.source} change: ${describeFieldDiff(change.fieldDiff as FieldChange[])}${note ? ` — ${note}` : ''}`;
  const adjustmentIds = plan.adjustments.map(() => randomUUID());

  const statements: BatchItem<'pg'>[] = [];
  if (plan.adjustments.length > 0) {
    statements.push(
      db.insert(revenueAdjustments).values(
        plan.adjustments.map((a, i) => ({
          id: adjustmentIds[i],
          reservationNumber: change.reservationNumber,
          apartment: a.apartment,
          bookedMonth: a.bookedMonth,
          relatesToMonth: a.month,
          gbv: String(a.gbv),
          otaCommission: String(a.otaCommission),
          paymentFee: String(a.paymentFee),
          reasonCode: `accepted-${change.source}`,
          note: reason,
          changeId: change.id,
          createdBy: by,
        })),
      ),
    );
  }
  statements.push(
    db.insert(revenueBasis).values({
      reservationNumber: change.reservationNumber,
      version: plan.version,
      inputs: inputsAfter,
      inputsHash: change.inputsHashAfter,
      gbv: String(plan.totals.gbv),
      otaCommission: String(plan.totals.otaCommission),
      paymentFee: String(plan.totals.paymentFee),
      reason,
      createdBy: by,
    }),
  );
  if (plan.replaceMonths.length > 0) {
    statements.push(
      db
        .delete(revenueNights)
        .where(and(eq(revenueNights.reservationNumber, change.reservationNumber), inArray(revenueNights.month, plan.replaceMonths))),
    );
  }
  if (plan.openNights.length > 0) {
    statements.push(db.insert(revenueNights).values(plan.openNights.map((n) => toNightInsert(n, plan.version))));
  }
  statements.push(
    db
      .update(revenueChanges)
      .set({ status: 'accepted', decidedAt: new Date(), decidedBy: by, decisionNote: note || null, adjustmentIds })
      .where(and(eq(revenueChanges.id, change.id), eq(revenueChanges.status, 'pending'))),
  );
  return { statements, adjustmentIds };
}

export class LedgerConflictError extends Error {}

/**
 * Accept or reject one pending change. Accept books the closed-month
 * difference into the current month (as computed NOW against the closed set)
 * and moves the booking to the accepted inputs; reject keeps the current
 * basis and remembers the state so it never comes back.
 */
export async function decideRevenueChange(input: {
  id: string;
  action: 'accept' | 'reject';
  note: string;
  by: string;
}): Promise<{ status: 'accepted' | 'rejected'; adjustments: number }> {
  const [change] = await db.select().from(revenueChanges).where(eq(revenueChanges.id, input.id)).limit(1);
  if (!change) throw new LedgerConflictError('Change not found');
  if (change.status !== 'pending') throw new LedgerConflictError(`This change is already ${change.status}`);
  const note = input.note.trim();

  if (input.action === 'reject') {
    if (!note) throw new LedgerConflictError('A reason is required to reject a change');
    await db
      .update(revenueChanges)
      .set({ status: 'rejected', decidedAt: new Date(), decidedBy: input.by, decisionNote: note })
      .where(and(eq(revenueChanges.id, input.id), eq(revenueChanges.status, 'pending')));
    return { status: 'rejected', adjustments: 0 };
  }

  const state = await readLedgerState(change.reservationNumber);
  const booking = state.bookings.get(change.reservationNumber) ?? emptyBookingState();
  if ((booking.basis?.version ?? 0) !== change.basisVersionFrom) {
    throw new LedgerConflictError('The booking changed in the ledger since this was detected — run "Re-check now" and decide again');
  }
  const inputsAfter = change.inputsAfter as RevenueBasisInputs;
  const currentMonth = currentLedgerMonth();
  const plan = planAccept({
    reservationNumber: change.reservationNumber,
    inputsAfter,
    booking,
    closedMonths: state.closedMonths,
    currentMonth,
  });
  const { statements } = acceptStatements({ change, plan, note, by: input.by });
  await db.batch(statements as Batch);
  return { status: 'accepted', adjustments: plan.adjustments.length };
}

// ── Month overview + close ───────────────────────────────────────────────────

async function liveMonthTotals(month: string): Promise<Record<string, ApartmentTotals>> {
  const rows = rowsOf<Record<string, string>>(
    await db.execute(sql`
      WITH n AS (
        SELECT apartment, sum(gbv) gbv, sum(ota_commission) com, sum(payment_fee) fee,
               count(*) FILTER (WHERE stay_night) nights
        FROM revenue_nights WHERE month = ${month} GROUP BY apartment
      ), a AS (
        SELECT apartment, sum(gbv) gbv, sum(ota_commission) com, sum(payment_fee) fee
        FROM revenue_adjustments WHERE booked_month = ${month} GROUP BY apartment
      )
      SELECT coalesce(n.apartment, a.apartment) AS apartment,
             (coalesce(n.gbv, 0) + coalesce(a.gbv, 0))::text AS gbv,
             (coalesce(n.com, 0) + coalesce(a.com, 0))::text AS com,
             (coalesce(n.fee, 0) + coalesce(a.fee, 0))::text AS fee,
             coalesce(n.nights, 0)::text AS nights,
             (coalesce(a.gbv, 0))::text AS adj
      FROM n FULL OUTER JOIN a ON a.apartment = n.apartment
      ORDER BY 1`),
  );
  const out: Record<string, ApartmentTotals> = {};
  for (const r of rows) {
    const gbv = num(r.gbv);
    const com = num(r.com);
    const fee = num(r.fee);
    out[r.apartment] = { gbv, otaCommission: com, paymentFee: fee, netSales: gbv - com - fee, stayNights: num(r.nights), adjustments: num(r.adj) };
  }
  return out;
}

export async function revenueMonthOverview(month: string): Promise<RevenueMonthOverview> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerConflictError('month must be YYYY-MM');
  const currentMonth = currentLedgerMonth();
  const [[row], closed, pending, lastSync, unallocRows, earlierRows, monthResRows] = await Promise.all([
    db.select().from(revenueMonths).where(eq(revenueMonths.month, month)).limit(1),
    readClosedMonths(),
    listRevenueChanges('pending'),
    readLastLedgerSync(),
    db.execute(sql`
      SELECT reservation_number, apartment, count(*)::text AS nights FROM revenue_nights
      WHERE month = ${month} GROUP BY reservation_number, apartment ORDER BY reservation_number`),
    db.execute(sql`SELECT DISTINCT month FROM revenue_nights WHERE month < ${month} ORDER BY month`),
    db.execute(sql`SELECT DISTINCT reservation_number FROM revenue_nights WHERE month = ${month}`),
  ]);
  const isClosed = row?.status === 'closed';
  const inMonth = new Set(rowsOf<{ reservation_number: string }>(monthResRows).map((r) => r.reservation_number));
  const pendingForMonth = pending.filter((c) => inMonth.has(c.reservationNumber) || c.delta.some((d) => d.month === month));
  const unplaced = rowsOf<{ reservation_number: string; apartment: string; nights: string }>(unallocRows).filter(
    (r) => !PHYSICAL_ROOMS.has(r.apartment),
  );
  // Pre-Beds24 stays were imported on their room TYPE ("1KK Deluxe Studios")
  // and can never be placed in Beds24, so they don't block a close — they are
  // frozen as they are, the way Apartment performance already shows them.
  const unallocated = unplaced
    .filter((r) => !isLegacyReservation(r.reservation_number))
    .map((r) => ({ reservationNumber: r.reservation_number, apartment: r.apartment, nights: num(r.nights) }));
  const legacyUnplaced = new Set(unplaced.filter((r) => isLegacyReservation(r.reservation_number)).map((r) => r.reservation_number)).size;
  const earlierOpen = rowsOf<{ month: string }>(earlierRows).map((r) => r.month).filter((m) => !closed.has(m));
  const totals = isClosed && row?.totals ? (row.totals as Record<string, ApartmentTotals>) : await liveMonthTotals(month);
  return {
    month,
    currentMonth,
    status: isClosed ? 'closed' : 'open',
    closedAt: row?.closedAt ? row.closedAt.toISOString() : null,
    closedBy: row?.closedBy ?? null,
    note: row?.note ?? null,
    checksum: row?.checksum ?? null,
    totals,
    earlierOpen,
    pendingForMonth,
    pending,
    unallocated,
    legacyUnplaced,
    lastSync,
    canClose: !isClosed && month < currentMonth && earlierOpen.length === 0 && pendingForMonth.length === 0 && unallocated.length === 0,
  };
}

/**
 * Close a month for good. Syncs first so the frozen figures are current, then
 * re-checks every blocker, then writes the close row with the per-apartment
 * totals computed in the SAME statement (one snapshot of the nights). From
 * that moment the database refuses any change to the month's nights.
 */
export async function closeRevenueMonth(input: {
  month: string;
  by: string;
  note: string;
  refundsConfirmed: boolean;
}): Promise<RevenueMonthOverview> {
  const { month, by } = input;
  if (!input.refundsConfirmed) throw new LedgerConflictError('Confirm that every known refund is recorded before closing');
  const before = await revenueMonthOverview(month);
  if (before.status === 'closed') throw new LedgerConflictError(`${month} is already closed`);
  if (month >= before.currentMonth) throw new LedgerConflictError('Only a finished month can be closed');
  if (before.earlierOpen.length > 0) throw new LedgerConflictError(`Close ${before.earlierOpen.join(', ')} first`);

  await syncRevenueLedger({ by: `close ${month}` });
  const after = await revenueMonthOverview(month);
  if (after.pendingForMonth.length > 0) {
    throw new LedgerConflictError(`${after.pendingForMonth.length} pending revenue change(s) touch ${month} — decide them first`);
  }
  if (after.unallocated.length > 0) {
    throw new LedgerConflictError(`${after.unallocated.length} booking(s) in ${month} have no apartment — assign them in Beds24 first`);
  }

  const note = input.note.trim() || null;
  await db.execute(sql`
    WITH n AS (
      SELECT apartment, sum(gbv) gbv, sum(ota_commission) com, sum(payment_fee) fee,
             count(*) FILTER (WHERE stay_night) nights
      FROM revenue_nights WHERE month = ${month} GROUP BY apartment
    ), a AS (
      SELECT apartment, sum(gbv) gbv, sum(ota_commission) com, sum(payment_fee) fee
      FROM revenue_adjustments WHERE booked_month = ${month} GROUP BY apartment
    ), t AS (
      SELECT coalesce(jsonb_object_agg(x.apartment, jsonb_build_object(
               'gbv', x.gbv, 'otaCommission', x.com, 'paymentFee', x.fee,
               'netSales', x.gbv - x.com - x.fee, 'stayNights', x.nights, 'adjustments', x.adj)), '{}'::jsonb) AS totals
      FROM (
        SELECT coalesce(n.apartment, a.apartment) AS apartment,
               coalesce(n.gbv, 0) + coalesce(a.gbv, 0) AS gbv,
               coalesce(n.com, 0) + coalesce(a.com, 0) AS com,
               coalesce(n.fee, 0) + coalesce(a.fee, 0) AS fee,
               coalesce(n.nights, 0) AS nights,
               coalesce(a.gbv, 0) AS adj
        FROM n FULL OUTER JOIN a ON a.apartment = n.apartment
      ) x
    )
    INSERT INTO revenue_months (month, status, closed_at, closed_by, note, totals, checksum)
    SELECT ${month}, 'closed', now(), ${by}, ${note}, t.totals, md5(t.totals::text) FROM t
  `);
  return revenueMonthOverview(month);
}
