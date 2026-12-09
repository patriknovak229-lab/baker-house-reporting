/**
 * Corporate capacity board — pure half (no Redis, no Beds24, no Next).
 *
 * Turns the dashboard's reservation set into the PII-free per-night capacity
 * snapshot that the corporate capacity link shows (types/capacity.ts), and
 * answers "how many apartments are free for this whole stay" from it.
 *
 * Availability is read with `stayAvailability` — the same reading the New
 * Booking modal and the Corporate planner use — so the link can never promise
 * an apartment the operator's own tools would call taken: cancelled bookings
 * free a unit, blackouts hold one, a guest moved mid-stay holds each unit only
 * for their own nights, and bookings Beds24 has not put in a unit yet take one
 * of the free units of their type.
 */
import type { Reservation } from '@/types/reservation';
import type { CapacitySnapshot, CapacityType, CapacityTypeKey, StayCapacity } from '@/types/capacity';
import { effectiveFreeUnits, stayAvailability, type TypeAvailability } from './bookingAvailability';
import { SELLABLE_UNITS } from './stayRequest';

/** How far ahead the link looks. */
export const CAPACITY_NIGHTS = 90;

interface CapacityTypeDef {
  key: CapacityTypeKey;
  label: string;
  /** Beds24 sellable roomIds (SELLABLE_UNITS) that make up this client-facing type. */
  sellableRoomIds: number[];
}

/**
 * Client-facing room types. Clients see the product, not our Beds24 setup:
 * K.201 and O.308 are two standalone sellable types there, but both are a
 * four-guest 2KK, so they are one row here. Order = display order.
 */
export const CAPACITY_TYPES: CapacityTypeDef[] = [
  { key: 'urban-1kk', label: '1KK Urban', sellableRoomIds: [679714] },
  { key: 'deluxe-1kk', label: '1KK Deluxe', sellableRoomIds: [648816] },
  { key: 'deluxe-2kk', label: '2KK Deluxe', sellableRoomIds: [656437, 674672] },
];

export function addDays(ymd: string, days: number): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function sellablesOf(def: CapacityTypeDef) {
  const list = SELLABLE_UNITS.filter((s) => def.sellableRoomIds.includes(s.roomId));
  if (list.length !== def.sellableRoomIds.length) {
    throw new Error(`capacity type ${def.key}: unknown sellable roomId`);
  }
  const sleeps = new Set(list.map((s) => s.sleeps));
  if (sleeps.size !== 1) throw new Error(`capacity type ${def.key}: units sleep different numbers of guests`);
  return list;
}

/** Build the snapshot for `nights` nights starting on `today` (Prague date). */
export function buildCapacitySnapshot(
  reservations: Reservation[],
  opts: { today: string; now: Date; nights?: number },
): CapacitySnapshot {
  const count = opts.nights ?? CAPACITY_NIGHTS;
  const nights = Array.from({ length: count }, (_, i) => addDays(opts.today, i));

  // One availability reading per night: [night, next morning).
  const perNight: Map<number, TypeAvailability>[] = nights.map((night) => {
    const byRoomId = new Map<number, TypeAvailability>();
    for (const t of stayAvailability(reservations, night, addDays(night, 1))) byRoomId.set(t.roomId, t);
    return byRoomId;
  });

  const types: CapacityType[] = CAPACITY_TYPES.map((def) => {
    const sellables = sellablesOf(def);
    const rooms = sellables.flatMap((s) => s.units);
    const atNight = (i: number) => sellables.map((s) => perNight[i].get(s.roomId)!);
    return {
      key: def.key,
      label: def.label,
      sleeps: sellables[0].sleeps,
      units: rooms.length,
      free: nights.map((_, i) => atNight(i).reduce((n, t) => n + effectiveFreeUnits(t), 0)),
      unitFree: rooms.map((room) =>
        nights.map((_, i) => atNight(i).some((t) => t.units.some((u) => u.room === room && u.free))),
      ),
      unallocated: nights.map((_, i) => atNight(i).reduce((n, t) => n + t.unallocated, 0)),
    };
  });

  return { builtAt: opts.now.toISOString(), builtOn: opts.today, nights, types };
}

/**
 * The snapshot from `today` on. A snapshot kept from an earlier day (a refresh
 * failed) must not show nights that are already over.
 */
export function windowFrom(snapshot: CapacitySnapshot, today: string): CapacitySnapshot {
  let first = snapshot.nights.findIndex((n) => n >= today);
  if (first === 0) return snapshot;
  if (first === -1) first = snapshot.nights.length; // every night is over
  return {
    ...snapshot,
    nights: snapshot.nights.slice(first),
    types: snapshot.types.map((t) => ({
      ...t,
      free: t.free.slice(first),
      unitFree: t.unitFree.map((row) => row.slice(first)),
      unallocated: t.unallocated.slice(first),
    })),
  };
}

/**
 * Capacity per type for the stay [arrival, departure) — departure is the
 * checkout morning, so its night is not included. Nights outside the snapshot
 * are ignored by the caller's date limits; an empty stay returns zeros.
 *
 * `wholeStayUnits` = apartments free on every night, minus the most bookings
 * of that type still waiting for an apartment on any one of those nights (each
 * will take a free unit). Per-night counts are all the PII-free snapshot keeps,
 * so this is the busiest-night figure; the operator's planner, which sees the
 * bookings themselves, has the final word when the request comes in.
 */
export function stayCapacity(snapshot: CapacitySnapshot, arrival: string, departure: string): StayCapacity[] {
  const idx: number[] = [];
  snapshot.nights.forEach((n, i) => {
    if (n >= arrival && n < departure) idx.push(i);
  });
  return snapshot.types.map((t) => {
    if (idx.length === 0) return { key: t.key, wholeStayUnits: 0, minNightlyUnits: 0 };
    const freeAll = t.unitFree.filter((row) => idx.every((i) => row[i])).length;
    const waiting = Math.max(...idx.map((i) => t.unallocated[i] ?? 0));
    return {
      key: t.key,
      wholeStayUnits: Math.max(0, freeAll - waiting),
      minNightlyUnits: Math.min(...idx.map((i) => t.free[i] ?? 0)),
    };
  });
}

/** Free guest places per night across all types. */
export function freeGuestsPerNight(snapshot: CapacitySnapshot): number[] {
  return snapshot.nights.map((_, i) => snapshot.types.reduce((n, t) => n + (t.free[i] ?? 0) * t.sleeps, 0));
}

export function totalUnits(snapshot: CapacitySnapshot): number {
  return snapshot.types.reduce((n, t) => n + t.units, 0);
}

export function totalGuests(snapshot: CapacitySnapshot): number {
  return snapshot.types.reduce((n, t) => n + t.units * t.sleeps, 0);
}

/** "9. 12. 2026 10:15" / "9 Dec 2026, 10:15" in Prague time. Format on the server and pass down. */
export function formatBuiltAt(iso: string, lang: 'cs' | 'en'): string {
  return new Date(iso).toLocaleString(lang === 'cs' ? 'cs-CZ' : 'en-GB', {
    timeZone: 'Europe/Prague',
    day: 'numeric',
    month: lang === 'cs' ? 'numeric' : 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
