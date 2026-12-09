/**
 * Full-page notice for the capacity link: unknown/replaced link, or no
 * snapshot available yet. Bilingual (CS first) because the page cannot know
 * the reader's language before it can show anything else.
 */
const NOTICES = {
  'link-unavailable': {
    cs: ['Odkaz není platný', 'Tento odkaz už neplatí. Požádejte nás prosím o nový.'],
    en: ['Link unavailable', 'This link is no longer valid. Please ask us for a new one.'],
  },
  'temporarily-unavailable': {
    cs: ['Přehled se právě aktualizuje', 'Zkuste to prosím za minutu znovu.'],
    en: ['The overview is being updated', 'Please try again in a minute.'],
  },
} as const;

export type CapacityNoticeKind = keyof typeof NOTICES;

export default function CapacityNotice({ kind }: { kind: CapacityNoticeKind }) {
  const n = NOTICES[kind];
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-6">
      <div className="bg-white rounded-2xl shadow-sm border border-gray-100 max-w-md w-full px-8 py-10 text-center space-y-4">
        {(['cs', 'en'] as const).map((l) => (
          <div key={l}>
            <h1 className={l === 'cs' ? 'text-xl font-semibold text-gray-900' : 'text-base font-semibold text-gray-700'}>{n[l][0]}</h1>
            <p className="text-sm text-gray-500 mt-1">{n[l][1]}</p>
          </div>
        ))}
        <p className="pt-2 text-sm text-gray-400">
          Baker House Apartments ·{' '}
          <a href="mailto:info@bakerhouseapartments.cz" className="underline hover:text-gray-600">
            info@bakerhouseapartments.cz
          </a>
        </p>
      </div>
    </div>
  );
}
