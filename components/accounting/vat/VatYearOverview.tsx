'use client';
import { useState } from 'react';
import type { VatConfig, VatFiling, VatOverview } from '@/types/vat';
import { formatHal } from '@/utils/vat/money';
import { filingState, monthRegime, type FilingState } from '@/utils/vat/regime';
import {
  REGIME_META, STATE_META, SectionCard, czDate, kc, kcWhole, monthLabel, monthShort, tbl, td, tdNum, th,
} from './vatUi';

interface Props {
  id: string;
  step: number;
  year: number;
  overview: VatOverview | null;
  config: VatConfig;
  filings: Record<string, VatFiling>;
  today: string;
  selectedMonth: string;
  canEdit: boolean;
  onSelect: (month: string) => void;
  onEditFiling: (month: string) => void;
}

const months = (year: number) => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
const isDone = (s: FilingState) => s === 'closed';
const isOpenWork = (s: FilingState) => s === 'open' || s === 'overdue' || s === 'unpaid' || s === 'kh_missing';

/**
 * One row per month: what was filed with the tax office (the filing register)
 * next to what the app computes from the books. Collapsed it is a strip of
 * month chips — ✓ closed, grey open — that also works as month navigation.
 */
export default function VatYearOverview({ id, step, year, overview, config, filings, today, selectedMonth, canEdit, onSelect, onEditFiling }: Props) {
  const [expanded, setExpanded] = useState(false);

  const rows = months(year).map((m) => {
    const regime = monthRegime(m, config);
    const filing = filings[m];
    return { month: m, regime, filing, state: filingState(m, regime, filing, today), calc: overview?.months.find((o) => o.month === m) };
  });
  const due = rows.filter((x) => x.state.state !== 'none');
  const closed = due.filter((x) => isDone(x.state.state)).length;
  const taxFiled = rows.reduce((s, x) => s + (x.filing?.status === 'filed' ? x.filing.taxCzk ?? 0 : 0), 0);
  const openRows = rows.filter((x) => isOpenWork(x.state.state));

  const summary = due.length === 0
    ? 'No VAT filings due this year'
    : `${closed} of ${due.length} month${due.length === 1 ? '' : 's'} closed${taxFiled ? ` · ${kcWhole(taxFiled)} Kč filed` : ''}${openRows.length ? ` · ${openRows.length} open` : ''}`;

  return (
    <SectionCard id={id} step={step} title={`${year} overview`}
      subtitle={summary}
      right={(
        <button onClick={() => setExpanded((v) => !v)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
          {expanded ? 'Hide table ▴' : 'Show table ▾'}
        </button>
      )}
      bodyClassName="p-4">
      {/* Month chips — always visible */}
      <div className="grid grid-cols-6 sm:grid-cols-12 gap-1.5">
        {rows.map(({ month, regime, filing, state }) => {
          const s = STATE_META[state.state];
          const selected = month === selectedMonth;
          const tip = [
            monthLabel(month), REGIME_META[regime.regime].label, s.label,
            filing?.dpSubmission ? `podací č. ${filing.dpSubmission}` : '',
            filing?.taxCzk !== undefined ? `${kcWhole(filing.taxCzk)} Kč` : '',
            filing?.paidOn ? `paid ${czDate(filing.paidOn)}` : '',
            filing?.note ?? '',
          ].filter(Boolean).join(' · ');
          return (
            <button key={month} onClick={() => onSelect(month)} title={tip}
              className={`relative rounded-lg border px-1.5 pt-1.5 pb-2 text-center transition-shadow hover:shadow-sm ${s.chip} ${selected ? 'ring-2 ring-indigo-500 ring-offset-1' : ''}`}>
              <span className="block text-[11px] font-semibold">{monthShort(month)}</span>
              <span className={`mx-auto mt-1 w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold ${s.badge}`}>{s.icon}</span>
              <span className={`absolute left-1.5 right-1.5 bottom-1 h-0.5 rounded-full ${REGIME_META[regime.regime].bar} ${regime.regime === 'none' ? 'opacity-0' : 'opacity-70'}`} />
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2.5 text-[11px] text-gray-500">
        <Legend badge={STATE_META.closed.badge} icon="✓" label="Filed & paid" />
        <Legend badge={STATE_META.open.badge} icon="○" label="Open" />
        <Legend badge={STATE_META.unpaid.badge} icon="!" label="Needs action" />
        <span className="flex items-center gap-1.5"><span className={`w-4 h-0.5 rounded-full ${REGIME_META.identified.bar}`} />Identified person</span>
        <span className="flex items-center gap-1.5"><span className={`w-4 h-0.5 rounded-full ${REGIME_META.payer.bar}`} />VAT payer</span>
      </div>

      {expanded && (
        <div className="mt-5 space-y-4">
          {overview && <ThresholdBar overview={overview} />}
          <div className="overflow-x-auto">
            <table className={tbl}>
              <thead>
                <tr>
                  <th colSpan={2} />
                  <th colSpan={4} className="px-2 pb-1 text-left text-[10px] font-semibold uppercase tracking-wide text-indigo-700 border-b-2 border-indigo-200">Filed with the tax office</th>
                  <th className="w-3" />
                  <th colSpan={4} className="px-2 pb-1 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 border-b-2 border-gray-200">Computed from the books <span className="font-normal normal-case">(what-if before VAT payer)</span></th>
                  <th colSpan={2} />
                </tr>
                <tr>
                  <th className={th}>Month</th><th className={th}>Regime</th>
                  <th className={th}>Return · podací č.</th><th className={`${th} text-right`}>Tax filed</th><th className={th}>Paid</th><th className={th}>Due</th>
                  <th />
                  <th className={`${th} text-right`}>Gross sales</th><th className={`${th} text-right`}>Output VAT</th>
                  <th className={`${th} text-right`}>Deductions</th><th className={`${th} text-right`} title="Negative = excess deduction (refund)">Payable</th>
                  <th className={th}>Checks</th><th />
                </tr>
              </thead>
              <tbody>
                {rows.map(({ month, regime, filing, state, calc }) => {
                  const s = STATE_META[state.state];
                  const muted = !isDone(state.state);
                  const whatIf = calc?.mode !== 'live';
                  return (
                    <tr key={month} onClick={() => onSelect(month)}
                      className={`border-t border-gray-50 cursor-pointer hover:bg-indigo-50/40 ${month === selectedMonth ? 'bg-indigo-50/70' : ''} ${muted ? 'text-gray-400' : ''}`}>
                      <td className={`${td} whitespace-nowrap`}>
                        <span className="inline-flex items-center gap-2">
                          <span className={`w-4.5 h-4.5 rounded-full flex items-center justify-center text-[10px] font-bold ${s.badge}`}>{s.icon}</span>
                          <span className={muted ? 'text-gray-400' : 'text-gray-900 font-medium'}>{monthLabel(month)}</span>
                        </span>
                      </td>
                      <td className={td}>
                        {regime.regime !== 'none' && <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold whitespace-nowrap ${REGIME_META[regime.regime].pill}`}>{REGIME_META[regime.regime].short}</span>}
                      </td>
                      <td className={`${td} text-xs`}>
                        {filing?.dpSubmission
                          ? <span className="font-mono text-gray-800">{filing.dpSubmission}{filing.payerType && <span className="ml-1 text-gray-400">({filing.payerType})</span>}</span>
                          : <span className={s.text}>{s.label}</span>}
                        {filing?.khSubmission && <span className="block font-mono text-[11px] text-gray-500">KH {filing.khSubmission}</span>}
                        {filing?.note && filing.status !== 'filed' && <span className="block text-[11px] text-gray-500 max-w-[16rem] truncate" title={filing.note}>{filing.note}</span>}
                      </td>
                      <td className={`${tdNum} ${filing?.taxCzk !== undefined ? 'text-rose-700 font-medium' : 'text-gray-300'}`}>
                        {filing?.taxCzk !== undefined ? kcWhole(filing.taxCzk) : '—'}
                      </td>
                      <td className={`${td} text-xs whitespace-nowrap`}>
                        {filing?.paidOn ? <span className="text-emerald-700">✓ {czDate(filing.paidOn)}</span> : <span className="text-gray-300">—</span>}
                      </td>
                      <td className={`${td} text-xs whitespace-nowrap ${state.state === 'overdue' ? 'text-red-600 font-semibold' : 'text-gray-500'}`}>
                        {state.state === 'none' ? '' : czDate(state.deadline)}
                      </td>
                      <td />
                      <td className={`${tdNum} ${muted ? 'text-gray-400' : ''}`}>{calc ? formatHal(calc.grossRevenueHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} ${whatIf ? 'text-gray-400' : 'text-rose-700'}`}>{calc ? formatHal(calc.outputVatHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} ${whatIf ? 'text-gray-400' : 'text-emerald-700'}`}>{calc ? formatHal(calc.deductionHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} ${whatIf ? 'text-gray-400 italic' : calc && calc.payableHal < 0 ? 'text-emerald-700 font-medium' : 'text-rose-700 font-medium'}`}>
                        {calc ? formatHal(calc.payableHal, { decimals: 0 }) : ''}
                      </td>
                      <td className={`${td} text-xs whitespace-nowrap`}>
                        {calc && calc.errors > 0 && <span className="text-red-600 mr-2">{calc.errors} err</span>}
                        {calc && calc.warnings > 0 && <span className="text-amber-700">{calc.warnings} warn</span>}
                      </td>
                      <td className={td}>
                        {canEdit && regime.regime !== 'none' && (
                          <button onClick={(e) => { e.stopPropagation(); onEditFiling(month); }}
                            className="text-[11px] text-indigo-600 hover:text-indigo-800 underline whitespace-nowrap">
                            {filing ? 'edit' : 'record'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {taxFiled !== 0 && (
                <tfoot>
                  <tr className="border-t-2 border-gray-200">
                    <td className={`${td} font-semibold text-gray-900`} colSpan={3}>Total filed {year}</td>
                    <td className={`${tdNum} font-semibold text-rose-700`}>{kcWhole(taxFiled)}</td>
                    <td colSpan={9} />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {!overview && <p className="text-xs text-gray-400">Loading the computed figures…</p>}
          <p className="text-[11px] text-gray-400">Click a month to open it. Tax filed and paid come from the filing register (admin: edit / record).</p>
        </div>
      )}
    </SectionCard>
  );
}

function Legend({ badge, icon, label }: { badge: string; icon: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`w-3.5 h-3.5 rounded-full flex items-center justify-center text-[8px] font-bold ${badge}`}>{icon}</span>{label}
    </span>
  );
}

function ThresholdBar({ overview }: { overview: VatOverview }) {
  const t = overview.threshold;
  const last = [...t.points].reverse().find((p) => p.grossHal !== 0) ?? t.points[0];
  const pct = Math.min(100, (last.cumulativeHal / t.immediateLimitHal) * 100);
  return (
    <div>
      <div className="flex flex-wrap justify-between gap-2 text-xs text-gray-600 mb-1">
        <span>Turnover {overview.year}: <b>{kc(last.cumulativeHal)}</b></span>
        <span>
          2 000 000 Kč {t.crossedStandard ? `passed in ${monthLabel(t.crossedStandard)}` : 'not reached'} · 2 536 500 Kč {t.crossedImmediate ? `passed in ${monthLabel(t.crossedImmediate)}` : 'not reached'}
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-gray-100 overflow-hidden">
        <div className={`h-2 ${t.crossedImmediate ? 'bg-rose-400' : t.crossedStandard ? 'bg-amber-400' : 'bg-indigo-400'}`} style={{ width: `${pct}%` }} />
        <div className="absolute top-0 h-2 w-px bg-gray-500" style={{ left: `${(t.standardLimitHal / t.immediateLimitHal) * 100}%` }} />
      </div>
    </div>
  );
}
