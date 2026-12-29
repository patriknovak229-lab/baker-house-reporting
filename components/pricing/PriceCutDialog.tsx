'use client';
/**
 * "Cut price" dialog — lower chosen nights through PriceLabs.
 *
 * Opens prefilled from wherever the operator spotted the problem (a search
 * position row, a booster row) and always shows a live PriceLabs preview per
 * night before anything is written: today's price, the new price, what Booking
 * would show, and what the night still earns after commission and cleaning.
 * Nights that are booked, or where the cut would sell below cost, are listed
 * but never written.
 *
 * After "Apply" it shows each listing's steps (override → reprice → Sync Now)
 * and checks Beds24 every 20 s for a few minutes until price1 matches.
 * Fires a `bh:price-adjusted` window event so the adjustments card reloads.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { czk } from '@/components/analytics/kit';
import { PARITY_UNITS } from '@/data/parityConfig';
import { PRICE_CUT } from '@/data/priceCutConfig';
import { PRICE_ADJUSTED_EVENT } from '@/components/pricing/priceCuts';
import type {
  AdjustmentLogRow,
  CutApplyResponse,
  CutMode,
  CutPreviewResponse,
  CutPreviewRow,
} from '@/utils/priceCut';

export { PRICE_ADJUSTED_EVENT };

export interface PriceCutPrefill {
  unitIds: string[];
  dates: string[];
  /** Shown in the header, e.g. "Booking.com search 12–14 Jan · 2 adults: 82 % cheaper". */
  context?: string;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  pending: { label: 'writing…', cls: 'text-gray-500' },
  saved: { label: 'saved in PriceLabs', cls: 'text-sky-700' },
  repriced: { label: 'repriced', cls: 'text-sky-700' },
  pushed: { label: 'sent to Beds24', cls: 'text-indigo-700' },
  verified: { label: 'live in Beds24 ✓', cls: 'text-emerald-700 font-semibold' },
  removed: { label: 'removed', cls: 'text-gray-600' },
  error: { label: 'failed', cls: 'text-red-700 font-semibold' },
};

export function statusLabel(row: AdjustmentLogRow): { label: string; cls: string } {
  return STATUS_META[row.status] ?? { label: row.status, cls: 'text-gray-600' };
}

export default function PriceCutDialog({
  prefill,
  onClose,
}: {
  prefill: PriceCutPrefill;
  onClose: () => void;
}) {
  const [unitIds, setUnitIds] = useState<string[]>(prefill.unitIds);
  const [start, setStart] = useState<string>(prefill.dates[0] ?? '');
  const [nights, setNights] = useState<number>(Math.max(1, prefill.dates.length));
  const [mode, setMode] = useState<CutMode>('percent');
  const [percent, setPercent] = useState<number>(10);
  const [fixed, setFixed] = useState<number>(0);
  const [applyNow, setApplyNow] = useState(true);
  const [note, setNote] = useState('');

  const [preview, setPreview] = useState<CutPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [result, setResult] = useState<CutApplyResponse | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const dates = useMemo(
    () => (start ? Array.from({ length: Math.min(PRICE_CUT.maxDates, Math.max(1, nights)) }, (_, i) => addDays(start, i)) : []),
    [start, nights],
  );
  const value = mode === 'percent' ? -Math.abs(Math.round(percent)) : Math.round(fixed);
  const body = useMemo(
    () => ({ unitIds, dates, mode, value, applyNow, note }),
    [unitIds, dates, mode, value, applyNow, note],
  );

  // Live preview, debounced — reads PriceLabs only.
  useEffect(() => {
    if (result) return;
    if (unitIds.length === 0 || dates.length === 0 || (mode === 'fixed' && fixed < 100) || (mode === 'percent' && !percent)) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      setLoading(true);
      setPreviewError(null);
      fetch('/api/pricing/adjustments/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
        .then(async (res) => {
          const json = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
          return json as CutPreviewResponse;
        })
        .then((p) => !cancelled && setPreview(p))
        .catch((err: unknown) => !cancelled && setPreviewError(err instanceof Error ? err.message : String(err)))
        .finally(() => !cancelled && setLoading(false));
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [body, result, unitIds.length, dates.length, mode, fixed, percent]);

  const writable = preview?.rows.filter((r) => r.blocked === null) ?? [];

  /** Switching to a fixed price starts 10 % under the cheapest sellable night's current price. */
  function chooseFixed() {
    setMode('fixed');
    if (fixed > 0) return;
    const prices = (preview?.rows ?? []).filter((r) => r.sellable && r.current !== null).map((r) => r.current!);
    if (prices.length > 0) setFixed(Math.round((Math.min(...prices) * 0.9) / 10) * 10);
  }

  const verify = useCallback(async (batchId: string): Promise<AdjustmentLogRow[] | null> => {
    const res = await fetch('/api/pricing/adjustments/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchId }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return null;
    return (json.rows ?? null) as AdjustmentLogRow[] | null;
  }, []);

  // After a push: re-check Beds24 every 20 s for up to 6 minutes.
  useEffect(() => {
    if (!result || !result.steps.some((s) => s.push === 'ok')) return;
    let tries = 0;
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      tries += 1;
      const rows = await verify(result.batchId).catch(() => null);
      if (stopped) return;
      if (rows) {
        setResult((prev) => (prev ? { ...prev, rows } : prev));
        if (rows.every((r) => r.status === 'verified' || r.status === 'error')) {
          window.dispatchEvent(new Event(PRICE_ADJUSTED_EVENT));
          return;
        }
      }
      if (tries < 18) timer = setTimeout(tick, 20_000);
    };
    let timer = setTimeout(tick, 15_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [result?.batchId, verify]); // eslint-disable-line react-hooks/exhaustive-deps

  async function apply() {
    setApplying(true);
    setApplyError(null);
    try {
      const res = await fetch('/api/pricing/adjustments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setResult(json as CutApplyResponse);
      window.dispatchEvent(new Event(PRICE_ADJUSTED_EVENT));
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
      setConfirming(false);
    }
  }

  const unitLabel = (id: string) => PARITY_UNITS.find((u) => u.id === id)?.label ?? id;
  const budgetLine = (preview?.budget ?? [])
    .map((b) => `${unitLabel(b.unitId)}: ${PRICE_CUT.pushPerDay - b.pushesToday} of ${PRICE_CUT.pushPerDay} syncs left today`)
    .join(' · ');

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 sm:p-6 overflow-y-auto text-left whitespace-normal"
      onClick={() => !applying && onClose()}
    >
      <div className="bg-white rounded-xl shadow-xl w-full max-w-4xl my-4" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-100 flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Lower the price in PriceLabs</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Writes a date override in PriceLabs (the only pricing engine) — Beds24 and Booking.com follow. Cuts only;
              never below the night&apos;s cleaning and laundry cost.
              {prefill.context ? <span className="block mt-1 text-gray-700">{prefill.context}</span> : null}
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={applying} className="text-gray-400 hover:text-gray-700 text-xl leading-none">
            ×
          </button>
        </div>

        {!result && (
          <div className="px-5 py-4 space-y-4 text-sm">
            <div className="flex flex-wrap gap-x-6 gap-y-3">
              <fieldset>
                <legend className="text-xs font-medium text-gray-500 uppercase mb-1">Apartments</legend>
                <div className="flex flex-wrap gap-2">
                  {PARITY_UNITS.map((u) => (
                    <label key={u.id} className="inline-flex items-center gap-1.5 text-gray-700">
                      <input
                        type="checkbox"
                        checked={unitIds.includes(u.id)}
                        onChange={(e) =>
                          setUnitIds((prev) => (e.target.checked ? [...prev, u.id] : prev.filter((x) => x !== u.id)))
                        }
                      />
                      {u.label}
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend className="text-xs font-medium text-gray-500 uppercase mb-1">Nights</legend>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                    className="rounded border border-gray-300 px-2 py-1"
                  />
                  <span className="text-gray-500">for</span>
                  <input
                    type="number"
                    min={1}
                    max={PRICE_CUT.maxDates}
                    value={nights}
                    onChange={(e) => setNights(Math.max(1, Math.min(PRICE_CUT.maxDates, Number(e.target.value) || 1)))}
                    className="w-16 rounded border border-gray-300 px-2 py-1 tabular-nums"
                  />
                  <span className="text-gray-500">night{nights === 1 ? '' : 's'}</span>
                </div>
              </fieldset>
              <fieldset>
                <legend className="text-xs font-medium text-gray-500 uppercase mb-1">Cut</legend>
                <div className="flex items-center gap-3">
                  <label className="inline-flex items-center gap-1.5">
                    <input type="radio" checked={mode === 'percent'} onChange={() => setMode('percent')} />
                    <input
                      type="number"
                      min={-PRICE_CUT.maxPercent}
                      max={-PRICE_CUT.minPercent}
                      value={percent}
                      onFocus={() => setMode('percent')}
                      onChange={(e) => setPercent(Math.abs(Number(e.target.value) || 0))}
                      className="w-16 rounded border border-gray-300 px-2 py-1 tabular-nums"
                    />
                    % off today&apos;s price
                  </label>
                  <label className="inline-flex items-center gap-1.5">
                    <input type="radio" checked={mode === 'fixed'} onChange={chooseFixed} />
                    fixed
                    <input
                      type="number"
                      min={100}
                      step={10}
                      value={fixed || ''}
                      placeholder="Kč"
                      onFocus={chooseFixed}
                      onChange={(e) => setFixed(Number(e.target.value) || 0)}
                      className="w-24 rounded border border-gray-300 px-2 py-1 tabular-nums"
                    />
                    Kč / night
                  </label>
                </div>
              </fieldset>
            </div>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <label className="inline-flex items-center gap-1.5 text-gray-700">
                <input type="checkbox" checked={applyNow} onChange={(e) => setApplyNow(e.target.checked)} />
                Apply now (reprice + Sync Now to Beds24, ~15 min to Booking.com)
              </label>
              <input
                type="text"
                value={note}
                maxLength={120}
                placeholder="Note (optional) — e.g. search #48, 82 % cheaper"
                onChange={(e) => setNote(e.target.value)}
                className="flex-1 min-w-[16rem] rounded border border-gray-300 px-2 py-1"
              />
            </div>
            {!applyNow && (
              <p className="text-xs text-gray-500">
                Saved only: PriceLabs applies it at its nightly refresh and sync — costs no Sync Now allowance.
              </p>
            )}
            {applyNow && budgetLine && <p className="text-xs text-gray-500">{budgetLine} (this app&apos;s calls).</p>}

            {previewError && <p className="text-sm text-red-700">{previewError}</p>}
            {preview?.errors.map((e) => (
              <p key={e} className="text-sm text-red-700">
                {e}
              </p>
            ))}

            <div className="overflow-x-auto rounded-lg border border-gray-200">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase">
                  <tr>
                    <th className="px-2 py-2 text-left font-medium">Night</th>
                    <th className="px-2 py-2 text-left font-medium">Apartment</th>
                    <th className="px-2 py-2 text-right font-medium" title="PriceLabs' price now = Beds24 price1 after the last push">Now</th>
                    <th className="px-2 py-2 text-right font-medium">New</th>
                    <th className="px-2 py-2 text-right font-medium" title="Booking.com non-refundable guest price per night, 2+ night stays (price1 × 1.3 × 0.8 × 0.93)">Booking NR / night</th>
                    <th className="px-2 py-2 text-right font-medium" title="Booking.com net after 19.3 % commission, minus cleaning/laundry/consumables per night">Earns / night</th>
                    <th className="px-2 py-2 text-left font-medium">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {loading && !preview && (
                    <tr>
                      <td colSpan={7} className="px-2 py-4 text-center text-gray-400">
                        Reading PriceLabs…
                      </td>
                    </tr>
                  )}
                  {preview?.rows.map((r: CutPreviewRow) => (
                    <tr key={`${r.unitId}|${r.date}`} className={r.blocked ? 'bg-gray-50 text-gray-400' : ''}>
                      <td className="px-2 py-1.5 whitespace-nowrap">{fmtDate(r.date)}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">{r.unitLabel}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">
                        {r.current === null ? '—' : czk(r.current)}
                        {r.atFloor && <span className="ml-1 text-[10px] text-amber-700" title={`At the min price (${r.minPrice})`}>min</span>}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums font-semibold">
                        {r.blocked || r.target === null ? '—' : czk(r.target)}
                        {!r.blocked && r.lowersFloor && (
                          <span
                            className="ml-1 text-[10px] font-normal text-rose-700"
                            title={`Below the min price (${r.minPrice}) — this night's floor is lowered to ${r.target}`}
                          >
                            floor ↓
                          </span>
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">
                        {r.before ? czk(r.before.bookingNightly) : '—'}
                        {!r.blocked && r.after ? <span className="text-gray-900"> → {czk(r.after.bookingNightly)}</span> : null}
                      </td>
                      <td className={`px-2 py-1.5 text-right tabular-nums ${r.after && r.after.contribution <= 0 ? 'text-red-700' : ''}`}>
                        {r.after ? czk(r.after.contribution) : '—'}
                      </td>
                      <td className="px-2 py-1.5">
                        {r.blocked ? (
                          <span className="text-gray-500">{r.blocked}</span>
                        ) : (
                          r.warnings.map((w) => (
                            <span key={w} className="block text-amber-800">
                              {w}
                            </span>
                          ))
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {preview && preview.rows.length > 0 && (
              <p className="text-xs text-gray-500">
                {mode === 'percent'
                  ? 'The min price stays as it is, so PriceLabs keeps moving these nights with demand. Only a night cut below its min gets its own lower floor (marked floor ↓).'
                  : 'A fixed price holds whatever PriceLabs recommends, until you remove it.'}
              </p>
            )}

            {applyError && <p className="text-sm text-red-700">Not applied: {applyError}</p>}

            <div className="flex items-center justify-end gap-3 pt-1">
              <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md text-gray-600 hover:bg-gray-100">
                Cancel
              </button>
              {!confirming ? (
                <button
                  type="button"
                  disabled={writable.length === 0 || loading || applying}
                  onClick={() => setConfirming(true)}
                  className="px-3 py-1.5 rounded-md bg-rose-600 text-white font-medium disabled:opacity-40"
                >
                  Lower {writable.length} night{writable.length === 1 ? '' : 's'}…
                </button>
              ) : (
                <button
                  type="button"
                  disabled={applying}
                  onClick={apply}
                  className="px-3 py-1.5 rounded-md bg-rose-700 text-white font-semibold disabled:opacity-50"
                >
                  {applying ? 'Writing to PriceLabs…' : `Confirm: change ${writable.length} live price${writable.length === 1 ? '' : 's'}`}
                </button>
              )}
            </div>
          </div>
        )}

        {result && (
          <div className="px-5 py-4 space-y-3 text-sm">
            <ul className="space-y-1">
              {result.steps.map((s) => (
                <li key={s.unitId}>
                  <strong>{unitLabel(s.unitId)}</strong>: override {s.overrides} · reprice {s.refresh} · Sync Now {s.push}
                  {s.message ? <span className="block text-xs text-gray-600">{s.message}</span> : null}
                </li>
              ))}
            </ul>
            <div className="overflow-x-auto rounded-lg border border-gray-200">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase">
                  <tr>
                    <th className="px-2 py-2 text-left font-medium">Night</th>
                    <th className="px-2 py-2 text-left font-medium">Apartment</th>
                    <th className="px-2 py-2 text-right font-medium">Before</th>
                    <th className="px-2 py-2 text-right font-medium">Target</th>
                    <th className="px-2 py-2 text-right font-medium">PriceLabs now</th>
                    <th className="px-2 py-2 text-right font-medium">Beds24</th>
                    <th className="px-2 py-2 text-left font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {result.rows.map((r) => {
                    const st = statusLabel(r);
                    return (
                      <tr key={r.id}>
                        <td className="px-2 py-1.5 whitespace-nowrap">{fmtDate(r.stayDate)}</td>
                        <td className="px-2 py-1.5 whitespace-nowrap">{unitLabel(r.unitId)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.priceBefore === null ? '—' : czk(r.priceBefore)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.priceTarget === null ? '—' : czk(r.priceTarget)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.priceAfter === null ? '—' : czk(r.priceAfter)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.beds24After === null ? '—' : czk(r.beds24After)}</td>
                        <td className={`px-2 py-1.5 ${st.cls}`} title={r.error ?? undefined}>
                          {st.label}
                          {r.error ? ' ⚠' : ''}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="text-xs text-gray-500">
              {result.steps.some((s) => s.push === 'ok')
                ? 'Checking Beds24 every 20 s. Booking.com follows Beds24 within ~15 minutes.'
                : 'Not pushed now — PriceLabs applies it at its nightly refresh and sync.'}
            </p>
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md bg-gray-800 text-white">
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
