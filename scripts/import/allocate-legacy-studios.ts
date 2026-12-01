/**
 * Place the pre-Beds24 one-room Deluxe-studio stays ("1KK Deluxe Studios") in
 * K.203 / K.202 — Patrik's rule (2026-12-01): the first booking goes to K.203,
 * a booking that overlaps one already there goes to K.202. See
 * `allocateDeluxeStudios` in utils/legacyReservations.ts.
 *
 *   npx tsx scripts/import/allocate-legacy-studios.ts           # dry run: prints the allocation
 *   npx tsx scripts/import/allocate-legacy-studios.ts --apply   # writes it to bookings_mirror
 *
 * Fixed around: every non-cancelled booking or blackout already on K.202,
 * K.203 or both (Airbnb listings, "Twins" bookings, the first Beds24 stays).
 * Only `legacy-import` rows still on "1KK Deluxe Studios" are written; the
 * allocation is recorded in raw.legacy.studioAllocation, and the legacy import
 * keeps it on a re-run. Run the revenue ledger sync afterwards so the ledger
 * follows (scripts/revenue-ledger-sync.ts) — before the months are closed.
 */
import '../_loadEnv';
import type { BatchItem } from 'drizzle-orm/batch';
import { sql } from 'drizzle-orm';
import { db } from '../../lib/db';
import { allocateDeluxeStudios, type DeluxeStudio, type OccupiedSpan, type StudioStay } from '../../utils/legacyReservations';

const VR = '1KK Deluxe Studios';
const RULE = 'first booked → K.203, an overlapping one → K.202 (Patrik, 2026-12-01)';
const APPLY = process.argv.includes('--apply');

type Row = {
  rn: string;
  source: string;
  room: string;
  linked_rooms: string[] | null;
  ci: string;
  co: string;
  booked: string | null;
  booked_at: string | null;
  cancelled: boolean;
  blackout: boolean;
  price: string;
};

async function main() {
  const rows = ((await db.execute(sql`
    SELECT reservation_number AS rn, source, room, linked_rooms,
           check_in_date::text AS ci, check_out_date::text AS co,
           reservation_date::text AS booked,
           to_char(booking_timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS booked_at,
           is_cancelled AS cancelled, is_blackout AS blackout, price::text AS price
    FROM bookings_mirror
    WHERE check_in_date IS NOT NULL AND check_out_date IS NOT NULL
  `)) as unknown as { rows: Row[] }).rows;

  const targets = rows.filter((r) => r.source === 'legacy-import' && r.room === VR);
  if (targets.length === 0) {
    console.log('Nothing to place: no pre-Beds24 stay is on "1KK Deluxe Studios".');
    return;
  }
  const from = targets.reduce((m, r) => (r.ci < m ? r.ci : m), targets[0].ci);
  const to = targets.reduce((m, r) => (r.co > m ? r.co : m), targets[0].co);

  const fixed: OccupiedSpan[] = [];
  const unplacedOthers: string[] = [];
  for (const r of rows) {
    if (r.cancelled || r.co <= from || r.ci >= to) continue;
    if (targets.some((t) => t.rn === r.rn)) continue;
    const rooms = new Set<string>([...(r.linked_rooms ?? []), ...r.room.split(' + ')]);
    for (const room of rooms) {
      if (room === 'K.202' || room === 'K.203') fixed.push({ room: room as DeluxeStudio, checkIn: r.ci, checkOut: r.co });
    }
    if (rooms.has(VR)) unplacedOthers.push(`${r.rn} ${r.ci}→${r.co}`);
  }
  if (unplacedOthers.length) {
    console.log(`⚠ Non-cancelled bookings on "${VR}" that are NOT pre-Beds24 (left alone): ${unplacedOthers.join(', ')}`);
  }

  const stays: StudioStay[] = targets.map((r) => ({
    reservationNumber: r.rn,
    checkIn: r.ci,
    checkOut: r.co,
    bookedAt: r.booked_at ?? r.booked ?? r.ci,
    cancelled: r.cancelled,
  }));
  const allocation = allocateDeluxeStudios(stays, fixed);

  console.log(`Fixed around ${fixed.length} stays already on K.202 / K.203 (${from} → ${to}).\n`);
  console.log('Booking              Stay                       Booked             Price    → Studio   Note');
  const sorted = [...targets].sort((a, b) => (a.ci === b.ci ? a.rn.localeCompare(b.rn) : a.ci.localeCompare(b.ci)));
  for (const r of sorted) {
    const a = allocation.get(r.rn)!;
    const note = r.cancelled
      ? 'cancelled — no nights, room only for the record'
      : a.room !== a.preferred
        ? `rule alone gives ${a.preferred}, which double-books a studio — the only fit around the fixed stays`
        : '';
    console.log(
      `${r.rn.padEnd(20)} ${r.ci} → ${r.co}   ${(r.booked_at ?? r.booked ?? '').slice(0, 16).padEnd(17)} ${String(Math.round(Number(r.price))).padStart(6)}   → ${a.room}    ${note}`,
    );
  }
  const live = targets.filter((r) => !r.cancelled);
  const n203 = live.filter((r) => allocation.get(r.rn)!.room === 'K.203').length;
  console.log(`\n${live.length} stays: K.203 ${n203} · K.202 ${live.length - n203}; ${targets.length - live.length} cancelled → K.203.`);

  if (!APPLY) {
    console.log('\nDry run — nothing written. Re-run with --apply to write.');
    return;
  }
  const at = new Date().toISOString();
  const statements = targets.map((r) => {
    const a = allocation.get(r.rn)!;
    const note = { room: a.room, preferred: a.preferred, rule: RULE, allocatedAt: at };
    return db.execute(sql`
      UPDATE bookings_mirror
      SET room = ${a.room},
          linked_rooms = NULL,
          is_unallocated_vr = false,
          raw = jsonb_set(coalesce(raw, '{}'::jsonb), '{legacy,studioAllocation}', ${JSON.stringify(note)}::jsonb, true)
      WHERE reservation_number = ${r.rn} AND source = 'legacy-import' AND room = ${VR}
    `);
  }) as unknown as BatchItem<'pg'>[];
  await db.batch(statements as [BatchItem<'pg'>, ...BatchItem<'pg'>[]]);
  const left = ((await db.execute(sql`SELECT count(*)::int AS n FROM bookings_mirror WHERE source = 'legacy-import' AND room = ${VR}`)) as unknown as { rows: { n: number }[] }).rows[0].n;
  console.log(`\n✅ Written ${targets.length} rows. Pre-Beds24 stays still on "${VR}": ${left}. Now run scripts/revenue-ledger-sync.ts.`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
