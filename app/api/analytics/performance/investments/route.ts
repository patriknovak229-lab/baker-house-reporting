/**
 * PUT /api/analytics/performance/investments — save every apartment's purchase
 * price, equipment investment and first trading month. ADMIN ONLY.
 *
 * The body replaces the whole setting (the form always sends all seven
 * apartments), validated by `sanitizeInvestments`; a bad value is a 400 with
 * the reason, never a silent zero.
 */
import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { writeApartmentInvestments } from '@/data-access/apartmentInvestments';
import { sanitizeInvestments, type InvestmentSettings } from '@/utils/apartmentPerformance';

export const dynamic = 'force-dynamic';

export async function PUT(request: Request) {
  const guard = await requireAccess('analytics', 'change');
  if ('error' in guard) return guard.error;

  let clean: InvestmentSettings;
  try {
    clean = sanitizeInvestments(await request.json());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid investments';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    return NextResponse.json(await writeApartmentInvestments(clean, guard.email));
  } catch (err) {
    console.error('[performance] save investments failed:', err);
    return NextResponse.json({ error: 'Could not save investments' }, { status: 500 });
  }
}
