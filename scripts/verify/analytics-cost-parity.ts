/**
 * Prove the Analytics tabs count cleaning + laundry the way Commission does.
 *
 *   npx tsx scripts/verify/analytics-cost-parity.ts [YYYY]
 *
 * For every CLOSED month of the year (before the current month):
 *
 *   1. Per apartment, cleaning + laundry must be identical in
 *        - Commission, unpooled  (`roomsGrossProfit([room])` on the bookings as
 *                                 /api/bookings builds them — the Redis cache),
 *        - Apartment performance (`buildPerformanceData`, Postgres archive),
 *        - the Costs tab         (`readCosts` → costByRoom, no filters).
 *
 * Over the closed part of the year:
 *
 *   2. Costs tab, channel filter: Σ over every channel of each channel-filtered
 *      cost line (cleaning, laundry, consumables, wear & tear, misc,
 *      subscriptions) equals the unfiltered line — a stay's turnover lands on
 *      its own channel, room costs are shared by nights sold, and nothing is
 *      lost or counted twice.
 *
 *   3. Occupancy spreads a stay's turnover over its nights, so its month totals
 *      differ from the checkout-date months above BY DESIGN. Over the period:
 *        Occupancy stay costs = checkout-date costs (Costs tab, excl. subscriptions)
 *                               − turnover of stays checking out inside it that
 *                                 falls on nights before it starts
 *                               + turnover of stays checking out after it that
 *                                 falls on nights inside it.
 *      Holding to the haléř means nothing is lost or counted twice.
 *
 * Read-only: writes nothing anywhere. Exit 1 on any difference.
 */
import '../_loadEnv';

// Production reads these from Postgres; locally they default to frozen Redis.
process.env.READ_CLEANING_DATA = 'postgres';
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';
process.env.STORE_COMMISSION_SETTLEMENTS = 'postgres';

const EPS = 0.005;

async function main() {
  const year = process.argv[2] ?? '2026';
  const { sql } = await import('drizzle-orm');
  const { getRedis, mergeGroupedBookings, mapToReservation, attachNonArrivalOverlay } = await import(
    '@/utils/beds24Reservations'
  );
  const { attachRoomSegments } = await import('@/utils/roomSegments');
  const { listMidStayMoveHistory } = await import('@/data-access/roomMoves');
  const perf = await import('@/data-access/analytics/performance');
  const { readCosts } = await import('@/data-access/analytics/costs');
  const { readOccupancy } = await import('@/data-access/analytics/occupancy');
  const { readLedgerCostCells } = await import('@/data-access/analytics/costCells');
  const { baseCtes, query } = await import('@/data-access/analytics/shared');
  const { readAllCommissionSettlements } = await import('@/utils/commissionSettlementsStore');
  const { monthRange, roomsGrossProfit } = await import('@/utils/commissionCalc');
  const { ANNUAL_UNITS } = await import('@/utils/commissionConfig');
  const { pragueToday } = await import('@/utils/periodUtils');
  type Beds24Booking = import('@/utils/beds24Reservations').Beds24Booking;

  const today = pragueToday();
  const kc = (v: number) => (Math.round(v * 100) / 100).toLocaleString('cs-CZ');
  const rooms = ANNUAL_UNITS.map((u) => u.room);
  const failures: string[] = [];

  // ── Inputs ──
  const [{ reservations: archive, legacyCount }, costs, settlements, ledger] = await Promise.all([
    perf.loadArchiveReservations(),
    perf.loadCostBundle(),
    readAllCommissionSettlements(),
    readLedgerCostCells(),
  ]);
  if (!ledger) throw new Error('cost engine unavailable (Redis not configured)');
  if (!ledger.ledger) throw new Error('cleaning-event ledger unreadable — this check needs it');
  const perfData = perf.buildPerformanceData({
    reservations: archive,
    costs,
    settlements,
    investments: { rooms: {} },
    todayIso: today,
    legacyCount,
  });

  // Commission's bookings, built exactly as /api/bookings does.
  const redis = getRedis();
  if (!redis) throw new Error('Redis not configured');
  const cached = (await redis.get<Record<string, Beds24Booking>>('baker:beds24-bookings-cache')) ?? {};
  const raw = Object.values(cached);
  const isCancelled = (b: Beds24Booking) => b.status === 'cancelled' || b.status === 'canceled';
  const grouped = mergeGroupedBookings(raw.filter((b) => !isCancelled(b)).map((b) => ({ ...b })));
  const mapped = [...grouped.map(mapToReservation), ...raw.filter(isCancelled).map(mapToReservation)];
  const live = await attachNonArrivalOverlay(
    attachRoomSegments(await perf.withStripeFees(mapped), await listMidStayMoveHistory()),
  );

  const months = perfData.months.filter((m) => m.startsWith(`${year}-`) && m < today.slice(0, 7));
  if (months.length === 0) throw new Error(`no closed months in ${year}`);
  const periodFrom = monthRange(months[0]).start;
  const periodTo = monthRange(months[months.length - 1]).end;
  const perfCell = (room: string, month: string) =>
    perfData.rooms.find((r) => r.room === room)!.cells[perfData.months.indexOf(month)];

  // ── 1. Per apartment, per closed month ──
  console.log(`1. Cleaning + laundry per apartment (Commission unpooled = Apartment performance = Costs tab)\n`);
  console.log(`month    ${rooms.map((r) => r.padStart(10)).join(' ')}`);
  for (const month of months) {
    const range = monthRange(month);
    const tab = await readCosts({ from: range.start, to: range.end, rooms: [], channels: [] }, today);
    const line: string[] = [];
    for (const room of rooms) {
      const c = roomsGrossProfit([room], month, live, costs);
      const commission = c.cleaning + c.laundry;
      const p = perfCell(room, month);
      const performance = p.cleaning + p.laundry;
      const t = tab.costByRoom.find((r) => r.room === room)?.costs;
      const costsTab = (t?.cleaning ?? 0) + (t?.laundry ?? 0);
      const same = Math.abs(commission - performance) < EPS && Math.abs(commission - costsTab) < EPS;
      if (!same) {
        failures.push(
          `${month} ${room}: commission ${kc(commission)} · performance ${kc(performance)} · costs tab ${kc(costsTab)}`,
        );
      }
      line.push(`${Math.round(commission).toLocaleString('cs-CZ')}${same ? '✓' : '✗'}`.padStart(10));
    }
    console.log(`${month}  ${line.join(' ')}`);
  }

  // ── 2. Channel filter partitions the cost side ──
  const period = { from: periodFrom, to: periodTo, rooms: [] as string[], channels: [] as string[] };
  const unfiltered = await readCosts(period, today);
  const channels = (
    await query<{ channel: string }>(sql`SELECT DISTINCT channel FROM bookings_mirror WHERE channel IS NOT NULL`)
  ).map((r) => r.channel);
  const nullChannelNights = (
    await query<{ n: number }>(sql`
      ${baseCtes(period)}
      SELECT COUNT(*)::int AS n FROM nights
      WHERE nights.channel IS NULL AND nights.stay_date BETWEEN ${periodFrom}::date AND ${periodTo}::date
    `)
  )[0]?.n ?? 0;
  if (nullChannelNights > 0) failures.push(`${nullChannelNights} sold nights carry no channel — their share of room costs has no channel`);
  type Line = 'cleaning' | 'laundry' | 'consumables' | 'wearTear' | 'misc' | 'subscriptions';
  const lines: Line[] = ['cleaning', 'laundry', 'consumables', 'wearTear', 'misc', 'subscriptions'];
  const sums: Record<Line, number> = { cleaning: 0, laundry: 0, consumables: 0, wearTear: 0, misc: 0, subscriptions: 0 };
  const perChannel: string[] = [];
  for (const channel of channels) {
    const r = await readCosts({ ...period, channels: [channel] }, today);
    for (const k of lines) sums[k] += r.totals.costs[k];
    if (r.totals.totalVariableCosts > 0) perChannel.push(`${channel} ${kc(r.totals.totalVariableCosts)}`);
  }
  console.log(`\n2. Channel filter, ${periodFrom} → ${periodTo}: Σ over channels = unfiltered, per cost line`);
  for (const k of lines) {
    const total = unfiltered.totals.costs[k];
    const ok = Math.abs(sums[k] - total) < EPS;
    console.log(`   ${ok ? '✓' : '✗'} ${k.padEnd(13)} Σ channels ${kc(sums[k]).padStart(12)}   unfiltered ${kc(total).padStart(12)}`);
    if (!ok) failures.push(`channel partition ${k}: Σ ${kc(sums[k])} ≠ ${kc(total)}`);
  }
  console.log(`   per channel (all lines): ${perChannel.join(' · ')}`);

  // ── 3. Occupancy: stay-night spread vs checkout date ──
  // Occupancy costs nights only from the month cost logging began
  // (profitCoverage.costsFrom), so the period starts there.
  const occ = await readOccupancy(
    { ...period, from: (await readOccupancy(period, today, 12)).profitCoverage.costsFrom ?? periodFrom },
    today,
    12,
  );
  const occPeriod = { ...period, from: occ.query.from };
  const occByMonth = new Map<string, number>();
  for (const cls of occ.monthly) {
    for (const p of cls.points) {
      occByMonth.set(p.month, (occByMonth.get(p.month) ?? 0) + (p.slice.profit?.stayCosts ?? 0));
    }
  }
  const checkoutTab = await readCosts(occPeriod, today);
  const stayCost = (x: { cleaning: number; laundry: number; consumables: number; wearTear: number; misc: number }) =>
    x.cleaning + x.laundry + x.consumables + x.wearTear + x.misc;
  console.log(`\n3. Occupancy (spread over stay nights) vs checkout date, ${occPeriod.from} → ${occPeriod.to}`);
  console.log(`   month    occupancy   checkout date   difference`);
  let occTotal = 0;
  for (const m of checkoutTab.monthly) {
    const o = occByMonth.get(m.month) ?? 0;
    const c = stayCost(m.costs);
    occTotal += o;
    console.log(`   ${m.month}  ${kc(o).padStart(10)}  ${kc(c).padStart(14)}  ${kc(o - c).padStart(11)}`);
  }
  const checkoutTotal = stayCost(checkoutTab.totals.costs);

  // The two edges, computed straight from the stays and the engine's cells.
  const turnoverAt = new Map(ledger.cells.map((c) => [`${c.date}|${c.room}`, c.cleaning + c.laundry + c.consumables]));
  const edgeStays = await query<{ room: string; check_in: string; check_out: string; span: number }>(sql`
    ${baseCtes(occPeriod)}
    SELECT alloc.room, alloc.check_in_date::text AS check_in, alloc.check_out_date::text AS check_out,
           alloc.span_nights::int AS span
    FROM alloc
    WHERE alloc.is_cancelled = false AND alloc.is_blackout = false AND alloc.span_nights > 0
      AND alloc.check_out_date >= ${occPeriod.from}::date
      AND alloc.check_in_date  <= ${occPeriod.to}::date
  `);
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  const fromDay = day(occPeriod.from);
  const endDay = day(occPeriod.to) + 1;
  let carryOut = 0;
  let carryIn = 0;
  const shared = new Map<string, number>();
  for (const s of edgeStays) {
    const key = `${s.check_out}|${s.room}`;
    shared.set(key, (shared.get(key) ?? 0) + 1);
    const t = turnoverAt.get(key) ?? 0;
    if (!t) continue;
    const ci = day(s.check_in);
    const co = day(s.check_out);
    if (co < endDay) carryOut += (t * Math.max(0, Math.min(co, fromDay) - ci)) / s.span;
    else carryIn += (t * Math.max(0, Math.min(co, endDay) - Math.max(ci, fromDay))) / s.span;
  }
  const doubled = [...shared.entries()].filter(([k, n]) => n > 1 && turnoverAt.get(k));
  const expected = checkoutTotal - carryOut + carryIn;
  console.log(`   period: occupancy ${kc(occTotal)} · checkout date ${kc(checkoutTotal)}`);
  console.log(`   − ${kc(carryOut)} turnover of stays checking out in the period, on nights before it`);
  console.log(`   + ${kc(carryIn)} turnover of stays checking out after it, on nights inside it`);
  const occOk = Math.abs(occTotal - expected) < EPS;
  console.log(`   ${occOk ? '✓' : '✗'} occupancy = checkout date − carry-out + carry-in (${kc(expected)})`);
  if (!occOk) failures.push(`occupancy: ${kc(occTotal)} ≠ ${kc(expected)} (Δ ${kc(occTotal - expected)})`);
  if (doubled.length > 0) {
    failures.push(`occupancy: ${doubled.length} checkout cell(s) shared by two stays: ${doubled.map(([k]) => k).join(', ')}`);
  }

  console.log(failures.length ? `\nDIFFERENCES:\n${failures.join('\n')}` : '\nAll checks hold.');
  process.exit(failures.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
