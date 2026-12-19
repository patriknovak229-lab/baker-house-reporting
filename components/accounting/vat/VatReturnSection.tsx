'use client';
import { QRCodeSVG } from 'qrcode.react';
import type { VatFiling, VatMonthResult, VatSettings } from '@/types/vat';
import { TAX_OFFICE } from '@/utils/vat/config';
import type { MonthFilingState, MonthRegime } from '@/utils/vat/regime';
import { DueText, Pill, STATE_META, SectionCard, btnGhost, btnPrimary, czDate, kcWhole, tbl, td, tdNum, th } from './vatUi';

interface Props {
  id: string;
  step: number;
  r: VatMonthResult;
  settings: VatSettings;
  regime: MonthRegime;
  filing: VatFiling | undefined;
  state: MonthFilingState;
  canEdit: boolean;
  xmlHref: string;
  onEditFiling: () => void;
}

const OUTPUT_ROWS = new Set(['1', '2', '3', '5', '12', '62']);
const DEDUCTION_ROWS = new Set(['40', '41', '43', '46', '63']);

/** Přiznání k DPH (DPHDP3): the filing record, the return's rows and how to pay. */
export default function VatReturnSection({ id, step, r, settings, regime, filing, state, canEdit, xmlHref, onEditFiling }: Props) {
  const live = r.mode === 'live';
  const payable = r.dap.payableCzk;
  const spayd = live && payable > 0
    ? `SPD*1.0*ACC:${TAX_OFFICE.vatIban}*AM:${payable}.00*CC:CZK*X-VS:${settings.config.dic}*MSG:DPH ${r.month.slice(5)}/${r.month.slice(0, 4)}`
    : null;

  const badge = regime.regime === 'payer'
    ? <Pill className="bg-indigo-100 text-indigo-800">VAT payer · typ P</Pill>
    : regime.regime === 'identified'
      ? <Pill className="bg-sky-100 text-sky-800">Identified person · typ I</Pill>
      : regime.regime === 'transition'
        ? <Pill className="bg-violet-100 text-violet-800">Transition · IO → payer {regime.payerFromInMonth ? czDate(regime.payerFromInMonth) : ''}</Pill>
        : <Pill className="bg-amber-100 text-amber-800">Simulation</Pill>;

  return (
    <SectionCard id={id} step={step} title="Přiznání k DPH" badge={badge}
      subtitle="VAT return · DPHDP3 · whole crowns, as filed"
      right={(
        <>
          {regime.dpExpected && <DueText deadline={state.deadline} daysLeft={state.daysLeft} closed={filing?.status === 'filed' || filing?.status === 'not_required'} />}
          <a href={xmlHref} className={live ? btnPrimary : btnGhost} title="Přiznání k DPH — EPO XML">⬇ DPH XML{live ? '' : ' (what-if)'}</a>
          {canEdit && regime.regime !== 'none' && (
            <button onClick={onEditFiling} className={btnGhost}>{filing ? 'Edit filing' : 'Record filing'}</button>
          )}
        </>
      )}>

      <FilingRecord regime={regime} filing={filing} state={state} />

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_20rem] gap-5 mt-4">
        <div>
          {!live && (
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mb-2">
              {regime.regime === 'identified'
                ? 'What-if as a VAT payer. The identified-person return carries only the reverse-charge rows (3, 5, 12) and no deductions; what was filed is shown above.'
                : 'What-if: the company is not a VAT payer in this month.'}
            </p>
          )}
          <table className={tbl}>
            <thead><tr><th className={th}>Row</th><th className={th}>Meaning</th><th className={`${th} text-right`}>Base</th><th className={`${th} text-right`}>Tax</th></tr></thead>
            <tbody>
              {r.dap.rows.map((row) => {
                const result = row.row === '64' || row.row === '65';
                const tone = row.row === '64' ? 'text-rose-700' : row.row === '65' ? 'text-emerald-700'
                  : OUTPUT_ROWS.has(row.row) ? 'text-rose-700' : DEDUCTION_ROWS.has(row.row) ? 'text-emerald-700' : 'text-gray-900';
                const bg = row.row === '64' ? 'bg-rose-50' : row.row === '65' ? 'bg-emerald-50' : '';
                const divider = ['40', '62'].includes(row.row) || result ? 'border-t border-gray-200' : 'border-t border-gray-50';
                return (
                  <tr key={row.row} className={`${divider} ${bg} ${['46', '62', '63'].includes(row.row) || result ? 'font-semibold' : ''}`}>
                    <td className={`${td} text-gray-500 w-12`}>{row.row}</td>
                    <td className={td}>{row.label}</td>
                    <td className={tdNum}>{kcWhole(row.baseCzk)}</td>
                    <td className={`${tdNum} ${tone}`}>{kcWhole(row.taxCzk)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Payment */}
        {spayd ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 self-start">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-rose-800/70">Payment</p>
            <p className="text-lg font-semibold text-rose-800 mt-0.5">{kcWhole(payable)} Kč</p>
            <p className="text-xs text-rose-900">by {czDate(r.deadline)}</p>
            <div className="mt-3 flex items-start gap-3">
              <div className="bg-white p-1.5 rounded-lg"><QRCodeSVG value={spayd} size={96} /></div>
              <div className="text-xs text-rose-900 space-y-0.5">
                <p>Account {TAX_OFFICE.vatAccount}</p>
                <p>VS {settings.config.dic}</p>
                <p className="text-rose-700/80 pt-1">Counts when credited to the tax office — send ~2 working days early.</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-xs text-gray-600 self-start space-y-1.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">Payment</p>
            {filing?.paidOn
              ? <p className="text-emerald-700 font-medium">✓ Paid {czDate(filing.paidOn)}{filing.taxCzk !== undefined ? ` · ${kcWhole(filing.taxCzk)} Kč` : ''}</p>
              : <p>{live ? 'Nothing to pay this month.' : 'Nothing is paid from the what-if figures.'}</p>}
            <p>Filings go to the data box of {TAX_OFFICE.name} ({TAX_OFFICE.dataBoxId}). VAT is paid to {TAX_OFFICE.vatAccount}, VS = DIČ.</p>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function FilingRecord({ regime, filing, state }: { regime: MonthRegime; filing: VatFiling | undefined; state: MonthFilingState }) {
  if (regime.regime === 'none' && !filing) return null;
  const s = STATE_META[state.state];
  if (filing?.status === 'filed') {
    return (
      <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-emerald-900">
          <span className="flex items-center gap-2 font-medium">
            <span className="w-5 h-5 rounded-full bg-emerald-500 text-white flex items-center justify-center text-[11px] font-bold">✓</span>
            Filed{filing.filedOn ? ` ${czDate(filing.filedOn)}` : ''}{filing.payerType ? ` · typ ${filing.payerType}` : ''}
          </span>
          {filing.dpSubmission && <span>podací č. <span className="font-mono">{filing.dpSubmission}</span></span>}
          {filing.taxCzk !== undefined && <span>tax <b className="text-rose-700">{kcWhole(filing.taxCzk)} Kč</b></span>}
          <span className={filing.paidOn ? 'text-emerald-800' : 'text-amber-700 font-medium'}>
            {filing.paidOn ? `paid ${czDate(filing.paidOn)}` : (filing.taxCzk ?? 0) > 0 ? 'not paid yet' : ''}
          </span>
        </div>
        {filing.note && <p className="text-xs text-emerald-900/70 mt-1 ml-7">{filing.note}</p>}
      </div>
    );
  }
  if (filing?.status === 'not_required') {
    return (
      <div className="rounded-lg border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-sm text-gray-600">
        ✓ Nothing to file for this month{filing.note ? ` · ${filing.note}` : ''}
      </div>
    );
  }
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3.5 py-2.5 text-sm ${state.state === 'overdue' ? 'border-red-200 bg-red-50' : 'border-gray-200 bg-white'}`}>
      <span className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold ${s.badge}`}>{s.icon}</span>
      <span className={`font-medium ${s.text}`}>{state.state === 'in_progress' ? 'Month still running' : state.state === 'upcoming' ? 'Month not started' : 'Not filed yet'}</span>
      {filing?.note && <span className="text-xs text-gray-600">{filing.note}</span>}
    </div>
  );
}
