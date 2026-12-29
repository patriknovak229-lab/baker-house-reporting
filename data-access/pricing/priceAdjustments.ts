/**
 * Price cuts through PriceLabs — preview, apply, take back, verify.
 *
 * The flow per apartment (one PriceLabs listing), batched so a whole stay is
 * ONE write + ONE refresh + ONE push regardless of how many nights it covers —
 * PriceLabs allows 3 refreshes and 3 pushes per listing per day:
 *
 *   1. read   — listing_prices(reason) for the nights + existing overrides
 *               + the listing's own min price
 *   2. write  — POST overrides (utils/priceCut.ts builds each entry; the min
 *               price is only touched when a cut goes below it), then read
 *               them back to catch a floor PriceLabs kept
 *   3. refresh_listing — reprice now; its answer is the new price per night
 *   4. push_prices — Sync Now to Beds24 (skipped when the operator chose
 *      "apply at the nightly sync", which costs no allowance)
 *   5. verify (separate call, a minute or two later) — push status, then
 *      Beds24 price1 read back and compared
 *
 * Every row goes to price_adjustments before and after each step, so a failure
 * halfway leaves an honest trail ("saved, refresh failed: limit").
 */
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { priceAdjustments } from '@/lib/db/schema';
import { PARITY_UNITS } from '@/data/parityConfig';
import { PRICE_CUT } from '@/data/priceCutConfig';
import {
  fetchListingOverrides,
  fetchListings,
  fetchNightPriceDetail,
  type NightPriceDetail,
} from '@/utils/priceLabs';
import { deleteOverrides, pushPriceStatus, pushPrices, refreshListing, writeOverrides } from '@/utils/priceLabsWrite';
import { getAccessToken } from '@/utils/beds24Auth';
import { fetchRoomCalendar, sumCalendarPrice } from '@/utils/beds24Pricing';
import { pragueToday } from '@/utils/periodUtils';
import {
  buildOverrideEntry,
  cutReason,
  describeOverride,
  hasNonPriceFields,
  isAppOverride,
  leftoverFloors,
  nightEconomics,
  planCut,
  priceMatches,
  type ActiveCut,
  type ActiveOverrideRow,
  type AdjustmentLogRow,
  type AdjustmentsResponse,
  type CutApplyResponse,
  type CutPreviewResponse,
  type CutPreviewRow,
  type CutRequest,
  type ListingBudget,
  type ListingStep,
  type PriceLabsOverride,
  type RemoveRequest,
} from '@/utils/priceCut';

const UNITS = new Map(PARITY_UNITS.map((u) => [u.id, u]));
export const KNOWN_UNIT_IDS = PARITY_UNITS.map((u) => u.id);

export function listingIdOf(unitId: string): string {
  const unit = UNITS.get(unitId);
  if (!unit) throw new Error(`Unknown unit ${unitId}`);
  return `311322___${unit.beds24RoomId}`;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 400);
}

function num(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toLogRow(r: typeof priceAdjustments.$inferSelect): AdjustmentLogRow {
  return {
    id: r.id,
    batchId: r.batchId,
    action: r.action === 'remove' ? 'remove' : 'cut',
    unitId: r.unitId,
    stayDate: r.stayDate,
    mode: r.mode === 'fixed' || r.mode === 'percent' ? r.mode : null,
    value: num(r.value),
    priceBefore: num(r.priceBefore),
    priceTarget: num(r.priceTarget),
    priceAfter: num(r.priceAfter),
    beds24After: num(r.beds24After),
    status: r.status,
    pushStatus: r.pushStatus,
    error: r.error,
    reason: r.reason,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  };
}

// ── Allowance ────────────────────────────────────────────────────────────────

/** Refresh/push calls this app made per listing (distinct actions), last 24 h and this month. */
export async function readBudget(unitIds: string[] = KNOWN_UNIT_IDS): Promise<ListingBudget[]> {
  const since24h = new Date(Date.now() - 24 * 3_600_000);
  const monthStart = new Date(`${pragueToday().slice(0, 7)}-01T00:00:00Z`);
  const rows = await db
    .select({
      unitId: priceAdjustments.unitId,
      refreshesToday: sql<number>`count(distinct ${priceAdjustments.batchId}) filter (where ${priceAdjustments.refreshedAt} >= ${since24h})`,
      pushesToday: sql<number>`count(distinct ${priceAdjustments.batchId}) filter (where ${priceAdjustments.pushedAt} >= ${since24h})`,
      pushesThisMonth: sql<number>`count(distinct ${priceAdjustments.batchId}) filter (where ${priceAdjustments.pushedAt} >= ${monthStart})`,
    })
    .from(priceAdjustments)
    .where(and(inArray(priceAdjustments.unitId, unitIds), gte(priceAdjustments.createdAt, monthStart)))
    .groupBy(priceAdjustments.unitId);
  const byUnit = new Map(rows.map((r) => [r.unitId, r]));
  return unitIds.map((unitId) => ({
    unitId,
    refreshesToday: Number(byUnit.get(unitId)?.refreshesToday ?? 0),
    pushesToday: Number(byUnit.get(unitId)?.pushesToday ?? 0),
    pushesThisMonth: Number(byUnit.get(unitId)?.pushesThisMonth ?? 0),
  }));
}

// ── Preview ──────────────────────────────────────────────────────────────────

interface UnitState {
  nights: Map<string, NightPriceDetail>;
  overrides: Map<string, PriceLabsOverride>;
  /** The listing's own min price — the floor under a per-date floor the app wrote earlier. */
  listingMin: number | null;
}

export async function loadUnitState(unitId: string, dates: string[]): Promise<UnitState> {
  const listingId = listingIdOf(unitId);
  const from = dates[0];
  const to = dates[dates.length - 1];
  const [nights, overrides, listings] = await Promise.all([
    fetchNightPriceDetail(listingId, from, to),
    fetchListingOverrides(listingId, from, to),
    fetchListings().catch(() => []),
  ]);
  const min = Number(listings.find((l) => l.id === listingId)?.min);
  return {
    nights,
    overrides: new Map(overrides.map((o) => [o.date.slice(0, 10), o])),
    listingMin: Number.isFinite(min) && min > 0 ? min : null,
  };
}

export function previewRows(req: CutRequest, unitId: string, state: UnitState): CutPreviewRow[] {
  const unit = UNITS.get(unitId)!;
  return req.dates.map((date) => {
    const night = state.nights.get(date) ?? null;
    const existing = state.overrides.get(date) ?? null;
    const current = night?.price ?? null;
    const warnings: string[] = [];
    let blocked: string | null = null;

    const plan =
      night && current !== null
        ? planCut({ current, customized: night.customized, minimum: night.minimum }, req.mode, req.value, existing, state.listingMin)
        : null;
    const target = plan?.target ?? null;
    const before = current === null ? null : nightEconomics(current, unitId);
    const after = target === null ? null : nightEconomics(target, unitId);

    if (!night || current === null) blocked = 'No PriceLabs price for this night.';
    else if (!night.sellable) blocked = 'Booked or closed — nothing to sell.';
    else if (target !== null && target >= current) {
      blocked =
        existing && plan && plan.base !== current
          ? `Not lower than today's ${current}: ${req.mode === 'percent' ? `${req.value} %` : 'that'} from ${plan.base} without the current override is ${target}.`
          : `Not a cut: ${target} ≥ today's ${current}.`;
    } else if (after && after.contribution <= 0) {
      blocked = `Below cost: Booking.com net ${after.netNightly} Kč ≤ ${after.variableCost} Kč variable cost per night.`;
    }

    if (existing) {
      warnings.push(
        isAppOverride(existing)
          ? `Replaces the earlier app cut (${describeOverride(existing)}) — counted from ${plan?.base ?? '?'}, the price without it.`
          : `PriceLabs already has an override here (${describeOverride(existing)}) — its price part is replaced, other rules kept.`,
      );
    }
    if (plan?.lowersFloor) {
      warnings.push(`Below the min price (${plan.floor}) — this night's floor is lowered to ${target}.`);
    }

    return {
      unitId,
      unitLabel: unit.label,
      date,
      sellable: night?.sellable ?? false,
      current,
      recommended: night?.customized ?? null,
      minPrice: plan?.floor ?? null,
      atFloor: plan !== null && current !== null && plan.floor !== null && current <= plan.floor,
      lowersFloor: plan?.lowersFloor ?? false,
      existing: existing ? { text: describeOverride(existing), byApp: isAppOverride(existing) } : null,
      target,
      before,
      after,
      warnings,
      blocked,
    };
  });
}

export async function previewCut(req: CutRequest): Promise<CutPreviewResponse> {
  const errors: string[] = [];
  const rows: CutPreviewRow[] = [];
  for (const unitId of req.unitIds) {
    try {
      rows.push(...previewRows(req, unitId, await loadUnitState(unitId, req.dates)));
    } catch (err) {
      errors.push(`${UNITS.get(unitId)?.label ?? unitId}: ${message(err)}`);
    }
  }
  return { rows, budget: await readBudget(req.unitIds), errors };
}

// ── Apply ────────────────────────────────────────────────────────────────────

function newBatchId(prefix: string): string {
  return `${prefix}-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Steps 3–4 for one listing: refresh (records PriceLabs' new prices on the
 * rows) and push. Each step is skipped when today's allowance is used up — a
 * call PriceLabs would refuse still counts against the allowance.
 */
async function refreshAndPush(
  unitId: string,
  rowIds: number[],
  budget: ListingBudget | undefined,
  step: ListingStep,
): Promise<void> {
  const listingId = listingIdOf(unitId);
  const notes: string[] = [];

  if ((budget?.refreshesToday ?? 0) >= PRICE_CUT.refreshPerDay) {
    step.refresh = 'skipped';
    notes.push(`refresh skipped — ${PRICE_CUT.refreshPerDay} used in the last 24 h; PriceLabs reprices at its nightly run`);
  } else {
    try {
      const prices = await refreshListing(listingId);
      step.refresh = 'ok';
      const rows = await db.select().from(priceAdjustments).where(inArray(priceAdjustments.id, rowIds));
      for (const r of rows) {
        const after = prices.get(r.stayDate);
        await db
          .update(priceAdjustments)
          .set({
            refreshedAt: new Date(),
            priceAfter: after === undefined ? null : String(after),
            status: after === undefined ? r.status : 'repriced',
            updatedAt: new Date(),
          })
          .where(eq(priceAdjustments.id, r.id));
      }
    } catch (err) {
      step.refresh = 'error';
      notes.push(`refresh failed: ${message(err)}`);
      await db
        .update(priceAdjustments)
        .set({ refreshedAt: new Date(), error: `refresh: ${message(err)}`, updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
    }
  }

  if ((budget?.pushesToday ?? 0) >= PRICE_CUT.pushPerDay || (budget?.pushesThisMonth ?? 0) >= PRICE_CUT.pushPerPeriod) {
    step.push = 'skipped';
    notes.push('push skipped — Sync Now allowance used; Beds24 gets it at the nightly sync');
  } else {
    try {
      const pushId = await pushPrices(listingId);
      step.push = 'ok';
      step.pushId = pushId;
      await db
        .update(priceAdjustments)
        .set({ pushedAt: new Date(), pushId, pushStatus: 'INITIAL', status: 'pushed', updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
    } catch (err) {
      step.push = 'error';
      notes.push(`push failed: ${message(err)}`);
      await db
        .update(priceAdjustments)
        .set({
          pushedAt: new Date(),
          error: sql`coalesce(${priceAdjustments.error} || ' · ', '') || ${`push: ${message(err)}`}`,
          updatedAt: new Date(),
        })
        .where(inArray(priceAdjustments.id, rowIds));
    }
  }
  step.message = notes.length > 0 ? notes.join(' · ') : null;
}

/**
 * Read the overrides back after a write. A floor still there on a night where
 * the app wrote none means PriceLabs kept the old one, and the night stays
 * pinned. Recorded on the rows and returned as a note; null when all clean.
 */
async function checkLeftoverFloors(
  listingId: string,
  entries: Record<string, unknown>[],
  dates: string[],
  rowIds: number[],
): Promise<string | null> {
  let stored: PriceLabsOverride[];
  try {
    stored = await fetchListingOverrides(listingId, dates[0], dates[dates.length - 1]);
  } catch {
    return null; // the write went through; the check is a courtesy
  }
  // A floor set by hand is carried on purpose — only flag what the entry did not carry.
  const kept = leftoverFloors(entries, stored);
  if (kept.length === 0) return null;
  const text = `PriceLabs kept the old floor on ${kept.map((k) => `${k.date} (${k.floor})`).join(', ')} — remove it in PriceLabs`;
  const rows = await db.select().from(priceAdjustments).where(inArray(priceAdjustments.id, rowIds));
  for (const r of rows) {
    const k = kept.find((x) => x.date === r.stayDate);
    if (!k) continue;
    await db
      .update(priceAdjustments)
      .set({ error: `floor ${k.floor} kept by PriceLabs`, updatedAt: new Date() })
      .where(eq(priceAdjustments.id, r.id));
  }
  return text;
}

export async function applyCut(req: CutRequest, by: string | null): Promise<CutApplyResponse> {
  const batchId = newBatchId('cut');
  const reason = cutReason(req.mode, req.value, by, req.note);
  const budgets = new Map((await readBudget(req.unitIds)).map((b) => [b.unitId, b]));
  const steps: ListingStep[] = [];
  let written = 0;

  for (const unitId of req.unitIds) {
    const listingId = listingIdOf(unitId);
    const step: ListingStep = { unitId, overrides: 'skipped', refresh: 'skipped', push: 'skipped', pushId: null, message: null };
    steps.push(step);

    let state: UnitState;
    try {
      state = await loadUnitState(unitId, req.dates);
    } catch (err) {
      step.overrides = 'error';
      step.message = `could not read PriceLabs: ${message(err)}`;
      continue;
    }
    const writable = previewRows(req, unitId, state).filter((r) => r.blocked === null && r.target !== null);
    if (writable.length === 0) {
      step.message = 'no night to cut (booked, closed or below cost)';
      continue;
    }

    const entries = writable.map((r) =>
      buildOverrideEntry(
        r.date,
        req.mode,
        req.value,
        r.target!,
        state.overrides.get(r.date) ?? null,
        reason,
        r.lowersFloor ? r.target : null,
      ),
    );
    const inserted = await db
      .insert(priceAdjustments)
      .values(
        writable.map((r, i) => ({
          batchId,
          action: 'cut',
          unitId,
          listingId,
          stayDate: r.date,
          mode: req.mode,
          value: String(req.value),
          override: entries[i],
          priceBefore: r.current === null ? null : String(r.current),
          priceTarget: String(r.target),
          status: 'pending',
          reason,
          createdBy: by,
        })),
      )
      .returning({ id: priceAdjustments.id });
    const rowIds = inserted.map((r) => r.id);

    try {
      await writeOverrides(listingId, entries);
      step.overrides = 'ok';
      written += entries.length;
      await db
        .update(priceAdjustments)
        .set({ status: 'saved', updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
    } catch (err) {
      step.overrides = 'error';
      step.message = `PriceLabs refused the override: ${message(err)}`;
      await db
        .update(priceAdjustments)
        .set({ status: 'error', error: `write: ${message(err)}`, updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
      continue;
    }

    const kept = await checkLeftoverFloors(listingId, entries, writable.map((r) => r.date), rowIds);

    if (req.applyNow) await refreshAndPush(unitId, rowIds, budgets.get(unitId), step);
    else step.message = 'saved — PriceLabs applies it at its nightly refresh and sync';
    if (kept) step.message = [kept, step.message].filter(Boolean).join(' · ');
  }

  const rows = await db.select().from(priceAdjustments).where(eq(priceAdjustments.batchId, batchId));
  return { batchId, written, steps, rows: rows.map(toLogRow) };
}

// ── Take a cut back ──────────────────────────────────────────────────────────

export async function removeCut(req: RemoveRequest, by: string | null): Promise<CutApplyResponse> {
  const batchId = newBatchId('undo');
  const listingId = listingIdOf(req.unitId);
  const step: ListingStep = { unitId: req.unitId, overrides: 'skipped', refresh: 'skipped', push: 'skipped', pushId: null, message: null };

  const existing = new Map(
    (await fetchListingOverrides(listingId, req.dates[0], req.dates[req.dates.length - 1])).map((o) => [o.date.slice(0, 10), o]),
  );
  const notes: string[] = [];
  const dates = req.dates.filter((d) => {
    const o = existing.get(d);
    if (!o) {
      notes.push(`${d}: no override`);
      return false;
    }
    if (hasNonPriceFields(o)) {
      notes.push(`${d}: also carries ${describeOverride(o)} — remove it in PriceLabs`);
      return false;
    }
    return true;
  });

  if (dates.length > 0) {
    const nights = await fetchNightPriceDetail(listingId, dates[0], dates[dates.length - 1]).catch(() => new Map<string, NightPriceDetail>());
    const inserted = await db
      .insert(priceAdjustments)
      .values(
        dates.map((d) => ({
          batchId,
          action: 'remove',
          unitId: req.unitId,
          listingId,
          stayDate: d,
          override: existing.get(d) as unknown as Record<string, unknown>,
          priceBefore: nights.get(d)?.price == null ? null : String(nights.get(d)!.price),
          status: 'pending',
          reason: existing.get(d)?.reason ?? null,
          createdBy: by,
        })),
      )
      .returning({ id: priceAdjustments.id });
    const rowIds = inserted.map((r) => r.id);
    try {
      await deleteOverrides(listingId, dates);
      step.overrides = 'ok';
      await db
        .update(priceAdjustments)
        .set({ status: 'removed', updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
      if (req.applyNow) {
        const budget = (await readBudget([req.unitId]))[0];
        await refreshAndPush(req.unitId, rowIds, budget, step);
      }
    } catch (err) {
      step.overrides = 'error';
      notes.push(`PriceLabs refused the removal: ${message(err)}`);
      await db
        .update(priceAdjustments)
        .set({ status: 'error', error: `delete: ${message(err)}`, updatedAt: new Date() })
        .where(inArray(priceAdjustments.id, rowIds));
    }
  }
  step.message = [step.message, ...notes].filter(Boolean).join(' · ') || null;

  const rows = await db.select().from(priceAdjustments).where(eq(priceAdjustments.batchId, batchId));
  return { batchId, written: dates.length, steps: [step], rows: rows.map(toLogRow) };
}

// ── Verify ───────────────────────────────────────────────────────────────────

/**
 * Push status from PriceLabs, then Beds24 price1 read back for every night of
 * the batch. Safe to call repeatedly; a row is 'verified' once Beds24 holds the
 * price PriceLabs computed (or, before a refresh ran, the target).
 */
export async function verifyBatch(batchId: string): Promise<AdjustmentLogRow[]> {
  const rows = await db.select().from(priceAdjustments).where(eq(priceAdjustments.batchId, batchId));
  if (rows.length === 0) return [];

  const pushIds = [...new Set(rows.map((r) => r.pushId).filter((id): id is string => !!id))];
  const statuses = new Map<string, string>();
  for (const id of pushIds) {
    try {
      statuses.set(id, await pushPriceStatus(id));
    } catch (err) {
      statuses.set(id, `ERROR: ${message(err)}`.slice(0, 80));
    }
  }

  // Beds24 — one calendar read per room over the batch's nights.
  const beds24 = new Map<string, number | null>();
  let token: string | null = null;
  try {
    token = await getAccessToken();
  } catch {
    token = null;
  }
  if (token) {
    const byUnit = new Map<string, string[]>();
    for (const r of rows) byUnit.set(r.unitId, [...(byUnit.get(r.unitId) ?? []), r.stayDate]);
    for (const [unitId, dates] of byUnit) {
      const sorted = [...new Set(dates)].sort();
      try {
        const { raw } = await fetchRoomCalendar(token, UNITS.get(unitId)!.beds24RoomId, sorted[0], addDays(sorted[sorted.length - 1], 1));
        for (const d of sorted) beds24.set(`${unitId}|${d}`, sumCalendarPrice(raw, d, addDays(d, 1)));
      } catch {
        /* leave unverified; the next check retries */
      }
    }
  }

  for (const r of rows) {
    const pushStatus = r.pushId ? statuses.get(r.pushId) ?? r.pushStatus : r.pushStatus;
    const actual = beds24.get(`${r.unitId}|${r.stayDate}`) ?? null;
    const expected = num(r.priceAfter) ?? (r.action === 'cut' ? num(r.priceTarget) : null);
    const verified = r.status !== 'error' && priceMatches(actual, expected);
    await db
      .update(priceAdjustments)
      .set({
        pushStatus,
        beds24After: actual === null ? r.beds24After : String(actual),
        status: verified ? 'verified' : r.status,
        updatedAt: new Date(),
      })
      .where(eq(priceAdjustments.id, r.id));
  }

  const fresh = await db.select().from(priceAdjustments).where(eq(priceAdjustments.batchId, batchId));
  return fresh.map(toLogRow);
}

// ── Overview ─────────────────────────────────────────────────────────────────

export async function readAdjustments(): Promise<AdjustmentsResponse> {
  const today = pragueToday();
  const errors: string[] = [];
  const active: ActiveOverrideRow[] = [];

  await Promise.all(
    PARITY_UNITS.map(async (unit) => {
      try {
        const overrides = await fetchListingOverrides(listingIdOf(unit.id), today);
        for (const o of overrides) {
          active.push({
            unitId: unit.id,
            unitLabel: unit.label,
            date: o.date.slice(0, 10),
            text: describeOverride(o),
            byApp: isAppOverride(o),
            removable: !hasNonPriceFields(o),
            reason: o.reason ?? null,
            updatedAt: o.updated_at ?? o.created_at ?? null,
          });
        }
      } catch (err) {
        errors.push(`${unit.label}: ${message(err)}`);
      }
    }),
  );
  active.sort((a, b) => a.date.localeCompare(b.date) || a.unitLabel.localeCompare(b.unitLabel));

  const [log, budget] = await Promise.all([
    db
      .select()
      .from(priceAdjustments)
      .orderBy(desc(priceAdjustments.createdAt), desc(priceAdjustments.id))
      .limit(60),
    readBudget(),
  ]);

  return { active, log: log.map(toLogRow), budget, errors, generatedAt: new Date().toISOString() };
}

// ── Cuts in force (for the markers on the Radar tables) ───────────────────────

/**
 * The app's cuts still in force from today on: the LATEST app action per
 * apartment-night, kept when it is a cut that did not fail. A Postgres read
 * only (no PriceLabs call), so every Radar table can show it on load. An
 * override removed by hand in PriceLabs stays marked until the night passes —
 * "Set in PriceLabs now" on the price-cuts card is the live truth.
 */
export async function readActiveCuts(): Promise<ActiveCut[]> {
  const today = pragueToday();
  const rows = await db.execute<{
    unit_id: string;
    stay_date: string;
    action: string;
    mode: string | null;
    value: string | null;
    price_before: string | null;
    price_target: string | null;
    price_after: string | null;
    status: string;
    created_at: Date | string;
    created_by: string | null;
  }>(sql`
    SELECT DISTINCT ON (unit_id, stay_date)
      unit_id, stay_date::text AS stay_date, action, mode, value, price_before, price_target, price_after,
      status, created_at, created_by
    FROM price_adjustments
    WHERE stay_date >= ${today}
    ORDER BY unit_id, stay_date, id DESC
  `);
  return (rows.rows ?? [])
    .filter((r) => r.action === 'cut' && r.status !== 'error' && r.status !== 'pending')
    .map((r) => ({
      unitId: r.unit_id,
      date: r.stay_date.slice(0, 10),
      mode: r.mode === 'fixed' || r.mode === 'percent' ? r.mode : null,
      value: num(r.value),
      before: num(r.price_before),
      after: num(r.price_after) ?? num(r.price_target),
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
      createdBy: r.created_by,
    }));
}
