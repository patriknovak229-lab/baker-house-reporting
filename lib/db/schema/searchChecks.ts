import { pgTable, text, integer, numeric, date, timestamp, jsonb, serial, index } from 'drizzle-orm/pg-core';

/**
 * Booking.com SEARCH position — where Baker House sits in a logged-out Brno
 * search for a given stay, and what the rest of the field charges.
 *
 * Complements price_snapshots (which reads our own property page): the
 * property page says what we charge, the search page says whether a guest
 * would ever click on us. A boost buys rank; a price cut buys rank AND
 * conversion. Both show up here.
 *
 * WHERE THE ROWS COME FROM: the operator's own browser. Booking.com answers an
 * automated browser on the SEARCH page with its bot challenge (HTTP 202, then a
 * bounce to the city landing page — checked 2026-12-28 from the Mac runner),
 * while property pages still load. We do not work around that check, so the
 * search is captured by a bookmarklet on a results page the operator has open
 * (components/pricing/SearchPosition.tsx builds it) and saved through
 * /search-capture with the operator's session. APPEND-ONLY, like
 * price_snapshots — every capture is an observation.
 *
 * The field is stored as two sorted price arrays (all properties, and the
 * apartment-like subset) instead of precomputed percentiles, so any percentile
 * or "how many are cheaper than X" question can be answered later without a
 * new capture. ~2–4 KB per check.
 */
export const searchChecks = pgTable(
  'search_checks',
  {
    id: serial('id').primaryKey(),
    runId: text('run_id').notNull(),
    /** 'bookmarklet' today; kept open for other capture paths. */
    source: text('source').notNull(),
    /** Who saved the capture. */
    capturedBy: text('captured_by'),
    checkIn: date('check_in', { mode: 'string' }).notNull(),
    nights: integer('nights').notNull(),
    adults: integer('adults').notNull(),
    leadDays: integer('lead_days').notNull(),
    /** The "Brno: N properties found" headline — Booking's own count. */
    fieldReported: integer('field_reported'),
    /** Property cards actually read after loading every result page (< reported = partial load). */
    fieldLoaded: integer('field_loaded'),
    /** Sorted stay totals (CZK) of every priced card. */
    fieldPrices: jsonb('field_prices'),
    /** Sorted stay totals of the apartment/studio-like cards only. */
    aptPrices: jsonb('apt_prices'),
    /** Our card(s): [{ rank, title, unitName, unitHint, price, originalPrice, featured, score, labels }]. Empty = not listed. */
    ours: jsonb('ours'),
    /** First cards of the default sort: [{ rank, title, price, featured, apt }]. */
    top: jsonb('top'),
    /** How many cards carry the "Featured" (paid visibility) badge. */
    featuredCount: integer('featured_count'),
    capturedAt: timestamp('captured_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    index('search_checks_stay_idx').on(t.checkIn, t.nights, t.adults, t.capturedAt),
    index('search_checks_captured_idx').on(t.capturedAt),
  ],
);

/**
 * Every price change the app made in PriceLabs — one row per listing-night per
 * action, so "who cut 12 Jan, from what, and did Beds24 take it?" has an answer.
 *
 * The change itself is a PriceLabs date-specific override (DSO); PriceLabs
 * stays the only pricing engine and Beds24 is never written directly (a
 * Beds24-only change would be overwritten by the next PriceLabs push).
 * Lifecycle of `status`:
 *   saved     — DSO written to PriceLabs
 *   repriced  — refresh_listing ran; `price_after` is PriceLabs' new price
 *   pushed    — push_prices accepted (`push_id`); Beds24 gets it within minutes
 *   verified  — Beds24 price1 read back equals `price_after`
 *   removed   — the operator took the cut back (a row of action 'remove')
 *   error     — a step failed; `error` says which
 */
export const priceAdjustments = pgTable(
  'price_adjustments',
  {
    id: serial('id').primaryKey(),
    /** Groups the rows of one operator action (one dialog submit). */
    batchId: text('batch_id').notNull(),
    /** 'cut' | 'remove'. */
    action: text('action').notNull(),
    unitId: text('unit_id').notNull(),
    listingId: text('listing_id').notNull(),
    stayDate: date('stay_date', { mode: 'string' }).notNull(),
    /** 'percent' | 'fixed' — what the operator chose (null on remove). */
    mode: text('mode'),
    /** −10 for "10 % off", or the fixed nightly price. */
    value: numeric('value'),
    /** The exact override entry sent to PriceLabs (null on remove). */
    override: jsonb('override'),
    /** PriceLabs live price (what Beds24 had) before the change. */
    priceBefore: numeric('price_before'),
    /** The nightly price the change is meant to produce. */
    priceTarget: numeric('price_target'),
    /** PriceLabs' price after refresh_listing. */
    priceAfter: numeric('price_after'),
    /** Beds24 price1 read back after the push. */
    beds24After: numeric('beds24_after'),
    status: text('status').notNull(),
    /** When this row's action called refresh_listing (3 per listing per day — counted from here). */
    refreshedAt: timestamp('refreshed_at', { withTimezone: true, mode: 'date' }),
    /** When this row's action called push_prices (3 per listing per day, 30 per billing period). */
    pushedAt: timestamp('pushed_at', { withTimezone: true, mode: 'date' }),
    pushId: text('push_id'),
    pushStatus: text('push_status'),
    error: text('error'),
    reason: text('reason'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('price_adjustments_batch_idx').on(t.batchId),
    index('price_adjustments_listing_date_idx').on(t.listingId, t.stayDate),
    index('price_adjustments_created_idx').on(t.createdAt),
  ],
);

export type SearchCheckRow = typeof searchChecks.$inferSelect;
export type SearchCheckInsert = typeof searchChecks.$inferInsert;
export type PriceAdjustmentRow = typeof priceAdjustments.$inferSelect;
export type PriceAdjustmentInsert = typeof priceAdjustments.$inferInsert;
