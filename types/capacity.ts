/**
 * PII-free capacity snapshot behind the corporate capacity link
 * (/share/capacity/[token]) and its admin preview (/capacity).
 *
 * Holds ONLY per-night counts and anonymous per-apartment free/booked flags
 * by room type: no guest, reservation, channel, price or apartment-number
 * data. Built server-side by utils/capacityStore.ts from the same reservation
 * set the dashboard uses; this is the whole shape a client's browser receives.
 */

export type CapacityTypeKey = 'urban-1kk' | 'deluxe-1kk' | 'deluxe-2kk';

export interface CapacityType {
  key: CapacityTypeKey;
  /** Client-facing name, e.g. "1KK Urban". */
  label: string;
  /** Guests one apartment of this type sleeps. */
  sleeps: number;
  /** Apartments of this type. */
  units: number;
  /** Per night: apartments free once unassigned bookings have taken theirs. */
  free: number[];
  /**
   * Per apartment (anonymous, by position only), per night: true when nobody
   * holds it. Lets the page answer "free for the whole stay without moving".
   */
  unitFree: boolean[][];
  /** Per night: bookings of this type Beds24 has not put in an apartment yet. */
  unallocated: number[];
}

export interface CapacitySnapshot {
  /** ISO timestamp of the build. */
  builtAt: string;
  /** Prague date of the build = nights[0] at build time. */
  builtOn: string;
  /** Night dates (YYYY-MM-DD); each is the night starting that day. */
  nights: string[];
  types: CapacityType[];
}

/** Capacity of one room type for a whole stay. */
export interface StayCapacity {
  key: CapacityTypeKey;
  /** Apartments free every night of the stay (same apartment throughout). */
  wholeStayUnits: number;
  /** Lowest per-night free count — what fits if guests may change apartment. */
  minNightlyUnits: number;
}
