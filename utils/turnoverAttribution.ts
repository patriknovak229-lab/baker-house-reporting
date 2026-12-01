/**
 * Which stay caused which cost cell, and what a stay's turnover costs — one
 * rule for every Analytics tab that costs a booking (Rates, Booking window,
 * Costs & commissions).
 *
 * THE CELLS ARE THE COST ENGINE'S. `utils/variableCostsEngine.ts` prices
 * cleaning + laundry only on ACTIVE events of the cleaning app's ledger
 * (`cleaning.cleaning_events`), per (date, room). Commission and Apartment
 * performance sum those cells by date and room; this module never re-prices a
 * cell, it only decides which booking it belongs to. So a tab that adds up the
 * stays' turnover over a closed period lands on the same cells the gross-profit
 * views bill — no averaging over a cleaning that really happened, no dropping
 * one that did not sit on a checkout date.
 *
 * WHICH STAY A CELL BELONGS TO
 *   1. The ledger names the booking → that booking (its row in the same room,
 *      else its only row: the room a guest was moved OUT of). This is how a
 *      mid-stay cleaning, a manual cleaning tied to a stay and a room move's
 *      vacated room reach their stay. The ledger is authoritative: a cell it
 *      ties to a booking outside the list (another channel, cancelled,
 *      filtered out) belongs to none of the listed stays.
 *   2. No ledger booking (no active event — e.g. a consumables-only cell — a
 *      manual cleaning tied to no stay, or no ledger in this environment) →
 *      the stay that checks out of that room on that date, if any.
 *   3. Otherwise the cell belongs to no stay (`unattributed`).
 *
 * WHAT A STAY IS CHARGED
 *   - Its attributed cells dated before today — what was really logged,
 *     including zero (a checkout whose cleaning was removed because the guest
 *     stayed on, a cleaning that was never billed). A past checkout is NOT
 *     topped up to an average any more: the gross-profit views don't do that.
 *   - Plus ONE estimated checkout — its group's average logged checkout cell —
 *     when the checkout has not happened yet (today or later; a future cell is
 *     only a pre-assigned cleaner, without laundry sets or consumables) or
 *     predates cost logging altogether (pre-Beds24 legacy stays: nothing was
 *     ever logged for them, so zero would be a gap, not a fact).
 */

export interface CellRef {
  /** YYYY-MM-DD — the date the cost was logged against. */
  date: string;
  /** Physical room name (K.102 …). */
  room: string;
  /**
   * The booking the cleaning-event ledger ties this cell to. Undefined or
   * null = the ledger names none (no active event, a manual cleaning tied to
   * no stay, or no ledger in this environment).
   */
  reservation?: string | null;
}

export interface CostedCell extends CellRef {
  /** Cost on the cell (e.g. cleaning + laundry + consumables). */
  amount: number;
}

export interface StayRef {
  reservation: string;
  /** The booking's own room — where its checkout is cleaned. */
  room: string;
  /** YYYY-MM-DD */
  checkOut: string;
}

/** Build the cell → stay lookup (rules 1–3 above) over a set of stays. */
export function stayMatcher<S extends StayRef>(stays: readonly S[]): (cell: CellRef) => S | null {
  const byReservation = new Map<string, S[]>();
  const byCheckout = new Map<string, S>();
  for (const s of stays) {
    const list = byReservation.get(s.reservation);
    if (list) list.push(s);
    else byReservation.set(s.reservation, [s]);
    const key = `${s.checkOut}|${s.room}`;
    if (!byCheckout.has(key)) byCheckout.set(key, s);
  }
  return (cell) => {
    if (cell.reservation) {
      const list = byReservation.get(cell.reservation);
      if (!list) return null;
      return list.find((s) => s.room === cell.room) ?? list[0];
    }
    return byCheckout.get(`${cell.date}|${cell.room}`) ?? null;
  };
}

/**
 * First of the month cost logging began, from the first cell carrying a
 * cost — the same convention as the Occupancy tab's `costsFrom`.
 */
export function costLoggingStart(cells: readonly CostedCell[]): string | null {
  let first: string | null = null;
  for (const c of cells) {
    if (c.amount > 0 && (first === null || c.date < first)) first = c.date;
  }
  return first ? `${first.slice(0, 7)}-01` : null;
}

export interface StayTurnover {
  /** What the stay is charged (see the header). */
  amount: number;
  /** True when an estimated checkout is part of `amount`. */
  estimated: boolean;
  /** Logged cost on the stay's own checkout cell (0 when none or not yet). */
  checkoutCell: number;
  /** Logged cost on its other cells (mid-stay, manual, vacated room), before today. */
  otherCells: number;
}

export interface StayTurnoverResult<S> {
  byStay: Map<S, StayTurnover>;
  /** Average logged checkout cell per group, from stays that checked out (cost > 0). */
  perCheckout: Map<string, { mean: number; samples: number }>;
  /** Average over every group — the estimate for a stay with no group. */
  overall: number;
  /** First of the month cost logging began (see `costLoggingStart`). */
  trackedFrom: string | null;
  /** Cells that belong to none of the stays (another channel, no stay at all). */
  unattributed: CostedCell[];
}

export function stayTurnovers<S extends StayRef>(input: {
  stays: readonly S[];
  cells: readonly CostedCell[];
  /** YYYY-MM-DD; cells and checkouts before it are history. */
  today: string;
  /** Which average an estimated checkout uses (sellable unit, room class …). */
  groupOf: (stay: S) => string | null;
}): StayTurnoverResult<S> {
  const { stays, cells, today, groupOf } = input;
  const trackedFrom = costLoggingStart(cells);
  const match = stayMatcher(stays);

  const cellsOf = new Map<S, CostedCell[]>();
  const unattributed: CostedCell[] = [];
  for (const cell of cells) {
    if (!cell.amount) continue;
    const stay = match(cell);
    if (!stay) {
      unattributed.push(cell);
      continue;
    }
    const list = cellsOf.get(stay);
    if (list) list.push(cell);
    else cellsOf.set(stay, [cell]);
  }

  const byStay = new Map<S, StayTurnover>();
  const samples = new Map<string, number[]>();
  for (const stay of stays) {
    let checkoutCell = 0;
    let otherCells = 0;
    for (const c of cellsOf.get(stay) ?? []) {
      if (c.date >= today) continue;
      if (c.date === stay.checkOut && c.room === stay.room) checkoutCell += c.amount;
      else otherCells += c.amount;
    }
    const estimated = stay.checkOut >= today || trackedFrom === null || stay.checkOut < trackedFrom;
    byStay.set(stay, { amount: checkoutCell + otherCells, estimated, checkoutCell, otherCells });
    const group = groupOf(stay);
    if (!estimated && checkoutCell > 0 && group !== null) {
      const list = samples.get(group);
      if (list) list.push(checkoutCell);
      else samples.set(group, [checkoutCell]);
    }
  }

  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const perCheckout = new Map<string, { mean: number; samples: number }>(
    [...samples.entries()].map(([group, list]) => [group, { mean: mean(list), samples: list.length }]),
  );
  const all = [...samples.values()].flat();
  const overall = all.length > 0 ? mean(all) : 0;

  for (const [stay, t] of byStay) {
    if (!t.estimated) continue;
    const group = groupOf(stay);
    t.amount += (group !== null ? perCheckout.get(group)?.mean : undefined) ?? overall;
  }

  return { byStay, perCheckout, overall, trackedFrom, unattributed };
}

/**
 * Under a channel filter, the share of a room's month — its wear & tear, misc,
 * subscriptions and turnover tied to no stay — that the selected channels carry
 * (Costs tab; Patrik's choice 2026-12-01: shared by nights sold): the share of
 * the nights sold in that room that month which they sold. Over all channels the
 * shares add up to 1, so the channels add up to the unfiltered total.
 *
 * A room-month that sold nothing
 * (closed for repairs, say) falls back to the month across all rooms in scope,
 * then to the whole window — a cost is only dropped when no night was sold at
 * all, and then there is no revenue to set it against either.
 */
export function nightShareOf(
  rows: readonly { room: string; month: string; channel: string | null; nights: number }[],
  channels: readonly string[],
): (room: string, month: string) => number {
  const wanted = new Set(channels);
  const roomMonth = new Map<string, { mine: number; all: number }>();
  const month = new Map<string, { mine: number; all: number }>();
  const window = { mine: 0, all: 0 };
  const add = (map: Map<string, { mine: number; all: number }>, key: string, mine: number, all: number) => {
    const v = map.get(key) ?? { mine: 0, all: 0 };
    v.mine += mine;
    v.all += all;
    map.set(key, v);
  };
  for (const r of rows) {
    const nights = Number(r.nights) || 0;
    const mine = r.channel !== null && wanted.has(r.channel) ? nights : 0;
    add(roomMonth, `${r.room}|${r.month}`, mine, nights);
    add(month, r.month, mine, nights);
    window.mine += mine;
    window.all += nights;
  }
  return (room, m) => {
    for (const v of [roomMonth.get(`${room}|${m}`), month.get(m), window]) {
      if (v && v.all > 0) return v.mine / v.all;
    }
    return 0;
  };
}
