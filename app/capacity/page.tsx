/**
 * /capacity — operator page for the corporate capacity link (admin/super).
 *
 * Shows the shared client link (copy / refresh / replace) above a live preview
 * of exactly what clients see at /share/capacity/[token]. Linked from the
 * Corporate tab header. Opening it mints the link on first visit.
 */
import type { Metadata } from 'next';
import CapacityView, { type CapacityLang } from '@/components/capacity/CapacityView';
import CapacityAdminPanel from '@/components/capacity/CapacityAdminPanel';
import { requirePageAccess } from '@/utils/pageAuth';
import { can } from '@/utils/roles';
import { capacityShareUrl, getCapacitySnapshot, getOrCreateShareToken } from '@/utils/capacityStore';
import { formatBuiltAt, windowFrom } from '@/utils/capacityBoard';
import { pragueToday } from '@/utils/periodUtils';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Client capacity link — Baker House',
  robots: { index: false, follow: false },
};

export default async function CapacityAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { role } = await requirePageAccess('corporate', 'view');
  const lang: CapacityLang = (await searchParams).lang === 'en' ? 'en' : 'cs';

  const [token, read] = await Promise.all([getOrCreateShareToken(), getCapacitySnapshot()]);
  const view = read.snapshot ? windowFrom(read.snapshot, pragueToday()) : null;

  return (
    <div>
      <CapacityAdminPanel
        url={capacityShareUrl(token)}
        builtAtLabel={read.snapshot ? formatBuiltAt(read.snapshot.builtAt, 'en') : null}
        refreshError={read.error ?? null}
        canChange={can(role, 'corporate', 'change')}
      />
      {view && view.nights.length > 0 ? (
        <CapacityView
          snapshot={view}
          lang={lang}
          updatedLabel={formatBuiltAt(read.snapshot!.builtAt, lang)}
          langHref={{ cs: '/capacity', en: '/capacity?lang=en' }}
        />
      ) : (
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-10 text-sm text-gray-600">
          No capacity data yet{read.error ? ` — ${read.error}` : ''}. Clients currently see &ldquo;The overview is being
          updated&rdquo;. Use Refresh now, or try again in a minute.
        </div>
      )}
    </div>
  );
}
