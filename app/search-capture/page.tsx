/**
 * /search-capture — where the Booking.com search bookmarklet lands.
 *
 * The capture travels in the URL fragment (never sent to any server); the
 * client component reads it and saves it with the operator's session. Admin
 * only, like the rest of Pricing.
 */
import type { Metadata } from 'next';
import SearchCaptureSave from '@/components/pricing/SearchCaptureSave';
import { requirePageAccess } from '@/utils/pageAuth';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Save Booking.com search — Baker House',
  robots: { index: false, follow: false },
};

export default async function SearchCapturePage() {
  await requirePageAccess('pricing', 'change');
  return (
    <main className="min-h-screen bg-gray-50 px-4 py-10">
      <div className="mx-auto max-w-xl">
        <SearchCaptureSave />
      </div>
    </main>
  );
}
