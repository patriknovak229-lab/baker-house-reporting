/**
 * Postgres repository for the revenue ledger (lib/db/schema/revenueLedger.ts;
 * plan in docs/durable-revenue-plan.md). Server-only.
 *
 * P1 scope: building the ledger from the bookings archive and the one-time
 * backfill write. The close register, change detection and readers come in
 * later phases.
 */
import { createHash } from 'node:crypto';
import type { BatchItem } from 'drizzle-orm/batch';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { revenueBasis, revenueNights } from '@/lib/db/schema';
import type { RevenueBasisInsert, RevenueNightInsert } from '@/lib/db/schema/revenueLedger';
import type { Reservation } from '@/types/reservation';
import {
  canonicalJson,
  earnsRevenue,
  emptyTotals,
  addNight,
  ledgerNightsFor,
  revenueBasisInputs,
  type LedgerNight,
  type RevenueBasisInputs,
} from '@/utils/revenueLedger';

export function hashRevenueInputs(inputs: RevenueBasisInputs): string {
  return createHash('sha256').update(canonicalJson(inputs)).digest('hex');
}

export interface LedgerBuild {
  basis: RevenueBasisInsert[];
  nights: LedgerNight[];
}

/**
 * The full ledger for a reservation set, version 1 of every booking's basis.
 * Blackouts get no basis (they never carry money); every other booking does —
 * including plain cancellations with no rows, so a later fee or reinstatement
 * has a "before" to be compared against.
 */
export function buildLedger(reservations: Reservation[], opts: { reason: string; createdBy: string }): LedgerBuild {
  const basis: RevenueBasisInsert[] = [];
  const nights: LedgerNight[] = [];
  const seen = new Set<string>();
  for (const r of reservations) {
    if (r.isBlackout) continue;
    if (seen.has(r.reservationNumber)) {
      throw new Error(`buildLedger: ${r.reservationNumber} appears twice in the reservation set`);
    }
    seen.add(r.reservationNumber);
    const rows = earnsRevenue(r) ? ledgerNightsFor(r) : [];
    const t = rows.reduce(addNight, emptyTotals());
    const inputs = revenueBasisInputs(r);
    basis.push({
      reservationNumber: r.reservationNumber,
      version: 1,
      inputs,
      inputsHash: hashRevenueInputs(inputs),
      gbv: String(t.gbv),
      otaCommission: String(t.otaCommission),
      paymentFee: String(t.paymentFee),
      reason: opts.reason,
      createdBy: opts.createdBy,
    });
    nights.push(...rows);
  }
  return { basis, nights };
}

function toNightInsert(n: LedgerNight, basisVersion: number): RevenueNightInsert {
  return {
    reservationNumber: n.reservationNumber,
    apartment: n.apartment,
    stayDate: n.stayDate,
    month: n.month,
    channel: n.channel,
    kind: n.kind,
    stayNight: n.stayNight,
    gbv: String(n.gbv),
    otaCommission: String(n.otaCommission),
    paymentFee: String(n.paymentFee),
    basisVersion,
  };
}

const CHUNK = 300;
function chunk<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

export async function countLedgerRows(): Promise<{ basis: number; nights: number }> {
  const [b, n] = await Promise.all([
    db.select({ c: sql<number>`count(*)::int` }).from(revenueBasis),
    db.select({ c: sql<number>`count(*)::int` }).from(revenueNights),
  ]);
  return { basis: b[0]?.c ?? 0, nights: n[0]?.c ?? 0 };
}

/**
 * The one-time backfill: every basis row and every night in ONE batch (a
 * single transaction on neon-http), so a failure leaves nothing half-written.
 * Refuses to run when the ledger already holds anything — basis rows are
 * append-only, so a second backfill would have to be a new version, not a
 * re-run.
 */
export async function writeLedgerBackfill(build: LedgerBuild): Promise<{ basis: number; nights: number }> {
  const existing = await countLedgerRows();
  if (existing.basis > 0 || existing.nights > 0) {
    throw new Error(
      `Revenue ledger already holds ${existing.basis} basis rows and ${existing.nights} nights — the backfill runs once.`,
    );
  }
  const statements: BatchItem<'pg'>[] = [
    ...chunk(build.basis).map((rows) => db.insert(revenueBasis).values(rows)),
    ...chunk(build.nights.map((n) => toNightInsert(n, 1))).map((rows) => db.insert(revenueNights).values(rows)),
  ];
  if (statements.length === 0) return { basis: 0, nights: 0 };
  await db.batch(statements as [BatchItem<'pg'>, ...BatchItem<'pg'>[]]);
  return { basis: build.basis.length, nights: build.nights.length };
}
