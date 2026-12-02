/**
 * Revenue ledger API shapes — client-safe (no server imports), shared by the
 * routes under /api/revenue-ledger and the Commission / Transactions UI.
 */
import type { DeltaLine, FieldChange } from '@/utils/revenueLedgerSync';

export interface LedgerSyncResult {
  at: string;
  by: string;
  reservations: number;
  unchanged: number;
  updated: number;
  added: number;
  newChanges: number;
  superseded: number;
  heldRejected: number;
  alreadyPending: number;
  pendingTotal: number;
}

export interface RevenueChangeView {
  id: string;
  reservationNumber: string;
  detectedAt: string;
  source: string;
  status: string;
  basisVersionFrom: number;
  channel: string;
  room: string;
  checkInDate: string;
  checkOutDate: string;
  fieldDiff: FieldChange[];
  delta: DeltaLine[];
  totalGbv: number;
  totalNetSales: number;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
}

export interface ApartmentTotals {
  gbv: number;
  otaCommission: number;
  paymentFee: number;
  netSales: number;
  stayNights: number;
  adjustments: number;
}

/**
 * A closed month's revenue exactly as frozen at close (revenue_months.totals,
 * keyed by physical apartment, adjustments booked into the month included).
 * The readers (Commission cards, annual overview) take a closed month's
 * revenue from here and nowhere else — P3 of docs/durable-revenue-plan.md.
 */
export interface ClosedRevenueMonth {
  month: string;
  closedAt: string;
  closedBy: string | null;
  totals: Record<string, ApartmentTotals>;
}

export interface RevenueMonthOverview {
  month: string;
  currentMonth: string;
  status: 'open' | 'closed';
  closedAt: string | null;
  closedBy: string | null;
  note: string | null;
  checksum: string | null;
  /** Per apartment: frozen at close, or what the ledger holds now while open. */
  totals: Record<string, ApartmentTotals>;
  /** Open months before this one that still have revenue — they close first. */
  earlierOpen: string[];
  /** Pending changes that touch this month (blocks closing it). */
  pendingForMonth: RevenueChangeView[];
  /** All pending changes (for the review list). */
  pending: RevenueChangeView[];
  /** Bookings with nights here but no physical apartment (blocks closing it). */
  unallocated: { reservationNumber: string; apartment: string; nights: number }[];
  /** Pre-Beds24 stays on a room type, never placeable — shown, not blocking. */
  legacyUnplaced: number;
  lastSync: LedgerSyncResult | null;
  canClose: boolean;
}
