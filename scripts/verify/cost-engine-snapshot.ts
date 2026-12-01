/**
 * Prove a change to cost data or the cost engine left history untouched.
 *
 *   npx tsx scripts/verify/cost-engine-snapshot.ts save <file.json>     # before
 *   npx tsx scripts/verify/cost-engine-snapshot.ts compare <file.json>  # after
 *
 * Saves / compares the full output of computeVariableCosts() — every
 * date|room cell (cleaning, laundry, consumables, wear & tear, misc, unit
 * counts) and every per-reservation entry — reading cleaning data from
 * Postgres the way production does. Read-only. `compare` exits 1 on any
 * difference above half a haléř.
 *
 * Used for the 2026-12 cost-history change (frozen costs + logs moved to
 * Postgres): 582 cells, 0 differences.
 */
import '../_loadEnv';
import { readFileSync, writeFileSync } from 'node:fs';

process.env.READ_CLEANING_DATA = 'postgres';
// Production reads stay links from Postgres; locally the default is the frozen
// Redis key, which would make linked-stay turnovers look like real cleanings.
process.env.STORE_RESERVATION_OVERRIDES = 'postgres';

type Cells = Record<string, Record<string, number>>;

function diff(before: Cells, after: Cells): string[] {
  const out: string[] = [];
  for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = before[key] ?? {};
    const b = after[key] ?? {};
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = typeof a[field] === 'number' ? a[field] : 0;
      const y = typeof b[field] === 'number' ? b[field] : 0;
      if (Math.abs(x - y) > 0.005) out.push(`${key} ${field}: ${x} → ${y}`);
    }
  }
  return out;
}

async function main() {
  const [mode, file] = process.argv.slice(2);
  if (!file || (mode !== 'save' && mode !== 'compare')) {
    throw new Error('usage: cost-engine-snapshot.ts save|compare <file.json>');
  }
  const { computeVariableCosts } = await import('@/utils/variableCostsEngine');
  const costs = await computeVariableCosts();
  if (!costs) throw new Error('cost engine unavailable (Redis not configured)');
  const now = {
    takenAt: new Date().toISOString(),
    byDateRoom: costs.byDateRoom as unknown as Cells,
    byReservation: costs.byReservation as unknown as Cells,
  };
  const total = (cells: Cells, field: string) =>
    Math.round(Object.values(cells).reduce((s, c) => s + (c[field] ?? 0), 0));
  const fields = ['cleaning', 'laundry', 'consumables', 'wearTear', 'misc'];
  console.log(
    `${Object.keys(now.byDateRoom).length} cells ·`,
    fields.map((f) => `${f} ${total(now.byDateRoom, f)}`).join(' · '),
  );
  if (mode === 'save') {
    writeFileSync(file, JSON.stringify(now));
    console.log(`saved → ${file}`);
    return;
  }
  const before = JSON.parse(readFileSync(file, 'utf8')) as typeof now;
  const diffs = [...diff(before.byDateRoom, now.byDateRoom), ...diff(before.byReservation, now.byReservation)];
  console.log(`compared with ${file} (taken ${before.takenAt}): ${diffs.length} difference(s)`);
  for (const d of diffs.slice(0, 50)) console.log('  ', d);
  if (diffs.length > 0) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error(err);
    process.exit(2);
  });
