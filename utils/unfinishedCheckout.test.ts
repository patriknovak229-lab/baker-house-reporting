import { describe, expect, it } from "vitest";
import { isUnfinishedCheckout, unfinishedCheckoutVerdict } from "./unfinishedCheckout";

const WINDOW = 30 * 60 * 1000;
// BH-95080626 as Beds24 returned it, 43 s after it was written.
const created = "2026-10-22T13:11:20Z";
const now = new Date("2026-10-22T13:12:03Z").getTime();

describe("isUnfinishedCheckout", () => {
  it("flags a just-written cancelled booking with no cancelTime (BH-95080626)", () => {
    expect(isUnfinishedCheckout({ status: "cancelled", cancelTime: null, bookingTime: created }, now, WINDOW)).toBe(true);
  });

  it("keeps a real cancellation (cancelTime set) as a cancellation", () => {
    expect(
      isUnfinishedCheckout({ status: "cancelled", cancelTime: "2026-10-22T13:12:00Z", bookingTime: created }, now, WINDOW),
    ).toBe(false);
  });

  it("ignores old bookings with a missing cancelTime", () => {
    expect(
      isUnfinishedCheckout({ status: "cancelled", cancelTime: null, bookingTime: "2026-08-19T07:01:40Z" }, now, WINDOW),
    ).toBe(false);
  });

  it("ignores live bookings", () => {
    expect(isUnfinishedCheckout({ status: "confirmed", bookingTime: created }, now, WINDOW)).toBe(false);
    expect(isUnfinishedCheckout({ status: "new", bookingTime: created }, now, WINDOW)).toBe(false);
  });
});

describe("unfinishedCheckoutVerdict", () => {
  // BH-96978615: written 14:05:06 as an unpaid checkout, paid 14:06:08.
  const t0 = new Date("2026-11-30T14:05:06Z").getTime();
  const min = 60 * 1000;
  const unpaid = { status: "cancelled", cancelTime: null, bookingTime: "2026-11-30T14:05:06Z" };

  it("waits while the guest may still be on the payment page", () => {
    expect(unfinishedCheckoutVerdict(unpaid, t0, t0 + 62 * 1000)).toBe("wait");
    expect(unfinishedCheckoutVerdict(unpaid, t0, t0 + 14 * min)).toBe("wait");
  });

  it("drops it once the guest paid (BH-96978615 became status new)", () => {
    expect(unfinishedCheckoutVerdict({ ...unpaid, status: "new" }, t0, t0 + 2 * min)).toBe("drop");
    expect(unfinishedCheckoutVerdict({ ...unpaid, paymentsReceived: 1927.5 }, t0, t0 + 20 * min)).toBe("drop");
  });

  it("alerts when it is still unpaid after the grace period", () => {
    expect(unfinishedCheckoutVerdict(unpaid, t0, t0 + 15 * min)).toBe("alert");
  });

  it("drops real cancellations, vanished bookings past max age, and stale entries", () => {
    expect(unfinishedCheckoutVerdict({ ...unpaid, cancelTime: "2026-11-30T14:30:00Z" }, t0, t0 + 30 * min)).toBe("drop");
    expect(unfinishedCheckoutVerdict(undefined, t0, t0 + 20 * min)).toBe("wait");
    expect(unfinishedCheckoutVerdict(undefined, t0, t0 + 25 * 60 * min)).toBe("drop");
    expect(unfinishedCheckoutVerdict(unpaid, t0, t0 + 25 * 60 * min)).toBe("drop");
  });
});
