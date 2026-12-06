'use client';
import { useState, useMemo, type ReactNode, type CSSProperties, type KeyboardEvent } from 'react';
import type { Reservation, Room, CustomerFlag } from "@/types/reservation";
import { computeParking, PARKING_SPACES } from "@/utils/parkingUtils";
import {
  groupRoomsByCategory,
  ALL_ROOMS_BY_CATEGORY,
  type RoomCategory,
} from "@/utils/roomCategory";
import { effectiveRateType } from "@/utils/rateType";
import { getEffectiveFlags } from "@/utils/flagUtils";
import { RESTRICTION_LABEL, RESTRICTION_SHORT, type StayRestriction } from "@/utils/stayRestrictions";
import {
  accessDaysForRoom,
  accessBand,
  formatMinutes,
  formatDuration,
  type AccessDay,
  type AccessBand,
} from "@/utils/accessWindows";
import {
  EARLY_CHECKIN_TIME,
  LATE_CHECKOUT_TIME,
  STANDARD_CHECKIN_TIME,
  STANDARD_CHECKOUT_TIME,
} from "@/utils/ratePerks";

interface Props {
  reservations: Reservation[];
  /**
   * Click handler for a reservation bar (booked / blacked-out / non-arrival).
   * Empty days aren't clickable.
   */
  onReservationClick?: (reservation: Reservation) => void;
  /**
   * Beds24 check-in/out restrictions. Drawn only on cells nothing else occupies:
   * they close no night, so they never count towards occupancy.
   */
  restrictions?: StayRestriction[];
  onRestrictionClick?: (restriction: StayRestriction) => void;
}

// All rooms across both categories — used for the overall occupancy counters
// in the day header (which always represent total inventory regardless of
// whether a category is collapsed).
const ROOMS: Room[] = ALL_ROOMS_BY_CATEGORY as unknown as Room[];

const CATEGORY_STYLES: Record<RoomCategory, { headerBg: string; headerText: string; headerBorder: string; chevron: string }> = {
  Urban:  { headerBg: 'bg-cyan-50',  headerText: 'text-cyan-900',  headerBorder: 'border-cyan-200',  chevron: 'text-cyan-700' },
  Deluxe: { headerBg: 'bg-amber-50', headerText: 'text-amber-900', headerBorder: 'border-amber-200', chevron: 'text-amber-700' },
};

// ─── Colour-by modes ───────────────────────────────────────────────────────────
// The bar fill carries ONE dimension at a time (operator-selectable). Rate is
// the default; channel uses OTA brand colours; occupancy tints the day columns
// with the green→red heat and leaves the bars transparent so it reads through.
// Non-arrival + blackout are status overlays shown in every mode.
// "bookings" is different in kind: it recolours the calendar by how many
// reservations were *made* on each date (a look-back heatmap), not by stay.
// "access" shows, per room and day, the window the apartment is EMPTY (for
// repairmen etc.) — bigger pills, fewer days (utils/accessWindows.ts).
type ColorBy = 'rate' | 'channel' | 'occupancy' | 'bookings' | 'access';

// A booking bar's palette: soft fill (f), border (b), text (t), avatar chip (a).
// Fills sit one step up from the lightest tint so the colour reads at a glance
// without going back to saturated solid blocks.
interface Palette { f: string; b: string; t: string; a: string }

const RATE_FILL: Record<string, Palette> = {
  "Standard":       { f: '#B5D4F4', b: '#378ADD', t: '#042C53', a: '#185FA5' },
  "Flexi":          { f: '#C0DD97', b: '#639922', t: '#173404', a: '#3B6D11' },
  "Weekly":         { f: '#FAC775', b: '#BA7517', t: '#412402', a: '#854F0B' },
  "Non-Refundable": { f: '#F7C1C1', b: '#E24B4A', t: '#501313', a: '#A32D2D' },
  "One-Night":      { f: '#CECBF6', b: '#7F77DD', t: '#26215C', a: '#534AB7' },
};
const RATE_NONE: Palette = { f: '#D3D1C7', b: '#888780', t: '#2C2C2A', a: '#5F5E5A' };

// Both direct channels are green — they're the same business (no OTA commission);
// Direct-Phone just runs a deeper shade so operator-taken phone bookings can be
// told apart from pure web ones at a glance. Legacy Direct (unknown Beds24-UI
// origin) stays violet — it isn't a confirmed direct sale.
const CHANNEL_FILL: Record<string, Palette> = {
  "Booking.com":  { f: '#B5D4F4', b: '#378ADD', t: '#042C53', a: '#003B95' },
  "Airbnb":       { f: '#F7C1C1', b: '#E24B4A', t: '#501313', a: '#FF5A5F' },
  "Google":       { f: '#FEEFC3', b: '#F9AB00', t: '#3C2A00', a: '#4285F4' },
  "Direct":       { f: '#CECBF6', b: '#7F77DD', t: '#26215C', a: '#534AB7' },
  "Direct-Phone": { f: '#7FB558', b: '#3F6E14', t: '#0F2603', a: '#2C5009' },
  "Direct-Web":   { f: '#C0DD97', b: '#639922', t: '#173404', a: '#3B6D11' },
  "Corporate":    { f: '#3F7A2A', b: '#1E4A0C', t: '#FFFFFF', a: '#143306' },
};
const CHANNEL_NONE: Palette = RATE_NONE;

// Non-arrival: purple with a diagonal stripe so it never reads as a solid rate
// fill (One-Night is solid violet). Blackout: dark slate stripe.
const NA_PAL: Palette = { f: '#CECBF6', b: '#534AB7', t: '#26215C', a: '#3C3489' };
const BLACKOUT_PAL: Palette = { f: '#444441', b: '#2C2C2A', t: '#F1EFE8', a: '#2C2C2A' };
const NA_STRIPE = 'repeating-linear-gradient(45deg,rgba(60,52,137,0.22) 0 5px,transparent 5px 10px)';
const BLACKOUT_STRIPE = 'repeating-linear-gradient(45deg,rgba(255,255,255,0.14) 0 5px,transparent 5px 10px)';
// Check-in/out restriction: lighter than a blackout and unstriped, like Beds24's
// grey override cell, because the night is still for sale. A stray one set on a
// single studio unit restricts nothing (utils/stayRestrictions.ts), so it's dashed.
const RESTRICTION_PAL: Palette = { f: '#7A7974', b: '#5F5E5A', t: '#FFFFFF', a: '#5F5E5A' };
const RESTRICTION_STRAY_PAL: Palette = { f: '#E4E3DE', b: '#7A7974', t: '#3D3D3A', a: '#7A7974' };

// Layout — a comfortable row height with breathing room, and a minimum column
// width so the grid stays legible and scrolls horizontally on small screens.
const LABEL_W = '3rem';
const OCC_W = '4.5rem';
const DAY_MIN_PX = 30;
const ROW_H = '2.25rem';
const BAR_H = '1.6rem';
// Free-access view: two weeks of wide day columns so the time windows read.
const ACCESS_DAYS = 14;
const ACCESS_DAY_MIN_PX = 72;
const ACCESS_ROW_H = '3.25rem';
const ACCESS_PILL_H = '2.75rem';

// Free-access pills graded by how usable the window is (see accessBand).
const ACCESS_PAL: Record<AccessBand, { bg: string; bd: string; tx: string }> = {
  full:     { bg: '#6EE7B7', bd: '#059669', tx: '#064E3B' },
  long:     { bg: '#D1FAE5', bd: '#34D399', tx: '#065F46' },
  turnover: { bg: '#FEF3C7', bd: '#F59E0B', tx: '#78350F' },
  tight:    { bg: '#FEE2E2', bd: '#EF4444', tx: '#7F1D1D' },
  none:     { bg: '#F3F4F6', bd: '#E5E7EB', tx: '#9CA3AF' },
};
// Blackout on a free day: light slate hatching over the green — no guest, but
// it may be an owner stay, so the operator should check the reason.
const ACCESS_BLACKOUT_STRIPE = 'repeating-linear-gradient(45deg,rgba(68,68,65,0.16) 0 5px,transparent 5px 10px)';

// ─── Date helpers ─────────────────────────────────────────────────────────────

function getTodayStr(): string {
  return new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD, local time
}

// Day arithmetic runs in UTC on plain YYYY-MM-DD strings. Parsing as local
// midnight and then reading the result back with toISOString() silently shifts
// the answer a day earlier at any positive offset (CET/CEST) — which used to
// start the window on yesterday and stop bar end-caps from ever rendering.
function ymdToUtc(dateStr: string): Date {
  return new Date(dateStr + "T00:00:00Z");
}

function nextDay(dateStr: string): string {
  const d = ymdToUtc(dateStr);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function getDaysFrom(baseStr: string, offset: number, count = 30): string[] {
  const days: string[] = [];
  const base = ymdToUtc(baseStr);
  base.setUTCDate(base.getUTCDate() + offset);
  for (let i = 0; i < count; i++) {
    const d = new Date(base);
    d.setUTCDate(base.getUTCDate() + i);
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

/** Every day of one calendar month: "2026-09" → ["2026-09-01" … "2026-09-30"]. */
function getMonthDays(monthStr: string): string[] {
  const [y, m] = monthStr.split("-").map(Number);
  if (!y || !m) return [];
  const days: string[] = [];
  const d = new Date(Date.UTC(y, m - 1, 1));
  while (d.getUTCMonth() === m - 1) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

/** Step a "YYYY-MM" picker value by whole months. */
function shiftMonth(monthStr: string, delta: number): string {
  const [y, m] = monthStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}

function formatDay(s: string): string {
  return new Date(s + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function formatDateRange(days: string[]): string {
  if (days.length === 0) return "";
  return `${formatDay(days[0])} – ${formatDay(days[days.length - 1])}`;
}

// ─── Cell resolution ────────────────────────────────────────────────────────────

function roomMatches(r: Reservation, room: string): boolean {
  return r.room === room || (r.linkedRooms?.includes(room) ?? false);
}

function coversCell(r: Reservation, room: string, date: string): boolean {
  return roomMatches(r, room) && r.checkInDate <= date && r.checkOutDate > date;
}

/** Active guest stay on a cell — not blackout, not cancelled/non-arrival, not refunded. */
function findActiveRes(reservations: Reservation[], room: Room, date: string): Reservation | null {
  return (
    reservations.find(
      (r) =>
        !r.isBlackout &&
        !r.isCancelled &&
        !r.nonArrival && // a flagged non-arrival frees the room even before the Beds24 cancel syncs
        r.paymentStatus !== "Refunded" &&
        coversCell(r, room, date),
    ) ?? null
  );
}

function isRoomBooked(reservations: Reservation[], room: Room, date: string): boolean {
  return findActiveRes(reservations, room, date) !== null;
}

/** Non-arrival covering a cell — only surfaced when no active stay resold the night. */
function findNonArrivalForCell(reservations: Reservation[], room: Room, date: string): Reservation | null {
  return reservations.find((r) => r.nonArrival && coversCell(r, room, date)) ?? null;
}

function findBlackoutForCell(reservations: Reservation[], room: Room, date: string): Reservation | null {
  return reservations.find((r) => r.isBlackout && coversCell(r, room, date)) ?? null;
}

type CellKind = 'active' | 'blackout' | 'nonarrival' | 'empty';
interface ResolvedCell {
  kind: CellKind;
  res: Reservation | null;
}

/** Priority: active guest > blackout > non-arrival stripe > empty. */
function resolveCell(reservations: Reservation[], room: Room, date: string): ResolvedCell {
  const active = findActiveRes(reservations, room, date);
  if (active) return { kind: 'active', res: active };
  const blackout = findBlackoutForCell(reservations, room, date);
  if (blackout) return { kind: 'blackout', res: blackout };
  const nonArr = findNonArrivalForCell(reservations, room, date);
  if (nonArr) return { kind: 'nonarrival', res: nonArr };
  return { kind: 'empty', res: null };
}

/** A contiguous run of days in the visible window that belongs to one booking. */
interface Segment {
  kind: Exclude<CellKind, 'empty'>;
  res: Reservation;
  startIdx: number;
  endIdx: number;
  resold: boolean;
}

/** A contiguous run of otherwise-empty visible days carrying one restriction. */
interface RestrictionRun {
  restriction: StayRestriction;
  startIdx: number;
  endIdx: number;
}

function initialsOf(r: Reservation): string {
  return [r.firstName?.[0], r.lastName?.[0]].filter(Boolean).join("").toUpperCase() || "?";
}

function guestName(r: Reservation): string {
  return `${r.firstName ?? ''} ${r.lastName ?? ''}`.trim();
}

// Highest-priority flag for a reservation (problem > VIP > high-value > repeat).
// Fixed colours (NOT inherited from the bar): star = gold, crown = red,
// problem = red, repeat = indigo — rendered in a white chip so they read on any fill.
function flagInfo(flags: CustomerFlag[]): { glyph: string; color: string } | null {
  if (flags.includes("Problematic Customer")) return { glyph: "!", color: "#dc2626" };
  if (flags.includes("VIP Customer")) return { glyph: "♛", color: "#dc2626" };
  if (flags.includes("High Value Customer")) return { glyph: "★", color: "#d97706" };
  if (flags.includes("Repeat Customer")) return { glyph: "↻", color: "#4f46e5" };
  return null;
}

// Occupancy heat scale — below 50 % green, 50 %+ yellow, 80 %+ orange, 90 %+ red.
// Drives the day-header chips, the per-night tiles, and the occupancy bars.
// All hex (inline styles) so it never depends on the Tailwind colour palette.
type OccBand = 'green' | 'yellow' | 'orange' | 'red';
function occBand(pct: number): OccBand {
  if (pct >= 80) return 'red';
  if (pct >= 70) return 'orange';
  if (pct >= 50) return 'yellow';
  return 'green';
}
// Tile fill / border / text for the per-night occupancy tiles (darker fills).
const OCC_TILE: Record<OccBand, { bg: string; bd: string; tx: string }> = {
  green:  { bg: '#A7F3D0', bd: '#10B981', tx: '#064E3B' },
  yellow: { bg: '#FEF08A', bd: '#EAB308', tx: '#713F12' },
  orange: { bg: '#FED7AA', bd: '#F97316', tx: '#7C2D12' },
  red:    { bg: '#FECACA', bd: '#EF4444', tx: '#7F1D1D' },
};
// Solid fill for the per-room / per-category occupancy progress bars.
const OCC_SOLID: Record<OccBand, string> = { green: '#059669', yellow: '#EAB308', orange: '#EA580C', red: '#DC2626' };
// Chip (fill + text) for the day-header occupancy heat (darker to match tiles).
const OCC_CHIP: Record<OccBand, { bg: string; tx: string }> = {
  green:  { bg: '#A7F3D0', tx: '#065F46' },
  yellow: { bg: '#FEF08A', tx: '#854D0E' },
  orange: { bg: '#FED7AA', tx: '#9A3412' },
  red:    { bg: '#FECACA', tx: '#991B1B' },
};
function occHeat(pct: number): { bg: string; bd: string; tx: string } { return OCC_TILE[occBand(pct)]; }
function occBarColor(pct: number): string { return OCC_SOLID[occBand(pct)]; }
function occChip(pct: number): { bg: string; tx: string } { return OCC_CHIP[occBand(pct)]; }

// ─── New-bookings heat (count of reservations *made* on a date) ────────────────
// Drives the "Bookings" colour-by view. Unlike occupancy (a % of inventory),
// booking counts have no natural ceiling, so the scale is adaptive: the busiest
// visible day is red and everything else scales against it. Zero gets a muted
// "none" tint so quiet days recede and busy days pop.
type MadeBand = 'none' | 'green' | 'yellow' | 'orange' | 'red';
const MADE_TILE: Record<MadeBand, { bg: string; bd: string; tx: string }> = {
  none:   { bg: '#F3F4F6', bd: '#E5E7EB', tx: '#9CA3AF' },
  green:  OCC_TILE.green,
  yellow: OCC_TILE.yellow,
  orange: OCC_TILE.orange,
  red:    OCC_TILE.red,
};
const MADE_CHIP: Record<MadeBand, { bg: string; tx: string }> = {
  none:   { bg: '#F9FAFB', tx: '#9CA3AF' },
  green:  OCC_CHIP.green,
  yellow: OCC_CHIP.yellow,
  orange: OCC_CHIP.orange,
  red:    OCC_CHIP.red,
};
// A day's count relative to the busiest visible day (max). Thresholds are
// fractions of that peak, so the palette always spans the actual data range.
function madeBand(count: number, max: number): MadeBand {
  if (count <= 0 || max <= 0) return 'none';
  const r = count / max;
  if (r >= 0.8) return 'red';
  if (r >= 0.55) return 'orange';
  if (r >= 0.3) return 'yellow';
  return 'green';
}

function parkingRowLabel(space: string): string {
  return `P${space}`;
}

function formatRoomForTooltip(room: string): string {
  return room.replace(/\./g, '').replace(/\s+/g, '');
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function OccupancyCalendar({
  reservations,
  onReservationClick,
  restrictions = [],
  onRestrictionClick,
}: Props) {
  const todayStr = getTodayStr();
  const [startOffset, setStartOffset] = useState(0);
  // Month picker — idle ("") by default so the calendar keeps its rolling
  // 30-day window. Set to "YYYY-MM" it pins the grid to that whole calendar
  // month and the ‹ › arrows step month-by-month instead of week-by-week.
  const [monthFilter, setMonthFilter] = useState("");
  const [showParking, setShowParking] = useState(false);
  const [colorBy, setColorBy] = useState<ColorBy>('occupancy');
  const [collapsed, setCollapsed] = useState<Record<RoomCategory, boolean>>({
    Urban:  false,
    Deluxe: false,
  });

  // The "Bookings" view looks backward (bookings are made before the stay), so
  // its window ENDS at today+offset; every other view starts at today+offset.
  const isBookings = colorBy === 'bookings';
  const isAccess = colorBy === 'access';
  const days = useMemo(
    () =>
      monthFilter
        ? getMonthDays(monthFilter)
        : isAccess
        ? getDaysFrom(todayStr, startOffset, ACCESS_DAYS)
        : getDaysFrom(todayStr, isBookings ? startOffset - 29 : startOffset),
    [todayStr, startOffset, isBookings, isAccess, monthFilter],
  );
  const currentMonth = todayStr.slice(0, 7);
  const parkingResult = useMemo(() => computeParking(reservations), [reservations]);
  const categoryGroups = useMemo(() => groupRoomsByCategory(), []);

  const N = days.length;
  const trackCols = `repeat(${N}, minmax(0, 1fr))`;
  const rowCols = `${LABEL_W} minmax(0, 1fr) ${OCC_W}`;
  const minWidth = `${(N * (isAccess ? ACCESS_DAY_MIN_PX : DAY_MIN_PX)) + 48 + 72}px`;
  const rowH = isAccess ? ACCESS_ROW_H : ROW_H;

  // Booked-room count per day (whole property) — drives the day-header heat and
  // the occupancy colour-by mode. Computed once per render rather than per cell.
  const bookedCountByDate = useMemo(() => {
    const m: Record<string, number> = {};
    for (const date of days) {
      m[date] = ROOMS.filter((r) => isRoomBooked(reservations, r, date)).length;
    }
    return m;
  }, [reservations, days]);

  // New bookings made per visible day (by reservationDate) — drives the
  // "Bookings" colour-by view. Blackouts aren't guest reservations, so they're
  // excluded; each booking is counted once by its reservation number.
  const newBookingsByDate = useMemo(() => {
    const m: Record<string, number> = {};
    for (const date of days) m[date] = 0;
    const counted = new Set<string>();
    for (const r of reservations) {
      if (r.isBlackout) continue;
      if (counted.has(r.reservationNumber)) continue;
      counted.add(r.reservationNumber);
      const d = r.reservationDate;
      if (d && d in m) m[d] += 1;
    }
    return m;
  }, [reservations, days]);

  // Window roll-up for the "Bookings" view: total made, the busiest-day peak
  // (which anchors the adaptive colour scale) and that busiest day (caption).
  const newBookingStats = useMemo(() => {
    let total = 0;
    let max = 0;
    let busiest: { date: string; count: number } | null = null;
    for (const date of days) {
      const c = newBookingsByDate[date] ?? 0;
      total += c;
      if (c > max) max = c;
      if (c > 0 && (!busiest || c > busiest.count)) busiest = { date, count: c };
    }
    return { total, max, busiest };
  }, [days, newBookingsByDate]);

  // Per-category occupancy % across the visible window (sold room-nights ÷ available).
  const occByCategory = useMemo(() => {
    const m: Record<string, number> = {};
    for (const group of categoryGroups) {
      let sold = 0;
      for (const room of group.rooms) {
        for (const date of days) if (isRoomBooked(reservations, room as Room, date)) sold += 1;
      }
      const avail = group.rooms.length * days.length;
      m[group.category] = avail > 0 ? Math.round((sold / avail) * 100) : 0;
    }
    return m;
  }, [reservations, days, categoryGroups]);

  // Per-room occupancy % across the visible window (right-hand column).
  const occByRoom = useMemo(() => {
    const m: Record<string, number> = {};
    for (const room of ROOMS) {
      let sold = 0;
      for (const date of days) if (isRoomBooked(reservations, room, date)) sold += 1;
      m[room] = days.length > 0 ? Math.round((sold / days.length) * 100) : 0;
    }
    return m;
  }, [reservations, days]);

  // Free-access windows per room — only built while that view is open.
  const accessByRoom = useMemo(() => {
    const m: Record<string, AccessDay[]> = {};
    if (!isAccess) return m;
    for (const room of ROOMS) m[room] = accessDaysForRoom(reservations, room, days);
    return m;
  }, [isAccess, reservations, days]);

  // Effective guest flag per reservation (computed once, not per cell).
  const flagByRes = useMemo(() => {
    const m: Record<string, { glyph: string; color: string } | null> = {};
    for (const r of reservations) {
      if (!r.isBlackout) m[r.reservationNumber] = flagInfo(getEffectiveFlags(r, reservations));
    }
    return m;
  }, [reservations]);

  // Coalesce a room's visible days into booking segments (one bar per booking).
  const segmentsByRoom = useMemo(() => {
    const m: Record<string, Segment[]> = {};
    for (const room of ROOMS) {
      const segs: Segment[] = [];
      let cur: Segment | null = null;
      days.forEach((date, idx) => {
        const { kind, res } = resolveCell(reservations, room, date);
        if (kind === 'empty' || !res) { cur = null; return; }
        if (cur && cur.res.reservationNumber === res.reservationNumber && cur.kind === kind && cur.endIdx === idx - 1) {
          cur.endIdx = idx;
        } else {
          cur = { kind, res, startIdx: idx, endIdx: idx, resold: false };
          segs.push(cur);
        }
      });
      // Mark active segments that resold a non-arrival's freed nights.
      for (const s of segs) {
        if (s.kind !== 'active') continue;
        for (let i = s.startIdx; i <= s.endIdx; i++) {
          if (findNonArrivalForCell(reservations, room, days[i])) { s.resold = true; break; }
        }
      }
      m[room] = segs;
    }
    return m;
  }, [reservations, days]);

  // The restriction on each room's visible day. One that is actually enforced
  // wins over a stray one set on a single studio unit in Beds24.
  const restrictionAt = useMemo(() => {
    const m = new Map<string, StayRestriction>();
    if (restrictions.length === 0 || days.length === 0) return m;
    const first = days[0];
    const last = days[days.length - 1];
    for (const r of restrictions) {
      if (r.to < first || r.from > last) continue;
      for (const date of days) {
        if (date < r.from || date > r.to) continue;
        for (const room of r.rooms) {
          const key = `${room}|${date}`;
          const prev = m.get(key);
          if (!prev || (!prev.effective && r.effective)) m.set(key, r);
        }
      }
    }
    return m;
  }, [restrictions, days]);

  // Restriction bars fill only the days no booking / blackout / non-arrival bar
  // is on, so they can never cover a reservation.
  const restrictionRunsByRoom = useMemo(() => {
    const m: Record<string, RestrictionRun[]> = {};
    if (restrictionAt.size === 0) return m;
    for (const room of ROOMS) {
      const taken = new Array<boolean>(days.length).fill(false);
      for (const s of segmentsByRoom[room] ?? []) {
        for (let i = s.startIdx; i <= s.endIdx; i++) taken[i] = true;
      }
      const runs: RestrictionRun[] = [];
      let cur: RestrictionRun | null = null;
      days.forEach((date, idx) => {
        const restriction = taken[idx] ? undefined : restrictionAt.get(`${room}|${date}`);
        if (!restriction) { cur = null; return; }
        if (cur && cur.restriction.id === restriction.id && cur.endIdx === idx - 1) {
          cur.endIdx = idx;
        } else {
          cur = { restriction, startIdx: idx, endIdx: idx };
          runs.push(cur);
        }
      });
      m[room] = runs;
    }
    return m;
  }, [segmentsByRoom, restrictionAt, days]);

  function restrictionTitle(room: string, r: StayRestriction): string {
    const span = r.from === r.to ? formatDay(r.from) : `${formatDay(r.from)} – ${formatDay(r.to)}`;
    const scope = !r.effective
      ? ` · ⚠ set on ${room} only in Beds24. Booking.com, Airbnb and the website sell the ${r.unitLabel} type, so this restricts nothing`
      : r.rooms.length > 1
      ? ` · applies to all ${r.unitLabel}`
      : '';
    return `${room} — ${RESTRICTION_LABEL[r.kind]} · ${span}${scope}${onRestrictionClick ? ' · click to remove' : ''}`;
  }

  function restrictionClickProps(r: StayRestriction) {
    if (!onRestrictionClick) return {};
    return {
      role: 'button' as const,
      tabIndex: 0,
      onClick: () => onRestrictionClick(r),
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onRestrictionClick(r); }
      },
    };
  }

  function renderRestrictionBar(room: Room, run: RestrictionRun): ReactNode {
    const r = run.restriction;
    const pal = r.effective ? RESTRICTION_PAL : RESTRICTION_STRAY_PAL;
    const isTrueStart = r.from === days[run.startIdx];
    const isTrueEnd = r.to === days[run.endIdx];
    // One day is ~30–40 px wide: the short code only, no warning glyph (the
    // dashed style and the tooltip carry that). Wider bars get words.
    const single = run.startIdx === run.endIdx;
    const words = r.kind === 'noCheckInOrCheckOut' ? 'No check-in/out' : RESTRICTION_LABEL[r.kind];
    const label = single ? RESTRICTION_SHORT[r.kind] : `${r.effective ? '' : '⚠ '}${words}`;
    const start = isTrueStart ? 8 : 0;
    const end = isTrueEnd ? 8 : 0;
    return (
      <div
        key={`rs-${r.id}-${run.startIdx}`}
        {...restrictionClickProps(r)}
        title={restrictionTitle(room, r)}
        className={`relative flex items-center justify-center ${single ? 'px-0' : 'px-1'} overflow-hidden ${onRestrictionClick ? 'cursor-pointer hover:ring-2 hover:ring-indigo-400' : ''}`}
        style={{
          gridColumn: `${run.startIdx + 1} / ${run.endIdx + 2}`,
          gridRow: 1,
          alignSelf: 'center',
          zIndex: 1,
          height: BAR_H,
          margin: '0 2px',
          background: pal.f,
          border: `1px ${r.effective ? 'solid' : 'dashed'} ${pal.b}`,
          borderRadius: `${start}px ${end}px ${end}px ${start}px`,
          color: pal.t,
        }}
      >
        <span className={`${single ? 'text-[9px]' : 'text-[10px]'} font-medium leading-none truncate select-none`}>{label}</span>
      </div>
    );
  }

  function renderRestrictionTile(room: Room, idx: number, r: StayRestriction): ReactNode {
    const pal = r.effective ? RESTRICTION_PAL : RESTRICTION_STRAY_PAL;
    return (
      <div
        key={days[idx]}
        {...restrictionClickProps(r)}
        title={restrictionTitle(room, r)}
        className={`flex items-center justify-center overflow-hidden ${onRestrictionClick ? 'cursor-pointer hover:ring-2 hover:ring-indigo-400' : ''}`}
        style={{
          gridColumn: `${idx + 1} / ${idx + 2}`,
          height: BAR_H,
          margin: '0 1px',
          borderRadius: 6,
          background: pal.f,
          border: `1px ${r.effective ? 'solid' : 'dashed'} ${pal.b}`,
          color: pal.t,
        }}
      >
        <span className="text-[9px] font-medium leading-none select-none">{RESTRICTION_SHORT[r.kind]}</span>
      </div>
    );
  }

  function segPalette(seg: Segment): { pal: Palette; transparent: boolean } {
    if (seg.kind === 'blackout') return { pal: BLACKOUT_PAL, transparent: false };
    if (seg.kind === 'nonarrival') return { pal: NA_PAL, transparent: false };
    const ratePal =
      colorBy === 'channel'
        ? (CHANNEL_FILL[seg.res.channel] ?? CHANNEL_NONE)
        : (RATE_FILL[effectiveRateType(seg.res) ?? ''] ?? RATE_NONE);
    return { pal: ratePal, transparent: colorBy === 'occupancy' };
  }

  const legendItems: { label: string; pal: Palette }[] =
    colorBy === 'rate'
      ? [
          { label: "Standard", pal: RATE_FILL.Standard },
          { label: "Flexi", pal: RATE_FILL.Flexi },
          { label: "Weekly", pal: RATE_FILL.Weekly },
          { label: "Non-ref.", pal: RATE_FILL["Non-Refundable"] },
          { label: "1-night", pal: RATE_FILL["One-Night"] },
          { label: "Other", pal: RATE_NONE },
        ]
      : colorBy === 'channel'
      ? [
          { label: "Booking", pal: CHANNEL_FILL["Booking.com"] },
          { label: "Airbnb", pal: CHANNEL_FILL.Airbnb },
          { label: "Google", pal: CHANNEL_FILL.Google },
          { label: "Web", pal: CHANNEL_FILL["Direct-Web"] },
          { label: "Phone", pal: CHANNEL_FILL["Direct-Phone"] },
          { label: "Corporate", pal: CHANNEL_FILL.Corporate },
          { label: "Direct", pal: CHANNEL_FILL.Direct },
        ]
      : colorBy === 'occupancy'
      ? [
          { label: "< 50%", pal: { f: occHeat(0).bg, b: occHeat(0).bd, t: '', a: '' } },
          { label: "50%+", pal: { f: occHeat(60).bg, b: occHeat(60).bd, t: '', a: '' } },
          { label: "70%+", pal: { f: occHeat(75).bg, b: occHeat(75).bd, t: '', a: '' } },
          { label: "80%+", pal: { f: occHeat(85).bg, b: occHeat(85).bd, t: '', a: '' } },
        ]
      : colorBy === 'access'
      ? [
          { label: "All day", pal: { f: ACCESS_PAL.full.bg, b: ACCESS_PAL.full.bd, t: '', a: '' } },
          { label: "8h+", pal: { f: ACCESS_PAL.long.bg, b: ACCESS_PAL.long.bd, t: '', a: '' } },
          { label: "Turnover", pal: { f: ACCESS_PAL.turnover.bg, b: ACCESS_PAL.turnover.bd, t: '', a: '' } },
          { label: "Tight (< 3h)", pal: { f: ACCESS_PAL.tight.bg, b: ACCESS_PAL.tight.bd, t: '', a: '' } },
          { label: "Guest in", pal: { f: ACCESS_PAL.none.bg, b: ACCESS_PAL.none.bd, t: '', a: '' } },
        ]
      : [
          { label: "None", pal: { f: MADE_TILE.none.bg, b: MADE_TILE.none.bd, t: '', a: '' } },
          { label: "Few", pal: { f: MADE_TILE.green.bg, b: MADE_TILE.green.bd, t: '', a: '' } },
          { label: "More", pal: { f: MADE_TILE.orange.bg, b: MADE_TILE.orange.bd, t: '', a: '' } },
          { label: "Most", pal: { f: MADE_TILE.red.bg, b: MADE_TILE.red.bd, t: '', a: '' } },
        ];

  function renderBar(room: Room, seg: Segment): ReactNode {
    const { pal, transparent } = segPalette(seg);
    const res = seg.res;
    const isTrueStart = res.checkInDate === days[seg.startIdx];
    const isTrueEnd = nextDay(days[seg.endIdx]) === res.checkOutDate;
    const flag = seg.kind === 'active' ? flagByRes[res.reservationNumber] : null;
    const stripe = seg.kind === 'nonarrival' ? NA_STRIPE : seg.kind === 'blackout' ? BLACKOUT_STRIPE : undefined;
    const textColor = transparent ? '#2C2C2A' : pal.t;

    const label =
      seg.kind === 'blackout' ? 'Blackout' : guestName(res) || (seg.kind === 'nonarrival' ? 'Non-arrival' : 'Booked');
    // Note preview only in the Rate view — skipped in Channel + Occupancy.
    const note = colorBy === 'rate' && seg.kind !== 'blackout' ? (res.notes ?? '').trim() : '';
    const title =
      seg.kind === 'blackout'
        ? `${room} — blacked out`
        : seg.kind === 'nonarrival'
        ? `${room} — non-arrival (room freed for resale)`
        : `${room} — ${label}${seg.resold ? ' (resold from a non-arrival)' : ''}`;
    const fullTitle = note ? `${title} · note: ${note}` : title;

    const barStyle: CSSProperties = {
      gridColumn: `${seg.startIdx + 1} / ${seg.endIdx + 2}`,
      gridRow: 1,
      alignSelf: 'center',
      zIndex: 1,
      height: BAR_H,
      margin: '0 2px',
      background: transparent ? 'transparent' : pal.f,
      backgroundImage: stripe,
      border: transparent ? '1px dashed rgba(0,0,0,0.18)' : `1px solid ${pal.b}`,
      borderTopLeftRadius: isTrueStart ? 8 : 0,
      borderBottomLeftRadius: isTrueStart ? 8 : 0,
      borderTopRightRadius: isTrueEnd ? 8 : 0,
      borderBottomRightRadius: isTrueEnd ? 8 : 0,
      color: textColor,
    };

    return (
      <div
        key={`${res.reservationNumber}-${seg.startIdx}`}
        role={onReservationClick ? 'button' : undefined}
        tabIndex={onReservationClick ? 0 : undefined}
        onClick={onReservationClick ? () => onReservationClick(res) : undefined}
        onKeyDown={
          onReservationClick
            ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onReservationClick(res); } }
            : undefined
        }
        title={fullTitle}
        className={`relative flex items-center gap-1 px-1 overflow-hidden ${onReservationClick ? 'cursor-pointer hover:ring-2 hover:ring-indigo-400' : ''}`}
        style={barStyle}
      >
        {seg.kind !== 'blackout' && (
          <span
            className="inline-flex items-center justify-center rounded-full text-white font-medium shrink-0"
            style={{ width: 18, height: 18, fontSize: 9, background: pal.a }}
          >
            {initialsOf(res)}
          </span>
        )}
        {seg.kind === 'nonarrival' && (
          <span className="text-[10px] leading-none shrink-0" aria-hidden>🚨</span>
        )}
        {flag && (
          <span
            className="inline-flex items-center justify-center rounded-full bg-white shrink-0 shadow-sm"
            style={{ width: 14, height: 14, fontSize: 8, color: flag.color, fontWeight: 700 }}
            title={flag.glyph}
          >
            {flag.glyph}
          </span>
        )}
        <span className="text-[11px] leading-none truncate select-none">
          <span className="font-medium">{label}</span>
          {note && (
            <span style={{ opacity: 0.7 }}>
              {' '}
              <span aria-hidden>·</span> {note}
            </span>
          )}
        </span>
        {seg.resold && (
          <span
            className="absolute bottom-0 right-0"
            style={{ width: 0, height: 0, borderLeft: '5px solid transparent', borderBottom: '5px solid #7C3AED' }}
            title="Resold from a non-arrival"
          />
        )}
      </div>
    );
  }

  // Per-day coverage for a room, derived from its segments (occupancy tile mode).
  function occCover(room: Room): Array<{ seg: Segment; first: boolean; last: boolean } | null> {
    const arr: Array<{ seg: Segment; first: boolean; last: boolean } | null> = new Array(days.length).fill(null);
    for (const s of segmentsByRoom[room] ?? []) {
      for (let i = s.startIdx; i <= s.endIdx; i++) arr[i] = { seg: s, first: i === s.startIdx, last: i === s.endIdx };
    }
    return arr;
  }

  // A single night rendered as a discrete tile, tinted by that day's whole-
  // property occupancy (green→red). Used only in the "occupancy" colour-by
  // mode, where clear per-night boxes matter more than a continuous bar.
  function renderOccTile(room: Room, idx: number, cover: { seg: Segment; first: boolean; last: boolean } | null): ReactNode {
    const date = days[idx];
    const isToday = date === todayStr;
    if (!cover) {
      const restriction = restrictionAt.get(`${room}|${date}`);
      if (restriction) return renderRestrictionTile(room, idx, restriction);
      const dayNum = new Date(date + 'T00:00:00').getDate();
      return (
        <div
          key={date}
          style={{
            gridColumn: `${idx + 1} / ${idx + 2}`,
            height: BAR_H,
            margin: '0 1px',
            borderRadius: 6,
            border: isToday ? '1px solid #A5B4FC' : '1px solid #E5E7EB',
            background: isToday ? '#EEF2FF' : undefined,
          }}
          className="flex items-center justify-center"
          title={`${room} — free`}
        >
          <span className="text-[10px] font-medium leading-none select-none" style={{ color: isToday ? '#4338CA' : '#4B5563' }}>{dayNum}</span>
        </div>
      );
    }
    const { seg, first, last } = cover;
    const res = seg.res;
    const pct = Math.round(((bookedCountByDate[date] ?? 0) / ROOMS.length) * 100);
    const heat = occHeat(pct);
    let bg: string, border: string, textColor: string;
    let bgImage: string | undefined;
    if (seg.kind === 'blackout') {
      bg = BLACKOUT_PAL.f; border = BLACKOUT_PAL.b; textColor = BLACKOUT_PAL.t; bgImage = BLACKOUT_STRIPE;
    } else if (seg.kind === 'nonarrival') {
      bg = NA_PAL.f; border = NA_PAL.b; textColor = NA_PAL.t; bgImage = NA_STRIPE;
    } else {
      bg = heat.bg; border = heat.bd; textColor = heat.tx;
    }
    const trueStart = res.checkInDate === days[seg.startIdx];
    const trueEnd = nextDay(days[seg.endIdx]) === res.checkOutDate;
    const lr = first && trueStart ? 8 : 3;
    const rr = last && trueEnd ? 8 : 3;
    const flag = seg.kind === 'active' ? flagByRes[res.reservationNumber] : null;
    const avatarBg = seg.kind === 'nonarrival' ? NA_PAL.a : '#444441';
    const title =
      seg.kind === 'blackout'
        ? `${room} — blacked out`
        : seg.kind === 'nonarrival'
        ? `${room} — non-arrival (room freed for resale)`
        : `${room} — ${guestName(res) || 'booked'}`;

    // Avatar + flag/siren on the check-in tile; compact initials on the
    // continuation nights. No spanning name label (too cluttered to read).
    let inner: ReactNode = null;
    if (seg.kind === 'blackout') {
      inner = first ? <span className="text-[9px] font-medium leading-none" style={{ color: textColor }}>BLK</span> : null;
    } else if (first) {
      inner = (
        <span
          className="relative inline-flex items-center justify-center rounded-full text-white font-medium"
          style={{ width: 18, height: 18, fontSize: 9, background: avatarBg }}
        >
          {initialsOf(res)}
          {flag && (
            <span
              className="absolute inline-flex items-center justify-center rounded-full bg-white shadow-sm"
              style={{ top: -4, right: -5, width: 13, height: 13, fontSize: 8, fontWeight: 700, color: flag.color }}
            >
              {flag.glyph}
            </span>
          )}
          {seg.kind === 'nonarrival' && (
            <span className="absolute leading-none" style={{ top: -5, left: -5, fontSize: 9 }} aria-hidden>🚨</span>
          )}
        </span>
      );
    } else {
      inner = <span className="text-[9px] font-medium leading-none select-none" style={{ color: textColor }}>{initialsOf(res)}</span>;
    }

    return (
      <div
        key={date}
        role={onReservationClick ? 'button' : undefined}
        tabIndex={onReservationClick ? 0 : undefined}
        onClick={onReservationClick ? () => onReservationClick(res) : undefined}
        onKeyDown={
          onReservationClick
            ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onReservationClick(res); } }
            : undefined
        }
        title={title}
        className={`relative flex items-center justify-center overflow-hidden ${onReservationClick ? 'cursor-pointer hover:ring-2 hover:ring-indigo-400' : ''}`}
        style={{
          gridColumn: `${idx + 1} / ${idx + 2}`,
          gridRow: 1,
          alignSelf: 'center',
          height: BAR_H,
          margin: '0 1px',
          background: bg,
          backgroundImage: bgImage,
          border: `1px solid ${border}`,
          borderRadius: `${lr}px ${rr}px ${rr}px ${lr}px`,
          color: textColor,
        }}
      >
        {inner}
      </div>
    );
  }

  // One day of the free-access view: the window the apartment is empty, graded
  // by how usable it is. Corner badges say WHY a turnover window is short —
  // ↓ late checkout (left, pushes the start) / ↑ early check-in (right, pulls
  // the end) — in the same orange/teal the reservation table uses.
  function renderAccessPill(room: Room, idx: number, day: AccessDay): ReactNode {
    const date = days[idx];
    const isToday = date === todayStr;
    const band = accessBand(day);
    const pal = ACCESS_PAL[band];
    const dateLabel = new Date(date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

    const parts: string[] = [`${room} · ${dateLabel}`];
    if (day.free) {
      parts.push(`free ${formatMinutes(day.free.from)}–${formatMinutes(day.free.to)} (${formatDuration(day.minutes)})`);
    } else if (day.staying) {
      parts.push(`guest in all day (${guestName(day.staying) || 'booked'}) — no access`);
    }
    if (day.leaving) {
      parts.push(`${guestName(day.leaving) || 'guest'} leaves ${day.free ? formatMinutes(day.free.from) : ''}${day.lateCheckout ? ' (late checkout)' : ''}`.trim());
    }
    if (day.arriving) {
      parts.push(`${guestName(day.arriving) || 'guest'} arrives ${day.free ? formatMinutes(day.free.to) : ''}${day.earlyCheckIn ? ' (early check-in)' : ''}`.trim());
    }
    if (day.blackout) {
      parts.push(`blackout${day.blackout.blackoutReason ? `: ${day.blackout.blackoutReason}` : ''} — no guest, but check it isn't an owner stay`);
    }

    const clickRes = day.staying;
    const clickable = !!(clickRes && onReservationClick);

    return (
      <div key={date} className="px-0.5" style={{ gridColumn: `${idx + 1} / ${idx + 2}`, gridRow: 1, alignSelf: 'center' }}>
        <div
          role={clickable ? 'button' : undefined}
          tabIndex={clickable ? 0 : undefined}
          onClick={clickable ? () => onReservationClick!(clickRes!) : undefined}
          onKeyDown={
            clickable
              ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onReservationClick!(clickRes!); } }
              : undefined
          }
          title={parts.join(' · ')}
          className={`relative flex flex-col items-center justify-center rounded-lg leading-tight select-none ${isToday ? 'ring-2 ring-indigo-400' : ''} ${clickable ? 'cursor-pointer hover:ring-2 hover:ring-indigo-400' : ''}`}
          style={{
            height: ACCESS_PILL_H,
            background: pal.bg,
            backgroundImage: day.blackout ? ACCESS_BLACKOUT_STRIPE : undefined,
            border: `1px solid ${pal.bd}`,
            color: pal.tx,
          }}
        >
          {!day.free ? (
            <span className="text-sm font-medium">—</span>
          ) : band === 'full' ? (
            <span className="text-xs font-semibold">All day</span>
          ) : (
            <>
              <span className="text-xs font-semibold tabular-nums">{formatMinutes(day.free.from)}</span>
              <span className="text-xs font-semibold tabular-nums">–{formatMinutes(day.free.to)}</span>
            </>
          )}
          {day.lateCheckout && day.free && (
            <span className="absolute top-0.5 left-0.5 inline-flex items-center justify-center rounded-full bg-orange-500 text-white font-bold" style={{ width: 12, height: 12, fontSize: 8 }}>↓</span>
          )}
          {day.earlyCheckIn && day.free && (
            <span className="absolute top-0.5 right-0.5 inline-flex items-center justify-center rounded-full bg-teal-500 text-white font-bold" style={{ width: 12, height: 12, fontSize: 8 }}>↑</span>
          )}
          {day.blackout && (
            <span className="absolute bottom-0.5 right-1 text-[8px] font-bold text-gray-600">BLK</span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-5 mb-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-y-2 mb-4">
        <div className="flex items-center gap-2 min-w-0">
          <p className="text-sm font-semibold text-gray-700">{isBookings ? 'New bookings' : isAccess ? 'Free access' : 'Availability'}</p>
          <span className="text-xs text-gray-400 truncate">{formatDateRange(days)}</span>
        </div>

        <div className="flex items-center gap-3 flex-wrap justify-end">
          {/* Colour-by switch */}
          <label className="flex items-center gap-1.5 text-xs text-gray-500">
            <span className="hidden sm:inline">Colour by</span>
            <select
              value={colorBy}
              onChange={(e) => {
                // Reset the window so each mode lands on its home range
                // (forward for stay views, look-back for bookings).
                setColorBy(e.target.value as ColorBy);
                setStartOffset(0);
                setMonthFilter("");
              }}
              className="border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
            >
              <option value="rate">Rate</option>
              <option value="channel">Channel</option>
              <option value="occupancy">Occupancy</option>
              <option value="bookings">Bookings</option>
              <option value="access">Free access</option>
            </select>
          </label>

          {/* Month picker — idle by default; picking a month pins the grid to it */}
          <label className="flex items-center gap-1.5 text-xs text-gray-500">
            <span className="hidden sm:inline">Month</span>
            <input
              type="month"
              value={monthFilter}
              max={isBookings ? currentMonth : undefined}
              onChange={(e) => {
                setMonthFilter(e.target.value);
                setStartOffset(0);
              }}
              className="border border-gray-200 rounded-md px-2 py-1 text-xs text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              title="Show one whole month — clear it (or hit Today) to go back to the rolling 30 days"
            />
            {monthFilter && (
              <button
                onClick={() => setMonthFilter("")}
                className="p-0.5 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
                title="Clear month — back to the rolling 30 days"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </label>

          {/* Navigation — steps whole months while a month is pinned, weeks otherwise */}
          <div className="flex items-center gap-1">
            <button
              onClick={() =>
                monthFilter
                  ? setMonthFilter((m) => shiftMonth(m, -1))
                  : setStartOffset((o) => Math.max(o - 7, isBookings ? -168 : -14))
              }
              disabled={!monthFilter && startOffset <= (isBookings ? -168 : -14)}
              className="p-1 rounded hover:bg-gray-100 text-gray-500 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              title={monthFilter ? "Previous month" : "Previous week"}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
            </button>

            <button
              onClick={() => {
                setMonthFilter("");
                setStartOffset(0);
              }}
              disabled={!monthFilter && startOffset === 0}
              className="px-2 py-0.5 text-xs font-medium text-indigo-600 hover:bg-indigo-50 rounded transition-colors disabled:opacity-40 disabled:cursor-default disabled:hover:bg-transparent"
              title="Jump to today"
            >
              Today
            </button>

            <button
              onClick={() =>
                monthFilter
                  ? setMonthFilter((m) => shiftMonth(m, 1))
                  : setStartOffset((o) => (isBookings ? Math.min(o + 7, 0) : o + 7))
              }
              disabled={isBookings && (monthFilter ? monthFilter >= currentMonth : startOffset >= 0)}
              className="p-1 rounded hover:bg-gray-100 text-gray-500 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              title={monthFilter ? "Next month" : "Next week"}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </div>

          {/* Parking toggle — irrelevant to the bookings-pace + free-access views */}
          {!isBookings && !isAccess && (
          <button
            onClick={() => setShowParking((v) => !v)}
            className={`px-2 py-1 text-xs font-medium rounded transition-colors ${
              showParking ? "bg-indigo-100 text-indigo-700 hover:bg-indigo-200" : "bg-gray-100 text-gray-500 hover:bg-gray-200"
            }`}
          >
            <span className="flex items-center gap-1">
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8" />
              </svg>
              Parking
            </span>
          </button>
          )}

          {/* Legend — mode-dependent fills + always-on status overlays */}
          <div className="flex items-center gap-2 sm:gap-3 text-xs text-gray-500 flex-wrap">
            {legendItems.map(({ label, pal }) => (
              <span key={label} className="flex items-center gap-1.5" title={label}>
                <span className="inline-block w-3 h-3 rounded" style={{ background: pal.f, border: `1px solid ${pal.b}` }} />
                <span className="hidden lg:inline">{label}</span>
              </span>
            ))}
            {isAccess && (
              <span className="flex items-center gap-1.5" title="Blackout — no guest, but check it isn't an owner stay">
                <span className="inline-block w-3 h-3 rounded" style={{ background: ACCESS_PAL.full.bg, border: `1px solid ${ACCESS_PAL.full.bd}`, backgroundImage: ACCESS_BLACKOUT_STRIPE }} />
                <span className="hidden lg:inline">Blackout</span>
              </span>
            )}
            {!isBookings && !isAccess && (
              <>
                <span className="flex items-center gap-1.5" title="Non-arrival">
                  <span className="inline-block w-3 h-3 rounded" style={{ background: NA_PAL.f, border: `1px solid ${NA_PAL.b}`, backgroundImage: NA_STRIPE }} />
                  <span className="hidden lg:inline">Non-arrival</span>
                </span>
                <span className="flex items-center gap-1.5" title="Blackout">
                  <span className="inline-block w-3 h-3 rounded" style={{ background: BLACKOUT_PAL.f, backgroundImage: BLACKOUT_STRIPE }} />
                  <span className="hidden lg:inline">Blackout</span>
                </span>
                <span className="flex items-center gap-1.5" title="No check-in / check-out (the night is still for sale)">
                  <span className="inline-block w-3 h-3 rounded" style={{ background: RESTRICTION_PAL.f, border: `1px solid ${RESTRICTION_PAL.b}` }} />
                  <span className="hidden lg:inline">No in/out</span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Grid — scrollable on small screens */}
      <div className="overflow-x-auto">
        <div style={{ minWidth }}>
          {/* Day header */}
          <div style={{ display: 'grid', gridTemplateColumns: rowCols, alignItems: 'end' }} className="mb-1.5">
            <div />
            <div style={{ display: 'grid', gridTemplateColumns: trackCols }}>
              {days.map((date) => {
                const d = new Date(date + "T00:00:00");
                const dayNum = d.getDate();
                const isToday = date === todayStr;
                const bookedCount = bookedCountByDate[date] ?? 0;
                const pct = Math.round((bookedCount / ROOMS.length) * 100);
                const madeCount = newBookingsByDate[date] ?? 0;
                const chip = isBookings
                  ? MADE_CHIP[madeBand(madeCount, newBookingStats.max)]
                  : isAccess
                  ? { bg: '#F3F4F6', tx: '#374151' }
                  : occChip(pct);
                const chipTitle = isBookings
                  ? `${madeCount} booking${madeCount === 1 ? '' : 's'} made`
                  : bookedCount === 0 ? "All rooms free" : `${bookedCount} / ${ROOMS.length} rooms booked`;
                const dayAbbr = d.toLocaleString("en-GB", { weekday: "short" }).slice(0, 2);
                return (
                  <div key={date} className="px-px">
                    <div
                      className={`rounded-md px-0.5 py-0.5 ${isToday ? "ring-2 ring-indigo-400 ring-inset" : ""}`}
                      style={{ background: chip.bg, color: chip.tx }}
                      title={chipTitle}
                    >
                      <div className={`text-center ${isAccess ? "text-sm" : "text-xs"} font-bold leading-none ${isToday ? "underline" : ""}`}>{dayNum}</div>
                      <div className="text-center text-[9px] leading-tight opacity-70">{dayAbbr}</div>
                      <div className="text-center text-[9px] leading-tight opacity-70 h-3">
                        {d.toLocaleString("en-GB", { month: "short" })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="pl-2 text-[10px] font-medium text-gray-400 text-right">{isBookings ? 'Total' : 'Occ'}</div>
          </div>

          {isBookings ? (
            /* Bookings view — a single look-back heat strip: one cell per day,
               tinted by how many reservations were made that day (count shown). */
            <div className="mt-1">
              <div style={{ display: 'grid', gridTemplateColumns: rowCols, alignItems: 'center' }}>
                <div className="pr-2 text-xs font-medium text-gray-500 text-right whitespace-nowrap">New</div>
                <div style={{ display: 'grid', gridTemplateColumns: trackCols }}>
                  {days.map((date) => {
                    const count = newBookingsByDate[date] ?? 0;
                    const tile = MADE_TILE[madeBand(count, newBookingStats.max)];
                    const isToday = date === todayStr;
                    const label = new Date(date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
                    return (
                      <div key={date} className="px-px">
                        <div
                          className={`flex items-center justify-center rounded-md ${isToday ? 'ring-2 ring-indigo-400 ring-inset' : ''}`}
                          style={{ height: '3rem', background: tile.bg, border: `1px solid ${tile.bd}`, color: tile.tx }}
                          title={`${count} booking${count === 1 ? '' : 's'} made on ${label}`}
                        >
                          <span className="text-sm font-bold tabular-nums leading-none">{count > 0 ? count : ''}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="pl-2 text-right text-xs font-semibold text-gray-600 tabular-nums">{newBookingStats.total}</div>
              </div>
              <p className="mt-2 text-[11px] text-gray-400">
                New bookings per day, by the date each reservation was made · {newBookingStats.total} in this window
                {newBookingStats.busiest
                  ? ` · busiest ${new Date(newBookingStats.busiest.date + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} (${newBookingStats.busiest.count})`
                  : ''}
              </p>
            </div>
          ) : (
          <>
          {categoryGroups.map((group) => {
            const style = CATEGORY_STYLES[group.category];
            const isCollapsed = collapsed[group.category];
            const groupRooms = group.rooms;
            const occPct = occByCategory[group.category] ?? 0;
            return (
              <div key={group.category}>
                {/* Category header row — collapse toggle + occupancy % for the window */}
                <div className={`flex items-center gap-2 px-2 py-1.5 my-1 rounded-md border ${style.headerBorder} ${style.headerBg} ${style.headerText}`}>
                  <button
                    onClick={() => setCollapsed((c) => ({ ...c, [group.category]: !c[group.category] }))}
                    className="flex items-center gap-2 hover:brightness-95 transition"
                    title={isCollapsed ? `Show ${group.category} rooms` : `Hide ${group.category} rooms`}
                  >
                    <svg
                      className={`w-3.5 h-3.5 ${style.chevron} transition-transform ${isCollapsed ? '-rotate-90' : ''}`}
                      fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                    </svg>
                    <span className="text-xs font-semibold uppercase tracking-wide">{group.category}</span>
                    <span className="text-[11px] opacity-70 font-medium">
                      · {groupRooms.length} room{groupRooms.length === 1 ? '' : 's'}
                    </span>
                  </button>
                  {/* Occupancy for the displayed period */}
                  <span className="ml-auto flex items-center gap-2" title={`${group.category} occupancy for ${formatDateRange(days)}`}>
                    <span className="text-[11px] opacity-70 hidden sm:inline">occupancy</span>
                    <span className="inline-block w-16 h-1.5 rounded-full bg-black/10 overflow-hidden">
                      <span className="block h-1.5" style={{ width: `${occPct}%`, background: occBarColor(occPct) }} />
                    </span>
                    <span className="text-xs font-semibold tabular-nums">{occPct}%</span>
                  </span>
                </div>

                {/* Day-cell rows */}
                {!isCollapsed && groupRooms.map((room) => (
                  <div key={room} style={{ display: 'grid', gridTemplateColumns: rowCols, alignItems: 'center', height: rowH }}>
                    <div className="pr-2 text-xs font-medium text-gray-500 text-right whitespace-nowrap">{room}</div>

                    {/* Track: continuous bars (rate / channel), per-night tiles (occupancy) or access pills */}
                    <div style={{ display: 'grid', gridTemplateColumns: trackCols, position: 'relative', height: rowH }}>
                      {isAccess ? (
                        (accessByRoom[room] ?? []).map((day, idx) => renderAccessPill(room as Room, idx, day))
                      ) : colorBy === 'occupancy' ? (
                        occCover(room as Room).map((cover, idx) => renderOccTile(room as Room, idx, cover))
                      ) : (
                        <>
                          {days.map((date, idx) => {
                            const isToday = date === todayStr;
                            return (
                              <div
                                key={date}
                                style={{ gridColumn: `${idx + 1} / ${idx + 2}`, gridRow: 1 }}
                                className={`border-r border-gray-100 ${isToday ? 'bg-indigo-50/60' : ''}`}
                              />
                            );
                          })}
                          {(segmentsByRoom[room] ?? []).map((seg) => renderBar(room as Room, seg))}
                          {(restrictionRunsByRoom[room] ?? []).map((run) => renderRestrictionBar(room as Room, run))}
                        </>
                      )}
                    </div>

                    {/* Per-room occupancy for the visible window */}
                    <div className="pl-2 flex items-center justify-end gap-1.5 whitespace-nowrap">
                      <span className="inline-block w-8 h-1.5 rounded-full bg-gray-100 overflow-hidden">
                        <span className="block h-1.5" style={{ width: `${occByRoom[room] ?? 0}%`, background: occBarColor(occByRoom[room] ?? 0) }} />
                      </span>
                      <span className="text-xs text-gray-600 tabular-nums w-8 text-right">{occByRoom[room] ?? 0}%</span>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}

          {isAccess && (
            <div style={{ display: 'grid', gridTemplateColumns: rowCols }} className="mt-2">
              <div />
              <p className="text-[11px] text-gray-500 leading-relaxed">
                When each apartment is empty. Guests check out at {STANDARD_CHECKOUT_TIME} and check in at {STANDARD_CHECKIN_TIME};{' '}
                <span className="inline-flex items-center justify-center rounded-full bg-orange-500 text-white font-bold align-middle" style={{ width: 12, height: 12, fontSize: 8 }}>↓</span>{' '}
                late checkout moves the start to {LATE_CHECKOUT_TIME},{' '}
                <span className="inline-flex items-center justify-center rounded-full bg-teal-500 text-white font-bold align-middle" style={{ width: 12, height: 12, fontSize: 8 }}>↑</span>{' '}
                early check-in moves the end to {EARLY_CHECKIN_TIME}{' '}(each booking&apos;s effective rate perks, including overrides).
                The turnover window is also when cleaners are in.
              </p>
            </div>
          )}

          {/* Parking rows */}
          {!isAccess && showParking && (
            <div className="mt-2 pt-2 border-t border-gray-200">
              {PARKING_SPACES.map((ps) => {
                const spaceGrid = parkingResult.grid.get(ps.space);
                return (
                  <div key={ps.space} style={{ display: 'grid', gridTemplateColumns: rowCols, alignItems: 'center', height: ROW_H }}>
                    <div className="pr-2 text-xs font-medium text-gray-500 text-right whitespace-nowrap">{parkingRowLabel(ps.space)}</div>
                    <div style={{ display: 'grid', gridTemplateColumns: trackCols, height: ROW_H, alignItems: 'center' }}>
                      {days.map((date) => {
                        const cell = spaceGrid?.get(date) ?? null;
                        const isToday = date === todayStr;
                        const occupied = cell != null;
                        const occupantRes = occupied
                          ? reservations.find((r) => r.reservationNumber === cell!.reservationNumber)
                          : null;
                        const roomStr = occupantRes ? formatRoomForTooltip(occupantRes.room) : '';
                        // Spare = held, but no car parks there (guest has no car, or fewer cars than apartments).
                        const spare = occupied && cell!.spare === true;
                        // Unanswered = the guest hasn't said yet whether they're bringing a car.
                        const unanswered = occupied && cell!.unanswered === true;
                        const title = !occupied
                          ? `P${ps.space} — free`
                          : `P${ps.space}-${cell!.initials}${roomStr ? `-${roomStr}` : ''}${
                              spare ? ' — spare, no car parks here'
                                : unanswered ? ' — no answer yet about a car'
                                : cell!.plate ? ` — ${cell!.plate}` : ''
                            }`;
                        return (
                          <div key={date} className="px-px flex items-center">
                            <div
                              className={`w-full flex items-center justify-center rounded ${
                                spare ? "bg-emerald-50 border border-dashed border-emerald-400"
                                  : unanswered ? "bg-yellow-200"
                                  : occupied ? "bg-rose-200" : "bg-emerald-50"
                              } ${isToday ? 'ring-1 ring-indigo-300 ring-inset' : ''}`}
                              style={{ height: BAR_H }}
                              title={title}
                            >
                              {occupied && (
                                <span className={`text-[9px] font-bold leading-none select-none ${
                                  spare ? "text-emerald-700" : unanswered ? "text-yellow-800" : "text-rose-800"
                                }`}>
                                  {cell!.initials}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    <div />
                  </div>
                );
              })}
              <div style={{ display: 'grid', gridTemplateColumns: rowCols }} className="mt-1.5">
                <div />
                <div className="flex items-center gap-3 text-[11px] text-gray-500 flex-wrap">
                  <span className="flex items-center gap-1.5"><span className="inline-block w-3 h-3 rounded bg-rose-200" />Coming by car</span>
                  <span className="flex items-center gap-1.5"><span className="inline-block w-3 h-3 rounded bg-yellow-200" />No answer yet</span>
                  <span className="flex items-center gap-1.5"><span className="inline-block w-3 h-3 rounded bg-emerald-50 border border-dashed border-emerald-400" />Spare — no car parks here</span>
                  <span className="flex items-center gap-1.5"><span className="inline-block w-3 h-3 rounded bg-emerald-50 border border-emerald-100" />Free</span>
                </div>
              </div>
            </div>
          )}
          </>
          )}
        </div>
      </div>
    </div>
  );
}
