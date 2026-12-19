'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from 'next-auth/react';
import { can, type Role } from '@/utils/roles';
import type {
  OtaTaxDocument, VatA2Row, VatConfig, VatDecision, VatFiling, VatMonthResult, VatOverview, VatSettings,
} from '@/types/vat';
import { nextMonth, prevMonth } from '@/utils/vat/czechCalendar';
import { filingState, monthRegime, pragueTodayIso } from '@/utils/vat/regime';
import VatSettingsModal from './VatSettingsModal';
import VatOtaDocsEditor from './VatOtaDocsEditor';
import VatFilingModal from './VatFilingModal';
import VatRegistrationBanner from './VatRegistrationBanner';
import VatSummaryCards from './VatSummaryCards';
import VatYearOverview from './VatYearOverview';
import VatChecks, { flagCounts } from './VatChecks';
import VatControlStatement from './VatControlStatement';
import VatReturnSection from './VatReturnSection';
import { REGIME_META, STATE_META, StepBadge, btnGhost, czDate, deadlineTone, monthLabel, relDays } from './vatUi';

function lastClosedMonth(today: string): string {
  return prevMonth(today.slice(0, 7));
}

const SECTIONS = [
  { id: 'vat-summary', label: 'Summary' },
  { id: 'vat-year', label: 'Year overview' },
  { id: 'vat-checks', label: 'Checks' },
  { id: 'vat-kh', label: 'Kontrolní hlášení' },
  { id: 'vat-dp', label: 'Přiznání k DPH' },
] as const;

type SettingsPatch = {
  config?: Partial<VatConfig>;
  filings?: Record<string, VatFiling | null>;
  otaDocuments?: Record<string, OtaTaxDocument[] | null>;
  decisions?: Record<string, VatDecision | null>;
  acknowledged?: Record<string, boolean | null>;
};

export default function VatPage() {
  const { data: session } = useSession();
  const role = (session?.user as { role?: Role } | undefined)?.role;
  const canEdit = can(role, 'accounting', 'change'); // the API enforces it regardless

  const today = useMemo(() => pragueTodayIso(), []);
  const [month, setMonth] = useState(() => lastClosedMonth(today));
  // The year overview follows the month, but can be switched on its own.
  const [overviewYear, setOverviewYear] = useState(() => Number(lastClosedMonth(today).slice(0, 4)));
  const [result, setResult] = useState<VatMonthResult | null>(null);
  const [settings, setSettings] = useState<VatSettings | null>(null);
  const [overview, setOverview] = useState<VatOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [otaEditor, setOtaEditor] = useState<VatA2Row | null>(null);
  const [filingEditor, setFilingEditor] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<string>(SECTIONS[0].id);
  const loadMonth = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const mRes = await fetch(`/api/vat/month?month=${month}`, { cache: 'no-store' });
      const mJson = await mRes.json();
      if (!mRes.ok) throw new Error(mJson.error ?? `HTTP ${mRes.status}`);
      setResult(mJson.result as VatMonthResult);
      setSettings(mJson.settings as VatSettings);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load VAT data');
    } finally {
      setLoading(false);
    }
  }, [month]);

  const loadOverview = useCallback(async () => {
    try {
      const oRes = await fetch(`/api/vat/overview?year=${overviewYear}`, { cache: 'no-store' });
      if (oRes.ok) setOverview(await oRes.json() as VatOverview);
    } catch {
      // The overview is secondary — the month view reports load errors.
    }
  }, [overviewYear]);

  useEffect(() => { loadMonth(); }, [loadMonth]);
  useEffect(() => { loadOverview(); }, [loadOverview]);
  const load = useCallback(() => Promise.all([loadMonth(), loadOverview()]), [loadMonth, loadOverview]);

  // Scroll spy for the sticky section bar (five rect reads per scroll event — cheap enough to run directly).
  useEffect(() => {
    const onScroll = () => {
      let current: string = SECTIONS[0].id;
      for (const s of SECTIONS) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= 150) current = s.id;
      }
      // At the very bottom the last section can't scroll up to the bar — count it as reached.
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      setActiveSection(atBottom ? SECTIONS[SECTIONS.length - 1].id : current);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const patch = useCallback(async (body: SettingsPatch) => {
    const res = await fetch('/api/vat/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    await load();
  }, [load]);

  const onDecide = useCallback((key: string, decision: VatDecision | null) => {
    patch({ decisions: { [key]: decision } }).catch((e) => setError(e instanceof Error ? e.message : 'Save failed'));
  }, [patch]);

  const onAcknowledge = useCallback((key: string, ok: boolean) => {
    patch({ acknowledged: { [key]: ok || null } }).catch((e) => setError(e instanceof Error ? e.message : 'Save failed'));
  }, [patch]);

  const openMonth = useCallback((m: string) => {
    setMonth(m);
    setOverviewYear(Number(m.slice(0, 4)));
  }, []);

  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const r = result;
  const cfg = settings?.config;
  const regime = cfg ? monthRegime(month, cfg) : null;
  const filing = settings?.filings[month];
  const state = regime ? filingState(month, regime, filing, today) : null;
  const counts = r ? flagCounts(r.flags) : null;
  const exportHref = (format: string) => `/api/vat/export?month=${month}&format=${format}`;

  return (
    <div className="space-y-5">
      {/* Title + reports */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">VAT <span className="text-gray-400 font-normal">· DPH</span></h2>
          {cfg && <p className="text-xs text-gray-500">{cfg.companyName} · DIČ CZ{cfg.dic} · monthly tax periods</p>}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] text-gray-400 mr-0.5">Reports for {monthLabel(month)}</span>
          <a href={`/api/vat/pdf?month=${month}`} className={btnGhost}>PDF</a>
          <a href={exportHref('xlsx')} className={btnGhost}>Excel</a>
          <a href={exportHref('csv')} className={btnGhost}>CSV</a>
          <span className="w-px h-5 bg-gray-200 mx-1" />
          <button onClick={() => setShowSettings(true)} className={btnGhost}>⚙ Settings</button>
        </div>
      </div>

      {settings && (
        <VatRegistrationBanner config={settings.config} filings={settings.filings} today={today}
          onOpenMonth={openMonth} onOpenSettings={() => setShowSettings(true)} />
      )}

      {/* Sticky: month + regime + section navigation */}
      <div className="sticky top-14 z-30 -mx-2 px-2 py-2 bg-gray-50/90 backdrop-blur">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 bg-white px-2 py-1.5 shadow-xs">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center rounded-lg border border-gray-200">
              <button onClick={() => openMonth(prevMonth(month))} className="px-2.5 py-1 text-gray-500 hover:text-gray-800" aria-label="Previous month">‹</button>
              <span className="px-2 text-sm font-semibold text-gray-800 min-w-[9rem] text-center">{monthLabel(month)}</span>
              <button onClick={() => openMonth(nextMonth(month))} className="px-2.5 py-1 text-gray-500 hover:text-gray-800" aria-label="Next month">›</button>
            </div>
            {regime && regime.regime !== 'none' && (
              <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${REGIME_META[regime.regime].pill}`}>
                {regime.regime === 'transition' && regime.payerFromInMonth
                  ? `IO → VAT payer from ${czDate(regime.payerFromInMonth)}`
                  : regime.payerFromInMonth ? `VAT payer from ${czDate(regime.payerFromInMonth)}` : REGIME_META[regime.regime].label}
              </span>
            )}
            {regime?.regime === 'none' && r && (
              <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">Simulation — not filed</span>
            )}
            {state && state.state !== 'none' && (
              <span className={`flex items-center gap-1.5 text-xs ${STATE_META[state.state].text}`}>
                <span className={`w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold ${STATE_META[state.state].badge}`}>{STATE_META[state.state].icon}</span>
                {STATE_META[state.state].label}
                {state.state !== 'closed' && <span className={deadlineTone(state.daysLeft)}>· due {czDate(state.deadline)} ({relDays(state.daysLeft)})</span>}
              </span>
            )}
            {loading && <span className="text-xs text-gray-400">Loading…</span>}
          </div>
          <nav className="flex items-center gap-0.5 overflow-x-auto">
            {SECTIONS.map((s) => (
              <button key={s.id} onClick={() => jump(s.id)}
                className={`px-2.5 py-1 rounded-lg text-xs whitespace-nowrap transition-colors ${activeSection === s.id ? 'bg-indigo-50 text-indigo-700 font-semibold' : 'text-gray-500 hover:text-gray-800 hover:bg-gray-50'}`}>
                {s.label}
                {s.id === 'vat-checks' && counts && (counts.error > 0 || counts.warning > 0) && (
                  <span className={`ml-1 px-1.5 rounded-full text-[10px] font-bold text-white ${counts.error > 0 ? 'bg-red-500' : 'bg-amber-500'}`}>
                    {counts.error + counts.warning}
                  </span>
                )}
              </button>
            ))}
          </nav>
        </div>
      </div>

      {error && <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      {r && settings && regime && state && (
        <>
          <section id="vat-summary" className="scroll-mt-32 space-y-2.5">
            <div className="flex items-center gap-2.5">
              <StepBadge step={1} />
              <h3 className="text-[15px] font-semibold text-gray-900">Month summary</h3>
              <span className="text-xs text-gray-400">{monthLabel(month)}{r.mode === 'live' ? '' : ' · what-if as VAT payer'}</span>
            </div>
            <VatSummaryCards r={r} />
          </section>

          <VatYearOverview id="vat-year" step={2} year={overviewYear} years={overview?.years ?? [overviewYear]}
            overview={overview?.year === overviewYear ? overview : null}
            config={settings.config} filings={settings.filings} today={today} selectedMonth={month}
            canEdit={canEdit} onSelect={openMonth} onYear={setOverviewYear} onEditFiling={setFilingEditor} />

          <VatChecks id="vat-checks" step={3} flags={r.flags} canEdit={canEdit} onDecide={onDecide} onAcknowledge={onAcknowledge} />

          <VatControlStatement id="vat-kh" step={4} r={r} regime={regime} filing={filing} state={state} canEdit={canEdit}
            xmlHref={exportHref('kh-xml')} onEditOta={setOtaEditor} onEditFiling={() => setFilingEditor(month)} />

          <VatReturnSection id="vat-dp" step={5} r={r} settings={settings} regime={regime} filing={filing} state={state} canEdit={canEdit}
            xmlHref={exportHref('dp-xml')} onEditFiling={() => setFilingEditor(month)} />
        </>
      )}

      {/* How it works */}
      <details className="rounded-xl border border-gray-200 bg-white px-4 py-3 text-xs text-gray-600">
        <summary className="cursor-pointer text-sm font-medium text-gray-800">How these numbers are calculated</summary>
        <ul className="mt-2 space-y-1 list-disc ml-4">
          <li>Colours: <span className="text-rose-700 font-medium">rose</span> = VAT we owe (output VAT, payable), <span className="text-emerald-700 font-medium">green</span> = VAT we claim back (deductions, refunds).</li>
          <li>Identified person (§ 6h): files the VAT return only for reverse-charge purchases (rows 3, 5, 12), with no deductions and no control statement. The payer figures shown for those months are a what-if.</li>
          <li>Accommodation is 12 % VAT <i>included</i> in the price (base = gross ÷ 1.12). Other services default to 21 %.</li>
          <li>Booking.com / Airbnb: taxed in the settlement&apos;s month (Booking by departure, Airbnb by payout). Their commission is a service from an EU supplier: reverse charge, A.2.</li>
          <li>Direct sales: taxed on the earlier of payment and check-out (a prepayment is taxable when received). Stripe web bookings count at the payment date even before the payout reaches the bank.</li>
          <li>Czech purchases use the saved VAT split per rate. Over 10 000 Kč including VAT → B.2 (itemised); otherwise the B.3 total.</li>
          <li>Foreign invoices are converted at the ČNB rate valid on the tax date. VAT a foreign supplier charges us is not deductible.</li>
          <li>The XML files follow the official EPO structures (DPHKH1 03.01.15 / DPHDP3 03.01.04) and are checked against them before download.</li>
        </ul>
      </details>

      {showSettings && settings && (
        <VatSettingsModal config={settings.config} canEdit={canEdit} onClose={() => setShowSettings(false)}
          onSave={(config) => patch({ config })} />
      )}
      {filingEditor && settings && (
        <VatFilingModal month={filingEditor} regime={monthRegime(filingEditor, settings.config)}
          filing={settings.filings[filingEditor]} onClose={() => setFilingEditor(null)}
          onSave={(f) => patch({ filings: { [filingEditor]: f } })} />
      )}
      {otaEditor && otaEditor.settlementGroupId && (
        <VatOtaDocsEditor
          title={otaEditor.supplier}
          expectedHal={otaEditor.settlementExpectedHal ?? otaEditor.baseHal}
          defaultDate={otaEditor.dppd}
          docs={settings?.otaDocuments[otaEditor.settlementGroupId] ?? []}
          onClose={() => setOtaEditor(null)}
          onSave={(docs) => patch({ otaDocuments: { [otaEditor.settlementGroupId!]: docs.length ? docs : null } })}
        />
      )}
    </div>
  );
}
