/**
 * Free-access windows — when an apartment is EMPTY on a given day, so repairmen
 * (or anyone else) can get in without disturbing a guest.
 *
 * A guest holds the apartment from their check-in time on the arrival day until
 * their checkout time on the departure day. Times are the policy defaults
 * (15:00 in / 10:30 out) moved by the booking's EFFECTIVE rate perks — the same
 * rate-derived-plus-operator-override perks the drawer, the reservation table
 * and the turnover-clash alert use (early check-in 13:30, late checkout 12:00).
 *
 * Every busy block is anchored to midnight: a leaving guest blocks the start of
 * the day, an arriving guest the end, a staying guest all of it. So a day has at
 * most ONE free window: [latest departure, earliest arrival].
 *
 * Blackouts, cancellations, non-arrivals and refunded stays put no guest in the
 * room (same rule as the occupancy calendar), so they leave the day free. A
 * blackout is still reported so the view can show it — it may be an owner stay.
 */
import type { Reservation } from '@/types/reservation';
import {
  autoRatePerks,
  effectiveRatePerks,
  EARLY_CHECKIN_TIME,
  LATE_CHECKOUT_TIME,
  STANDARD_CHECKIN_TIME,
  STANDARD_CHECKOUT_TIME,
} from './ratePerks';
import { effectiveRateType } from './rateType';

export const DAY_MINUTES = 24 * 60;

/** "10:30" → 630. */
export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
}

/** 630 → "10:30"; 1440 → "24:00" (end of day, not next midnight). */
export function formatMinutes(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** "4h 30m", "1h 30m", "24h". */
export function formatDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** A guest is physically in the apartment for this booking. */
export function isGuestStay(r: Reservation): boolean {
  return !r.isBlackout && !r.isCancelled && !r.nonArrival && r.paymentStatus !== 'Refunded';
}

function holdsRoom(r: Reservation, room: string): boolean {
  return r.room === room || (r.linkedRooms?.includes(room) ?? false);
}

export interface StayTimes {
  /** Minutes from midnight the guest may arrive on the check-in day. */
  arrive: number;
  /** Minutes from midnight the guest leaves on the checkout day. */
  leave: number;
  earlyCheckIn: boolean;
  lateCheckout: boolean;
}

/** Arrival / departure times for a stay, from its effective rate perks. */
export function stayTimes(r: Reservation): StayTimes {
  const perks = effectiveRatePerks(
    autoRatePerks(effectiveRateType(r), r.reservationDate, r.channel, r.paidExtras),
    r.perkOverrides,
  );
  return {
    arrive: toMinutes(perks.earlyCheckIn ? EARLY_CHECKIN_TIME : STANDARD_CHECKIN_TIME),
    leave: toMinutes(perks.lateCheckout ? LATE_CHECKOUT_TIME : STANDARD_CHECKOUT_TIME),
    earlyCheckIn: perks.earlyCheckIn,
    lateCheckout: perks.lateCheckout,
  };
}

export interface AccessDay {
  date: string;
  /** The free window in minutes from midnight, or null when a guest is in all day. */
  free: { from: number; to: number } | null;
  /** Length of the free window in minutes (0 when none). */
  minutes: number;
  /** Guest checking out this day (the one leaving last, if several). */
  leaving: Reservation | null;
  /** Guest checking in this day (the one arriving first, if several). */
  arriving: Reservation | null;
  /** Guest in the apartment all day (mid-stay). */
  staying: Reservation | null;
  /** The window starts late because the leaving guest has a late checkout. */
  lateCheckout: boolean;
  /** The window ends early because the arriving guest has an early check-in. */
  earlyCheckIn: boolean;
  /** A blackout covers this night — no guest, but it may be an owner stay. */
  blackout: Reservation | null;
}

/** Access windows for one room over the given days (YYYY-MM-DD, any order). */
export function accessDaysForRoom(reservations: Reservation[], room: string, days: string[]): AccessDay[] {
  const stays = reservations
    .filter((r) => isGuestStay(r) && holdsRoom(r, room) && r.checkInDate < r.checkOutDate)
    .map((r) => ({ r, t: stayTimes(r) }));
  const blackouts = reservations.filter((r) => r.isBlackout && holdsRoom(r, room));

  return days.map((date) => {
    let staying: Reservation | null = null;
    let leaving: { r: Reservation; t: StayTimes } | null = null;
    let arriving: { r: Reservation; t: StayTimes } | null = null;

    for (const s of stays) {
      const { checkInDate: inD, checkOutDate: outD } = s.r;
      if (inD < date && outD > date) staying = s.r;
      else if (outD === date && (!leaving || s.t.leave > leaving.t.leave)) leaving = s;
      else if (inD === date && (!arriving || s.t.arrive < arriving.t.arrive)) arriving = s;
    }

    const from = leaving ? leaving.t.leave : 0;
    const to = arriving ? arriving.t.arrive : DAY_MINUTES;
    const free = !staying && from < to ? { from, to } : null;

    return {
      date,
      free,
      minutes: free ? free.to - free.from : 0,
      leaving: leaving?.r ?? null,
      arriving: arriving?.r ?? null,
      staying,
      lateCheckout: !!leaving?.t.lateCheckout,
      earlyCheckIn: !!arriving?.t.earlyCheckIn,
      blackout: blackouts.find((b) => b.checkInDate <= date && b.checkOutDate > date) ?? null,
    };
  });
}

/**
 * How usable a day's window is. The standard turnover (10:30–15:00, 4h 30m)
 * and a one-perk turnover (3h) are "turnover"; late checkout meeting early
 * check-in (12:00–13:30) is "tight" — the same squeeze the turnover-clash
 * alert flags for cleaners.
 */
export type AccessBand = 'full' | 'long' | 'turnover' | 'tight' | 'none';

export function accessBand(day: AccessDay): AccessBand {
  if (!day.free) return 'none';
  if (day.minutes >= DAY_MINUTES) return 'full';
  if (day.minutes >= 8 * 60) return 'long';
  if (day.minutes >= 3 * 60) return 'turnover';
  return 'tight';
}
