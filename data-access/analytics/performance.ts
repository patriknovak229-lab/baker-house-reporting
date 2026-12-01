/**
 * Apartment performance — the loader behind Analytics → Apartment performance.
 *
 * WHY THIS ENDPOINT BUILDS RESERVATIONS INSTEAD OF AGGREGATING IN SQL
 * ------------------------------------------------------------------
 * Every other analytics tab aggregates nights in SQL. This one must agree to
 * the koruna with the commission tab's Gross Profit, which is computed by
 * `computeGrossProfit` over `Reservation` objects with overlays the SQL night
 * model does not carry (non-arrivals at their retained price, retained
 * cancellation fees, platform refunds, shortened stays). So it rebuilds those
 * same objects — from the Postgres archive rather than the Redis cache, because
 * the cache only holds arrival ±1 year and this view is about the whole history:
 *
 *   bookings_mirror.raw (the group-merged Beds24 booking, stored for exactly
 *   this kind of re-projection)
 *     → mapToReservation                (same normaliser as /api/bookings)
 *     → Stripe fee roll-up              (same rule as /api/bookings)
 *     → attachRoomSegments              (mid-stay moves)
 *     → attachNonArrivalOverlay         (non-arrival, refunds, fees, shortening)
 *
 * and then runs `roomsGrossProfit` — the function `computeSettlement` itself
 * calls — once per physical apartment per month. Pre-Beds24 legacy stays have
 * no raw Beds24 booking; they are built from the archive's columns, revenue and
 * commission only (no costs were tracked then), and those months are never
 * reliable anyway.
 */
import { sql } from 'drizzle-orm';
import type { Channel, Reservation } from '@/types/reservation';
import type { CommissionSettlement } from '@/types/commissionSettlement';
import { attachNonArrivalOverlay, mapToReservation, type Beds24Booking } from '@/utils/beds24Reservations';
import { attachRoomSegments } from '@/utils/roomSegments';
import { listMidStayMoveHistory } from '@/data-access/roomMoves';
import { readAllAdditionalPayments } from '@/utils/additionalPaymentsStore';
import { feeFor, reservationsOf } from '@/utils/paymentAllocations';
import { computeVariableCosts } from '@/utils/variableCostsEngine';
import { readAllCommissionSettlements } from '@/utils/commissionSettlementsStore';
import { ANNUAL_UNITS } from '@/utils/commissionConfig';
import { isReliableMonth } from '@/utils/commissionYear';
import { monthRange, roomsGrossProfit, type VariableCostBundle } from '@/utils/commissionCalc';
import { computeGrossProfit } from '@/utils/grossProfit';
import { expandLinkedReservations } from '@/utils/expandReservations';
import { hasRevenueInPeriod } from '@/utils/reservationRevenue';
import {
  figuresFromTotals,
  groupOfVirtualRoom,
  PERFORMANCE_GROUPS,
  type InvestmentSettings,
  type PerformanceCell,
  type PerformanceResponse,
  type PerformanceUnallocatedData,
} from '@/utils/apartmentPerformance';
import { n, query, TEST_BOOKING_PREDICATE } from './shared';

interface MirrorRow {
  reservation_number: string;
  source: 'beds24-booking' | 'legacy-import';
  raw: unknown;
  room: string;
  linked_rooms: string[] | null;
  channel: string;
  check_in_date: string;
  check_out_date: string;
  number_of_nights: number;
  price: string;
  commission_amount: string;
  payment_charge_amount: string;
  is_cancelled: boolean;
  is_blackout: boolean;
  first_name: string;
  last_name: string;
}

async function readMirrorRows(): Promise<MirrorRow[]> {
  return query<MirrorRow>(sql`
    SELECT
      b.reservation_number, b.source, b.raw, b.room, b.linked_rooms, b.channel,
      b.check_in_date::text  AS check_in_date,
      b.check_out_date::text AS check_out_date,
      b.number_of_nights, b.price, b.commission_amount, b.payment_charge_amount,
      b.is_cancelled, b.is_blackout, b.first_name, b.last_name
    FROM bookings_mirror b
    WHERE b.source IN ('beds24-booking', 'legacy-import')
      AND b.check_in_date IS NOT NULL
      AND b.check_out_date IS NOT NULL
      AND ${TEST_BOOKING_PREDICATE}
  `);
}

/**
 * A pre-Beds24 stay as a Reservation. Only the fields the revenue engine reads
 * are meaningful; the cast is deliberate — these rows never reach a drawer.
 */
function legacyReservation(row: MirrorRow): Reservation {
  const linked = row.linked_rooms && row.linked_rooms.length > 1 ? row.linked_rooms : undefined;
  return {
    reservationNumber: row.reservation_number,
    room: row.room,
    ...(linked ? { linkedRooms: linked } : {}),
    channel: row.channel as Channel,
    checkInDate: row.check_in_date,
    checkOutDate: row.check_out_date,
    numberOfNights: row.number_of_nights,
    price: n(row.price),
    commissionAmount: n(row.commission_amount),
    paymentChargeAmount: n(row.payment_charge_amount),
    paymentStatus: 'Paid',
    isCancelled: row.is_cancelled,
    isBlackout: row.is_blackout,
    firstName: row.first_name,
    lastName: row.last_name,
  } as unknown as Reservation;
}

/**
 * Stripe processing fees onto each direct booking's paymentChargeAmount — the
 * same rule as `aggregateStripeFees` in app/api/bookings/route.ts (kept there
 * untouched): paid, partially-refunded and refunded payments all count, since
 * Stripe keeps its fee on a refund, and a combined payment's fee is split by
 * each booking's share. If you change one, change both.
 */
export async function withStripeFees(reservations: Reservation[]): Promise<Reservation[]> {
  const payments = await readAllAdditionalPayments();
  const feeByRes = new Map<string, number>();
  for (const ap of payments) {
    const counted = ap.status === 'paid' || ap.status === 'partially-refunded' || ap.status === 'refunded';
    if (!counted || typeof ap.stripeFeeCzk !== 'number') continue;
    for (const rn of reservationsOf(ap)) feeByRes.set(rn, (feeByRes.get(rn) ?? 0) + feeFor(ap, rn));
  }
  if (feeByRes.size === 0) return reservations;
  return reservations.map((r) => {
    const fee = feeByRes.get(r.reservationNumber);
    return fee ? { ...r, paymentChargeAmount: r.paymentChargeAmount + fee } : r;
  });
}

/** Rebuild the reservation set the commission tab would see, for all history. */
export async function loadArchiveReservations(): Promise<{ reservations: Reservation[]; legacyCount: number }> {
  const rows = await readMirrorRows();
  let legacyCount = 0;
  const mapped: Reservation[] = [];
  for (const row of rows) {
    if (row.source === 'legacy-import') {
      legacyCount += 1;
      mapped.push(legacyReservation(row));
      continue;
    }
    const raw = row.raw as Beds24Booking | null;
    if (!raw || typeof raw !== 'object' || !('id' in raw)) continue;
    mapped.push(mapToReservation(raw));
  }
  const fees = await withStripeFees(mapped);
  const moves = await listMidStayMoveHistory().catch((err) => {
    console.error('[performance] mid-stay move history read failed:', err);
    return [];
  });
  const reservations = await attachNonArrivalOverlay(attachRoomSegments(fees, moves));
  return { reservations, legacyCount };
}

export async function loadCostBundle(): Promise<VariableCostBundle> {
  const costs = await computeVariableCosts();
  if (!costs) throw new Error('Variable costs unavailable (Redis not configured)');
  return {
    byDateRoom: costs.byDateRoom,
    byReservation: costs.byReservation ?? {},
    subscriptionItems: costs.subscriptionItems ?? [],
    manualCleaningKeys: costs.manualCleaningKeys ?? [],
    noLaundryKeys: costs.noLaundryKeys ?? [],
    dismissedCleaningKeys: costs.dismissedCleaningKeys ?? [],
  };
}

// ── Months ───────────────────────────────────────────────────────────────────

function monthOf(date: string): string {
  return date.slice(0, 7);
}

function addMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m = addMonth(m)) out.push(m);
  return out;
}

/** First month any revenue or cost exists — the start of the business's history. */
function firstDataMonth(reservations: Reservation[], costs: VariableCostBundle, fallback: string): string {
  let first = fallback;
  for (const r of reservations) {
    if (r.isBlackout || !r.checkInDate) continue;
    const m = monthOf(r.checkInDate);
    if (m < first) first = m;
  }
  for (const key of Object.keys(costs.byDateRoom)) {
    const m = monthOf(key.split('|')[0] ?? '');
    if (/^\d{4}-\d{2}$/.test(m) && m < first) first = m;
  }
  return first;
}

// ── The response ─────────────────────────────────────────────────────────────

export function buildPerformanceData(input: {
  reservations: Reservation[];
  costs: VariableCostBundle;
  settlements: CommissionSettlement[];
  investments: InvestmentSettings;
  todayIso: string;
  legacyCount?: number;
}): PerformanceResponse {
  const { reservations, costs, settlements, investments, todayIso } = input;
  const currentMonth = monthOf(todayIso);
  const throughMonth = previousMonth(currentMonth);
  // Finished months only. The month in progress already carries revenue for
  // nights not yet slept (stays are spread over their nights) but only the
  // checkouts so far, so it would overstate profit; future periods are out of
  // scope for this view by design.
  const months = monthsBetween(firstDataMonth(reservations, costs, throughMonth), throughMonth);

  const settlementsById = new Map<string, CommissionSettlement>();
  for (const s of settlements) settlementsById.set(`${s.unitId}|${s.month}`, s);

  // Expanding once saves a pass per apartment-month; roomsGrossProfit re-runs
  // it, which is a no-op on already-expanded rows.
  const expanded = expandLinkedReservations(reservations);
  const groupOfRoom = new Map(PERFORMANCE_GROUPS.flatMap((g) => g.rooms.map((r) => [r, g.id] as const)));

  const rooms = ANNUAL_UNITS.map((unit) => ({
    room: unit.room,
    typeLabel: unit.typeLabel,
    groupId: groupOfRoom.get(unit.room) ?? 'other',
    bhaOwned: !!unit.bhaOwned,
    cells: months.map(
      (month): PerformanceCell => ({
        ...figuresFromTotals(roomsGrossProfit([unit.room], month, expanded, costs)),
        month,
        reliable: isReliableMonth(unit, month, settlementsById, throughMonth),
      }),
    ),
  }));

  // Bookings Beds24 never placed in a unit: revenue only (costs are keyed by
  // physical room), grouped by the room type they were sold as.
  const physical = new Set(ANNUAL_UNITS.map((u) => u.room));
  const orphansByGroup = new Map<string, { labels: Set<string>; list: Reservation[] }>();
  for (const r of expanded) {
    if (r.isBlackout || physical.has(r.room)) continue;
    const groupId = groupOfVirtualRoom(r.room) ?? 'other';
    const slot = orphansByGroup.get(groupId) ?? { labels: new Set<string>(), list: [] };
    slot.labels.add(r.room);
    slot.list.push(r);
    orphansByGroup.set(groupId, slot);
  }
  const unallocated: PerformanceUnallocatedData[] = [];
  for (const [groupId, slot] of orphansByGroup) {
    const cells = months.map((month): PerformanceCell => {
      const range = monthRange(month);
      const scoped = slot.list.filter((r) => hasRevenueInPeriod(r, range));
      return {
        ...figuresFromTotals(computeGrossProfit(scoped, range, {}, {}, [], [], [], [])),
        month,
        // Live revenue on bookings that exist; it only has to be a finished month.
        reliable: month <= throughMonth,
      };
    });
    if (cells.some((c) => Math.abs(c.gbv) > 0.005)) {
      unallocated.push({ groupId, label: [...slot.labels].join(', '), cells });
    }
  }

  const notes: string[] = [];
  if (input.legacyCount) {
    notes.push(
      `${input.legacyCount} pre-Beds24 bookings (Dec 2025 – Feb 2026) carry revenue and channel commission only — no cleaning or other costs were tracked then.`,
    );
  }

  return { months, currentMonth, throughMonth, rooms, unallocated, investments, notes };
}

export async function readApartmentPerformance(
  todayIso: string,
  investments: InvestmentSettings,
): Promise<PerformanceResponse> {
  const [{ reservations, legacyCount }, costs, settlements] = await Promise.all([
    loadArchiveReservations(),
    loadCostBundle(),
    readAllCommissionSettlements(),
  ]);
  return buildPerformanceData({ reservations, costs, settlements, investments, todayIso, legacyCount });
}
