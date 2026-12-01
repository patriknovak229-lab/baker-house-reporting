/**
 * Run the revenue ledger sync by hand — the same step the 09:00 cron runs
 * (docs/durable-revenue-plan.md §8). Writes to the PRODUCTION ledger, exactly
 * as the cron would: open months follow the bookings archive, anything that
 * would move a closed month becomes a pending change.
 *
 *   npx tsx scripts/revenue-ledger-sync.ts
 */
import './_loadEnv';

// Production reads these from Postgres; the sync refuses to run otherwise.
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';
process.env.STORE_ADDITIONAL_PAYMENTS = 'postgres';

async function main() {
  const { syncRevenueLedger } = await import('@/data-access/revenueLedgerSync');
  console.log(JSON.stringify(await syncRevenueLedger({ by: 'script' }), null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
