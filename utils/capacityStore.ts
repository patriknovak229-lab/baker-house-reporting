/**
 * Corporate capacity link — storage half (Redis + Beds24). Server only.
 *
 * Refresh model: no cron. The snapshot lives in Redis and is rebuilt when a
 * page that shows it is opened and it is stale — built on an earlier Prague
 * day or more than CAPACITY_MAX_AGE_HOURS old. One link for everybody means
 * at most a handful of rebuilds a day, and none on days nobody looks. A rebuild
 * is one delta bookings pull (the same one the dashboard does every 30 s) plus
 * the blackout calendar read, which is cached for 5 minutes.
 *
 * A failed rebuild keeps the previous snapshot (the page shows when it was
 * made); only a missing snapshot shows "temporarily unavailable".
 *
 * Link: one shared token (Redis), minted on first admin visit to /capacity and
 * replaced there with "New link" — the old URL then stops working at once.
 * Never in code or env: this repo is public.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { CapacitySnapshot } from '@/types/capacity';
import { getRedis, buildReservationSet } from '@/utils/beds24Reservations';
import { getAccessToken } from '@/utils/beds24Auth';
import { fetchOverrideBlackouts } from '@/utils/overrideBlackouts';
import { pragueToday } from '@/utils/periodUtils';
import { buildCapacitySnapshot } from '@/utils/capacityBoard';

const SNAPSHOT_KEY = 'baker:capacity-snapshot';
const LOCK_KEY = 'baker:capacity-snapshot-lock';
const TOKEN_KEY = 'baker:capacity-share-token';

export const CAPACITY_MAX_AGE_HOURS = 6;
const LOCK_SECONDS = 90;

export function isStale(snapshot: CapacitySnapshot, now: Date = new Date(), today: string = pragueToday()): boolean {
  if (snapshot.builtOn !== today) return true;
  return now.getTime() - Date.parse(snapshot.builtAt) > CAPACITY_MAX_AGE_HOURS * 3_600_000;
}

async function rebuild(): Promise<CapacitySnapshot> {
  const reservations = await buildReservationSet({ fullSync: false });
  // Blackouts set in Beds24's calendar are not bookings, so the reservation
  // set doesn't have them. A partial read could show a blocked apartment as
  // free, so it fails the rebuild instead (the previous snapshot stays).
  const blackouts = await fetchOverrideBlackouts(await getAccessToken());
  if (blackouts.failedRoomIds.length > 0) {
    throw new Error(`blackout calendar unreadable for rooms ${blackouts.failedRoomIds.join(', ')}`);
  }
  return buildCapacitySnapshot([...reservations, ...blackouts.rows], { today: pragueToday(), now: new Date() });
}

export interface CapacityRead {
  snapshot: CapacitySnapshot | null;
  /** Set when a rebuild was attempted and failed. */
  error?: string;
}

/** The current snapshot, rebuilt first when stale (or always, with `force`). */
export async function getCapacitySnapshot(opts: { force?: boolean } = {}): Promise<CapacityRead> {
  const redis = getRedis();
  if (!redis) return { snapshot: null, error: 'Storage unavailable' };

  const current = await redis.get<CapacitySnapshot>(SNAPSHOT_KEY);
  if (current && !opts.force && !isStale(current)) return { snapshot: current };

  // One rebuild at a time; everyone else gets what is there now.
  const locked = await redis.set(LOCK_KEY, new Date().toISOString(), { nx: true, ex: LOCK_SECONDS });
  if (!locked) return { snapshot: current };
  try {
    const fresh = await rebuild();
    await redis.set(SNAPSHOT_KEY, fresh);
    return { snapshot: fresh };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Refresh failed';
    console.error('[capacity] snapshot rebuild failed:', message);
    return { snapshot: current, error: message };
  } finally {
    await redis.del(LOCK_KEY).catch(() => {});
  }
}

// ── Share link ───────────────────────────────────────────────────────────────

function newToken(): string {
  return randomBytes(16).toString('base64url');
}

export function capacityShareUrl(token: string): string {
  const base = process.env.NEXT_PUBLIC_BASE_URL?.trim() || 'https://reporting.bakerhouseapartments.cz';
  return `${base}/share/capacity/${token}`;
}

export async function getOrCreateShareToken(): Promise<string> {
  const redis = getRedis();
  if (!redis) throw new Error('Storage unavailable');
  const existing = await redis.get<string>(TOKEN_KEY);
  if (existing) return existing;
  const token = newToken();
  // nx: two first visits at once must not mint two links.
  const set = await redis.set(TOKEN_KEY, token, { nx: true });
  return set ? token : ((await redis.get<string>(TOKEN_KEY)) ?? token);
}

/** Replace the link; the old URL stops working immediately. */
export async function rotateShareToken(): Promise<string> {
  const redis = getRedis();
  if (!redis) throw new Error('Storage unavailable');
  const token = newToken();
  await redis.set(TOKEN_KEY, token);
  return token;
}

export async function isValidShareToken(candidate: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis || !candidate) return false;
  const token = await redis.get<string>(TOKEN_KEY);
  if (!token) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
