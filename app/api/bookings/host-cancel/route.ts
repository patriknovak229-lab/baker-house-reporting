/**
 * POST /api/bookings/host-cancel — WE cancel a booking: the same thing the
 * operator does by hand in Beds24 (open the booking, Status → Cancelled, save).
 * The nights go back on sale at once.
 *
 * Body: { reservationNumber: "BH-<id>", apartments?: ["BH-<id>", …], reason?: string }
 *
 * What it sets on each booking, in one POST:
 *   status    "cancelled"
 *   subStatus "cancelledByHost" — Beds24 never fills this in itself; it is what
 *             tells a host cancellation apart from a guest one later
 *             (reference: Beds24 cancellation sub-status)
 *   infoItems HOST_CANCELLED — who cancelled, and why
 *
 * Deliberately NOT done, to stay identical to the manual cancel:
 *   - no refund and no guest email (the operator handles both);
 *   - Beds24 auto actions are left as they are;
 *   - no channel lock. Beds24 does not pass this cancellation back to
 *     Booking.com / Airbnb — the drawer's prompt says so, and the operator
 *     cancels on the channel too.
 *
 * Whole reservation: the drawer sends every apartment's booking (Booking.com
 * sells N rooms as N bookings), and booking-group members with the same dates
 * are added here, as in the guest cancellation. Read back afterwards; a booking
 * that didn't flip to cancelled is an error.
 *
 * Admin only (transactions/change, like the non-arrival and shorten actions).
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAccess } from "@/utils/authGuard";
import { getAccessToken } from "@/utils/beds24Auth";
import { getRedis, mapChannel } from "@/utils/beds24Reservations";
import { sendTelegram, escapeHtml } from "@/utils/telegram";
import { pragueToday } from "@/utils/periodUtils";
import { hostCancelTargets, type Beds24BookingRow } from "@/utils/stayActions";

const BEDS24_API_BASE = "https://beds24.com/api/v2";
const BOOKINGS_CACHE_KEY = "baker:beds24-bookings-cache";

interface Beds24Booking extends Beds24BookingRow {
  roomId?: number;
  firstName?: string;
  lastName?: string;
  apiSource?: string;
  referer?: string;
  comments?: string;
  bookingGroup?: { master?: number; ids?: number[] } | null;
}

function asArray(json: unknown): Beds24Booking[] {
  if (Array.isArray(json)) return json as Beds24Booking[];
  const data = (json as { data?: unknown })?.data;
  return Array.isArray(data) ? (data as Beds24Booking[]) : [];
}

async function fetchByIds(token: string, ids: number[]): Promise<Beds24Booking[]> {
  const params = new URLSearchParams();
  for (const id of ids) params.append("id", String(id));
  for (const s of ["confirmed", "new", "request", "cancelled", "black"]) params.append("status", s);
  params.set("includeBookingGroup", "true");
  const res = await fetch(`${BEDS24_API_BASE}/bookings?${params}`, { headers: { token }, cache: "no-store" });
  if (!res.ok) throw new Error(`Beds24 ${res.status}: ${await res.text()}`);
  return asArray(await res.json());
}

/** Flip the cached rows to cancelled so the dashboard shows it on the next read. */
async function patchBookingsCache(ids: number[]): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    const cached = await redis.get<Record<string, { status?: string }>>(BOOKINGS_CACHE_KEY);
    if (!cached) return;
    let touched = false;
    for (const id of ids) {
      const entry = cached[String(id)];
      if (entry && entry.status !== "cancelled") {
        entry.status = "cancelled";
        touched = true;
      }
    }
    if (touched) await redis.set(BOOKINGS_CACHE_KEY, cached);
  } catch {
    // Best effort — the next Beds24 sync corrects it.
  }
}

const bad = (status: number, error: string) => NextResponse.json({ error }, { status });

const BH_NUMBER = /^BH-(\d+)$/;

export async function POST(req: NextRequest) {
  const guard = await requireAccess("transactions", "change");
  if ("error" in guard) return guard.error;

  let body: { reservationNumber?: string; apartments?: unknown; reason?: string };
  try {
    body = await req.json();
  } catch {
    return bad(400, "Invalid JSON body");
  }

  const reservationNumber = String(body.reservationNumber ?? "").trim();
  const m = BH_NUMBER.exec(reservationNumber);
  if (!m) return bad(400, `Bad reservation number: ${reservationNumber}`);
  const bookingId = Number(m[1]);

  const rawApartments = Array.isArray(body.apartments) ? body.apartments : [];
  if (rawApartments.length > 20) return bad(400, "Too many apartments");
  const apartmentIds: number[] = [];
  for (const a of rawApartments) {
    const am = BH_NUMBER.exec(String(a ?? "").trim());
    if (!am) return bad(400, `Bad apartment booking number: ${String(a)}`);
    apartmentIds.push(Number(am[1]));
  }
  const reason = String(body.reason ?? "").trim().slice(0, 200);

  let token: string;
  let primary: Beds24Booking | undefined;
  try {
    token = await getAccessToken();
    primary = (await fetchByIds(token, [bookingId])).find((b) => b.id === bookingId);
  } catch (err) {
    return bad(502, err instanceof Error ? err.message : "Beds24 lookup failed");
  }
  if (!primary) return bad(404, `Booking ${bookingId} not found in Beds24`);
  if (primary.status === "black") return bad(409, "This is a blackout, not a guest booking.");
  if (primary.status === "cancelled") return bad(409, "This booking is already cancelled in Beds24.");
  if (primary.departure < pragueToday()) {
    return bad(409, "The stay is over — a past stay is cancelled in Beds24 directly, if at all.");
  }

  // Every booking this reservation spans: its apartments + its Beds24 booking group.
  const groupIds = [
    ...(primary.bookingGroup?.ids ?? []),
    ...(primary.bookingGroup?.master ? [primary.bookingGroup.master] : []),
  ]
    .map(Number)
    .filter((id) => Number.isFinite(id) && id > 0);
  const others = [...new Set([...apartmentIds, ...groupIds])].filter((id) => id !== bookingId);
  let fetched: Beds24Booking[] = [primary];
  if (others.length > 0) {
    try {
      fetched = [primary, ...(await fetchByIds(token, others))];
    } catch (err) {
      // Cancelling only part of a reservation would be worse than not starting.
      return bad(502, `Couldn't load the other apartments from Beds24: ${err instanceof Error ? err.message : err}`);
    }
  }
  const targets = hostCancelTargets(primary, fetched, { apartmentIds, groupIds });

  const infoText = `Cancelled by host via reporting app — ${guard.email}${reason ? ` — ${reason}` : ""}`.slice(0, 250);
  try {
    const res = await fetch(`${BEDS24_API_BASE}/bookings`, {
      method: "POST",
      headers: { token, "Content-Type": "application/json" },
      body: JSON.stringify(
        targets.map((id) => ({
          id,
          status: "cancelled",
          subStatus: "cancelledByHost",
          infoItems: [{ code: "HOST_CANCELLED", text: infoText }],
        })),
      ),
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Beds24 ${res.status}: ${text}`);
    let rows: Array<{ success?: boolean }> = [];
    try {
      rows = asArray(JSON.parse(text)) as Array<{ success?: boolean }>;
    } catch {
      // Not JSON — the read-back below decides.
    }
    const failed = rows.find((r) => r && r.success === false);
    if (failed) throw new Error(`Beds24 rejected the cancel: ${JSON.stringify(failed).slice(0, 300)}`);

    const after = await fetchByIds(token, targets);
    const still = targets.filter((id) => after.find((b) => b.id === id)?.status !== "cancelled");
    if (still.length > 0) throw new Error(`Beds24 did not cancel ${still.join(", ")}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Beds24 cancel failed";
    await sendTelegram(
      [
        `⚠️ <b>Host cancellation failed</b> — ${escapeHtml(reservationNumber)}`,
        `❌ ${escapeHtml(msg)}`,
        `👤 ${escapeHtml(guard.email)}`,
      ].join("\n"),
    );
    return bad(502, `Beds24 didn't cancel the booking: ${msg}`);
  }
  await patchBookingsCache(targets);

  const channel = mapChannel(primary.apiSource ?? "", primary.referer ?? "", primary.comments ?? "");
  const guest = `${primary.firstName ?? ""} ${primary.lastName ?? ""}`.trim() || `#${bookingId}`;
  const ota = channel === "Booking.com" || channel === "Airbnb";
  await sendTelegram(
    [
      `🚫 <b>Host cancellation</b> — nights back on sale`,
      `${escapeHtml(reservationNumber)} · ${escapeHtml(guest)} · ${escapeHtml(channel)}`,
      `${primary.arrival} → ${primary.departure}${targets.length > 1 ? ` · ${targets.length} rooms` : ""}`,
      ota ? `⚠️ Cancel it on ${escapeHtml(channel)} too — Beds24 doesn't pass this back` : "",
      reason ? `📝 ${escapeHtml(reason)}` : "",
      `👤 by ${escapeHtml(guard.email)}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );

  return NextResponse.json({ ok: true, cancelledIds: targets, channel });
}
