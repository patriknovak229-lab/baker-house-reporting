'use client';
import { useState } from 'react';
import type { VatConfig, VatFigures, VatFiling, VatOverview } from '@/types/vat';
import { formatHal } from '@/utils/vat/money';
import { addDays, monthEnd } from '@/utils/vat/czechCalendar';
import { filingState, monthRegime, type FilingState } from '@/utils/vat/regime';
import {
  REGIME_META, STATE_META, SectionCard, czDate, kcWhole, monthLabel, monthShort, tbl, td, tdNum, th,
} from './vatUi';

interface Props {
  id: string;
  step: number;
  year: number;
  /** Years the switcher can reach (first year with data … current year). */
  years: number[];
  overview: VatOverview | null;
  config: VatConfig;
  filings: Record<string, VatFiling>;
  today: string;
  selectedMonth: string;
  canEdit: boolean;
  onSelect: (month: string) => void;
  onYear: (year: number) => void;
  onEditFiling: (month: string) => void;
}

const months = (year: number) => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
const isDone = (s: FilingState) => s === 'closed';
const isOpenWork = (s: FilingState) => s === 'open' || s === 'overdue' || s === 'unpaid' || s === 'kh_missing';

const wholeKc = (h: number) => `${formatHal(h, { decimals: 0 })} Kč`;
const shortMonth = (m: string) => `${monthShort(m)} ${m.slice(0, 4)}`;

/**
 * One row per month: what was filed with the tax office (the filing register)
 * next to full VAT computed from the books (as a VAT payer — a what-if before
 * the registration date). Collapsed it is a strip of month chips — ✓ closed,
 * grey open — plus the year's and the whole history's totals.
 */
export default function VatYearOverview({ id, step, year, years, overview, config, filings, today, selectedMonth, canEdit, onSelect, onYear, onEditFiling }: Props) {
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

  const minYear = Math.min(...years, year);
  const maxYear = Math.max(...years, year);
  const payerFrom = config.payerFrom;
  const whatIfUntil = payerFrom ? czDate(addDays(payerFrom, -1)) : null;
  const partial = rows.find((x) => x.calc?.partialFrom);
  const yearHasReal = !!payerFrom && payerFrom.slice(0, 4) === String(year);
  const historyHasReal = !!payerFrom && !!overview?.history && payerFrom.slice(0, 7) >= overview.history.from && payerFrom.slice(0, 7) <= overview.history.to;
  const sameSpan = !!overview?.history && overview.history.from.slice(0, 4) === String(year) && overview.history.to.slice(0, 4) === String(year);

  const summary = due.length === 0
    ? 'No VAT filings due this year'
    : `${closed} of ${due.length} month${due.length === 1 ? '' : 's'} closed${taxFiled ? ` · ${kcWhole(taxFiled)} Kč filed` : ''}${openRows.length ? ` · ${openRows.length} open` : ''}`;

  return (
    <SectionCard id={id} step={step} title="Year overview"
      subtitle={summary}
      right={(
        <>
          <div className="flex items-center rounded-lg border border-gray-200">
            <button onClick={() => onYear(year - 1)} disabled={year <= minYear} aria-label="Previous year"
              className="px-2 py-0.5 text-gray-500 hover:text-gray-800 disabled:text-gray-200 disabled:cursor-default">‹</button>
            <span className="px-1.5 text-sm font-semibold text-gray-800 tabular-nums">{year}</span>
            <button onClick={() => onYear(year + 1)} disabled={year >= maxYear} aria-label="Next year"
              className="px-2 py-0.5 text-gray-500 hover:text-gray-800 disabled:text-gray-200 disabled:cursor-default">›</button>
          </div>
          <button onClick={() => setExpanded((v) => !v)} className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
            {expanded ? 'Hide table ▴' : 'Show table ▾'}
          </button>
        </>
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

      {/* Full-VAT totals: the year, then the whole history */}
      <div className="mt-4 space-y-2">
        <FiguresBar label={sameSpan ? `${year} · all history` : String(year)}
          sub={sameSpan && overview?.history ? `${shortMonth(overview.history.from)} – ${shortMonth(overview.history.to)}` : `Jan – Dec ${year}`}
          figures={overview?.yearTotals ?? null}
          real={yearHasReal && overview ? overview.yearReal : null} realFrom={payerFrom} />
        {!sameSpan && (
          <FiguresBar tone="history" label="All history"
            sub={overview?.history ? `${shortMonth(overview.history.from)} – ${shortMonth(overview.history.to)} (to date)` : '…'}
            figures={overview?.history?.totals ?? null}
            real={historyHasReal ? overview!.history!.real : null} realFrom={payerFrom} />
        )}
        <p className="text-[11px] text-gray-400">
          Full VAT as a VAT payer{whatIfUntil ? ` — a what-if until ${whatIfUntil}, real from ${czDate(payerFrom!)}` : ' — a what-if until the registration date is set'}.
        </p>
      </div>

      {expanded && (
        <div className="mt-5 space-y-4">
          <div className="overflow-x-auto">
            <table className={tbl}>
              <thead>
                <tr>
                  <th colSpan={2} />
                  <th colSpan={4} className="px-2 pb-1 text-left text-[10px] font-semibold uppercase tracking-wide text-indigo-700 border-b-2 border-indigo-200">Filed with the tax office</th>
                  <th className="w-3" />
                  <th colSpan={4} className="px-2 pb-1 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 border-b-2 border-gray-200">Full VAT from the books{whatIfUntil && <span className="font-normal normal-case"> (what-if until {whatIfUntil})</span>}</th>
                  <th colSpan={2} />
                </tr>
                <tr>
                  <th className={th}>Month</th><th className={th}>Regime</th>
                  <th className={th}>Return · podací č.</th><th className={`${th} text-right`}>Tax filed</th><th className={th}>Paid</th><th className={th}>Due</th>
                  <th />
                  <th className={`${th} text-right`}>Turnover</th><th className={`${th} text-right`}>Output VAT</th>
                  <th className={`${th} text-right`}>Deductible</th><th className={`${th} text-right`} title="Output − deductible; negative = excess deduction (refund)">Difference</th>
                  <th className={th}>Checks</th><th />
                </tr>
              </thead>
              <tbody>
                {rows.map(({ month, regime, filing, state, calc }) => {
                  const s = STATE_META[state.state];
                  const muted = !isDone(state.state);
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
                      <td className={`${tdNum} text-gray-900`}>{calc ? formatHal(calc.grossRevenueHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} text-rose-700`}>{calc ? formatHal(calc.outputVatHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} text-emerald-700`}>{calc ? formatHal(calc.deductionHal, { decimals: 0 }) : ''}</td>
                      <td className={`${tdNum} font-medium ${calc && calc.payableHal < 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                        {calc ? formatHal(calc.payableHal, { decimals: 0 }) : ''}
                        {calc?.partialFrom && <sup className="ml-0.5 text-violet-600" title="Whole month — the VAT return covers only the VAT-payer days">*</sup>}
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
              {overview && (
                <tfoot>
                  <tr className="border-t-2 border-gray-200 font-semibold">
                    <td className={`${td} text-gray-900`} colSpan={3}>Total {year}</td>
                    <td className={`${tdNum} text-rose-700`}>{taxFiled ? kcWhole(taxFiled) : ''}</td>
                    <td colSpan={3} />
                    <td className={`${tdNum} text-gray-900`}>{formatHal(overview.yearTotals.grossRevenueHal, { decimals: 0 })}</td>
                    <td className={`${tdNum} text-rose-700`}>{formatHal(overview.yearTotals.outputVatHal, { decimals: 0 })}</td>
                    <td className={`${tdNum} text-emerald-700`}>{formatHal(overview.yearTotals.deductionHal, { decimals: 0 })}</td>
                    <td className={`${tdNum} ${overview.yearTotals.payableHal < 0 ? 'text-emerald-700' : 'text-rose-700'}`}>{formatHal(overview.yearTotals.payableHal, { decimals: 0 })}</td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
          {!overview && <p className="text-xs text-gray-400">Loading the computed figures…</p>}
          {partial?.calc?.partialFrom && (
            <p className="text-[11px] text-violet-700">
              * {monthLabel(partial.month)}: the whole month. The VAT return covers {czDate(partial.calc.partialFrom)} – {czDate(monthEnd(partial.month))} only — difference {wholeKc(partial.calc.real.payableHal)} (section 5).
            </p>
          )}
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

/** Turnover · output VAT · deductible VAT · difference for a span of months. */
function FiguresBar({ label, sub, figures, real, realFrom, tone = 'year' }: {
  label: string; sub: string; figures: VatFigures | null; real: VatFigures | null; realFrom: string | null; tone?: 'year' | 'history';
}) {
  const refund = !!figures && figures.payableHal < 0;
  const cells: Array<{ key: keyof VatFigures; title: string; tag?: string; tone: string }> = [
    { key: 'grossRevenueHal', title: 'Turnover', tone: 'text-gray-900' },
    { key: 'outputVatHal', title: 'Output VAT', tag: '+ owed', tone: 'text-rose-700' },
    { key: 'deductionHal', title: 'Deductible VAT', tag: '− claim', tone: 'text-emerald-700' },
    { key: 'payableHal', title: 'Difference', tag: refund ? 'refund' : 'to pay', tone: refund ? 'text-emerald-700' : 'text-rose-700' },
  ];
  return (
    <div className={`grid grid-cols-2 md:grid-cols-[11rem_repeat(4,minmax(0,1fr))] rounded-xl border ${tone === 'history' ? 'border-indigo-100 bg-indigo-50/40' : 'border-gray-200 bg-white'}`}>
      <div className="col-span-2 md:col-span-1 px-3.5 py-2.5 border-b md:border-b-0 md:border-r border-inherit">
        <p className="text-sm font-semibold text-gray-900">{label}</p>
        <p className="text-[11px] text-gray-500">{sub}</p>
      </div>
      {cells.map((c, i) => (
        <div key={c.key} className={`px-3.5 py-2.5 ${i > 0 ? 'md:border-l border-inherit' : ''}`}>
          <p className="flex items-center justify-between gap-1 text-[10px] font-semibold uppercase tracking-wide text-gray-400">
            {c.title}
            {c.tag && <span className={`normal-case tracking-normal font-medium ${c.tone}`}>{c.tag}</span>}
          </p>
          <p className={`text-base font-semibold tabular-nums ${figures ? c.tone : 'text-gray-300'}`}>
            {figures ? wholeKc(c.key === 'payableHal' ? Math.abs(figures.payableHal) : figures[c.key]) : '…'}
          </p>
          {real && realFrom && (
            <p className="text-[11px] text-gray-500 tabular-nums" title={`Taxed for real as a VAT payer from ${czDate(realFrom)}`}>
              of which real: {wholeKc(c.key === 'payableHal' ? real.payableHal : real[c.key])}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
