import { describe, it, expect } from "vitest";
import type { Channel, NonArrival } from "@/types/reservation";
import { anyStayActionAllowed, hostCancelTargets, stayActionBlockers, type StayActionContext } from "./stayActions";

const today = "2026-12-15";
const admin: StayActionContext = { today, canRefund: true, canEditBookings: true };
const user: StayActionContext = { today, canRefund: false, canEditBookings: false };

const direct = {
  channel: "Direct-Web" as Channel,
  checkInDate: "2027-01-13",
  checkOutDate: "2027-01-15",
  numberOfNights: 2,
  isCancelled: false,
  isBlackout: false,
  nonArrival: null as NonArrival | null,
};
const booking = { ...direct, channel: "Booking.com" as Channel };

describe("stayActionBlockers", () => {
  it("offers all four on a live future direct booking", () => {
    expect(stayActionBlockers(direct, admin)).toEqual({
      guestCancel: null,
      hostCancel: null,
      nonArrival: null,
      shorten: null,
    });
  });

  it("keeps the guest cancellation to direct bookings — OTA guests cancel on the OTA", () => {
    const b = stayActionBlockers(booking, admin);
    expect(b.guestCancel).toMatch(/Booking\.com guests cancel on Booking\.com/);
    expect(b.hostCancel).toBeNull();
    expect(b.nonArrival).toBeNull();
    expect(b.shorten).toBeNull();
  });

  it("treats a corporate booking as direct", () => {
    expect(stayActionBlockers({ ...direct, channel: "Corporate" as Channel }, admin).guestCancel).toBeNull();
  });

  it("blocks everything but the record on a cancelled booking", () => {
    const b = stayActionBlockers({ ...direct, isCancelled: true }, admin);
    expect(b.guestCancel).toBe("Already cancelled");
    expect(b.hostCancel).toBe("Already cancelled");
    expect(b.shorten).toBe("Already cancelled");
    expect(b.nonArrival).toMatch(/already cancelled in Beds24/);
  });

  it("says a non-arrival is already marked rather than offering it again", () => {
    const na: NonArrival = { flaggedAt: "2026-12-14T10:00:00Z", flaggedBy: "ops@x.cz", originalPriceCzk: 5000 };
    const b = stayActionBlockers({ ...booking, isCancelled: true, nonArrival: na }, admin);
    expect(b.nonArrival).toBe("Already marked as a non-arrival");
    expect(b.hostCancel).toBe("Marked as a non-arrival");
    expect(b.shorten).toBe("Marked as a non-arrival");
  });

  it("refuses everything on a blackout", () => {
    const b = stayActionBlockers({ ...direct, isBlackout: true }, admin);
    expect(Object.values(b).every((v) => v != null)).toBe(true);
  });

  it("won't cancel or shorten a stay that is over, but a non-arrival can be flagged after the fact", () => {
    const past = { ...booking, checkInDate: "2026-12-10", checkOutDate: "2026-12-12" };
    const b = stayActionBlockers(past, admin);
    expect(b.hostCancel).toBe("The stay is over");
    expect(b.shorten).toBe("The stay is over");
    expect(b.nonArrival).toBeNull();
  });

  it("still cancels on the departure day, but there is nothing left to shorten", () => {
    const leaving = { ...direct, checkInDate: "2026-12-12", checkOutDate: today, numberOfNights: 3 };
    const b = stayActionBlockers(leaving, admin);
    expect(b.hostCancel).toBeNull();
    expect(b.guestCancel).toBeNull();
    expect(b.shorten).toBe("The stay is over");
  });

  it("can't shorten a one-night stay", () => {
    expect(stayActionBlockers({ ...direct, numberOfNights: 1 }, admin).shorten).toMatch(/one-night/);
  });

  it("explains the booking state before the role", () => {
    expect(stayActionBlockers({ ...direct, isCancelled: true }, user).hostCancel).toBe("Already cancelled");
    expect(stayActionBlockers(direct, user)).toEqual({
      guestCancel: "Admins only",
      hostCancel: "Admins only",
      nonArrival: "Admins only",
      shorten: "Admins only",
    });
  });

  it("lets someone who can edit bookings but not refund do everything except the guest cancellation", () => {
    const b = stayActionBlockers(direct, { today, canRefund: false, canEditBookings: true });
    expect(b.guestCancel).toBe("Admins only");
    expect(b.hostCancel).toBeNull();
  });
});

describe("anyStayActionAllowed", () => {
  it("hides the row from someone who may use none of them", () => {
    expect(anyStayActionAllowed(user)).toBe(false);
    expect(anyStayActionAllowed({ canRefund: false, canEditBookings: true })).toBe(true);
  });
});

describe("hostCancelTargets", () => {
  const primary = { id: 100, status: "confirmed", arrival: "2027-01-13", departure: "2027-01-15" };

  it("cancels just the booking when it stands alone", () => {
    expect(hostCancelTargets(primary, [primary], { apartmentIds: [], groupIds: [] })).toEqual([100]);
  });

  it("cancels every apartment of a merged multi-apartment reservation", () => {
    const fetched = [
      primary,
      { id: 101, status: "confirmed", arrival: "2027-01-13", departure: "2027-01-15" },
      // An apartment the drawer shows for this reservation goes even if its dates differ.
      { id: 102, status: "new", arrival: "2027-01-13", departure: "2027-01-14" },
    ];
    expect(hostCancelTargets(primary, fetched, { apartmentIds: [100, 101, 102], groupIds: [] })).toEqual([100, 101, 102]);
  });

  it("takes booking-group members only when they share the stay's dates", () => {
    const fetched = [
      primary,
      { id: 201, status: "confirmed", arrival: "2027-01-13", departure: "2027-01-15" },
      { id: 202, status: "confirmed", arrival: "2027-02-01", departure: "2027-02-03" },
    ];
    expect(hostCancelTargets(primary, fetched, { apartmentIds: [], groupIds: [100, 201, 202] })).toEqual([100, 201]);
  });

  it("leaves bookings already cancelled and blackouts alone", () => {
    const fetched = [
      primary,
      { id: 301, status: "cancelled", arrival: "2027-01-13", departure: "2027-01-15" },
      { id: 302, status: "black", arrival: "2027-01-13", departure: "2027-01-15" },
    ];
    expect(hostCancelTargets(primary, fetched, { apartmentIds: [301, 302], groupIds: [301, 302] })).toEqual([100]);
  });

  it("lists each booking once", () => {
    const twin = { id: 401, status: "confirmed", arrival: "2027-01-13", departure: "2027-01-15" };
    expect(hostCancelTargets(primary, [primary, twin, twin], { apartmentIds: [401], groupIds: [401] })).toEqual([100, 401]);
  });
});
