'use client';
import type { VatConfig, VatFiling } from '@/types/vat';
import { identifiedUntil, openObligations } from '@/utils/vat/regime';
import { REGIME_META, STATE_META, czDate, deadlineTone, periodLabel, relDays } from './vatUi';

interface Props {
  config: VatConfig;
  filings: Record<string, VatFiling>;
  today: string;
  onOpenMonth: (month: string) => void;
  onOpenSettings: () => void;
}

function Stage({ dot, title, law, dates, decision, current }: { dot: string; title: string; law: string; dates: string; decision?: string; current: boolean }) {
  return (
    <div className={`rounded-lg px-3 py-2 ${current ? 'bg-white ring-1 ring-gray-200 shadow-xs' : ''}`}>
      <div className="flex items-center gap-2">
        <span className={`w-2.5 h-2.5 rounded-full ${dot}`} />
        <span className="text-sm font-semibold text-gray-900">{title}</span>
        <span className="text-[11px] text-gray-400">{law}</span>
        {current && <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 bg-gray-100 rounded px-1.5 py-0.5">now</span>}
      </div>
      <p className="text-xs text-gray-700 mt-0.5 ml-4.5">{dates}</p>
      {decision && <p className="text-[10px] text-gray-400 ml-4.5 font-mono">čj. {decision}</p>}
    </div>
  );
}

/**
 * The company's VAT status (identified person → VAT payer, from the tax
 * office's decisions) and the next filing that still needs action.
 */
export default function VatRegistrationBanner({ config, filings, today, onOpenMonth, onOpenSettings }: Props) {
  const { identifiedFrom, payerFrom } = config;
  if (!identifiedFrom && !payerFrom) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <span>Registration dates aren&apos;t set, so every month is a what-if. Enter them from the tax office&apos;s decisions.</span>
        <button onClick={onOpenSettings} className="text-xs font-medium underline">Open settings</button>
      </div>
    );
  }

  const ioUntil = identifiedUntil(config);
  const isPayerNow = !!payerFrom && payerFrom <= today;
  const open = openObligations(config, filings, today);
  const next = open[0];
  const nextTone = next ? (next.state.state === 'overdue' ? 'border-red-200 bg-red-50' : next.state.daysLeft <= 5 ? 'border-amber-200 bg-amber-50' : 'border-gray-200 bg-white') : 'border-emerald-200 bg-emerald-50';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1fr_minmax(0,22rem)] gap-3">
      <div className="rounded-xl border border-gray-200 bg-gray-50/70 p-3">
        <div className="flex items-center justify-between px-1 mb-1.5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">VAT registration</p>
          <p className="text-[11px] text-gray-500">Monthly periods · due on the 25th of the next month (next working day)</p>
        </div>
        <div className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2">
          {identifiedFrom && (
            <Stage dot={REGIME_META.identified.dot} title="Identified person" law="§ 6h"
              dates={`${czDate(identifiedFrom)} – ${ioUntil ? czDate(ioUntil) : 'now'} · VAT return only for reverse charge, no control statement`}
              decision={config.identifiedDecisionRef || undefined} current={!isPayerNow} />
          )}
          {identifiedFrom && payerFrom && <span className="hidden sm:block text-gray-300 text-lg">→</span>}
          {payerFrom && (
            <Stage dot={REGIME_META.payer.dot} title="VAT payer" law="§ 6f"
              dates={`from ${czDate(payerFrom)} · VAT return + control statement every month`}
              decision={config.payerDecisionRef || undefined} current={isPayerNow} />
          )}
        </div>
        {config.registrationNote && (
          <p className="mt-2 mx-1 flex gap-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
            <span>⚠</span><span>{config.registrationNote}</span>
          </p>
        )}
      </div>

      <div className={`rounded-xl border p-3 ${nextTone}`}>
        <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-1">Next filing</p>
        {next ? (
          <button onClick={() => onOpenMonth(next.month)} className="block w-full text-left group">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-semibold text-gray-900 group-hover:text-indigo-700">
                {periodLabel(next.month)} · {REGIME_META[next.regime.regime].label}
              </span>
              <span className={`text-[11px] ${STATE_META[next.state.state].text}`}>{STATE_META[next.state.state].label}</span>
            </div>
            <p className={`text-xs mt-0.5 ${deadlineTone(next.state.daysLeft)}`}>
              Due {czDate(next.state.deadline)} · {relDays(next.state.daysLeft)}
            </p>
            {next.filing?.note && <p className="text-xs text-gray-600 mt-1 line-clamp-2">{next.filing.note}</p>}
          </button>
        ) : (
          <p className="text-sm font-medium text-emerald-800">✓ Every filing so far is closed</p>
        )}
        {open.length > 1 && (
          <div className="mt-2 pt-2 border-t border-black/5 flex flex-wrap gap-1.5">
            <span className="text-[11px] text-gray-500">Also open:</span>
            {open.slice(1).map((o) => (
              <button key={o.month} onClick={() => onOpenMonth(o.month)}
                className="text-[11px] text-indigo-700 hover:underline">
                {periodLabel(o.month)} (due {czDate(o.state.deadline)})
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
