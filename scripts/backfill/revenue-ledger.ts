/**
 * Revenue ledger backfill + parity report (P1 of docs/durable-revenue-plan.md).
 *
 *   npx tsx scripts/backfill/revenue-ledger.ts            # dry run: build + report, writes NOTHING to the DB
 *   npx tsx scripts/backfill/revenue-ledger.ts --write    # one-time write (only after Patrik reviewed the report)
 *
 * Builds the ledger (booking × apartment × night) from the Postgres bookings
 * archive through the exact pipeline Analytics → Apartment performance uses
 * (bookings_mirror.raw → mapToReservation → Stripe fees → mid-stay moves →
 * overlays), then checks it three ways:
 *
 *   A. ledger vs the engine on the same archive (roomsGrossProfit, the function
 *      computeSettlement calls) — must be 0 to the haléř, or --write refuses;
 *   B. ledger vs every ISSUED owner settlement (GBV / commission / fees per
 *      unit-month), with today's live figure alongside, so each difference
 *      shows whether it moved after issuing or differs between archive and cache;
 *   C. ledger vs the live Redis-cache reservations (what Commission and
 *      Performance compute today), per apartment-month, with the bookings that
 *      differ between the two sources.
 *
 * The report goes to private-reports/ (git-ignored — this repo is PUBLIC and
 * the report holds per-apartment revenue).
 */
import '../_loadEnv';

// Production reads these from Postgres; locally they default to frozen Redis.
process.env.READ_CLEANING_DATA = 'postgres';
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';
process.env.STORE_COMMISSION_SETTLEMENTS = 'postgres';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WRITE = process.argv.includes('--write');
const EPS_LEDGER = 0.005; // haléř: ledger vs engine on the same data
const EPS_SHOW = 0.5; // Kč: differences worth listing against other sources

async function main() {
  const { getRedis, mergeGroupedBookings, mapToReservation, attachNonArrivalOverlay } = await import(
    '@/utils/beds24Reservations'
  );
  const { attachRoomSegments } = await import('@/utils/roomSegments');
  const { listMidStayMoveHistory } = await import('@/data-access/roomMoves');
  const perf = await import('@/data-access/analytics/performance');
  const { readAllCommissionSettlements } = await import('@/utils/commissionSettlementsStore');
  const { roomsGrossProfit } = await import('@/utils/commissionCalc');
  const { URBAN_POOL_ROOMS, URBAN_POOL_DIVISOR } = await import('@/utils/commissionConfig');
  const { expandLinkedReservations } = await import('@/utils/expandReservations');
  const { totalsByMonthApartment, emptyTotals } = await import('@/utils/revenueLedger');
  const { buildLedger, writeLedgerBackfill, countLedgerRows } = await import('@/data-access/revenueLedger');
  const { pragueToday } = await import('@/utils/periodUtils');
  type Beds24Booking = import('@/utils/beds24Reservations').Beds24Booking;
  type Reservation = import('@/types/reservation').Reservation;
  type Room = import('@/types/reservation').Room;
  type LedgerTotals = import('@/utils/revenueLedger').LedgerTotals;

  const NO_COSTS = { byDateRoom: {}, subscriptionItems: [], manualCleaningKeys: [], noLaundryKeys: [], dismissedCleaningKeys: [] };
  const today = pragueToday();
  const currentMonth = today.slice(0, 7);

  // ── Build ────────────────────────────────────────────────────────────────
  const [{ reservations: archive, legacyCount }, settlements] = await Promise.all([
    perf.loadArchiveReservations(),
    readAllCommissionSettlements(),
  ]);
  const build = buildLedger(archive, { reason: 'backfill from bookings_mirror', createdBy: 'backfill' });
  const ledger = totalsByMonthApartment(build.nights);
  const get = (month: string, apt: string): LedgerTotals => ledger.get(`${month}|${apt}`) ?? emptyTotals();

  const months = [...new Set(build.nights.map((n) => n.month))].sort();
  const apartments = new Set<string>(build.nights.map((n) => n.apartment));
  for (const p of expandLinkedReservations(archive)) if (!p.isBlackout) apartments.add(p.room);
  const aptList = [...apartments].sort();

  // ── Live cache path (as /api/bookings) ───────────────────────────────────
  let live: Reservation[] | null = null;
  const redis = getRedis();
  if (redis) {
    const cached = (await redis.get<Record<string, Beds24Booking>>('baker:beds24-bookings-cache')) ?? {};
    const raw = Object.values(cached);
    const isCancelled = (b: Beds24Booking) => b.status === 'cancelled' || b.status === 'canceled';
    const grouped = mergeGroupedBookings(raw.filter((b) => !isCancelled(b)).map((b) => ({ ...b })));
    const mapped = [...grouped.map(mapToReservation), ...raw.filter(isCancelled).map(mapToReservation)];
    const moves = await listMidStayMoveHistory();
    live = await attachNonArrivalOverlay(attachRoomSegments(await perf.withStripeFees(mapped), moves));
  }

  const kc = (v: number) => Math.round(v).toLocaleString('cs-CZ');
  const d2 = (v: number) => (Math.abs(v) < 0.005 ? '0' : v.toFixed(2));
  const lines: string[] = [];
  const out = (s = '') => lines.push(s);

  // ── A. ledger vs engine on the archive ───────────────────────────────────
  const aMismatches: string[] = [];
  for (const month of months) {
    for (const apt of aptList) {
      const e = roomsGrossProfit([apt as Room], month, archive, NO_COSTS);
      const l = get(month, apt);
      const dG = l.gbv - e.gbv;
      const dC = l.otaCommission - e.otaCommission;
      const dF = l.paymentFee - e.paymentFees;
      if (Math.abs(dG) > EPS_LEDGER || Math.abs(dC) > EPS_LEDGER || Math.abs(dF) > EPS_LEDGER) {
        aMismatches.push(`| ${month} | ${apt} | ${d2(dG)} | ${d2(dC)} | ${d2(dF)} |`);
      }
    }
  }

  // ── B. ledger vs issued settlements ──────────────────────────────────────
  const issued = [...settlements].sort((a, b) => (a.month === b.month ? a.unitId.localeCompare(b.unitId) : a.month.localeCompare(b.month)));
  const bRows: string[] = [];
  let bDiffs = 0;
  for (const s of issued) {
    const rooms: Room[] = s.mode === 'urban-pool' ? URBAN_POOL_ROOMS : [s.room as Room];
    const div = s.mode === 'urban-pool' ? URBAN_POOL_DIVISOR : 1;
    const l = rooms.reduce(
      (t, r) => {
        const x = get(s.month, r);
        return { gbv: t.gbv + x.gbv / div, ns: t.ns + x.netSales / div };
      },
      { gbv: 0, ns: 0 },
    );
    const lv = live ? roomsGrossProfit(rooms, s.month, live, NO_COSTS) : null;
    const liveGbv = lv ? lv.gbv / div : NaN;
    const liveNs = lv ? lv.netSales / div : NaN;
    const issuedNs = s.netSales;
    const dGbv = l.gbv - s.gbv;
    const dNs = l.ns - issuedNs;
    const differs = Math.abs(dGbv) > EPS_SHOW || Math.abs(dNs) > EPS_SHOW;
    if (differs) bDiffs += 1;
    let cause = '';
    if (differs) {
      const issuedVsLive = lv ? Math.abs(liveGbv - s.gbv) > EPS_SHOW || Math.abs(liveNs - issuedNs) > EPS_SHOW : false;
      const liveVsLedger = lv ? Math.abs(liveGbv - l.gbv) > EPS_SHOW || Math.abs(liveNs - l.ns) > EPS_SHOW : false;
      cause = [issuedVsLive ? 'changed after issue' : '', liveVsLedger ? 'archive ≠ cache' : ''].filter(Boolean).join('; ') || 'see C';
    }
    bRows.push(
      `| ${s.month} | ${s.unitId} | ${kc(s.gbv)} | ${kc(l.gbv)} | ${differs ? `**${d2(dGbv)}**` : '0'} | ${kc(issuedNs)} | ${kc(l.ns)} | ${differs ? `**${d2(dNs)}**` : '0'} | ${lv ? kc(liveGbv) : '—'} | ${cause} |`,
    );
  }

  // ── C. ledger vs live cache ──────────────────────────────────────────────
  const cRows: string[] = [];
  const cMonths = new Set<string>();
  if (live) {
    for (const month of months) {
      for (const apt of aptList) {
        const lv = roomsGrossProfit([apt as Room], month, live, NO_COSTS);
        const l = get(month, apt);
        const dG = l.gbv - lv.gbv;
        const dN = l.netSales - lv.netSales;
        if (Math.abs(dG) > EPS_SHOW || Math.abs(dN) > EPS_SHOW) {
          cMonths.add(month);
          cRows.push(`| ${month} | ${apt} | ${kc(l.gbv)} | ${kc(lv.gbv)} | ${d2(dG)} | ${d2(dN)} |`);
        }
      }
    }
  }
  const bookingDiffs: string[] = [];
  if (live && cMonths.size > 0) {
    const touches = (r: Reservation, m: string) => !r.isBlackout && r.checkInDate.slice(0, 7) <= m && r.checkOutDate >= `${m}-01`;
    const inScope = (r: Reservation) => [...cMonths].some((m) => touches(r, m));
    const a = new Map(archive.filter(inScope).map((r) => [r.reservationNumber, r] as const));
    const b = new Map(live.filter(inScope).map((r) => [r.reservationNumber, r] as const));
    for (const [id, r] of a) if (!b.has(id)) bookingDiffs.push(`| ${id} | archive only | ${r.room} ${r.checkInDate}→${r.checkOutDate} · ${kc(r.price)}${r.isCancelled ? ' · cancelled' : ''} | |`);
    for (const [id, r] of b) if (!a.has(id)) bookingDiffs.push(`| ${id} | cache only | | ${r.room} ${r.checkInDate}→${r.checkOutDate} · ${kc(r.price)}${r.isCancelled ? ' · cancelled' : ''} |`);
    for (const [id, ra] of a) {
      const rb = b.get(id);
      if (!rb) continue;
      const fields: string[] = [];
      if (ra.room !== rb.room) fields.push('room');
      if (ra.checkInDate !== rb.checkInDate || ra.checkOutDate !== rb.checkOutDate) fields.push('dates');
      if (Math.abs(ra.price - rb.price) > 0.5) fields.push('price');
      if (Math.abs(ra.commissionAmount - rb.commissionAmount) > 0.5) fields.push('commission');
      if (Math.abs(ra.paymentChargeAmount - rb.paymentChargeAmount) > 0.5) fields.push('payment fee');
      if (Boolean(ra.isCancelled) !== Boolean(rb.isCancelled)) fields.push('cancelled');
      if (fields.length) {
        const fmt = (r: Reservation) => `${r.room} ${r.checkInDate}→${r.checkOutDate} · ${kc(r.price)} / ${kc(r.commissionAmount)} / ${kc(r.paymentChargeAmount)}${r.isCancelled ? ' · cancelled' : ''}`;
        bookingDiffs.push(`| ${id} | ${fields.join(', ')} | ${fmt(ra)} | ${fmt(rb)} |`);
      }
    }
  }

  // ── Whole-business months ────────────────────────────────────────────────
  const byMonth = new Map<string, LedgerTotals & { bookings: Set<string> }>();
  for (const n of build.nights) {
    const t = byMonth.get(n.month) ?? { ...emptyTotals(), bookings: new Set<string>() };
    t.gbv += n.gbv;
    t.otaCommission += n.otaCommission;
    t.paymentFee += n.paymentFee;
    t.netSales += n.gbv - n.otaCommission - n.paymentFee;
    if (n.stayNight) t.stayNights += 1;
    t.bookings.add(n.reservationNumber);
    byMonth.set(n.month, t);
  }
  const kinds = new Map<string, number>();
  for (const n of build.nights) kinds.set(n.kind, (kinds.get(n.kind) ?? 0) + 1);

  // ── Report ───────────────────────────────────────────────────────────────
  out(`# Revenue ledger — backfill parity report`);
  out();
  out(`Generated ${new Date().toISOString()} (Prague day ${today}) by \`scripts/backfill/revenue-ledger.ts\`${WRITE ? ' --write' : ' (dry run — nothing written)'}.`);
  out(`Plan: docs/durable-revenue-plan.md. This file is git-ignored on purpose (public repo).`);
  out();
  out(`## Summary`);
  out();
  out(`- Archive reservations: **${archive.length}** (${legacyCount} pre-Beds24 legacy). Basis rows to write: **${build.basis.length}** (blackouts skipped).`);
  out(`- Ledger nights: **${build.nights.length}** — ${[...kinds].map(([k, v]) => `${k} ${v}`).join(' · ')}.`);
  out(`- Months with revenue: ${months[0]} … ${months[months.length - 1]}.`);
  out(`- **A. Ledger vs engine on the archive:** ${aMismatches.length === 0 ? '✅ 0 differences (to the haléř)' : `❌ ${aMismatches.length} apartment-months differ`}.`);
  out(`- **B. Ledger vs issued settlements:** ${issued.length} settlements, ${bDiffs === 0 ? '✅ all match' : `**${bDiffs} differ** (decision D7: the ledger keeps today's figures, issued statements stay as sent)`}.`);
  out(`- **C. Ledger vs live cache (what Commission/Performance show today):** ${live ? (cRows.length === 0 ? '✅ 0 differences' : `${cRows.length} apartment-months differ, ${bookingDiffs.length} bookings explain it`) : 'skipped (no Redis)'}.`);
  out();
  out(`## Months the go-live close would freeze (decision D8: Dec 2025 – Oct 2026)`);
  out();
  out(`| Month | Close at go-live | Bookings | Stay nights | GBV | OTA commission | Payment fees | Net sales |`);
  out(`|---|---|---:|---:|---:|---:|---:|---:|`);
  for (const m of months) {
    const t = byMonth.get(m)!;
    const close = m >= '2025-12' && m <= '2026-10' ? 'yes' : m < currentMonth ? 'next (normal close)' : 'open';
    out(`| ${m} | ${close} | ${t.bookings.size} | ${t.stayNights} | ${kc(t.gbv)} | ${kc(t.otaCommission)} | ${kc(t.paymentFee)} | ${kc(t.netSales)} |`);
  }
  out();
  out(`## A. Ledger vs engine on the same archive`);
  out();
  if (aMismatches.length === 0) out(`No differences. Every apartment-month equals \`roomsGrossProfit\` to within 0.005 Kč.`);
  else {
    out(`| Month | Apartment | Δ GBV | Δ commission | Δ fees |`);
    out(`|---|---|---:|---:|---:|`);
    aMismatches.forEach((l) => out(l));
  }
  out();
  out(`## B. Ledger vs issued owner settlements`);
  out();
  out(`Per settlement unit (Urban = pool ÷ 3). "Live" = what Commission computes right now from the Redis cache. Cause: *changed after issue* = live today ≠ issued; *archive ≠ cache* = the two booking sources disagree (see C).`);
  out();
  out(`| Month | Unit | Issued GBV | Ledger GBV | Δ GBV | Issued net sales | Ledger net sales | Δ net sales | Live GBV | Cause |`);
  out(`|---|---|---:|---:|---:|---:|---:|---:|---:|---|`);
  bRows.forEach((l) => out(l));
  out();
  out(`## C. Ledger vs live cache`);
  out();
  if (!live) out(`Skipped — Redis not configured.`);
  else if (cRows.length === 0) out(`No differences above 0.50 Kč.`);
  else {
    out(`Apartment-months above 0.50 Kč. Months older than the cache window show the cache side as missing — that is the ±1-year window, not an error.`);
    out();
    out(`| Month | Apartment | Ledger GBV | Live GBV | Δ GBV | Δ net sales |`);
    out(`|---|---|---:|---:|---:|---:|`);
    cRows.forEach((l) => out(l));
    out();
    out(`### Bookings that differ between archive and cache (in those months)`);
    out();
    out(`| Booking | What differs | Archive | Cache |`);
    out(`|---|---|---|---|`);
    bookingDiffs.forEach((l) => out(l));
  }
  out();

  const dir = join(process.cwd(), 'private-reports');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `revenue-ledger-parity-${today}.md`);
  writeFileSync(file, lines.join('\n'));

  console.log(`archive ${archive.length} (${legacyCount} legacy) · basis ${build.basis.length} · nights ${build.nights.length}`);
  console.log(`A ledger vs engine: ${aMismatches.length} mismatches`);
  console.log(`B vs issued settlements: ${bDiffs} of ${issued.length} differ`);
  console.log(`C vs live cache: ${live ? `${cRows.length} apartment-months, ${bookingDiffs.length} bookings` : 'skipped'}`);
  console.log(`report: ${file}`);

  if (!WRITE) {
    console.log('Dry run — nothing written to the database.');
    return;
  }
  if (aMismatches.length > 0) throw new Error('Refusing to write: the ledger does not equal the engine on the archive (section A).');
  const before = await countLedgerRows();
  console.log(`ledger before: ${before.basis} basis, ${before.nights} nights`);
  const written = await writeLedgerBackfill(build);
  const after = await countLedgerRows();
  console.log(`written: ${written.basis} basis, ${written.nights} nights · ledger now ${after.basis} / ${after.nights}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
