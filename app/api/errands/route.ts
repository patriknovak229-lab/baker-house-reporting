/**
 * Errands ("before arrival" room tasks) — the operator-side status.
 *
 *   GET /api/errands → ErrandsSnapshot (utils/errands.ts)
 *     onSite   — for today and tomorrow (Prague): the cleaners who have a
 *                cleaning that day. Empty = nobody, which is the alert.
 *     carriers — who the cleaning app gave each errand to (Redis hash it owns).
 *
 * On site is read from the cleaning app's own tables: an assignment counts
 * only on a cleaning that is still ACTIVE in its ledger, so an assignment left
 * on a cancelled cleaning doesn't hide the alert.
 *
 * Read-only. admin/super, like the Transactions tab the alert lives on.
 */
import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { requireAccess } from "@/utils/authGuard";
import { db } from "@/lib/db";
import { getRedis } from "@/utils/beds24Reservations";
import { pragueToday } from "@/utils/periodUtils";
import { addDays, ERRAND_CARRIERS_KEY, type ErrandCarrier, type ErrandsSnapshot } from "@/utils/errands";

const KEY_CLEANERS_CONFIG = "baker:cleaners-config";

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: unknown[] })?.rows ?? []) as T[];
}

export async function GET() {
  const guard = await requireAccess("transactions", "view");
  if ("error" in guard) return guard.error;

  const today = pragueToday();
  const tomorrow = addDays(today, 1);

  try {
    const redis = getRedis();
    const [assigned, cleanersRaw, carriersRaw] = await Promise.all([
      db.execute(sql`
        SELECT DISTINCT a.date::text AS date, a.cleaner_id
        FROM cleaning.cleaning_assignments a
        JOIN cleaning.cleaning_events e
          ON e.date = a.date AND e.room_id = a.room_id AND e.status = 'active'
        WHERE a.date BETWEEN ${today}::date AND ${tomorrow}::date
      `),
      redis ? redis.get<{ cleaners?: { id: string; name: string }[] }>(KEY_CLEANERS_CONFIG) : null,
      redis ? redis.hgetall<Record<string, ErrandCarrier>>(ERRAND_CARRIERS_KEY) : null,
    ]);

    // Only names leave this route — the config also holds cleaner logins.
    const names = new Map((cleanersRaw?.cleaners ?? []).map((c) => [c.id, c.name]));

    const onSite: ErrandsSnapshot["onSite"] = { [today]: [], [tomorrow]: [] };
    for (const r of rowsOf<{ date: string; cleaner_id: string }>(assigned)) {
      if (!r?.date || !r.cleaner_id || !onSite[r.date]) continue;
      onSite[r.date].push(names.get(r.cleaner_id) ?? r.cleaner_id);
    }

    const carriers: ErrandsSnapshot["carriers"] = {};
    for (const [key, c] of Object.entries(carriersRaw ?? {})) {
      if (!c?.cleanerId || !c.date || c.date < today) continue;
      carriers[key] = { ...c, cleanerName: names.get(c.cleanerId) };
    }

    const body: ErrandsSnapshot = { today, onSite, carriers };
    return NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load errands" },
      { status: 500 },
    );
  }
}
