import { describe, expect, it } from "vitest";
import {
  addDays,
  carriersForIssue,
  errandAlerts,
  errandRevealDate,
  isErrand,
  isErrandDue,
} from "./errands";
import type { Issue, Reservation } from "@/types/reservation";

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: "t1",
  category: "special",
  text: "Připravit láhev vína",
  actionableDate: "2026-12-14",
  resolved: false,
  createdAt: "2026-12-01T10:00:00Z",
  timing: "prep",
  ...over,
});

const res = (over: Partial<Reservation> = {}): Reservation =>
  ({
    reservationNumber: "BH-1",
    firstName: "Jan",
    lastName: "Novák",
    room: "K.203",
    checkInDate: "2026-12-14",
    checkOutDate: "2026-12-16",
    issues: [issue()],
    ...over,
  }) as Reservation;

describe("isErrand", () => {
  it("is an open before-arrival cleaner task with text", () => {
    expect(isErrand(issue())).toBe(true);
  });
  it("legacy task without timing counts as before arrival", () => {
    expect(isErrand(issue({ timing: undefined }))).toBe(true);
  });
  it("during/after, resolved, facility or empty text are not errands", () => {
    expect(isErrand(issue({ timing: "after" }))).toBe(false);
    expect(isErrand(issue({ resolved: true }))).toBe(false);
    expect(isErrand(issue({ category: "facility" }))).toBe(false);
    expect(isErrand(issue({ text: "  " }))).toBe(false);
  });
});

describe("when an errand reaches a cleaner", () => {
  it("the day before arrival, through the arrival day", () => {
    expect(errandRevealDate("2026-12-01")).toBe("2026-11-30");
    expect(isErrandDue("2026-12-14", "2026-12-12")).toBe(false);
    expect(isErrandDue("2026-12-14", "2026-12-13")).toBe(true);
    expect(isErrandDue("2026-12-14", "2026-12-14")).toBe(true);
    expect(isErrandDue("2026-12-14", "2026-12-15")).toBe(false);
  });
  it("addDays crosses a year", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("errandAlerts", () => {
  it("alerts when the errand is due and nobody is on site that day", () => {
    const alerts = errandAlerts([res()], { "2026-12-14": [] }, "2026-12-13");
    expect(alerts.map((a) => [a.reservation.reservationNumber, a.issue.id, a.date])).toEqual([
      ["BH-1", "t1", "2026-12-14"],
    ]);
  });
  it("no alert when someone is on site", () => {
    expect(errandAlerts([res()], { "2026-12-14": ["Jana"] }, "2026-12-13")).toEqual([]);
  });
  it("no alert before the errand is due", () => {
    expect(errandAlerts([res()], {}, "2026-12-12")).toEqual([]);
  });
  it("no alert when on-site data is unknown", () => {
    expect(errandAlerts([res()], null, "2026-12-13")).toEqual([]);
  });
  it("cancelled stays and non-errand tasks don't alert", () => {
    expect(errandAlerts([res({ isCancelled: true })], {}, "2026-12-13")).toEqual([]);
    expect(errandAlerts([res({ issues: [issue({ timing: "after" })] })], {}, "2026-12-13")).toEqual([]);
  });
});

describe("carriersForIssue", () => {
  it("collects the pick for every apartment the task went to", () => {
    const pick = { date: "2026-12-14", rule: "on-site" as const, pickedAt: "x" };
    const carriers = {
      "t1|BH-1": { ...pick, cleanerId: "c1", cleanerName: "Jana" },
      "t1|BH-2": { ...pick, cleanerId: "c2", cleanerName: "Petra" },
      "t10|BH-1": { ...pick, cleanerId: "c3" },
    };
    expect(carriersForIssue("t1", carriers).map((c) => c.cleanerName)).toEqual(["Jana", "Petra"]);
  });
});
