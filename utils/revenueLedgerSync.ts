/**
 * Revenue ledger — deciding what a sync or an accepted change writes.
 * Pure (no database, no Node APIs): data-access/revenueLedger.ts loads the
 * stored state, calls these planners, and writes what they return.
 *
 * The rules (docs/durable-revenue-plan.md §8, all settled 2026-12-01):
 *
 *   - Positive evidence only: a booking missing from the inputs changes nothing.
 *   - A booking whose revenue changed ONLY in open months is updated silently
 *     (new basis version, its open-month nights rewritten).
 *   - A booking whose CLOSED-month revenue would change is not touched. It
 *     becomes one pending change, and the whole booking stays on its current
 *     basis ("pinned") until an admin accepts or rejects.
 *   - A rejected state never comes back as a change; a further change does.
 *   - Accepting books the closed-month difference into the CURRENT open month
 *     as adjustments (decision D3), and moves the booking to the new basis.
 *
 * "What a closed month already holds" for a booking is its stored nights in
 * that month PLUS any adjustments already accepted for it — otherwise a
 * second change to the same booking would book the first one's difference
 * all over again.
 */
import type { Channel, Reservation, Room } from '@/types/reservation';
import {
  addNight,
  canonicalJson,
  earnsRevenue,
  emptyTotals,
  ledgerNightsFor,
  revenueBasisInputs,
  type LedgerNight,
  type LedgerTotals,
  type RevenueBasisInputs,
} from '@/utils/revenueLedger';

/** Haléř-level noise is not a change. */
export const LEDGER_EPS = 0.005;

export interface StoredNight {
  apartment: string;
  stayDate: string;
  month: string;
  gbv: number;
  otaCommission: number;
  paymentFee: number;
}

export interface StoredAdjustment {
  apartment: string;
  relatesToMonth: string;
  gbv: number;
  otaCommission: number;
  paymentFee: number;
}

export interface BookingLedgerState {
  basis?: { version: number; inputs: RevenueBasisInputs; inputsHash: string };
  nights: StoredNight[];
  adjustments: StoredAdjustment[];
  pending?: { id: string; inputsHashAfter: string };
  rejectedHashes: Set<string>;
}

export interface LedgerState {
  closedMonths: Set<string>;
  bookings: Map<string, BookingLedgerState>;
}

export interface DeltaLine {
  month: string;
  apartment: string;
  gbv: number;
  otaCommission: number;
  paymentFee: number;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export type ChangeSource = 'beds24' | 'overlay' | 'stripe-fee' | 'room-move' | 'engine';

export function emptyBookingState(): BookingLedgerState {
  return { nights: [], adjustments: [], rejectedHashes: new Set() };
}

/**
 * A Reservation rebuilt from stored basis inputs — just enough for
 * `ledgerNightsFor`, which reads nothing beyond what the basis keeps (a test
 * proves the round trip). This is what lets a pinned booking, or an accepted
 * change, be computed from the ledger's own record instead of the live archive.
 */
export function reservationFromBasisInputs(reservationNumber: string, i: RevenueBasisInputs): Reservation {
  return {
    reservationNumber,
    channel: i.channel as Channel,
    room: i.room as Room,
    ...(i.linkedRooms ? { linkedRooms: i.linkedRooms } : {}),
    ...(i.linkedRoomShares ? { linkedRoomShares: i.linkedRoomShares } : {}),
    ...(i.roomSegments ? { roomSegments: i.roomSegments } : {}),
    checkInDate: i.checkInDate,
    checkOutDate: i.checkOutDate,
    numberOfNights: i.numberOfNights,
    price: i.price,
    commissionAmount: i.commissionAmount,
    paymentChargeAmount: i.paymentChargeAmount,
    amountPaid: 0,
    paymentStatus: i.paymentRefunded ? 'Refunded' : 'Paid',
    ...(i.status ? { status: i.status } : {}),
    ...(i.isCancelled ? { isCancelled: true } : {}),
    ...(i.isBlackout ? { isBlackout: true } : {}),
    ...(i.nonArrival
      ? {
          nonArrival: { flaggedAt: '', flaggedBy: '', originalPriceCzk: i.nonArrival.originalPriceCzk },
          ...(i.nonArrival.netPriceCzk != null ? { nonArrivalNetPriceCzk: i.nonArrival.netPriceCzk } : {}),
        }
      : {}),
    ...(i.platformRefund
      ? {
          platformRefund: {
            amountCzk: i.platformRefund.amountCzk,
            originalPriceCzk: i.platformRefund.originalPriceCzk,
            refundedAt: '',
            flaggedAt: '',
            flaggedBy: '',
          },
        }
      : {}),
    ...(i.cancellationFee ? { cancellationFee: { ...i.cancellationFee, flaggedAt: '', flaggedBy: '' } } : {}),
    ...(i.stayShortened
      ? {
          stayShortened: {
            ...i.stayShortened,
            shortenedAt: '',
            shortenedBy: '',
            nightsRemoved: 0,
          },
        }
      : {}),
  } as unknown as Reservation;
}

/** Nights a basis earns — empty for bookings that earn nothing. */
export function nightsFromInputs(reservationNumber: string, inputs: RevenueBasisInputs): LedgerNight[] {
  const r = reservationFromBasisInputs(reservationNumber, inputs);
  return earnsRevenue(r) ? ledgerNightsFor(r) : [];
}

type Money = { gbv: number; otaCommission: number; paymentFee: number };

function addTo(map: Map<string, Money>, key: string, m: Money, sign = 1) {
  const cur = map.get(key) ?? { gbv: 0, otaCommission: 0, paymentFee: 0 };
  cur.gbv += sign * m.gbv;
  cur.otaCommission += sign * m.otaCommission;
  cur.paymentFee += sign * m.paymentFee;
  map.set(key, cur);
}

/**
 * How much a booking's closed months would move if it were recomputed with
 * `newNights`: new − (stored nights + accepted adjustments), per closed month
 * × apartment. Empty when nothing closed would change.
 */
export function closedMonthDelta(
  newNights: LedgerNight[],
  b: BookingLedgerState,
  closedMonths: Set<string>,
): DeltaLine[] {
  const diff = new Map<string, Money>();
  for (const n of newNights) if (closedMonths.has(n.month)) addTo(diff, `${n.month}|${n.apartment}`, n);
  for (const n of b.nights) if (closedMonths.has(n.month)) addTo(diff, `${n.month}|${n.apartment}`, n, -1);
  for (const a of b.adjustments) {
    if (closedMonths.has(a.relatesToMonth)) addTo(diff, `${a.relatesToMonth}|${a.apartment}`, a, -1);
  }
  const out: DeltaLine[] = [];
  for (const [key, m] of diff) {
    if (Math.abs(m.gbv) <= LEDGER_EPS && Math.abs(m.otaCommission) <= LEDGER_EPS && Math.abs(m.paymentFee) <= LEDGER_EPS) continue;
    const [month, apartment] = key.split('|');
    out.push({ month, apartment, ...m });
  }
  return out.sort((a, b) => (a.month === b.month ? a.apartment.localeCompare(b.apartment) : a.month.localeCompare(b.month)));
}

/** Top-level basis fields that differ, before → after. */
export function basisFieldDiff(before: RevenueBasisInputs | null, after: RevenueBasisInputs): FieldChange[] {
  const out: FieldChange[] = [];
  const b = (before ?? {}) as Record<string, unknown>;
  const a = after as unknown as Record<string, unknown>;
  for (const field of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
    if (canonicalJson(b[field] ?? null) !== canonicalJson(a[field] ?? null)) {
      out.push({ field, before: b[field] ?? null, after: a[field] ?? null });
    }
  }
  return out;
}

const OVERLAY_FIELDS = new Set(['nonArrival', 'platformRefund', 'cancellationFee', 'stayShortened', 'paymentRefunded']);

/** The one source a change is filed under; the field diff carries the detail. */
export function classifyChange(diff: FieldChange[], channel: string): ChangeSource {
  const fields = new Set(diff.map((d) => d.field));
  if (fields.has('engineVersion')) return 'engine';
  if ([...fields].some((f) => OVERLAY_FIELDS.has(f))) return 'overlay';
  if (fields.has('roomSegments')) return 'room-move';
  if (fields.size === 1 && fields.has('paymentChargeAmount') && channel.startsWith('Direct')) return 'stripe-fee';
  return 'beds24';
}

export interface SilentUpdate {
  reservationNumber: string;
  version: number;
  inputs: RevenueBasisInputs;
  inputsHash: string;
  totals: LedgerTotals;
  /** Months whose stored nights are replaced (every open month the booking had or now has). */
  replaceMonths: string[];
  openNights: LedgerNight[];
  isNew: boolean;
}

export interface NewChange {
  reservationNumber: string;
  source: ChangeSource;
  basisVersionFrom: number;
  inputsAfter: RevenueBasisInputs;
  inputsHashAfter: string;
  fieldDiff: FieldChange[];
  delta: DeltaLine[];
}

export interface SyncPlan {
  silent: SilentUpdate[];
  changes: NewChange[];
  /** Pending changes no longer true (Beds24 reverted, or superseded by a newer state). */
  supersede: { id: string; reservationNumber: string; why: string }[];
  unchanged: number;
  heldRejected: number;
  alreadyPending: number;
}

/**
 * Compare every live reservation with the stored ledger and decide what to
 * write. `hash` is injected so this stays free of Node APIs.
 */
export function planLedgerSync(
  state: LedgerState,
  reservations: Reservation[],
  hash: (inputs: RevenueBasisInputs) => string,
): SyncPlan {
  const plan: SyncPlan = { silent: [], changes: [], supersede: [], unchanged: 0, heldRejected: 0, alreadyPending: 0 };
  const closed = state.closedMonths;
  const seen = new Set<string>();

  for (const r of reservations) {
    if (r.isBlackout || seen.has(r.reservationNumber)) continue;
    seen.add(r.reservationNumber);
    const b = state.bookings.get(r.reservationNumber) ?? emptyBookingState();
    const inputs = revenueBasisInputs(r);
    const h = hash(inputs);

    if (b.basis && b.basis.inputsHash === h) {
      plan.unchanged += 1;
      if (b.pending) plan.supersede.push({ id: b.pending.id, reservationNumber: r.reservationNumber, why: 'live data back to the current basis' });
      continue;
    }

    const newNights = earnsRevenue(r) ? ledgerNightsFor(r) : [];
    const delta = closedMonthDelta(newNights, b, closed);

    if (delta.length === 0) {
      const openNights = newNights.filter((n) => !closed.has(n.month));
      const replaceMonths = [
        ...new Set([...b.nights.map((n) => n.month), ...openNights.map((n) => n.month)].filter((m) => !closed.has(m))),
      ].sort();
      plan.silent.push({
        reservationNumber: r.reservationNumber,
        version: (b.basis?.version ?? 0) + 1,
        inputs,
        inputsHash: h,
        totals: newNights.reduce(addNight, emptyTotals()),
        replaceMonths,
        openNights,
        isNew: !b.basis,
      });
      if (b.pending) plan.supersede.push({ id: b.pending.id, reservationNumber: r.reservationNumber, why: 'closed months no longer affected' });
      continue;
    }

    if (b.rejectedHashes.has(h)) {
      plan.heldRejected += 1;
      if (b.pending) plan.supersede.push({ id: b.pending.id, reservationNumber: r.reservationNumber, why: 'live data back to a rejected state' });
      continue;
    }
    if (b.pending?.inputsHashAfter === h) {
      plan.alreadyPending += 1;
      continue;
    }
    if (b.pending) plan.supersede.push({ id: b.pending.id, reservationNumber: r.reservationNumber, why: 'changed again since detected' });
    const fieldDiff = basisFieldDiff(b.basis?.inputs ?? null, inputs);
    plan.changes.push({
      reservationNumber: r.reservationNumber,
      source: classifyChange(fieldDiff, r.channel),
      basisVersionFrom: b.basis?.version ?? 0,
      inputsAfter: inputs,
      inputsHashAfter: h,
      fieldDiff,
      delta,
    });
  }
  return plan;
}

export interface AcceptPlan {
  version: number;
  totals: LedgerTotals;
  adjustments: (DeltaLine & { bookedMonth: string })[];
  replaceMonths: string[];
  openNights: LedgerNight[];
}

/**
 * What accepting a pending change writes: the closed-month difference as
 * adjustments booked into `currentMonth`, and the booking's open-month nights
 * recomputed from the accepted inputs. Recomputed against the closed set AT
 * ACCEPT TIME, so a month closed after detection is still settled correctly.
 */
export function planAccept(input: {
  reservationNumber: string;
  inputsAfter: RevenueBasisInputs;
  booking: BookingLedgerState;
  closedMonths: Set<string>;
  currentMonth: string;
}): AcceptPlan {
  const { reservationNumber, inputsAfter, booking: b, closedMonths: closed, currentMonth } = input;
  if (closed.has(currentMonth)) throw new Error(`${currentMonth} is closed — cannot book an adjustment into it`);
  const newNights = nightsFromInputs(reservationNumber, inputsAfter);
  const delta = closedMonthDelta(newNights, b, closed);
  const openNights = newNights.filter((n) => !closed.has(n.month));
  return {
    version: (b.basis?.version ?? 0) + 1,
    totals: newNights.reduce(addNight, emptyTotals()),
    adjustments: delta.map((d) => ({ ...d, bookedMonth: currentMonth })),
    replaceMonths: [
      ...new Set([...b.nights.map((n) => n.month), ...openNights.map((n) => n.month)].filter((m) => !closed.has(m))),
    ].sort(),
    openNights,
  };
}

/** One-line human summary of a field diff, for reasons and the panel. */
export function describeFieldDiff(diff: FieldChange[]): string {
  const fmt = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'object' ? canonicalJson(v) : String(v));
  return diff.map((d) => `${d.field}: ${fmt(d.before)} → ${fmt(d.after)}`).join('; ');
}
