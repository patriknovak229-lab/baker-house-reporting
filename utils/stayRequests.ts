import type { Issue, IssueCategory, Reservation } from "@/types/reservation";
import { defaultMidStayDate, isMidStayDate } from "./midStayCleaning";

/**
 * Stay requests — the three standard things an operator switches on for a
 * reservation in the drawer: early check-in, late checkout, a mid-stay
 * cleaning. Unlike a task there is nothing to resolve: a request simply exists
 * on the stay, and the cleaning app shows it to the cleaner on the day.
 *
 * They are stored as ordinary issues (categories earlyCheckin / lateCheckout /
 * cleaning), so publishing to the cleaning app is unchanged:
 *   - early/late: the cleaning app reads UNRESOLVED ones; the note, if any,
 *     replaces its fixed line (cleaning app, cleaning-schedule.ts);
 *   - mid-stay cleaning: published whether resolved or not — the request IS
 *     the cleaning (utils/cleaningRequestsPublish.ts).
 */
export type StayRequestKind = "earlyCheckin" | "lateCheckout" | "cleaning";

export const STAY_REQUEST_KINDS: readonly StayRequestKind[] = ["earlyCheckin", "lateCheckout", "cleaning"];

type StayDates = Pick<Reservation, "checkInDate" | "checkOutDate">;

export function isStayRequest(category: IssueCategory | undefined): category is StayRequestKind {
  return category === "earlyCheckin" || category === "lateCheckout" || category === "cleaning";
}

/** The requests of one kind the cleaner actually sees. */
export function activeStayRequests(r: Pick<Reservation, "issues">, kind: StayRequestKind): Issue[] {
  return (r.issues ?? []).filter((i) => i.category === kind && (kind === "cleaning" || !i.resolved));
}

/** A one-night stay has no night strictly between arrival and departure. */
export function canHaveMidStayCleaning(r: StayDates): boolean {
  return isMidStayDate(r, defaultMidStayDate(r));
}

/**
 * Whether one more request of this kind makes sense. Mid-stay cleanings can be
 * several (long stays). Early/late is one per apartment: on a multi-apartment
 * reservation another can be added until one covers all apartments or every
 * apartment has its own.
 */
export function canAddStayRequest(
  r: StayDates & Pick<Reservation, "issues">,
  kind: StayRequestKind,
  apartmentCount: number,
): boolean {
  if (kind === "cleaning") return canHaveMidStayCleaning(r);
  const active = activeStayRequests(r, kind);
  if (active.length === 0) return true;
  if (apartmentCount <= 1) return false;
  if (active.some((i) => !i.apartment)) return false;
  return new Set(active.map((i) => i.apartment)).size < apartmentCount;
}

/** Early check-in is on the arrival day, late checkout on the departure day;
 *  a mid-stay cleaning on the night picked (default: the middle one). */
export function stayRequestDate(kind: StayRequestKind, r: StayDates, cleaningDate?: string): string {
  if (kind === "earlyCheckin") return r.checkInDate;
  if (kind === "lateCheckout") return r.checkOutDate;
  return cleaningDate ?? defaultMidStayDate(r);
}

export function buildStayRequest(
  kind: StayRequestKind,
  r: StayDates,
  opts: { id: string; nowIso: string; note?: string; date?: string; apartment?: string | null },
): Issue {
  return {
    id: opts.id,
    category: kind,
    text: (opts.note ?? "").trim(),
    actionableDate: stayRequestDate(kind, r, opts.date),
    resolved: false,
    createdAt: opts.nowIso,
    ...(opts.apartment ? { apartment: opts.apartment } : {}),
  };
}
