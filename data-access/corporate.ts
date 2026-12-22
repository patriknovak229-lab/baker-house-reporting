/**
 * Postgres repository for corporate agreements + stays (lib/db/schema/corporate.ts).
 *
 * Postgres-only — a new domain, so no `STORE_*` flag and no Redis path.
 * Converts between the row shape (numeric → string, timestamps → Date) and the
 * DTOs in utils/corporateShared.ts that the API and the client speak.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { corporateAgreements, corporateStays } from '@/lib/db/schema';
import type {
  CorporateAgreementInsert,
  CorporateAgreementRow,
  CorporateStayInsert,
  CorporateStayRow,
} from '@/lib/db/schema/corporate';
import {
  summariseStays,
  type AgreementDetail,
  type AgreementListItem,
  type CorporateAgreement,
  type CorporateStay,
} from '@/utils/corporateShared';
import type { ClientInput, MaterialisedStay, ScheduleInput } from '@/utils/corporateInput';
import { applyLiveBookings, liveLookupNumbers, type LiveBooking } from '@/utils/corporateLiveStays';
import { getMirroredBookingsPg } from '@/data-access/bookingsMirror';

// ─── Ids ─────────────────────────────────────────────────────────────────────

export function newAgreementId(at = Date.now()): string {
  const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  return `CA-${at.toString(36)}-${rand}`;
}

/** `CS-<agreement suffix>-<seq, 3 digits>` — unique because (agreement, seq) is. */
export function stayIdFor(agreementId: string, seq: number): string {
  return `CS-${agreementId.replace(/^CA-/, '')}-${String(seq).padStart(3, '0')}`;
}

// ─── Row ↔ DTO ───────────────────────────────────────────────────────────────

const toNum = (v: string | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

/** Drizzle's numeric columns take strings; round to whole CZK on the way in. */
export const czkToDb = (n: number | null | undefined): string | null =>
  n === null || n === undefined || !Number.isFinite(n) ? null : String(Math.round(n));

export function agreementRowToDto(r: CorporateAgreementRow): CorporateAgreement {
  return {
    id: r.id,
    companyName: r.companyName,
    companyAddress: r.companyAddress,
    ico: r.ico,
    vatNumber: r.vatNumber,
    billingEmail: r.billingEmail,
    billingCadence: r.billingCadence,
    repName: r.repName,
    repPhone: r.repPhone,
    repEmail: r.repEmail,
    guestFirstName: r.guestFirstName,
    guestLastName: r.guestLastName,
    guestPhone: r.guestPhone,
    guestEmail: r.guestEmail,
    adults: r.adults,
    children: r.children,
    nationality: r.nationality,
    roomIds: Array.isArray(r.roomIds) ? r.roomIds : [],
    preferredRoomId: r.preferredRoomId,
    startDate: r.startDate,
    endDate: r.endDate,
    nightWeekdays: Array.isArray(r.nightWeekdays) ? r.nightWeekdays : [],
    pricingMode: r.pricingMode,
    flatNightPriceCzk: toNum(r.flatNightPriceCzk),
    discountPercent: toNum(r.discountPercent) ?? 0,
    commissionPercent: toNum(r.commissionPercent) ?? 0,
    notes: r.notes,
    status: r.status,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export function stayRowToDto(r: CorporateStayRow): CorporateStay {
  return {
    id: r.id,
    agreementId: r.agreementId,
    seq: r.seq,
    arrival: r.arrival,
    departure: r.departure,
    nights: r.nights,
    roomId: r.roomId,
    guestFirstName: r.guestFirstName,
    guestLastName: r.guestLastName,
    guestPhone: r.guestPhone,
    guestEmail: r.guestEmail,
    listPriceCzk: toNum(r.listPriceCzk),
    priceCzk: toNum(r.priceCzk),
    priceSource: r.priceSource,
    status: r.status,
    beds24BookingId: r.beds24BookingId,
    reservationNumber: r.reservationNumber,
    error: r.error,
    cleaningPlan: r.cleaningPlan ?? null,
    bookedAt: r.bookedAt ? r.bookedAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

// ─── Agreements ──────────────────────────────────────────────────────────────

/** Agreement columns that describe the client (company, billing, people). */
export function clientInputToRow(input: ClientInput) {
  return {
    companyName: input.companyName,
    companyAddress: input.companyAddress,
    ico: input.ico,
    vatNumber: input.vatNumber,
    billingEmail: input.billingEmail,
    billingCadence: input.billingCadence,
    repName: input.repName,
    repPhone: input.repPhone,
    repEmail: input.repEmail,
    guestFirstName: input.guestFirstName,
    guestLastName: input.guestLastName,
    guestPhone: input.guestPhone,
    guestEmail: input.guestEmail,
    adults: input.adults,
    children: input.children,
    nationality: input.nationality,
    commissionPercent: String(input.commissionPercent),
    notes: input.notes,
  } satisfies Partial<CorporateAgreementInsert>;
}

/** Agreement columns that describe the schedule (rooms, nights, pricing). */
export function scheduleInputToRow(input: ScheduleInput) {
  return {
    roomIds: input.roomIds,
    preferredRoomId: input.preferredRoomId,
    startDate: input.startDate,
    endDate: input.endDate,
    nightWeekdays: input.nightWeekdays,
    pricingMode: input.pricingMode,
    flatNightPriceCzk: czkToDb(input.flatNightPriceCzk),
    discountPercent: String(input.discountPercent),
  } satisfies Partial<CorporateAgreementInsert>;
}

export function materialisedToStayRows(agreementId: string, stays: MaterialisedStay[]): CorporateStayInsert[] {
  return stays.map((s) => ({
    id: stayIdFor(agreementId, s.seq),
    agreementId,
    seq: s.seq,
    arrival: s.arrival,
    departure: s.departure,
    nights: s.nights,
    roomId: s.roomId,
    guestFirstName: s.guestFirstName,
    guestLastName: s.guestLastName,
    guestPhone: s.guestPhone,
    guestEmail: s.guestEmail,
    listPriceCzk: czkToDb(s.listPriceCzk),
    priceCzk: czkToDb(s.priceCzk),
    priceSource: s.priceSource,
    status: s.status,
  }));
}

/**
 * Save an agreement and its generated stays together. neon-http has no
 * session transactions, but `db.batch` runs its statements in one, so a
 * failure leaves neither half behind.
 */
export async function insertAgreementWithStays(
  agreement: CorporateAgreementInsert,
  stays: CorporateStayInsert[],
): Promise<void> {
  if (stays.length === 0) {
    await db.insert(corporateAgreements).values(agreement);
    return;
  }
  await db.batch([
    db.insert(corporateAgreements).values(agreement),
    db.insert(corporateStays).values(stays),
  ]);
}

/**
 * Give a CLIENT-ONLY agreement its schedule and stays, once. The update only
 * matches while start_date is still null, and the stays' unique
 * (agreement, seq) index makes a second concurrent call fail its insert — in
 * one db.batch transaction, so neither half lands alone. Returns false when
 * the agreement already had a schedule (nothing written).
 */
export async function setAgreementSchedule(
  id: string,
  agreementPatch: Partial<CorporateAgreementInsert>,
  stays: CorporateStayInsert[],
): Promise<boolean> {
  const update = db
    .update(corporateAgreements)
    .set({ ...agreementPatch, updatedAt: sql`now()` })
    .where(and(eq(corporateAgreements.id, id), isNull(corporateAgreements.startDate)))
    .returning({ id: corporateAgreements.id });
  if (stays.length === 0) return (await update).length > 0;
  const [updated] = await db.batch([update, db.insert(corporateStays).values(stays)]);
  return updated.length > 0;
}

/**
 * Every agreement, newest first, each with its stay roll-up. `live` lays each
 * created stay's Beds24 booking over it first (see withLiveBookings), so the
 * totals follow a stay shortened or re-priced in Beds24.
 */
export async function listAgreements(opts: { live?: boolean } = {}): Promise<AgreementListItem[]> {
  const [agreements, rawStays] = await Promise.all([
    db.select().from(corporateAgreements).orderBy(desc(corporateAgreements.createdAt)),
    db
      .select({
        agreementId: corporateStays.agreementId,
        status: corporateStays.status,
        nights: corporateStays.nights,
        priceCzk: corporateStays.priceCzk,
        arrival: corporateStays.arrival,
        departure: corporateStays.departure,
        roomId: corporateStays.roomId,
        reservationNumber: corporateStays.reservationNumber,
      })
      .from(corporateStays),
  ]);
  let stays = rawStays.map((s) => ({ ...s, priceCzk: toNum(s.priceCzk) }));
  if (opts.live) {
    const live = await loadLiveBookings(liveLookupNumbers(stays));
    if (live) stays = applyLiveBookings(stays, live);
  }
  const byAgreement = new Map<string, typeof stays>();
  for (const s of stays) {
    const list = byAgreement.get(s.agreementId) ?? [];
    list.push(s);
    byAgreement.set(s.agreementId, list);
  }
  return agreements.map((a) => ({
    ...agreementRowToDto(a),
    summary: summariseStays(byAgreement.get(a.id) ?? []),
  }));
}

/** Company name per agreement id — for labelling corporate bookings in Transactions. */
export async function getAgreementCompanyNames(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: corporateAgreements.id, companyName: corporateAgreements.companyName })
    .from(corporateAgreements)
    .where(inArray(corporateAgreements.id, ids));
  return new Map(rows.map((r) => [r.id, r.companyName]));
}

export async function getAgreement(id: string): Promise<CorporateAgreement | null> {
  const rows = await db.select().from(corporateAgreements).where(eq(corporateAgreements.id, id)).limit(1);
  return rows[0] ? agreementRowToDto(rows[0]) : null;
}

export async function listStays(agreementId: string): Promise<CorporateStay[]> {
  const rows = await db
    .select()
    .from(corporateStays)
    .where(eq(corporateStays.agreementId, agreementId))
    .orderBy(asc(corporateStays.seq));
  return rows.map(stayRowToDto);
}

export async function getAgreementDetail(id: string): Promise<AgreementDetail | null> {
  const [agreement, stays] = await Promise.all([getAgreement(id), listStays(id)]);
  if (!agreement) return null;
  return { ...agreement, stays, summary: summariseStays(stays) };
}

// ─── Live Beds24 bookings ────────────────────────────────────────────────────

/**
 * The bookings mirror's view of these reservations, or null when it can't be
 * read (the screen then shows the stays as created — never an error).
 */
async function loadLiveBookings(reservationNumbers: string[]): Promise<Map<string, LiveBooking> | null> {
  if (reservationNumbers.length === 0) return new Map();
  try {
    const rows = await getMirroredBookingsPg(reservationNumbers);
    return new Map(
      rows.map((r) => [
        r.reservationNumber,
        {
          reservationNumber: r.reservationNumber,
          room: r.room,
          checkInDate: r.checkInDate,
          checkOutDate: r.checkOutDate,
          nights: r.numberOfNights,
          price: Number(r.price),
          cancelled: r.isCancelled,
          syncedAt: r.syncedAt ? r.syncedAt.toISOString() : null,
          modifiedAt: r.modifiedAt ? r.modifiedAt.toISOString() : null,
        },
      ]),
    );
  } catch (err) {
    console.error('[corporate] bookings mirror unreadable — showing stays as created:', err);
    return null;
  }
}

/**
 * The agreement as the operator should SEE it: every created stay overlaid
 * with its live Beds24 booking (dates, nights, price, room type, cancelled),
 * the agreed values kept on `stay.beds24.agreed`, and the roll-up recomputed.
 * For API responses only — server logic (invoicing, Beds24 writes) keeps
 * working from the stored rows and reads Beds24 itself.
 */
export async function withLiveBookings(detail: AgreementDetail): Promise<AgreementDetail> {
  const live = await loadLiveBookings(liveLookupNumbers(detail.stays));
  if (!live || live.size === 0) return detail;
  const stays = applyLiveBookings(detail.stays, live);
  return { ...detail, stays, summary: summariseStays(stays) };
}

/** getAgreementDetail + withLiveBookings — what every route hands the client. */
export async function getAgreementDetailLive(id: string): Promise<AgreementDetail | null> {
  const detail = await getAgreementDetail(id);
  return detail ? withLiveBookings(detail) : null;
}

export async function updateAgreement(
  id: string,
  patch: Partial<CorporateAgreementInsert>,
): Promise<CorporateAgreement | null> {
  const rows = await db
    .update(corporateAgreements)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(eq(corporateAgreements.id, id))
    .returning();
  return rows[0] ? agreementRowToDto(rows[0]) : null;
}

/** Removes the agreement AND its stays (cascade). Caller checks nothing is live in Beds24. */
export async function deleteAgreement(id: string): Promise<boolean> {
  const rows = await db
    .delete(corporateAgreements)
    .where(eq(corporateAgreements.id, id))
    .returning({ id: corporateAgreements.id });
  return rows.length > 0;
}

// ─── Stays ───────────────────────────────────────────────────────────────────

export async function getStay(id: string): Promise<CorporateStay | null> {
  const rows = await db.select().from(corporateStays).where(eq(corporateStays.id, id)).limit(1);
  return rows[0] ? stayRowToDto(rows[0]) : null;
}

export async function getStays(ids: string[]): Promise<CorporateStay[]> {
  if (ids.length === 0) return [];
  const rows = await db.select().from(corporateStays).where(inArray(corporateStays.id, ids));
  return rows.map(stayRowToDto);
}

/**
 * Add one stay to an existing agreement ("Add reservation"). The caller picks
 * the next seq; the (agreement, seq) unique index refuses it if a concurrent
 * add took that seq first — see isUniqueViolation.
 */
export async function insertStay(row: CorporateStayInsert): Promise<void> {
  await db.insert(corporateStays).values(row);
}

/** Postgres unique_violation (23505), wherever the driver nests the code. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth++) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

export async function updateStay(
  id: string,
  patch: Partial<CorporateStayInsert>,
): Promise<CorporateStay | null> {
  const rows = await db
    .update(corporateStays)
    .set({ ...patch, updatedAt: sql`now()` })
    .where(eq(corporateStays.id, id))
    .returning();
  return rows[0] ? stayRowToDto(rows[0]) : null;
}

/**
 * Mid-stay cleaning dates of every CREATED stay that has a plan, by its
 * reservation number ("BH-…"). Read by the cleaning-request publisher.
 */
export async function getCorporateCleaningDates(
  reservationNumbers?: string[],
): Promise<Record<string, { stayId: string; dates: string[] }>> {
  if (reservationNumbers && reservationNumbers.length === 0) return {};
  const where = reservationNumbers
    ? and(eq(corporateStays.status, 'created'), inArray(corporateStays.reservationNumber, reservationNumbers))
    : eq(corporateStays.status, 'created');
  const rows = await db
    .select({ id: corporateStays.id, reservationNumber: corporateStays.reservationNumber, plan: corporateStays.cleaningPlan })
    .from(corporateStays)
    .where(where);
  const out: Record<string, { stayId: string; dates: string[] }> = {};
  for (const r of rows) {
    if (r.reservationNumber && r.plan?.dates?.length) out[r.reservationNumber] = { stayId: r.id, dates: r.plan.dates };
  }
  return out;
}

/**
 * Record what Beds24 said about each stay after a create batch. Sequential on
 * purpose: by the time this runs the bookings EXIST, so every row that can be
 * saved must be — one failed statement must not roll back the others' ids,
 * which is exactly what a batch would do. Returns the ids that could not be
 * written so the caller can shout about them.
 */
export async function recordStayOutcomes(
  outcomes: { id: string; patch: Partial<CorporateStayInsert> }[],
): Promise<string[]> {
  const unsaved: string[] = [];
  for (const o of outcomes) {
    try {
      await db
        .update(corporateStays)
        .set({ ...o.patch, updatedAt: sql`now()` })
        .where(eq(corporateStays.id, o.id));
    } catch (err) {
      console.error(`[corporate] failed to record outcome for ${o.id}:`, err);
      unsaved.push(o.id);
    }
  }
  return unsaved;
}
