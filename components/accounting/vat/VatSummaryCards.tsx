'use client';
import type { VatMonthResult } from '@/types/vat';
import { kc, kcWhole } from './vatUi';

type Tone = 'payable' | 'refund' | 'owed' | 'claim' | 'lost' | 'muted';

const TONES: Record<Tone, { box: string; stripe: string; title: string; value: string }> = {
  payable: { box: 'bg-rose-50 border-rose-200', stripe: 'bg-rose-500', title: 'text-rose-800', value: 'text-rose-700 text-2xl' },
  refund: { box: 'bg-emerald-50 border-emerald-200', stripe: 'bg-emerald-500', title: 'text-emerald-800', value: 'text-emerald-700 text-2xl' },
  owed: { box: 'bg-white border-rose-100', stripe: 'bg-rose-300', title: 'text-gray-600', value: 'text-rose-700 text-xl' },
  claim: { box: 'bg-emerald-50/60 border-emerald-200', stripe: 'bg-emerald-400', title: 'text-emerald-800', value: 'text-emerald-700 text-xl' },
  lost: { box: 'bg-amber-50/60 border-amber-200', stripe: 'bg-amber-400', title: 'text-amber-800', value: 'text-amber-700 text-xl' },
  muted: { box: 'bg-white border-gray-200', stripe: 'bg-gray-200', title: 'text-gray-500', value: 'text-gray-400 text-xl' },
};

function MoneyCard({ tone, title, value, note, tag }: { tone: Tone; title: string; value: string; note?: string; tag?: string }) {
  const t = TONES[tone];
  return (
    <div className={`relative overflow-hidden rounded-xl border pl-5 pr-4 py-4 ${t.box}`}>
      <span className={`absolute inset-y-0 left-0 w-1.5 ${t.stripe}`} />
      <div className="flex items-center justify-between gap-2">
        <p className={`text-xs font-medium ${t.title}`}>{title}</p>
        {tag && <span className={`text-[10px] font-semibold uppercase tracking-wide ${t.title} opacity-70`}>{tag}</span>}
      </div>
      <p className={`mt-1 font-semibold tabular-nums ${t.value}`}>{value}</p>
      {note && <p className="mt-1 text-[11px] text-gray-500">{note}</p>}
    </div>
  );
}

/** The month at a glance: payable (rose) = output VAT (rose) − deductible VAT (emerald). */
export default function VatSummaryCards({ r }: { r: VatMonthResult }) {
  const live = r.mode === 'live';
  const refund = r.dap.refundCzk > 0;
  const share = r.totals.grossRevenueHal ? (r.totals.payableHal / r.totals.grossRevenueHal) * 100 : 0;
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <MoneyCard
        tone={refund ? 'refund' : 'payable'}
        title={refund ? 'Excess deduction (refund)' : live ? 'VAT payable' : 'VAT payable (if registered)'}
        tag={refund ? 'claim' : 'to pay'}
        value={`${kcWhole(refund ? r.dap.refundCzk : r.dap.payableCzk)} Kč`}
        note={`${share.toFixed(1)} % of gross revenue ${kc(r.totals.grossRevenueHal)}`}
      />
      <MoneyCard tone="owed" title="Output VAT" tag="+ owed" value={kc(r.totals.outputVatHal)}
        note={`Sales ${kc(r.totals.revenueVatHal)} + reverse charge ${kc(r.totals.reverseChargeVatHal)}`} />
      <MoneyCard tone="claim" title="Deductible VAT" tag="− claim" value={kc(r.totals.deductionHal)}
        note={`Czech invoices ${kc(r.totals.domesticDeductionHal)} + reverse charge ${kc(r.totals.reverseChargeDeductionHal)}`} />
      <MoneyCard tone={r.totals.foreignVatChargedHal ? 'lost' : 'muted'} title="VAT charged by foreign suppliers (lost)"
        value={kc(r.totals.foreignVatChargedHal)} note="Disappears once they have our VAT number" />
    </div>
  );
}
