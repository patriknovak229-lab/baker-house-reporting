/**
 * GET /api/analytics/performance
 *
 * Per-apartment GBV → Net Sales → Operational Profit → Gross Profit for every
 * month of the business's history, plus the configured investments the client
 * turns into yields. ADMIN ONLY — it carries apartment purchase prices,
 * including owner-held ones.
 *
 * Takes no filters: the analytics date / room / channel bar does not apply. The
 * client picks the year (or all history) from the full month list.
 *
 * Reads the Postgres bookings archive, the cleaning-app cost engine (Redis +
 * Postgres) and the commission settlements (for the reliable-months rule).
 */
import { NextResponse } from 'next/server';
import { requireAccess } from '@/utils/authGuard';
import { pragueToday } from '@/utils/periodUtils';
import { readApartmentPerformance } from '@/data-access/analytics/performance';
import { readApartmentInvestments } from '@/data-access/apartmentInvestments';
import { analyticsError } from '../scope';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
// Re-projects the whole archive and runs the cost engine (~14 Redis reads).
export const maxDuration = 60;

export async function GET() {
  const guard = await requireAccess('analytics', 'change');
  if ('error' in guard) return guard.error;
  try {
    const investments = await readApartmentInvestments();
    return NextResponse.json(await readApartmentPerformance(pragueToday(), investments));
  } catch (err) {
    return analyticsError(err);
  }
}
