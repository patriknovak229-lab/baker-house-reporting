/**
 * Prove the revenue ledger's database guards (migration 0030) are in force.
 *
 *   npx tsx scripts/verify/revenue-ledger-guards.ts
 *
 * Every probe runs as ONE db.batch — a single transaction on neon-http — that
 * is guaranteed to fail, so nothing it inserts survives. Each probe passes
 * only when it fails for the RIGHT reason (the expected trigger message), so a
 * probe that died on something unrelated is reported, not mistaken for a guard.
 * Uses fake month 1999-xx rows only; afterwards it checks that none persisted.
 */
import '../_loadEnv';
import type { BatchItem } from 'drizzle-orm/batch';
import { sql } from 'drizzle-orm';
import { db } from '../../lib/db';

type Probe = { name: string; statements: string[]; expect: RegExp };

const night = (date: string) =>
  `INSERT INTO revenue_nights (reservation_number, apartment, stay_date, month, channel, kind, stay_night, gbv, ota_commission, payment_fee, basis_version)
   VALUES ('GUARD-TEST', 'K.201', '${date}', '${date.slice(0, 7)}', 'Direct-Web', 'stay', true, 100, 0, 0, 1)`;
const basis = `INSERT INTO revenue_basis (reservation_number, version, inputs, inputs_hash, gbv, ota_commission, payment_fee, reason, created_by)
   VALUES ('GUARD-TEST', 1, '{}'::jsonb, 'x', 0, 0, 0, 'guard test', 'guard-test')`;
const change = `INSERT INTO revenue_changes (id, reservation_number, source, basis_version_from, inputs_after, inputs_hash_after, field_diff, delta)
   VALUES ('00000000-0000-0000-0000-00000000beef', 'GUARD-TEST', 'beds24', 1, '{}'::jsonb, 'x', '{}'::jsonb, '{}'::jsonb)`;
const FORCE_ROLLBACK = `SELECT 1 / 0`;

const PROBES: Probe[] = [
  {
    name: 'open month: a night can be written (control)',
    statements: [night('1999-04-05'), FORCE_ROLLBACK],
    expect: /division by zero/,
  },
  {
    name: 'closed month: a new night is refused',
    statements: [`INSERT INTO revenue_months (month, status) VALUES ('1999-01', 'closed')`, night('1999-01-05')],
    expect: /1999-01 is closed/,
  },
  {
    name: 'closed month: an existing night cannot be changed',
    statements: [
      night('1999-05-05'),
      `INSERT INTO revenue_months (month, status) VALUES ('1999-05', 'closed')`,
      `UPDATE revenue_nights SET gbv = 1 WHERE reservation_number = 'GUARD-TEST'`,
    ],
    expect: /1999-05 is closed/,
  },
  {
    name: 'closed month: an existing night cannot be deleted',
    statements: [
      night('1999-06-05'),
      `INSERT INTO revenue_months (month, status) VALUES ('1999-06', 'closed')`,
      `DELETE FROM revenue_nights WHERE reservation_number = 'GUARD-TEST'`,
    ],
    expect: /1999-06 is closed/,
  },
  {
    name: 'night month must match its date',
    statements: [night('1999-07-05').replace("'1999-07',", "'1999-08',")],
    expect: /does not match stay_date/,
  },
  {
    name: 'closed month can never be reopened',
    statements: [
      `INSERT INTO revenue_months (month, status) VALUES ('1999-02', 'closed')`,
      `UPDATE revenue_months SET status = 'open' WHERE month = '1999-02'`,
    ],
    expect: /can never be reopened/,
  },
  {
    name: 'closed month can never be deleted',
    statements: [
      `INSERT INTO revenue_months (month, status) VALUES ('1999-03', 'closed')`,
      `DELETE FROM revenue_months WHERE month = '1999-03'`,
    ],
    expect: /can never be reopened/,
  },
  {
    name: 'basis is append-only',
    statements: [basis, `UPDATE revenue_basis SET reason = 'edited' WHERE reservation_number = 'GUARD-TEST'`],
    expect: /append-only/,
  },
  {
    name: 'adjustments are append-only',
    statements: [
      `INSERT INTO revenue_adjustments (reservation_number, apartment, booked_month, relates_to_month, gbv, ota_commission, payment_fee, reason_code, created_by)
       VALUES ('GUARD-TEST', 'K.201', '1999-09', '1999-08', -1, 0, 0, 'guard-test', 'guard-test')`,
      `DELETE FROM revenue_adjustments WHERE reservation_number = 'GUARD-TEST'`,
    ],
    expect: /append-only/,
  },
  {
    name: 'a pending change can be decided once (control), then never again',
    statements: [
      change,
      `UPDATE revenue_changes SET status = 'accepted', decided_by = 'guard-test', decided_at = now() WHERE reservation_number = 'GUARD-TEST'`,
      `UPDATE revenue_changes SET status = 'rejected' WHERE reservation_number = 'GUARD-TEST'`,
    ],
    expect: /already accepted/,
  },
  {
    name: 'a pending change keeps its evidence',
    statements: [change, `UPDATE revenue_changes SET delta = '{"x":1}'::jsonb WHERE reservation_number = 'GUARD-TEST'`],
    expect: /only the decision fields/,
  },
  {
    name: 'changes are never deleted',
    statements: [change, `DELETE FROM revenue_changes WHERE reservation_number = 'GUARD-TEST'`],
    expect: /never deleted/,
  },
  ...['revenue_nights', 'revenue_basis', 'revenue_months', 'revenue_adjustments', 'revenue_changes'].map((t) => ({
    name: `${t} cannot be truncated`,
    statements: [`TRUNCATE ${t}`],
    expect: /TRUNCATE refused/,
  })),
];

function messageOf(err: unknown): string {
  const parts: string[] = [];
  let e: unknown = err;
  for (let i = 0; e && i < 4; i += 1) {
    if (e instanceof Error) parts.push(e.message);
    e = (e as { cause?: unknown }).cause;
  }
  return parts.join(' | ');
}

async function main() {
  let failed = 0;
  for (const p of PROBES) {
    const statements = p.statements.map((s) => db.execute(sql.raw(s))) as unknown as BatchItem<'pg'>[];
    try {
      await db.batch(statements as [BatchItem<'pg'>, ...BatchItem<'pg'>[]]);
      failed += 1;
      console.log(`✗ ${p.name} — the batch SUCCEEDED (guard missing?)`);
    } catch (err) {
      const msg = messageOf(err);
      if (p.expect.test(msg)) console.log(`✓ ${p.name}`);
      else {
        failed += 1;
        console.log(`✗ ${p.name} — failed for another reason: ${msg}`);
      }
    }
  }

  const leftovers = (await db.execute(sql.raw(`
    SELECT (SELECT count(*) FROM revenue_nights WHERE reservation_number = 'GUARD-TEST')
         + (SELECT count(*) FROM revenue_basis WHERE reservation_number = 'GUARD-TEST')
         + (SELECT count(*) FROM revenue_changes WHERE reservation_number = 'GUARD-TEST')
         + (SELECT count(*) FROM revenue_adjustments WHERE reservation_number = 'GUARD-TEST')
         + (SELECT count(*) FROM revenue_months WHERE month LIKE '1999-%') AS n
  `))) as unknown as { rows: { n: string }[] };
  const n = Number(leftovers.rows[0]?.n ?? 0);
  console.log(n === 0 ? '✓ nothing persisted' : `✗ ${n} test rows persisted — investigate`);
  if (n !== 0) failed += 1;

  console.log(failed === 0 ? `\nAll ${PROBES.length} guards hold.` : `\n${failed} problem(s).`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
