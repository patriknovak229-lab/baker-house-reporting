'use client';
import { useState } from 'react';
import type { VatFiling, VatFilingStatus } from '@/types/vat';
import type { MonthRegime } from '@/utils/vat/regime';
import { REGIME_META, monthLabel } from './vatUi';

interface Props {
  month: string;
  regime: MonthRegime;
  filing: VatFiling | undefined;
  onClose: () => void;
  onSave: (filing: VatFiling | null) => Promise<void>;
}

const STATUSES: Array<{ value: VatFilingStatus; label: string; hint: string }> = [
  { value: 'filed', label: 'Filed', hint: 'Submitted to the tax office' },
  { value: 'open', label: 'Open', hint: 'Not filed yet — note what it waits for' },
  { value: 'not_required', label: 'Nothing to file', hint: 'No VAT obligation this month' },
];

const input = 'mt-1 w-full rounded-lg border border-gray-200 px-3 py-1.5 text-sm focus:border-indigo-400 focus:outline-none';

/** Record what was actually filed for a month: submission numbers, tax, dates. Admin only. */
export default function VatFilingModal({ month, regime, filing, onClose, onSave }: Props) {
  const [draft, setDraft] = useState({
    status: filing?.status ?? 'filed' as VatFilingStatus,
    payerType: filing?.payerType ?? regime.payerType ?? 'P',
    dpSubmission: filing?.dpSubmission ?? '',
    khSubmission: filing?.khSubmission ?? '',
    taxCzk: filing?.taxCzk === undefined ? '' : String(filing.taxCzk),
    filedOn: filing?.filedOn ?? '',
    paidOn: filing?.paidOn ?? '',
    note: filing?.note ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof draft>(k: K, v: (typeof draft)[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const filed = draft.status === 'filed';
  const showKh = regime.khRequired || !!draft.khSubmission;

  async function save(remove = false) {
    setSaving(true);
    setError(null);
    try {
      if (remove) {
        await onSave(null);
      } else {
        const tax = draft.taxCzk.replace(/\s/g, '');
        if (tax && !/^-?\d+$/.test(tax)) throw new Error('Tax must be whole crowns');
        await onSave({
          status: draft.status,
          payerType: draft.payerType as 'I' | 'P',
          dpSubmission: filed ? draft.dpSubmission : undefined,
          khSubmission: filed ? draft.khSubmission : undefined,
          taxCzk: filed && tax ? Number(tax) : undefined,
          filedOn: filed ? draft.filedOn || undefined : undefined,
          paidOn: filed ? draft.paidOn || undefined : undefined,
          note: draft.note,
        });
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Filing · {monthLabel(month)}</h3>
            <p className="text-xs text-gray-500">{REGIME_META[regime.regime].label} · what was actually submitted and paid</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div className="grid grid-cols-3 gap-2">
            {STATUSES.map((s) => (
              <button key={s.value} onClick={() => set('status', s.value)} title={s.hint}
                className={`rounded-lg border px-2 py-2 text-xs font-medium ${draft.status === s.value ? 'border-indigo-500 bg-indigo-50 text-indigo-800 ring-1 ring-indigo-500' : 'border-gray-200 text-gray-600 hover:border-indigo-300'}`}>
                {s.label}
              </button>
            ))}
          </div>

          {filed && (
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-gray-600">Return type (typ_platce)</span>
                <select value={draft.payerType} onChange={(e) => set('payerType', e.target.value as 'I' | 'P')} className={input}>
                  <option value="I">I — identified person</option>
                  <option value="P">P — VAT payer</option>
                </select>
              </label>
              <label className="block">
                <span className="text-xs font-medium text-gray-600">Tax declared (Kč)</span>
                <input inputMode="numeric" value={draft.taxCzk} onChange={(e) => set('taxCzk', e.target.value)} className={input} placeholder="whole crowns" />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-gray-600">VAT return · podací číslo</span>
                <input value={draft.dpSubmission} onChange={(e) => set('dpSubmission', e.target.value)} className={`${input} font-mono`} />
              </label>
              {showKh ? (
                <label className="block">
                  <span className="text-xs font-medium text-gray-600">Control statement · podací číslo</span>
                  <input value={draft.khSubmission} onChange={(e) => set('khSubmission', e.target.value)} className={`${input} font-mono`} />
                </label>
              ) : <div className="text-[11px] text-gray-400 self-end pb-2">No control statement for an identified person.</div>}
              <label className="block">
                <span className="text-xs font-medium text-gray-600">Filed on</span>
                <input type="date" value={draft.filedOn} onChange={(e) => set('filedOn', e.target.value)} className={input} />
              </label>
              <label className="block">
                <span className="text-xs font-medium text-gray-600">Paid on</span>
                <input type="date" value={draft.paidOn} onChange={(e) => set('paidOn', e.target.value)} className={input} />
              </label>
            </div>
          )}

          <label className="block">
            <span className="text-xs font-medium text-gray-600">Note</span>
            <textarea value={draft.note} onChange={(e) => set('note', e.target.value)} rows={2} className={input}
              placeholder={filed ? 'e.g. paid together with other months' : 'e.g. waiting for the corrected Booking.com invoice'} />
          </label>
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>

        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-gray-100">
          {filing
            ? <button onClick={() => save(true)} disabled={saving} className="text-xs text-red-600 hover:text-red-800 underline disabled:opacity-50">Remove record</button>
            : <span />}
          <div className="flex gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-600 hover:text-gray-800">Cancel</button>
            <button onClick={() => save()} disabled={saving} className="px-4 py-1.5 text-sm font-medium rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
