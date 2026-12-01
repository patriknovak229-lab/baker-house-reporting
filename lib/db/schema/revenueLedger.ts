import { sql } from 'drizzle-orm';
import { pgTable, text, numeric, boolean, date, timestamp, integer, jsonb, uuid, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core';

/**
 * Revenue ledger — revenue made durable the way the cleaning-event ledger made
 * cost durable. Plan and every decision behind it: docs/durable-revenue-plan.md
 * (all settled by Patrik 2026-12-01).
 *
 * Unlike `bookings_mirror` (the latest Beds24 state of every booking), these
 * tables hold what a booking EARNED, per apartment per night, as computed by
 * the shared revenue engine (`reservationRevenue` × `revenueShareInPeriod`).
 * Once a month is closed in `revenue_months`, its nights can no longer be
 * inserted, updated or deleted — database triggers (migration 0030) enforce it.
 * A closed month changes only through an append-only `revenue_adjustments` row
 * with a reason, booked into the then-current open month.
 *
 * No guest PII is stored here — only reservation numbers — so "never delete"
 * can't collide with a GDPR redaction the way it would on `bookings_mirror`.
 *
 * Money is unbounded `numeric`, stored UNROUNDED, so a booking's nights add up
 * to exactly the engine's figure; rounding happens on display only.
 */

/**
 * The inputs a booking's revenue was computed from, versioned. Append-only (a
 * trigger blocks UPDATE/DELETE). The current basis of a booking is its highest
 * version. `inputs` deliberately carries no names, e-mails or free-text notes.
 */
export const revenueBasis = pgTable(
  'revenue_basis',
  {
    reservationNumber: text('reservation_number').notNull(),
    version: integer('version').notNull(),
    inputs: jsonb('inputs').notNull(),
    inputsHash: text('inputs_hash').notNull(),
    gbv: numeric('gbv').notNull(),
    otaCommission: numeric('ota_commission').notNull(),
    paymentFee: numeric('payment_fee').notNull(),
    /** Why this version exists: 'backfill', 'sync', or the accepted change's reason. */
    reason: text('reason').notNull(),
    /** 'backfill' | 'sync' | operator email. */
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.reservationNumber, t.version] })],
);

/**
 * The ledger: one row per booking × apartment × night that carries revenue (or
 * is a sold night of a booking that counts in revenue). Free while its month
 * is open; frozen once the month is closed.
 *
 * `kind`:
 *   stay              — a night inside the booking's dates
 *   unused            — a trimmed night of a shortened stay (money stays on the
 *                       original date while the room may have been resold)
 *   non-arrival       — a night of a non-arrival (net retained)
 *   cancellation-fee  — a night of a cancelled booking with a retained fee
 *   legacy            — a pre-Beds24 stay (revenue + commission only)
 *
 * `stay_night` = the night lies inside this booking's own dates. Occupancy =
 * stay_night on 'stay' / 'legacy' rows; ADR nights = stay_night on any row.
 */
export const revenueNights = pgTable(
  'revenue_nights',
  {
    reservationNumber: text('reservation_number').notNull(),
    /** Physical apartment, or the virtual room label for a booking Beds24 never placed. */
    apartment: text('apartment').notNull(),
    stayDate: date('stay_date', { mode: 'string' }).notNull(),
    /** 'YYYY-MM' of stay_date — the unit a close locks. */
    month: text('month').notNull(),
    channel: text('channel').notNull(),
    kind: text('kind').$type<'stay' | 'unused' | 'non-arrival' | 'cancellation-fee' | 'legacy'>().notNull(),
    stayNight: boolean('stay_night').notNull(),
    gbv: numeric('gbv').notNull(),
    otaCommission: numeric('ota_commission').notNull(),
    paymentFee: numeric('payment_fee').notNull(),
    netSales: numeric('net_sales').generatedAlwaysAs(sql`gbv - ota_commission - payment_fee`),
    basisVersion: integer('basis_version').notNull(),
    writtenAt: timestamp('written_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.reservationNumber, t.apartment, t.stayDate] }),
    index('revenue_nights_month_idx').on(t.month),
    index('revenue_nights_stay_date_idx').on(t.stayDate),
  ],
);

/**
 * Month close register. A month with no row is open. Closing is one-way: a
 * trigger refuses to change or delete a closed row (decision D12 — corrections
 * go through adjustments, never a reopen).
 */
export const revenueMonths = pgTable('revenue_months', {
  month: text('month').primaryKey(),
  status: text('status').$type<'open' | 'closed'>().notNull().default('open'),
  closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
  closedBy: text('closed_by'),
  note: text('note'),
  /** Per-apartment totals at close (gbv, otaCommission, paymentFee, netSales, nights). */
  totals: jsonb('totals'),
  checksum: text('checksum'),
});

/**
 * The only way a closed month's revenue changes. Append-only; a reversal is an
 * opposite entry. `booked_month` is where it counts (the open month at the
 * time — decision D3), `relates_to_month` the stay month it corrects.
 */
export const revenueAdjustments = pgTable(
  'revenue_adjustments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationNumber: text('reservation_number').notNull(),
    apartment: text('apartment').notNull(),
    bookedMonth: text('booked_month').notNull(),
    relatesToMonth: text('relates_to_month').notNull(),
    gbv: numeric('gbv').notNull(),
    otaCommission: numeric('ota_commission').notNull(),
    paymentFee: numeric('payment_fee').notNull(),
    reasonCode: text('reason_code').notNull(),
    note: text('note'),
    changeId: uuid('change_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    createdBy: text('created_by').notNull(),
  },
  (t) => [index('revenue_adjustments_booked_month_idx').on(t.bookedMonth)],
);

/**
 * Late changes that would move a closed month: pending until an admin accepts
 * (→ adjustments + a new basis version) or rejects (basis stays pinned). Never
 * deleted; a decided row can't be edited again.
 */
export const revenueChanges = pgTable(
  'revenue_changes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    reservationNumber: text('reservation_number').notNull(),
    detectedAt: timestamp('detected_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    /** 'beds24' | 'overlay' | 'stripe-fee' | 'room-move' | 'engine' */
    source: text('source').notNull(),
    basisVersionFrom: integer('basis_version_from').notNull(),
    inputsAfter: jsonb('inputs_after').notNull(),
    inputsHashAfter: text('inputs_hash_after').notNull(),
    /** Revenue-relevant fields, before → after. */
    fieldDiff: jsonb('field_diff').notNull(),
    /** Δ per month × apartment (gbv, otaCommission, paymentFee). */
    delta: jsonb('delta').notNull(),
    status: text('status').$type<'pending' | 'accepted' | 'rejected' | 'superseded'>().notNull().default('pending'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    decidedBy: text('decided_by'),
    decisionNote: text('decision_note'),
    adjustmentIds: text('adjustment_ids').array(),
  },
  (t) => [
    index('revenue_changes_status_idx').on(t.status),
    index('revenue_changes_reservation_idx').on(t.reservationNumber),
    // At most ONE pending change per booking: a newer state supersedes the old
    // one in the same transaction, so two racing syncs can't both queue one.
    uniqueIndex('revenue_changes_one_pending').on(t.reservationNumber).where(sql`status = 'pending'`),
  ],
);

export type RevenueBasisRow = typeof revenueBasis.$inferSelect;
export type RevenueBasisInsert = typeof revenueBasis.$inferInsert;
export type RevenueNightRow = typeof revenueNights.$inferSelect;
export type RevenueNightInsert = typeof revenueNights.$inferInsert;
export type RevenueMonthRow = typeof revenueMonths.$inferSelect;
export type RevenueAdjustmentRow = typeof revenueAdjustments.$inferSelect;
export type RevenueChangeRow = typeof revenueChanges.$inferSelect;
