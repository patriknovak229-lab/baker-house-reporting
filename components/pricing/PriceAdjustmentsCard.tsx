'use client';
/**
 * Price cuts — what is set in PriceLabs right now, and what the app changed.
 *
 * "Set in PriceLabs" is read live from PriceLabs (not from our log), so it
 * also shows overrides made by hand in PriceLabs; only price-only overrides
 * can be taken back from here (anything carrying a min-stay or check-in rule
 * is left for PriceLabs' own UI, so a removal never drops a restriction).
 */
import { useCallback, useEffect, useState } from 'react';
import { Card, Empty, czk } from '@/components/analytics/kit';
import { PARITY_UNITS } from '@/data/parityConfig';
import { PRICE_CUT } from '@/data/priceCutConfig';
import PriceCutDialog, { PRICE_ADJUSTED_EVENT, statusLabel, type PriceCutPrefill } from '@/components/pricing/PriceCutDialog';
import type { ActiveOverrideRow, AdjustmentsResponse } from '@/utils/priceCut';

function fmtDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function fmtStamp(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function pragueToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(new Date());
}

export default function PriceAdjustmentsCard() {
  const [data, setData] = useState<AdjustmentsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<PriceCutPrefill | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch('/api/pricing/adjustments')
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
        setData(json as AdjustmentsResponse);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    load();
    window.addEventListener(PRICE_ADJUSTED_EVENT, load);
    return () => window.removeEventListener(PRICE_ADJUSTED_EVENT, load);
  }, [load]);

  async function remove(row: ActiveOverrideRow) {
    const ok = window.confirm(
      `Remove the PriceLabs override on ${fmtDate(row.date)} for ${row.unitLabel} (${row.text})?\n\nPriceLabs goes back to its own price for that night, and it is pushed to Beds24 now.`,
    );
    if (!ok) return;
    const key = `${row.unitId}|${row.date}`;
    setBusy(key);
    setNotice(null);
    try {
      const res = await fetch('/api/pricing/adjustments/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unitId: row.unitId, dates: [row.date], applyNow: true }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      const step = json.steps?.[0];
      setNotice(
        `${row.unitLabel} ${fmtDate(row.date)}: override ${step?.overrides ?? '?'} · reprice ${step?.refresh ?? '?'} · Sync Now ${step?.push ?? '?'}${step?.message ? ` — ${step.message}` : ''}`,
      );
      window.dispatchEvent(new Event(PRICE_ADJUSTED_EVENT)); // reloads this card and every cut marker
    } catch (err) {
      setNotice(`Not removed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  }

  async function checkBatch(batchId: string) {
    setBusy(batchId);
    setNotice(null);
    try {
      const res = await fetch('/api/pricing/adjustments/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      const rows = (json.rows ?? []) as AdjustmentsResponse['log'];
      const ok = rows.filter((r) => r.status === 'verified').length;
      const push = rows.find((r) => r.pushStatus)?.pushStatus;
      setNotice(
        ok === rows.length
          ? `All ${rows.length} night(s) are live in Beds24.`
          : `${ok} of ${rows.length} night(s) live in Beds24${push ? ` · PriceLabs Sync Now: ${push}` : ''}. PriceLabs sometimes queues a Sync Now for a while — check again later.`,
      );
      window.dispatchEvent(new Event(PRICE_ADJUSTED_EVENT));
    } catch (err) {
      setNotice(`Could not check: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(null);
    }
  }

  // Changes from the last 3 days not yet confirmed in Beds24. The dialog only
  // re-checks for its first few minutes; a Sync Now PriceLabs keeps queued
  // longer (seen: ~5 h) is confirmed from here.
  const unconfirmed = (() => {
    if (!data) return [];
    const since = Date.now() - 3 * 86_400_000;
    const byBatch = new Map<string, AdjustmentsResponse['log']>();
    for (const r of data.log) {
      if (Date.parse(r.createdAt) < since) continue;
      byBatch.set(r.batchId, [...(byBatch.get(r.batchId) ?? []), r]);
    }
    return [...byBatch.entries()]
      .filter(([, rows]) => rows.some((r) => ['saved', 'repriced', 'pushed'].includes(r.status)))
      .map(([batchId, rows]) => ({ batchId, rows }));
  })();

  const title = 'Price cuts in PriceLabs';
  const subtitle = (
    <>
      Date overrides written to PriceLabs — the only pricing engine; Beds24 and Booking.com follow its push. A “% off”
      cut also lowers that night&apos;s floor, so it lands even when the night sits at the min price. PriceLabs allows{' '}
      {PRICE_CUT.pushPerDay} Sync Now per apartment per day ({PRICE_CUT.pushPerPeriod} per billing period) — one cut of
      several nights uses one.
    </>
  );
  const actions = (
    <button
      type="button"
      onClick={() => setDialog({ unitIds: [], dates: [pragueToday()] })}
      className="rounded-md border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-800 hover:bg-rose-100"
    >
      Cut a price…
    </button>
  );

  return (
    <Card title={title} subtitle={subtitle} actions={actions}>
      {error && <p className="mb-3 text-sm text-red-700">Could not load: {error}</p>}
      {data?.errors.map((e) => (
        <p key={e} className="mb-2 text-xs text-red-700">
          {e}
        </p>
      ))}
      {notice && <p className="mb-3 rounded bg-gray-50 px-3 py-2 text-xs text-gray-700">{notice}</p>}
      {!data && !error && <Empty message="Reading PriceLabs…" />}

      {data && (
        <>
          <div className="mb-2 flex flex-wrap gap-3 text-xs text-gray-500">
            {data.budget.map((b) => (
              <span key={b.unitId}>
                {PARITY_UNITS.find((u) => u.id === b.unitId)?.label ?? b.unitId}: Sync Now {b.pushesToday}/{PRICE_CUT.pushPerDay} today ·{' '}
                {b.pushesThisMonth}/{PRICE_CUT.pushPerPeriod} this month
              </span>
            ))}
          </div>

          {unconfirmed.map(({ batchId, rows }) => (
            <div
              key={batchId}
              className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
            >
              <span>
                {rows[0].action === 'remove' ? 'Removal' : 'Cut'} of {rows.length} night{rows.length === 1 ? '' : 's'} (
                {[...new Set(rows.map((r) => PARITY_UNITS.find((u) => u.id === r.unitId)?.label ?? r.unitId))].join(', ')},{' '}
                {rows.map((r) => fmtDate(r.stayDate)).join(', ')}) — not confirmed in Beds24 yet
                {rows.find((r) => r.pushStatus)?.pushStatus ? ` · Sync Now ${rows.find((r) => r.pushStatus)!.pushStatus}` : ''}
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => checkBatch(batchId)}
                className="ml-auto rounded border border-amber-300 bg-white px-2 py-0.5 font-medium hover:bg-amber-100 disabled:opacity-40"
              >
                {busy === batchId ? 'Checking…' : 'Check Beds24'}
              </button>
            </div>
          ))}

          <h3 className="mt-3 mb-2 text-xs font-semibold uppercase text-gray-500">Set in PriceLabs now</h3>
          {data.active.length === 0 ? (
            <Empty message="No date overrides — every night is PriceLabs' own price." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-200 text-xs text-gray-500 uppercase">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Night</th>
                    <th className="px-3 py-2 text-left font-medium">Apartment</th>
                    <th className="px-3 py-2 text-left font-medium">Override</th>
                    <th className="px-3 py-2 text-left font-medium">Set by</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.active.map((a) => (
                    <tr key={`${a.unitId}|${a.date}`}>
                      <td className="px-3 py-1.5 whitespace-nowrap">{fmtDate(a.date)}</td>
                      <td className="px-3 py-1.5 whitespace-nowrap">{a.unitLabel}</td>
                      <td className="px-3 py-1.5">{a.text}</td>
                      <td className="px-3 py-1.5 text-xs text-gray-500" title={a.reason ?? undefined}>
                        {a.byApp ? 'this app' : 'PriceLabs'} · {fmtStamp(a.updatedAt)}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {a.removable ? (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => remove(a)}
                            className="text-xs text-rose-700 hover:underline disabled:opacity-40"
                          >
                            {busy === `${a.unitId}|${a.date}` ? 'Removing…' : 'Remove'}
                          </button>
                        ) : (
                          <span className="text-[11px] text-gray-400" title="Carries a min-stay or check-in rule too — change it in PriceLabs">
                            in PriceLabs
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="mt-5 mb-2 text-xs font-semibold uppercase text-gray-500">Changes made from this app</h3>
          {data.log.length === 0 ? (
            <Empty message="Nothing changed from the app yet." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200 max-h-80">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase sticky top-0">
                  <tr>
                    <th className="px-2 py-2 text-left font-medium">When</th>
                    <th className="px-2 py-2 text-left font-medium">Night</th>
                    <th className="px-2 py-2 text-left font-medium">Apartment</th>
                    <th className="px-2 py-2 text-left font-medium">Change</th>
                    <th className="px-2 py-2 text-right font-medium">Before</th>
                    <th className="px-2 py-2 text-right font-medium">After</th>
                    <th className="px-2 py-2 text-right font-medium">Beds24</th>
                    <th className="px-2 py-2 text-left font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.log.map((r) => {
                    const st = statusLabel(r);
                    const after = r.priceAfter ?? r.priceTarget;
                    return (
                      <tr key={r.id}>
                        <td className="px-2 py-1.5 whitespace-nowrap text-gray-500" title={r.createdBy ?? undefined}>
                          {fmtStamp(r.createdAt)}
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">{fmtDate(r.stayDate)}</td>
                        <td className="px-2 py-1.5 whitespace-nowrap">
                          {PARITY_UNITS.find((u) => u.id === r.unitId)?.label ?? r.unitId}
                        </td>
                        <td className="px-2 py-1.5 whitespace-nowrap">
                          {r.action === 'remove' ? 'removed override' : r.mode === 'fixed' ? `fixed ${czk(r.value ?? 0)}` : `${r.value} %`}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.priceBefore === null ? '—' : czk(r.priceBefore)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{after === null ? '—' : czk(after)}</td>
                        <td className="px-2 py-1.5 text-right tabular-nums">{r.beds24After === null ? '—' : czk(r.beds24After)}</td>
                        <td className={`px-2 py-1.5 ${st.cls}`} title={r.error ?? r.pushStatus ?? undefined}>
                          {st.label}
                          {r.error ? ' ⚠' : ''}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {dialog && <PriceCutDialog prefill={dialog} onClose={() => setDialog(null)} />}
    </Card>
  );
}
