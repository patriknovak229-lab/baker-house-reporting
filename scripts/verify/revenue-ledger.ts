/**
 * Compare the STORED revenue ledger with the engine, read-only.
 *
 *   npx tsx scripts/verify/revenue-ledger.ts
 *
 * Reads revenue_nights back from Postgres (sums done in SQL on the exact
 * numeric values) and checks:
 *   1. every booking's nights add up to its current basis totals;
 *   2. per month × apartment, stored nights == roomsGrossProfit on the
 *      bookings archive today (bookings_mirror, same pipeline as the backfill);
 *   3. every issued owner settlement == the stored ledger (Urban pool ÷ 3).
 *
 * Right after the backfill, 2 must be 0. Later, a difference in 2 means the
 * archive moved since the ledger was written — a change P2's detector turns
 * into a reviewable item; this script only lists it.
 */
import '../_loadEnv';

process.env.READ_CLEANING_DATA = 'postgres';
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';
process.env.STORE_COMMISSION_SETTLEMENTS = 'postgres';

const EPS = 0.005;

async function main() {
  const { sql } = await import('drizzle-orm');
  const { db } = await import('@/lib/db');
  const perf = await import('@/data-access/analytics/performance');
  const { roomsGrossProfit } = await import('@/utils/commissionCalc');
  const { readAllCommissionSettlements } = await import('@/utils/commissionSettlementsStore');
  const { URBAN_POOL_ROOMS, URBAN_POOL_DIVISOR } = await import('@/utils/commissionConfig');
  type Room = import('@/types/reservation').Room;

  const NO_COSTS = { byDateRoom: {}, subscriptionItems: [], manualCleaningKeys: [], noLaundryKeys: [], dismissedCleaningKeys: [] };
  const rows = <T,>(r: unknown) => ((r as { rows?: T[] }).rows ?? (r as T[]));

  // 1. nights vs basis totals
  const basisGap = rows<{ reservation_number: string; dg: string; dc: string; df: string }>(
    await db.execute(sql`
      WITH cur AS (
        SELECT DISTINCT ON (reservation_number) reservation_number, version, gbv, ota_commission, payment_fee
        FROM revenue_basis ORDER BY reservation_number, version DESC
      ), n AS (
        SELECT reservation_number, sum(gbv) g, sum(ota_commission) c, sum(payment_fee) f
        FROM revenue_nights GROUP BY reservation_number
      )
      SELECT cur.reservation_number,
             (cur.gbv - coalesce(n.g, 0))::text AS dg,
             (cur.ota_commission - coalesce(n.c, 0))::text AS dc,
             (cur.payment_fee - coalesce(n.f, 0))::text AS df
      FROM cur LEFT JOIN n USING (reservation_number)
      WHERE abs(cur.gbv - coalesce(n.g, 0)) > ${EPS}
         OR abs(cur.ota_commission - coalesce(n.c, 0)) > ${EPS}
         OR abs(cur.payment_fee - coalesce(n.f, 0)) > ${EPS}
    `),
  );
  const orphanNights = rows<{ n: string }>(
    await db.execute(sql`SELECT count(*)::text AS n FROM revenue_nights rn WHERE NOT EXISTS (SELECT 1 FROM revenue_basis b WHERE b.reservation_number = rn.reservation_number)`),
  )[0]?.n;

  // 2. stored nights vs engine on the archive
  const stored = rows<{ month: string; apartment: string; gbv: string; com: string; fee: string; nights: string }>(
    await db.execute(sql`
      SELECT month, apartment, sum(gbv)::text gbv, sum(ota_commission)::text com, sum(payment_fee)::text fee,
             count(*) FILTER (WHERE stay_night)::text nights
      FROM revenue_nights GROUP BY month, apartment ORDER BY month, apartment
    `),
  );
  const ledger = new Map(stored.map((r) => [`${r.month}|${r.apartment}`, { gbv: Number(r.gbv), com: Number(r.com), fee: Number(r.fee) }]));
  const { reservations: archive } = await perf.loadArchiveReservations();
  const months = [...new Set(stored.map((r) => r.month))].sort();
  const apartments = [...new Set(stored.map((r) => r.apartment))].sort();
  const drift: string[] = [];
  for (const m of months) {
    for (const a of apartments) {
      const e = roomsGrossProfit([a as Room], m, archive, NO_COSTS);
      const l = ledger.get(`${m}|${a}`) ?? { gbv: 0, com: 0, fee: 0 };
      if (Math.abs(l.gbv - e.gbv) > EPS || Math.abs(l.com - e.otaCommission) > EPS || Math.abs(l.fee - e.paymentFees) > EPS) {
        drift.push(`${m} ${a}: ledger ${l.gbv.toFixed(2)} vs engine ${e.gbv.toFixed(2)} (Δ ${(l.gbv - e.gbv).toFixed(2)})`);
      }
    }
  }

  // 3. issued settlements vs stored ledger
  const settlements = await readAllCommissionSettlements();
  const settleDiffs: string[] = [];
  for (const s of settlements) {
    const rooms: string[] = s.mode === 'urban-pool' ? URBAN_POOL_ROOMS : [s.room];
    const div = s.mode === 'urban-pool' ? URBAN_POOL_DIVISOR : 1;
    const sum = rooms.reduce(
      (t, r) => {
        const x = ledger.get(`${s.month}|${r}`) ?? { gbv: 0, com: 0, fee: 0 };
        return { gbv: t.gbv + x.gbv / div, com: t.com + x.com / div, fee: t.fee + x.fee / div };
      },
      { gbv: 0, com: 0, fee: 0 },
    );
    if (Math.abs(sum.gbv - s.gbv) > 0.5 || Math.abs(sum.com - s.otaCommission) > 0.5 || Math.abs(sum.fee - s.paymentFees) > 0.5) {
      settleDiffs.push(`${s.month} ${s.unitId}: issued ${s.gbv.toFixed(2)} vs ledger ${sum.gbv.toFixed(2)}`);
    }
  }

  const totals = rows<{ basis: string; bookings: string; nights: string; gbv: string }>(
    await db.execute(sql`SELECT (SELECT count(*) FROM revenue_basis)::text basis,
                                (SELECT count(DISTINCT reservation_number) FROM revenue_nights)::text bookings,
                                (SELECT count(*) FROM revenue_nights)::text nights,
                                (SELECT sum(gbv) FROM revenue_nights)::text gbv`),
  )[0];

  console.log(`stored: ${totals.basis} basis rows · ${totals.bookings} bookings with nights · ${totals.nights} nights · GBV ${Number(totals.gbv).toFixed(2)}`);
  console.log(`1. nights = basis totals: ${basisGap.length === 0 && orphanNights === '0' ? '✓' : `✗ ${basisGap.length} bookings off, ${orphanNights} orphan nights`}`);
  basisGap.slice(0, 20).forEach((g) => console.log(`   ${g.reservation_number} Δgbv ${g.dg} Δcom ${g.dc} Δfee ${g.df}`));
  console.log(`2. stored = engine on archive today: ${drift.length === 0 ? '✓' : `${drift.length} apartment-months moved since the ledger was written`}`);
  drift.slice(0, 40).forEach((d) => console.log(`   ${d}`));
  console.log(`3. issued settlements = ledger: ${settleDiffs.length === 0 ? `✓ ${settlements.length}/${settlements.length}` : `✗ ${settleDiffs.length} differ`}`);
  settleDiffs.forEach((d) => console.log(`   ${d}`));
  process.exit(basisGap.length || orphanNights !== '0' || settleDiffs.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
