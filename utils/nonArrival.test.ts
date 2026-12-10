import { describe, it, expect } from "vitest";
import { nonArrivalApartments, nonArrivalBlockReason, withNonArrivalFlag } from "./nonArrival";

/**
 * "Mark as non-arrival" puts the booking's full price into revenue. On a booking
 * Beds24 already has as cancelled (BH-95080626, an unpaid checkout saved
 * cancelled) that would invent 11 969 Kč, so the drawer hides the action and the
 * API refuses it — but an existing non-arrival, cancelled by design, stays allowed.
 */

const flagged = {
  flaggedAt: "2026-11-09T10:00:00Z",
  flaggedBy: "ops@bakerhouse.cz",
  originalPriceCzk: 11969,
};

describe("nonArrivalBlockReason", () => {
  it("allows a live booking", () => {
    expect(nonArrivalBlockReason({ isCancelled: false })).toBeNull();
    expect(nonArrivalBlockReason({})).toBeNull();
  });

  it("blocks a booking already cancelled in Beds24", () => {
    expect(nonArrivalBlockReason({ isCancelled: true })).toMatch(/already cancelled/);
    expect(nonArrivalBlockReason({ isCancelled: true, nonArrival: null })).toMatch(/already cancelled/);
  });

  it("allows an existing non-arrival (re-asserting the channel lock)", () => {
    expect(nonArrivalBlockReason({ isCancelled: true, nonArrival: flagged })).toBeNull();
  });

  it("blocks a blackout", () => {
    expect(nonArrivalBlockReason({ isBlackout: true })).toMatch(/Blackouts/);
  });
});

/**
 * BH-95634311: four couples over K.203 (master) + K.202 + K.201, one couple
 * sick, K.203 resold. Each apartment is its own Booking.com booking with its
 * own price; the merged row carries the sum.
 */
const group = {
  reservationNumber: "BH-95634311",
  room: "K.203 + K.202 + K.201",
  linkedRooms: ["K.203", "K.202", "K.201"],
  apartmentReservationNumbers: ["BH-95634311", "BH-95634312", "BH-95634313"],
  linkedRoomShares: [9774.89 / 34535.57, 9774.89 / 34535.57, 14985.79 / 34535.57],
  price: 34535.57,
};

describe("nonArrivalApartments", () => {
  it("offers each apartment under its own booking at its own price", () => {
    expect(nonArrivalApartments(group)).toEqual([
      { reservationNumber: "BH-95634311", room: "K.203", priceCzk: 9774.89 },
      { reservationNumber: "BH-95634312", room: "K.202", priceCzk: 9774.89 },
      { reservationNumber: "BH-95634313", room: "K.201", priceCzk: 14985.79 },
    ]);
  });

  it("is null for a single apartment", () => {
    expect(nonArrivalApartments({ reservationNumber: "BH-1", room: "K.203", price: 5000 })).toBeNull();
  });

  it("is null without per-apartment prices (an Airbnb package)", () => {
    expect(nonArrivalApartments({ ...group, linkedRoomShares: undefined })).toBeNull();
  });
});

describe("withNonArrivalFlag", () => {
  const flag = {
    flaggedAt: "2026-12-10T11:00:00Z",
    flaggedBy: "ops@bakerhouse.cz",
    originalPriceCzk: 9774.89,
    reservationNumber: "BH-95634311",
    checkOutDate: "2026-12-13",
  };

  it("flags the apartment at its own price, adds the checkout task, keeps the rest", () => {
    const out = withNonArrivalFlag({ notes: "late arrival", issues: [] } as { notes: string; issues: never[] }, flag);
    expect(out.notes).toBe("late arrival");
    expect(out.nonArrival).toEqual({ flaggedAt: flag.flaggedAt, flaggedBy: flag.flaggedBy, originalPriceCzk: 9774.89 });
    expect(out.nonArrivalNetPriceCzk).toBe(9774.89);
    expect(out.issues).toHaveLength(1);
    expect(out.issues![0]).toMatchObject({ id: "na-price-BH-95634311", actionableDate: "2026-12-13", resolved: false });
  });

  it("creates the entry when the booking had none", () => {
    expect(withNonArrivalFlag(undefined, flag).nonArrival?.originalPriceCzk).toBe(9774.89);
  });

  it("leaves an already-flagged entry alone, so a retry can't reset the net price", () => {
    const already = { nonArrival: { ...flagged }, nonArrivalNetPriceCzk: 5000 };
    expect(withNonArrivalFlag(already, flag)).toBe(already);
  });
});
