/**
 * Price cuts through PriceLabs — the guardrails and the economics the preview
 * shows. Client-safe (no secrets): the dialog shows these numbers.
 *
 * The cut is a PriceLabs date-specific override (DSO). PriceLabs stays the
 * only pricing engine; Beds24 is never written directly (PriceLabs' next push
 * would overwrite it). See utils/priceCut.ts for how an override is built.
 */
export const PRICE_CUT = {
  pms: 'beds24',
  currency: 'CZK',
  /** "% off" range the dialog accepts. Cuts only — raising prices stays in PriceLabs. */
  minPercent: -40,
  maxPercent: -1,
  /** Nights per unit in one action (one PriceLabs write + refresh + push covers them all). */
  maxDates: 31,
  maxDaysAhead: 365,
  /** Every override the app writes starts its `reason` with this, so we can tell ours from hand-made ones. */
  reasonPrefix: 'BH app',
  /**
   * PriceLabs limits (Customer API docs, 2026-12-28): refresh_listing 3 per
   * listing per day; push_prices ("Sync Now") 3 per listing per day and 30 per
   * listing per billing period — failed calls count too. The app only counts
   * its own calls; Sync Now clicks in the PriceLabs UI use the same allowance.
   */
  refreshPerDay: 3,
  pushPerDay: 3,
  pushPerPeriod: 30,
  /**
   * Booking.com non-refundable guest price per night ÷ Beds24 price1, for
   * 2+ night stays: ×1.3 channel markup × (1 − 20 % deal) × (1 − 7 % NR) ≈
   * 0.967 (verified live 28 Dec 2026: Urban 12–14 Jan NR 3,675 for 2 × 1,900).
   * 1-night stays add the rule-5 fee before the ×1.3, so they show higher.
   */
  bookingNrFactor: 1.3 * 0.8 * 0.93,
  /** Booking.com's all-in cut of the guest price (BOOSTER_ECONOMICS.baseCommission). */
  bookingCommission: 0.193,
  /** Beds24 price1 within this share of the expected price counts as verified (PriceLabs rounds). */
  verifyTolerance: 0.01,
} as const;

/**
 * Cleaning, laundry and consumables per SOLD night (revenue-management review,
 * 28 Dec 2026). A cut that leaves the night's Booking.com net below this is
 * refused: selling it would lose money.
 */
export const VARIABLE_COST_PER_NIGHT: Record<string, number> = {
  'urban-1kk': 271,
  'deluxe-1kk': 304,
  o308: 432,
  k201: 516,
};
