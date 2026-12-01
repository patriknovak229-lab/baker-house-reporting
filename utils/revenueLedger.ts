/**
 * Revenue ledger — the pure half (no database, no Node APIs, safe anywhere).
 *
 * Turns a reservation into the rows the durable ledger stores: one per
 * apartment per night, carrying exactly the money the shared revenue engine
 * gives that night. Plan: docs/durable-revenue-plan.md.
 *
 * WHY "THE ENGINE ON A ONE-NIGHT RANGE"
 * Every money view today computes `reservationRevenue(piece) ×
 * revenueShareInPeriod(piece, range)` over pieces from
 * `expandLinkedReservations`. `revenueShareInPeriod` is a sum over nights, so
 * evaluating it on each single night and adding the nights back up gives the
 * month figure exactly (bar float noise). Building the ledger from the same
 * functions — rather than a second copy of the rules — is what lets the
 * backfill be checked against today's figures to the haléř, and keeps package
 * bookings, mid-stay moves, shortened stays, non-arrivals, retained
 * cancellation fees and platform refunds identical to Commission.
 *
 * Which bookings produce rows mirrors `computeGrossProfit` exactly: blackouts,
 * bookings marked Refunded, and plain cancellations (no fee, no non-arrival)
 * earn nothing and produce none.
 */
import type { Reservation } from '@/types/reservation';
import { getNightsInPeriod } from '@/utils/periodUtils';
import { expandLinkedReservations } from '@/utils/expandReservations';
import {
  countsInRevenue,
  reservationRevenue,
  revenueShareInPeriod,
  revenueSpansOf,
} from '@/utils/reservationRevenue';

/**
 * Bump when a change to the revenue rules (this module, reservationRevenue,
 * the expansion/segment split) would change what a booking earns. A bump makes
 * every booking's basis differ, which the change detector (plan §8) surfaces
 * as reviewable "engine" changes instead of silently restating closed months.
 */
export const REVENUE_ENGINE_VERSION = 1;

export type LedgerNightKind = 'stay' | 'unused' | 'non-arrival' | 'cancellation-fee' | 'legacy';

export interface LedgerNight {
  reservationNumber: string;
  /** Physical apartment, or the virtual-room label of a booking never placed. */
  apartment: string;
  /** YYYY-MM-DD — the night starting on this date. */
  stayDate: string;
  /** YYYY-MM of stayDate. */
  month: string;
  channel: string;
  kind: LedgerNightKind;
  /** The night lies inside the booking's own dates (false for a shortened stay's unused nights). */
  stayNight: boolean;
  gbv: number;
  otaCommission: number;
  paymentFee: number;
}

function nextDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Pre-Beds24 stays imported from channel exports (`LG-BCOM-…`, `LG-ABNB-…`). */
export function isLegacyReservation(reservationNumber: string): boolean {
  return reservationNumber.startsWith('LG-');
}

/** Does this booking carry money into revenue at all? Same rule as computeGrossProfit. */
export function earnsRevenue(r: Reservation): boolean {
  if (r.isBlackout) return false;
  if (r.paymentStatus === 'Refunded') return false;
  return countsInRevenue(r);
}

/**
 * The ledger rows of one reservation (pre-expansion: a package or a mid-stay
 * move is split here, exactly as every per-apartment view splits it).
 *
 * A row is written for every night that either lies inside a piece's dates or
 * carries a share of its money (a shortened stay's unused nights), so a
 * zero-price stay still contributes its sold nights.
 */
export function ledgerNightsFor(r: Reservation): LedgerNight[] {
  if (!earnsRevenue(r)) return [];
  const legacy = isLegacyReservation(r.reservationNumber);
  const byKey = new Map<string, LedgerNight>();

  for (const piece of expandLinkedReservations([r])) {
    if (!piece.checkInDate || !piece.checkOutDate) continue;
    const money = reservationRevenue(piece);
    let from = piece.checkInDate;
    let to = piece.checkOutDate;
    for (const span of revenueSpansOf(piece) ?? []) {
      if (span.from < from) from = span.from;
      if (span.to > to) to = span.to;
    }
    for (let d = from; d < to; d = nextDay(d)) {
      const night = { start: d, end: d };
      const share = revenueShareInPeriod(piece, night);
      const stayNight = getNightsInPeriod(piece, night) > 0;
      if (!stayNight && share === 0) continue;

      const kind: LedgerNightKind = legacy
        ? 'legacy'
        : piece.isCancelled && piece.nonArrival
          ? 'non-arrival'
          : piece.isCancelled
            ? 'cancellation-fee'
            : stayNight
              ? 'stay'
              : 'unused';

      const key = `${piece.room}|${d}`;
      const prev = byKey.get(key);
      if (prev) {
        // Never expected (pieces don't share an apartment-night) — but if a
        // future split ever produced it, summing keeps the money whole.
        prev.gbv += money.gbv * share;
        prev.otaCommission += money.commission * share;
        prev.paymentFee += money.fee * share;
        prev.stayNight ||= stayNight;
        continue;
      }
      byKey.set(key, {
        reservationNumber: r.reservationNumber,
        apartment: piece.room,
        stayDate: d,
        month: d.slice(0, 7),
        channel: r.channel,
        kind,
        stayNight,
        gbv: money.gbv * share,
        otaCommission: money.commission * share,
        paymentFee: money.fee * share,
      });
    }
  }
  return [...byKey.values()].sort((a, b) =>
    a.stayDate === b.stayDate ? a.apartment.localeCompare(b.apartment) : a.stayDate.localeCompare(b.stayDate),
  );
}

/**
 * Everything a booking's revenue depends on, and nothing else — the "basis"
 * the ledger stores per booking version, and what the change detector compares.
 *
 * Deliberately free of guest PII and operator free text (names, e-mails,
 * phones, reasons, notes): the ledger is never deleted from, so it must hold
 * nothing a GDPR request could need removed. Who/when of an overlay is not an
 * input either — re-recording the same refund must not read as a change.
 */
export function revenueBasisInputs(r: Reservation) {
  return {
    engineVersion: REVENUE_ENGINE_VERSION,
    channel: r.channel,
    room: r.room,
    linkedRooms: r.linkedRooms ?? null,
    linkedRoomShares: r.linkedRoomShares ?? null,
    roomSegments:
      r.roomSegments?.map((s) => ({ room: s.room, from: s.from, to: s.to, nights: s.nights, share: s.share })) ?? null,
    checkInDate: r.checkInDate,
    checkOutDate: r.checkOutDate,
    numberOfNights: r.numberOfNights,
    price: r.price,
    commissionAmount: r.commissionAmount,
    paymentChargeAmount: r.paymentChargeAmount,
    status: r.status ?? null,
    isCancelled: Boolean(r.isCancelled),
    isBlackout: Boolean(r.isBlackout),
    paymentRefunded: r.paymentStatus === 'Refunded',
    nonArrival: r.nonArrival
      ? { originalPriceCzk: r.nonArrival.originalPriceCzk, netPriceCzk: r.nonArrivalNetPriceCzk ?? null }
      : null,
    platformRefund: r.platformRefund
      ? { amountCzk: r.platformRefund.amountCzk, originalPriceCzk: r.platformRefund.originalPriceCzk }
      : null,
    cancellationFee:
      r.isCancelled && r.cancellationFee
        ? {
            amountCzk: r.cancellationFee.amountCzk,
            commissionCzk: r.cancellationFee.commissionCzk,
            paymentChargeCzk: r.cancellationFee.paymentChargeCzk,
          }
        : null,
    stayShortened: r.stayShortened
      ? {
          fromArrival: r.stayShortened.fromArrival,
          fromDeparture: r.stayShortened.fromDeparture,
          toArrival: r.stayShortened.toArrival,
          toDeparture: r.stayShortened.toDeparture,
          originalPriceCzk: r.stayShortened.originalPriceCzk,
        }
      : null,
  };
}

export type RevenueBasisInputs = ReturnType<typeof revenueBasisInputs>;

/**
 * Canonical JSON (keys sorted at every level) so the same inputs always hash
 * the same, whatever order the fields were assembled in.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

export interface LedgerTotals {
  gbv: number;
  otaCommission: number;
  paymentFee: number;
  netSales: number;
  /** Nights inside bookings' own dates (ADR basis). */
  stayNights: number;
}

export function emptyTotals(): LedgerTotals {
  return { gbv: 0, otaCommission: 0, paymentFee: 0, netSales: 0, stayNights: 0 };
}

export function addNight(t: LedgerTotals, n: LedgerNight): LedgerTotals {
  t.gbv += n.gbv;
  t.otaCommission += n.otaCommission;
  t.paymentFee += n.paymentFee;
  t.netSales += n.gbv - n.otaCommission - n.paymentFee;
  if (n.stayNight) t.stayNights += 1;
  return t;
}

/** Sum ledger nights by `month|apartment`. */
export function totalsByMonthApartment(nights: LedgerNight[]): Map<string, LedgerTotals> {
  const out = new Map<string, LedgerTotals>();
  for (const n of nights) {
    const key = `${n.month}|${n.apartment}`;
    addNight(out.get(key) ?? out.set(key, emptyTotals()).get(key)!, n);
  }
  return out;
}
