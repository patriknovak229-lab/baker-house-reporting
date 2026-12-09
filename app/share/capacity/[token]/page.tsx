/**
 * /share/capacity/[token] — PUBLIC corporate capacity overview (no login).
 *
 * One shared link for every agency: free apartments per room type per night
 * for the next 90 nights, plus a whole-stay check. No prices, no guest or
 * booking data (types/capacity.ts). The token is checked against the one in
 * Redis, so "New link" on /capacity retires the old URL at once.
 *
 * Exempted from auth by proxy.ts (its matcher skips `share`). Reading may
 * rebuild a stale snapshot first — see utils/capacityStore.ts.
 */
import type { Metadata } from 'next';
import CapacityView, { type CapacityLang } from '@/components/capacity/CapacityView';
import CapacityNotice from '@/components/capacity/CapacityNotice';
import { getCapacitySnapshot, isValidShareToken } from '@/utils/capacityStore';
import { formatBuiltAt, windowFrom } from '@/utils/capacityBoard';
import { pragueToday } from '@/utils/periodUtils';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Volná kapacita — Baker House Apartments',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default async function CapacitySharePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { token } = await params;
  const lang: CapacityLang = (await searchParams).lang === 'en' ? 'en' : 'cs';

  if (!(await isValidShareToken(token))) return <CapacityNotice kind="link-unavailable" />;

  const { snapshot } = await getCapacitySnapshot();
  const view = snapshot ? windowFrom(snapshot, pragueToday()) : null;
  if (!snapshot || !view || view.nights.length === 0) return <CapacityNotice kind="temporarily-unavailable" />;

  const base = `/share/capacity/${encodeURIComponent(token)}`;
  return (
    <CapacityView
      snapshot={view}
      lang={lang}
      updatedLabel={formatBuiltAt(snapshot.builtAt, lang)}
      langHref={{ cs: base, en: `${base}?lang=en` }}
    />
  );
}
