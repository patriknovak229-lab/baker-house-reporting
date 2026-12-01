/**
 * Per-apartment investment (purchase price + equipment + first trading month)
 * for Analytics → Apartment performance. One `app_settings` row, so no
 * migration; admin-only on both read and write (the routes enforce it).
 *
 * NOTE: local dev talks to the production database. Saving from a local
 * session overwrites the real figures — test the form, don't press Save.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { appSettings } from '@/lib/db/schema';
import { sanitizeInvestments, type InvestmentSettings } from '@/utils/apartmentPerformance';

const SETTING = 'apartment-investments';

export async function readApartmentInvestments(): Promise<InvestmentSettings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SETTING)).limit(1);
  if (!row) return { rooms: {} };
  try {
    return sanitizeInvestments(row.value);
  } catch (err) {
    // A stored value that no longer validates must not take the tab down; the
    // tab simply shows "set investment" until it is saved again.
    console.error('[performance] stored investments invalid, ignoring:', err);
    return { rooms: {} };
  }
}

export async function writeApartmentInvestments(next: unknown, by: string): Promise<InvestmentSettings> {
  const value: InvestmentSettings = {
    ...sanitizeInvestments(next),
    updatedAt: new Date().toISOString(),
    updatedBy: by,
  };
  await db
    .insert(appSettings)
    .values({ key: SETTING, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  return value;
}
