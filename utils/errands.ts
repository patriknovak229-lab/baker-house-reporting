/**
 * "Before arrival" room tasks are ERRANDS: done on the guest's arrival day by a
 * cleaner who is there anyway, shown to that cleaner from the day before.
 *
 * The cleaning app decides WHO (baker-house-cleaning/src/lib/errands.ts — keep
 * the two in step): the cleaner of that apartment on the arrival day, otherwise
 * whoever else is on site that day, picked once and kept. It stores the pick
 * in the Redis hash `baker:errand-carriers`, keyed `<task id>|<booking>`.
 *
 * This side needs three things, all here: which tasks are errands, when one
 * reaches a cleaner, and the operator alert — an errand due tomorrow or today
 * when nobody has a cleaning that day. That alert is worked out from the
 * cleaning data in Postgres, not from the stored picks, so it fires even if
 * nobody has opened the cleaning app since the errand became due.
 *
 * Client-safe: no server imports.
 */
import type { Issue, Reservation } from "@/types/reservation";

export const ERRAND_CARRIERS_KEY = "baker:errand-carriers";

/** As the cleaning app stores it. */
export interface ErrandCarrier {
  cleanerId: string;
  /** The errand day the pick was made for. */
  date: string;
  /** "room" = cleans the errand's own apartment that day; "on-site" = there for another one. */
  rule: "room" | "on-site";
  pickedAt: string;
}

/** What /api/errands returns: who is on site, and who got which errand. */
export interface ErrandsSnapshot {
  today: string;
  /** Day (today, tomorrow) → names of cleaners with a cleaning that day. */
  onSite: Record<string, string[]>;
  /** `<task id>|<booking>` → the pick, with the cleaner's name. */
  carriers: Record<string, ErrandCarrier & { cleanerName?: string }>;
}

/** YYYY-MM-DD ± n days, without timezone drift. */
export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** An open "Room Task — cleaners" set to before arrival. Legacy tasks logged
 *  before the timing picker existed count as before arrival — the cleaning
 *  app's feed treats them the same way. */
export function isErrand(issue: Issue): boolean {
  return (
    !issue.resolved &&
    issue.category === "special" &&
    (issue.timing ?? "prep") === "prep" &&
    !!issue.text?.trim()
  );
}

/** The day a cleaner first sees an errand for this arrival. */
export function errandRevealDate(arrival: string): string {
  return addDays(arrival, -1);
}

/** Due: from the day before arrival through the arrival day. */
export function isErrandDue(arrival: string, today: string): boolean {
  return errandRevealDate(arrival) <= today && today <= arrival;
}

export interface ErrandAlert {
  reservation: Reservation;
  issue: Issue;
  /** The arrival day nobody is on site for. */
  date: string;
}

/**
 * Errands due tomorrow or today with nobody on site that day — the operator
 * has to assign a cleaning that day or handle it themselves. `onSite` null =
 * unknown (the endpoint failed): no alert rather than a false one.
 */
export function errandAlerts(
  reservations: Reservation[],
  onSite: Record<string, string[]> | null,
  today: string,
): ErrandAlert[] {
  if (!onSite) return [];
  const out: ErrandAlert[] = [];
  for (const r of reservations) {
    if (r.isCancelled || r.isBlackout || !r.checkInDate) continue;
    if (!isErrandDue(r.checkInDate, today)) continue;
    if ((onSite[r.checkInDate]?.length ?? 0) > 0) continue;
    for (const issue of r.issues ?? []) {
      if (isErrand(issue)) out.push({ reservation: r, issue, date: r.checkInDate });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** The picks stored for one task — one per apartment it went to. */
export function carriersForIssue(
  issueId: string,
  carriers: ErrandsSnapshot["carriers"] | undefined,
): (ErrandCarrier & { cleanerName?: string })[] {
  if (!carriers) return [];
  const prefix = `${issueId}|`;
  return Object.entries(carriers)
    .filter(([key]) => key.startsWith(prefix))
    .map(([, c]) => c);
}
