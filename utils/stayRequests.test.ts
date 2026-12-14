import { describe, expect, it } from "vitest";
import {
  activeStayRequests,
  buildStayRequest,
  canAddStayRequest,
  canHaveMidStayCleaning,
  isStayRequest,
  stayRequestDate,
} from "./stayRequests";
import type { Issue, Reservation } from "@/types/reservation";

const issue = (over: Partial<Issue> = {}): Issue => ({
  id: "r1",
  category: "lateCheckout",
  text: "",
  actionableDate: "2026-12-21",
  resolved: false,
  createdAt: "2026-12-14T10:00:00Z",
  ...over,
});

const stay = (issues: Issue[] = [], over: Partial<Reservation> = {}) =>
  ({ checkInDate: "2026-12-18", checkOutDate: "2026-12-21", issues, ...over }) as Reservation;

describe("isStayRequest", () => {
  it("covers early, late and mid-stay cleaning only", () => {
    expect(isStayRequest("earlyCheckin")).toBe(true);
    expect(isStayRequest("lateCheckout")).toBe(true);
    expect(isStayRequest("cleaning")).toBe(true);
    expect(isStayRequest("special")).toBe(false);
    expect(isStayRequest(undefined)).toBe(false);
  });
});

describe("activeStayRequests", () => {
  it("a resolved late checkout is no longer seen by the cleaner", () => {
    expect(activeStayRequests(stay([issue({ resolved: true })]), "lateCheckout")).toEqual([]);
  });
  it("a resolved mid-stay cleaning is still a cleaning", () => {
    const c = issue({ category: "cleaning", actionableDate: "2026-12-19", resolved: true });
    expect(activeStayRequests(stay([c]), "cleaning")).toEqual([c]);
  });
  it("only the asked kind", () => {
    expect(activeStayRequests(stay([issue()]), "earlyCheckin")).toEqual([]);
  });
});

describe("canHaveMidStayCleaning", () => {
  it("needs a night strictly inside the stay", () => {
    expect(canHaveMidStayCleaning(stay())).toBe(true);
    expect(canHaveMidStayCleaning(stay([], { checkOutDate: "2026-12-19" }))).toBe(false);
    expect(canHaveMidStayCleaning(stay([], { checkOutDate: "2026-12-20" }))).toBe(true);
  });
});

describe("canAddStayRequest", () => {
  it("one late checkout per single-apartment stay", () => {
    expect(canAddStayRequest(stay(), "lateCheckout", 1)).toBe(true);
    expect(canAddStayRequest(stay([issue()]), "lateCheckout", 1)).toBe(false);
  });
  it("a resolved one does not block a new one", () => {
    expect(canAddStayRequest(stay([issue({ resolved: true })]), "lateCheckout", 1)).toBe(true);
  });
  it("multi-apartment: another apartment can still get one", () => {
    expect(canAddStayRequest(stay([issue({ apartment: "BH-2" })]), "lateCheckout", 3)).toBe(true);
  });
  it("multi-apartment: blocked once one covers all apartments", () => {
    expect(canAddStayRequest(stay([issue()]), "lateCheckout", 3)).toBe(false);
  });
  it("multi-apartment: blocked once every apartment has its own", () => {
    const all = ["BH-1", "BH-2"].map((a, n) => issue({ id: `r${n}`, apartment: a }));
    expect(canAddStayRequest(stay(all), "lateCheckout", 2)).toBe(false);
  });
  it("mid-stay cleanings can be several, but not on a one-night stay", () => {
    const c = issue({ category: "cleaning", actionableDate: "2026-12-19" });
    expect(canAddStayRequest(stay([c]), "cleaning", 1)).toBe(true);
    expect(canAddStayRequest(stay([], { checkOutDate: "2026-12-19" }), "cleaning", 1)).toBe(false);
  });
});

describe("stayRequestDate / buildStayRequest", () => {
  it("early on arrival, late on departure, cleaning on the middle night by default", () => {
    expect(stayRequestDate("earlyCheckin", stay())).toBe("2026-12-18");
    expect(stayRequestDate("lateCheckout", stay())).toBe("2026-12-21");
    expect(stayRequestDate("cleaning", stay())).toBe("2026-12-19");
    expect(stayRequestDate("cleaning", stay(), "2026-12-20")).toBe("2026-12-20");
  });
  it("builds an open request with a trimmed note and optional apartment", () => {
    expect(
      buildStayRequest("lateCheckout", stay(), {
        id: "x",
        nowIso: "2026-12-14T10:00:00Z",
        note: "  Host odjíždí ve 14:00 ",
        apartment: "BH-2",
      }),
    ).toEqual({
      id: "x",
      category: "lateCheckout",
      text: "Host odjíždí ve 14:00",
      actionableDate: "2026-12-21",
      resolved: false,
      createdAt: "2026-12-14T10:00:00Z",
      apartment: "BH-2",
    });
  });
  it("no note and no apartment leave text empty and apartment off", () => {
    const r = buildStayRequest("earlyCheckin", stay(), { id: "y", nowIso: "t" });
    expect(r.text).toBe("");
    expect("apartment" in r).toBe(false);
  });
});
