/**
 * Booking.com search position.
 *
 * GET  — the next 14 days of stays worth checking, each with its latest and
 *        previous capture (see data-access/pricing/searchChecks.ts).
 * POST — save one capture from the bookmarklet (the /search-capture page
 *        forwards the URL fragment here with the operator's session).
 *
 * Nothing here talks to Booking.com: Vercel is bot-walled there, and the
 * search page bot-challenges automated browsers anyway — captures come from
 * the operator's own browser.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { readSearchPosition, saveSearchCapture, toCaptureView } from '@/data-access/pricing/searchChecks';
import { parseCapturePayload } from '@/utils/searchPosition';
import { db } from '@/lib/db';
import { searchChecks } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

export const dynamic = 'force-dynamic';

export async function GET() {
  const guard = await requireAccess('pricing', 'view');
  if ('error' in guard) return guard.error;
  try {
    return NextResponse.json(await readSearchPosition());
  } catch (err) {
    console.error('[pricing-search]', err);
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const guard = await requireAccess('pricing', 'change');
  if ('error' in guard) return guard.error;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const parsed = parseCapturePayload(body);
  if ('error' in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

  try {
    const saved = await saveSearchCapture(parsed.payload, guard.email ?? null);
    const [row] = await db.select().from(searchChecks).where(eq(searchChecks.id, saved.id)).limit(1);
    return NextResponse.json({ ok: true, duplicate: saved.duplicate, capture: row ? toCaptureView(row) : null });
  } catch (err) {
    console.error('[pricing-search] save failed', err);
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
