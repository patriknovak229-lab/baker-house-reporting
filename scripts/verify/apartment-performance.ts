/**
 * Cross-check Analytics → Apartment performance against the commission engine.
 *
 *   npx tsx scripts/verify/apartment-performance.ts [YYYY]
 *
 * Builds the reservation set TWO ways and compares Gross Profit per month:
 *   A. the Performance tab's own path — Postgres bookings archive, re-projected;
 *   B. the commission tab's path — the Redis bookings cache, normalised exactly
 *      as /api/bookings does (group merge, map, cancellations, overlays).
 * Same cost bundle for both. Expected:
 *   - each standalone apartment (K.201, K.202, K.203, O.308) equals its
 *     commission `computeSettlement` gross profit;
 *   - K.102 + K.103 + K.106 equals the Urban pool's gross profit (pool ÷3 × 3).
 * A difference means the archive and the cache disagree about a booking (it
 * prints which). Read-only: writes nothing anywhere.
 */
import '../_loadEnv';

// Production reads these from Postgres; locally they default to frozen Redis.
process.env.READ_CLEANING_DATA = 'postgres';
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';
process.env.STORE_COMMISSION_SETTLEMENTS = 'postgres';

async function main() {
  const year = process.argv[2] ?? String(new Date().getFullYear());
  const { getRedis, mergeGroupedBookings, mapToReservation, attachNonArrivalOverlay } = await import(
    '@/utils/beds24Reservations'
  );
  const { attachRoomSegments } = await import('@/utils/roomSegments');
  const { listMidStayMoveHistory } = await import('@/data-access/roomMoves');
  const perf = await import('@/data-access/analytics/performance');
  const { readAllCommissionSettlements } = await import('@/utils/commissionSettlementsStore');
  const { computeSettlement, roomsGrossProfit } = await import('@/utils/commissionCalc');
  const { ANNUAL_UNITS, COMMISSION_UNITS } = await import('@/utils/commissionConfig');
  const { pragueToday } = await import('@/utils/periodUtils');
  type Beds24Booking = import('@/utils/beds24Reservations').Beds24Booking;

  // ── A: archive path ──
  const [{ reservations: archive, legacyCount }, costs, settlements] = await Promise.all([
    perf.loadArchiveReservations(),
    perf.loadCostBundle(),
    readAllCommissionSettlements(),
  ]);
  const data = perf.buildPerformanceData({
    reservations: archive,
    costs,
    settlements,
    investments: { rooms: {} },
    todayIso: pragueToday(),
    legacyCount,
  });

  // ── B: Redis cache path (as /api/bookings) ──
  const redis = getRedis();
  if (!redis) throw new Error('Redis not configured');
  const cached = (await redis.get<Record<string, Beds24Booking>>('baker:beds24-bookings-cache')) ?? {};
  const raw = Object.values(cached);
  const isCancelled = (b: Beds24Booking) => b.status === 'cancelled' || b.status === 'canceled';
  const grouped = mergeGroupedBookings(raw.filter((b) => !isCancelled(b)).map((b) => ({ ...b })));
  const mapped = [...grouped.map(mapToReservation), ...raw.filter(isCancelled).map(mapToReservation)];
  const moves = await listMidStayMoveHistory();
  const live = await attachNonArrivalOverlay(attachRoomSegments(await perf.withStripeFees(mapped), moves));
  console.log(`archive: ${archive.length} reservations (${legacyCount} legacy) · cache: ${live.length}`);

  const months = data.months.filter((m) => m.startsWith(`${year}-`) && m <= data.throughMonth);
  const cell = (room: string, month: string) =>
    data.rooms.find((r) => r.room === room)!.cells[data.months.indexOf(month)];
  const kc = (v: number) => Math.round(v).toLocaleString('cs-CZ');

  let mismatches = 0;
  const report: string[] = [];
  for (const month of months) {
    // Standalone apartments: performance cell vs commission settlement.
    for (const unit of ANNUAL_UNITS.filter((u) => u.mode === 'standalone')) {
      const a = cell(unit.room, month).grossProfit;
      const b = computeSettlement({ ...unit, bhaOwned: true }, month, live, costs).grossProfit;
      if (Math.abs(a - b) > 1) {
        mismatches += 1;
        report.push(`${month} ${unit.room}: performance ${kc(a)} vs commission ${kc(b)} (Δ ${kc(a - b)})`);
      }
    }
    // Urban: Σ three rooms vs pool.
    const urbanUnit = COMMISSION_UNITS.find((u) => u.mode === 'urban-pool')!;
    const pool = computeSettlement(urbanUnit, month, live, costs).grossProfit * 3;
    const sum = ['K.102', 'K.103', 'K.106'].reduce((s, r) => s + cell(r, month).grossProfit, 0);
    if (Math.abs(pool - sum) > 1) {
      mismatches += 1;
      report.push(`${month} Urban: Σ rooms ${kc(sum)} vs pool ${kc(pool)} (Δ ${kc(sum - pool)})`);
    }
    // Same source, same engine: Σ rooms must equal the pool on the archive too.
    const poolArchive = roomsGrossProfit(['K.102', 'K.103', 'K.106'], month, archive, costs).grossProfit;
    if (Math.abs(poolArchive - sum) > 1) {
      mismatches += 1;
      report.push(`${month} Urban (archive only): Σ rooms ${kc(sum)} vs pool ${kc(poolArchive)}`);
    }
  }

  console.log(`\nMonths checked: ${months.join(', ')}`);
  console.log(report.length ? report.join('\n') : 'All gross profit figures match.');

  // Bookings in one source but not the other, for diagnosing a mismatch.
  if (mismatches > 0) {
    const inRange = (r: { checkOutDate: string; checkInDate: string; isBlackout?: boolean }) =>
      !r.isBlackout && r.checkOutDate >= `${year}-01-01` && r.checkInDate <= `${year}-12-31`;
    const a = new Map(archive.filter(inRange).map((r) => [r.reservationNumber, r] as const));
    const b = new Map(live.filter(inRange).map((r) => [r.reservationNumber, r] as const));
    for (const [id, r] of a) if (!b.has(id) && !id.startsWith('LG-')) console.log(`  archive only: ${id} ${r.room} ${r.checkInDate}→${r.checkOutDate} ${r.price} cancelled=${r.isCancelled}`);
    for (const [id, r] of b) if (!a.has(id)) console.log(`  cache only:   ${id} ${r.room} ${r.checkInDate}→${r.checkOutDate} ${r.price} cancelled=${r.isCancelled}`);
    for (const [id, ra] of a) {
      const rb = b.get(id);
      if (!rb) continue;
      if (ra.room !== rb.room || Math.abs(ra.price - rb.price) > 0.5 || ra.checkOutDate !== rb.checkOutDate || ra.isCancelled !== rb.isCancelled) {
        console.log(`  differs: ${id} archive ${ra.room} ${ra.checkInDate}→${ra.checkOutDate} ${ra.price} c=${ra.isCancelled} | cache ${rb.room} ${rb.checkInDate}→${rb.checkOutDate} ${rb.price} c=${rb.isCancelled}`);
      }
    }
  }

  // A compact per-room view of the year, for eyeballing.
  console.log('\nOperational profit / gross profit per apartment (reliable months ✓):');
  for (const r of data.rooms) {
    const line = months
      .map((m) => {
        const c = cell(r.room, m);
        return `${m.slice(5)}${c.reliable ? '✓' : ' '} ${kc(c.operationalProfit)}/${kc(c.grossProfit)}`;
      })
      .join(' | ');
    console.log(`${r.room.padEnd(6)} ${line}`);
  }
  for (const u of data.unallocated) {
    const gbv = u.cells.reduce((s, c) => s + c.gbv, 0);
    console.log(`unallocated ${u.groupId} (${u.label}): GBV ${kc(gbv)} across all history`);
  }
  process.exit(mismatches > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
