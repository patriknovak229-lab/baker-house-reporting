/**
 * The cost engine's cells, each tagged with the booking the cleaning-event
 * ledger ties it to — the input every Analytics tab that costs a booking
 * starts from (Rates, Booking window, Costs & commissions).
 *
 * The amounts are exactly `computeVariableCosts().byDateRoom`: the cells
 * Commission and Apartment performance sum. Only the booking link is added,
 * from `cleaning.cleaning_events` (see `readActiveCleaningEventBookingsPg`).
 * If the ledger cannot be read (empty, or no Postgres here) every link is
 * null and the tabs fall back to matching a cell to the stay checking out of
 * that room on that date — the pre-ledger rule.
 *
 * Server-only: reaches Upstash and `@/lib/db`.
 */
import { TURNOVER_COST_KEYS } from '@/data/analyticsConfig';
import { readActiveCleaningEventBookingsPg } from '@/utils/cleaningDataPg';
import type { CostedCell } from '@/utils/turnoverAttribution';
import { computeVariableCosts } from '@/utils/variableCostsEngine';
import { ROOM_TO_BEDS24_ID, type VariableCostsResponse } from '@/utils/variableCostsShared';

const BEDS24_TO_ROOM: Record<string, string> = Object.fromEntries(
  Object.entries(ROOM_TO_BEDS24_ID).map(([room, id]) => [id, room]),
);

export interface LedgerCostCell {
  date: string;
  /** Physical room name (K.102 …). */
  room: string;
  /** Booking the ledger ties this cell to; null when it names none. */
  reservation: string | null;
  cleaning: number;
  laundry: number;
  consumables: number;
  wearTear: number;
  misc: number;
}

export interface LedgerCostCells {
  costs: VariableCostsResponse;
  cells: LedgerCostCell[];
  /** False when the ledger could not be read and no cell carries a booking. */
  ledger: boolean;
}

/** Null when the cost engine is unavailable (no Redis in this environment). */
export async function readLedgerCostCells(): Promise<LedgerCostCells | null> {
  const [costs, bookingOf] = await Promise.all([
    computeVariableCosts(),
    readActiveCleaningEventBookingsPg().catch((err) => {
      console.error('[analytics] cleaning-event ledger read failed — matching cells by checkout only:', err);
      return null;
    }),
  ]);
  if (!costs) return null;
  const cells: LedgerCostCell[] = [];
  for (const [key, entry] of Object.entries(costs.byDateRoom)) {
    const [date, roomId] = key.split('|');
    const room = roomId ? BEDS24_TO_ROOM[roomId] : undefined;
    if (!date || !room) continue;
    cells.push({
      date,
      room,
      reservation: bookingOf?.get(key) ?? null,
      cleaning: entry.cleaning ?? 0,
      laundry: entry.laundry ?? 0,
      consumables: entry.consumables ?? 0,
      wearTear: entry.wearTear ?? 0,
      misc: entry.misc ?? 0,
    });
  }
  return { costs, cells, ledger: bookingOf !== null };
}

/** The turnover part of a cell (cleaning + laundry + consumables), for stay costing. */
export function turnoverCells(cells: readonly LedgerCostCell[]): CostedCell[] {
  return cells.map((c) => ({
    date: c.date,
    room: c.room,
    reservation: c.reservation,
    amount: TURNOVER_COST_KEYS.reduce((acc, k) => acc + c[k], 0),
  }));
}
