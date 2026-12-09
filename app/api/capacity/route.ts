/**
 * Corporate capacity link — operator actions (admin/super, Corporate "change").
 *
 *   POST { action: 'refresh' } — rebuild the snapshot now (normally it rebuilds
 *                                itself when viewed after 6 h / a new day).
 *   POST { action: 'rotate' }  — replace the shared link; the old URL stops
 *                                working at once.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { capacityShareUrl, getCapacitySnapshot, rotateShareToken } from '@/utils/capacityStore';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const guard = await requireAccess('corporate', 'change');
  if ('error' in guard) return guard.error;

  const body = (await req.json().catch(() => null)) as { action?: unknown } | null;
  const action = body?.action;

  if (action === 'refresh') {
    const { snapshot, error } = await getCapacitySnapshot({ force: true });
    if (error) return NextResponse.json({ error, builtAt: snapshot?.builtAt ?? null }, { status: 502 });
    return NextResponse.json({ builtAt: snapshot?.builtAt ?? null });
  }

  if (action === 'rotate') {
    const token = await rotateShareToken();
    return NextResponse.json({ url: capacityShareUrl(token) });
  }

  return NextResponse.json({ error: "action must be 'refresh' or 'rotate'" }, { status: 400 });
}
