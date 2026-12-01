/**
 * Read the CLEANING APP's data from Postgres (`cleaning.*` schema).
 *
 * baker-house-cleaning has migrated these three domains out of Redis. While it
 * runs in `dual` mode both stores hold identical data and this app can read
 * either; once it flips to `postgres` the Redis keys freeze and this becomes
 * the only correct source. Reading Redis after that point would silently serve
 * stale cost data into the P&L — the same failure that hit reservation
 * overrides, except the symptom would be wrong numbers rather than a missing
 * icon.
 *
 * Both apps share one Neon database and are separated by schema:
 *   public.*    → this app          cleaning.*  → baker-house-cleaning
 *
 * WHY RAW SQL, NOT DRIZZLE TABLES: `lib/db/schema/index.ts` is drizzle-kit's
 * desired-state input and `drizzle.config.ts` pins `schemaFilter: ['public']`.
 * Declaring cleaning's tables there would make `db:generate` emit DDL against
 * tables another app owns and migrates. Fully-qualified raw SQL reads them
 * without ever entering drizzle-kit's model — the mirror image of how the
 * cleaning app reads `public.reservation_overrides`.
 *
 * READ-ONLY. The cleaning app owns these tables' shape and lifecycle.
 *
 * The returned shapes are byte-identical to what the Redis keys held, so
 * /api/variable-costs consumes them without any change to its cost logic.
 */
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

/** Nested: date → roomId → cleanerId (was `baker:cleaning-assignments`). */
export type CleaningAssignmentsNested = Record<string, Record<string, string>>;
/** Flat: "date|roomId" → providerId | null (was `baker:laundry-assignments`). */
export type LaundryAssignmentsFlat = Record<string, string | null>;

export interface CleaningConsumableEntry {
  id: string;
  date: string;
  roomId: string;
  amount: number;
  reservationNumber?: string;
}

function rowsOf<T>(result: unknown): T[] {
  // neon-http returns { rows, fields, ... }; tolerate a bare array too.
  if (Array.isArray(result)) return result as T[];
  return (((result as { rows?: unknown[] })?.rows ?? []) as T[]);
}

/** Who cleans which room on which day. Unassigned cells are simply absent. */
export async function readCleaningAssignmentsPg(): Promise<CleaningAssignmentsNested> {
  const res = await db.execute(
    sql`SELECT date::text AS date, room_id, cleaner_id FROM cleaning.cleaning_assignments`,
  );
  const nested: CleaningAssignmentsNested = {};
  for (const r of rowsOf<{ date: string; room_id: string; cleaner_id: string }>(res)) {
    if (!r?.date || !r.room_id || !r.cleaner_id) continue;
    if (!nested[r.date]) nested[r.date] = {};
    nested[r.date][r.room_id] = r.cleaner_id;
  }
  return nested;
}

/**
 * Laundry provider per cleaning. Explicit nulls are preserved: a cleared
 * provider is a present key with a null value, distinct from a key never set.
 * The consumer skips falsy values either way, but the shapes must match for
 * parity checking to mean anything.
 */
export async function readLaundryAssignmentsPg(): Promise<LaundryAssignmentsFlat> {
  const res = await db.execute(
    sql`SELECT date::text AS date, room_id, provider_id FROM cleaning.laundry_assignments`,
  );
  const flat: LaundryAssignmentsFlat = {};
  for (const r of rowsOf<{ date: string; room_id: string; provider_id: string | null }>(res)) {
    if (!r?.date || !r.room_id) continue;
    flat[`${r.date}|${r.room_id}`] = r.provider_id ?? null;
  }
  return flat;
}

/**
 * Consumable cost entries. `amount` is unbounded numeric in Postgres and comes
 * back as a string — Number() it here so the cost maths is untouched.
 *
 * NOTE: this app buckets consumables by (date, roomId), NOT by
 * reservationNumber — attributing by reservation silently dropped multi-room
 * bookings (fix f4d1afb). reservationNumber is carried for traceability only.
 */
export async function readConsumableEntriesPg(): Promise<CleaningConsumableEntry[]> {
  const res = await db.execute(
    sql`SELECT id, date::text AS date, room_id, amount, reservation_number
        FROM cleaning.consumable_entries
        ORDER BY created_at, id`,
  );
  const out: CleaningConsumableEntry[] = [];
  for (const r of rowsOf<{
    id: string;
    date: string;
    room_id: string;
    amount: string | number;
    reservation_number: string | null;
  }>(res)) {
    if (!r?.id || !r.date || !r.room_id) continue;
    const entry: CleaningConsumableEntry = {
      id: r.id,
      date: r.date,
      roomId: r.room_id,
      amount: Number(r.amount) || 0,
    };
    if (r.reservation_number != null) entry.reservationNumber = r.reservation_number;
    out.push(entry);
  }
  return out;
}

// ── Frozen costs (cleaning app stores them on each row since 2026-12) ────────
//
// The cleaning app now prices a cleaning / laundry run WHEN IT IS WRITTEN, at
// the cleaner fee / laundry per-set price valid on that date (effective-dated
// rate history in cleaning.rate_changes), and stores the result on the row.
// Reading the stored amount is what stops a later price edit from re-pricing
// history. A row without an amount (none expected after the 2026-12 backfill)
// falls back to the rate card in the engine.

/** "date|roomId" → frozen cleaner fee (Kč). Only rows that carry one. */
export async function readCleaningAssignmentCostsPg(): Promise<Record<string, number>> {
  const res = await db.execute(
    sql`SELECT date::text AS date, room_id, amount FROM cleaning.cleaning_assignments WHERE amount IS NOT NULL`,
  );
  const out: Record<string, number> = {};
  for (const r of rowsOf<{ date: string; room_id: string; amount: string | number }>(res)) {
    if (!r?.date || !r.room_id) continue;
    const n = Number(r.amount);
    if (Number.isFinite(n)) out[`${r.date}|${r.room_id}`] = n;
  }
  return out;
}

/** "date|roomId" → frozen laundry cost (Kč) and the sets it covered. */
export async function readLaundryAssignmentCostsPg(): Promise<Record<string, { amount: number; sets: number | null }>> {
  const res = await db.execute(
    sql`SELECT date::text AS date, room_id, amount, sets FROM cleaning.laundry_assignments WHERE amount IS NOT NULL`,
  );
  const out: Record<string, { amount: number; sets: number | null }> = {};
  for (const r of rowsOf<{ date: string; room_id: string; amount: string | number; sets: string | number | null }>(res)) {
    if (!r?.date || !r.room_id) continue;
    const amount = Number(r.amount);
    if (!Number.isFinite(amount)) continue;
    const sets = r.sets == null ? null : Number(r.sets);
    out[`${r.date}|${r.room_id}`] = { amount, sets: Number.isFinite(sets) ? sets : null };
  }
  return out;
}

// ── Cleaning-event ledger (2026-12) ──────────────────────────────────────────
// cleaning.cleaning_events — written by the cleaning app only. One row per
// cleaning ever seen; a cleaning that stopped happening (cancelled, non-arrival,
// shortened stay, stay link, operator removal …) is marked `removed` with its
// reason instead of disappearing. Only ACTIVE events carry cost, so a change to
// the Beds24 snapshot or an overlay can no longer silently re-cost history.

/** "date|roomId" of every ACTIVE cleaning event; null while the ledger is empty. */
export async function readActiveCleaningEventKeysPg(): Promise<Set<string> | null> {
  const res = await db.execute(
    sql`SELECT date::text AS date, room_id FROM cleaning.cleaning_events WHERE status = 'active'`,
  );
  const rows = rowsOf<{ date: string; room_id: string }>(res);
  if (rows.length === 0) return null;
  return new Set(rows.map((r) => `${r.date}|${r.room_id}`));
}

/**
 * The booking each ACTIVE cleaning event belongs to: "date|roomId" → this
 * app's reservation number (null for a manual cleaning tied to no stay).
 * Returns null while the ledger is empty.
 *
 * This is what lets Analytics attach a cleaning that is NOT on its booking's
 * checkout date — a mid-stay cleaning, a manual cleaning, the room a guest was
 * moved out of — to the stay that caused it, instead of dropping it.
 *
 * The cleaning app records the Beds24 booking of the ROOM it cleaned. For a
 * multi-apartment booking that is the room's own sub-booking (BH-87082815),
 * while this app archives the group once under its master (BH-87082813, with
 * the sub-booking ids in `raw._linkedBookingIds`) — so the id is resolved to
 * the archived reservation here, in the one query.
 */
export async function readActiveCleaningEventBookingsPg(): Promise<Map<string, string | null> | null> {
  const res = await db.execute(sql`
    SELECT e.date::text AS date, e.room_id,
      COALESCE(
        (SELECT b.reservation_number FROM public.bookings_mirror b
          WHERE b.reservation_number = e.reservation_number LIMIT 1),
        (SELECT b.reservation_number FROM public.bookings_mirror b
          WHERE jsonb_typeof(b.raw -> '_linkedBookingIds') = 'array'
            AND b.raw -> '_linkedBookingIds' @> to_jsonb(substring(e.reservation_number FROM '^BH-([0-9]+)$')::bigint)
          LIMIT 1),
        e.reservation_number
      ) AS reservation_number
    FROM cleaning.cleaning_events e
    WHERE e.status = 'active'
  `);
  const rows = rowsOf<{ date: string; room_id: string; reservation_number: string | null }>(res);
  if (rows.length === 0) return null;
  return new Map(rows.map((r) => [`${r.date}|${r.room_id}`, r.reservation_number ?? null]));
}

// ── Cost logs moved out of Redis (2026-12) ───────────────────────────────────
// Each table keeps the cleaning app's original object in `data`, so these
// return exactly what the Redis keys held.

/** Wear & tear (`baker:wear-tear-events`) or misc (`baker:other-cost-events`). */
export async function readCostEventsPg(kind: 'wear-tear' | 'misc'): Promise<unknown[]> {
  const res = await db.execute(
    sql`SELECT data FROM cleaning.cost_events WHERE kind = ${kind} ORDER BY created_at, id`,
  );
  return rowsOf<{ data: unknown }>(res).map((r) => r.data);
}

/** Per-cleaning surcharges / reductions (`baker:cleaning-adjustments`), keyed "date|roomId". */
export async function readCleaningAdjustmentsPg(): Promise<Record<string, unknown>> {
  const res = await db.execute(sql`SELECT date::text AS date, room_id, data FROM cleaning.cleaning_adjustments`);
  const out: Record<string, unknown> = {};
  for (const r of rowsOf<{ date: string; room_id: string; data: unknown }>(res)) {
    if (r?.date && r.room_id) out[`${r.date}|${r.room_id}`] = r.data;
  }
  return out;
}

/** Off-checkout cleanings, incl. any custom price (`baker:manual-cleaning-events`). */
export async function readManualCleaningEventsPg(): Promise<unknown[]> {
  const res = await db.execute(
    sql`SELECT data FROM cleaning.manual_cleaning_events ORDER BY created_at, id`,
  );
  return rowsOf<{ data: unknown }>(res).map((r) => r.data);
}
