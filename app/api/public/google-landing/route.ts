/**
 * POST /api/public/google-landing — PUBLIC (no auth; `api/public` is outside
 * the proxy.ts matcher).
 *
 * Counts Google Hotels visitors on the Beds24 booking page. The beacon comes
 * from the script in the Beds24 "BODY bottom" field (beds24-theme/body-bottom.html).
 * Contract, keys and limits: utils/googleLanding.ts.
 *
 * Only beds24.com pages may post (Origin check). Nothing identifying is stored:
 * the user agent is read only to drop crawlers. Tracking only — touches no
 * booking or payment state, and always answers 204 so it can never affect the page.
 */
import { getRedis } from '@/utils/beds24Reservations';
import {
  LANDING_ALLOWED_ORIGINS,
  LANDING_TTL_SECONDS,
  MAX_LANDING_BODY_BYTES,
  MAX_LANDING_EVENTS_PER_DAY,
  MAX_LANDING_EVENTS_PER_MINUTE,
  MAX_LANDING_RECORDS_PER_DAY,
  isLandingBot,
  landingDay,
  landingDayKey,
  landingIncrements,
  landingRateKey,
  landingRecord,
  landingRecordsKey,
  sanitizeLanding,
} from '@/utils/googleLanding';

export const dynamic = 'force-dynamic';

function noContent(origin: string | null): Response {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (origin && LANDING_ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return new Response(null, { status: 204, headers });
}

export async function OPTIONS(req: Request) {
  const res = noContent(req.headers.get('origin'));
  res.headers.set('Access-Control-Allow-Methods', 'POST');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type');
  return res;
}

export async function POST(req: Request) {
  const origin = req.headers.get('origin');
  try {
    const redis = getRedis();
    if (!redis) return noContent(origin);

    const declared = Number(req.headers.get('content-length') ?? '0');
    if (declared > MAX_LANDING_BODY_BYTES) return noContent(origin);
    const text = await req.text();
    if (text.length > MAX_LANDING_BODY_BYTES) return noContent(origin);

    const now = new Date();
    const day = landingDay(now);
    const hash = landingDayKey(day);

    let raw: unknown = null;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = null;
    }
    const parsed = sanitizeLanding(raw, day);
    const rejected = isLandingBot(req.headers.get('user-agent'))
      ? 'bot'
      : !origin || !LANDING_ALLOWED_ORIGINS.includes(origin)
        ? 'origin'
        : !parsed.ok
          ? 'invalid'
          : null;

    const rl = landingRateKey(now);
    const first = redis.pipeline();
    first.incr(rl);
    first.expire(rl, 120);
    first.hget(hash, '_accepted');
    const [perMinute, , acceptedToday] = (await first.exec()) as [number, unknown, unknown];
    // Past the per-minute budget, write nothing more: a flood must not become writes.
    if (Number(perMinute) > MAX_LANDING_EVENTS_PER_MINUTE) return noContent(origin);

    const second = redis.pipeline();
    if (rejected || !parsed.ok) {
      second.hincrby(hash, `_dropped|${rejected ?? 'invalid'}`, 1);
    } else if (Number(acceptedToday ?? 0) >= MAX_LANDING_EVENTS_PER_DAY) {
      second.hincrby(hash, '_dropped|cap', 1);
    } else {
      second.hincrby(hash, '_accepted', 1);
      for (const [field, inc] of Object.entries(landingIncrements(parsed.beacon))) {
        second.hincrby(hash, field, inc);
      }
      const record = landingRecord(parsed.beacon);
      if (record) {
        const list = landingRecordsKey(day);
        second.rpush(list, JSON.stringify(record));
        second.ltrim(list, 0, MAX_LANDING_RECORDS_PER_DAY - 1);
        second.expire(list, LANDING_TTL_SECONDS);
      }
    }
    second.expire(hash, LANDING_TTL_SECONDS);
    await second.exec();
  } catch (err) {
    console.error('[google-landing] failed:', err instanceof Error ? err.message : err);
  }
  return noContent(origin);
}
