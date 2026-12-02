'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RevenueMonthOverview } from '@/types/revenueLedger';
import type { ComputedSettlement } from '@/utils/commissionCalc';
import { formatCurrency } from '@/utils/formatters';
import RevenueChangesList from '@/components/accounting/RevenueChangesList';

/**
 * "Close month" — the top of the Commission tab (docs/durable-revenue-plan.md
 * §6; decisions D2, D5, D12, D13 settled by Patrik 2026-12-01).
 *
 * Closing freezes the month's REVENUE in the ledger for good: the database
 * then refuses any change to its nights, and a later correction can only be an
 * admin-approved adjustment booked into a later month. Costs are not locked
 * (D13). Owner statements can be issued only once their month is closed.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}
function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}
function dateTime(iso: string): string {
  return new Date(iso).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function Check({ ok, warn, children }: { ok: boolean; warn?: boolean; children: React.ReactNode }) {
  const icon = ok ? '✓' : warn ? '⚠' : '✗';
  const color = ok ? 'text-emerald-600' : warn ? 'text-amber-600' : 'text-rose-600';
  return (
    <li className="flex gap-2">
      <span className={`w-4 shrink-0 font-bold ${color}`}>{icon}</span>
      <span className="text-gray-700">{children}</span>
    </li>
  );
}

export default function MonthCloseCard({
  month,
  computed,
  onStatus,
}: {
  month: string;
  /** The Commission cards' live settlements — only for the cleaning line. */
  computed: ComputedSettlement[];
  /** Tells the page whether Issue is allowed for this month. */
  onStatus: (status: 'open' | 'closed' | null) => void;
}) {
  const [data, setData] = useState<RevenueMonthOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'sync' | 'close' | null>(null);
  const [refunds, setRefunds] = useState(false);
  const [note, setNote] = useState('');
  const [showTotals, setShowTotals] = useState(false);
  const [showChanges, setShowChanges] = useState(false);

  // The month on screen now. Stepping through months quickly leaves earlier
  // requests in flight; one that lands late must not paint its month's
  // checklist and status under this month's header (seen 2 Dec 2026: Feb's
  // "Open, 71 598 Kč" shown for the closed January).
  const shownMonth = useRef(month);
  useEffect(() => {
    shownMonth.current = month;
  }, [month]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await fetch(`/api/revenue-ledger?month=${month}`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const body = (await res.json()) as RevenueMonthOverview;
      if (shownMonth.current !== month) return;
      setData(body);
      onStatus(body.status);
    } catch (err) {
      if (shownMonth.current !== month) return;
      setError(err instanceof Error ? err.message : 'Failed to load the revenue ledger');
      onStatus(null);
    }
  }, [month, onStatus]);

  useEffect(() => {
    setData(null);
    setRefunds(false);
    setNote('');
    void load();
  }, [load]);

  async function post(body: Record<string, unknown>, kind: 'sync' | 'close') {
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch('/api/revenue-ledger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(null);
    }
  }

  function close() {
    const msg =
      `Close ${monthLabel(month)} for good?\n\n` +
      `Its revenue is frozen from now on: the month can never be reopened, and a later correction ` +
      `can only be an admin-approved adjustment booked into a later month.`;
    if (!confirm(msg)) return;
    void post({ action: 'close', month, note, refundsConfirmed: refunds }, 'close');
  }

  const rows = useMemo(() => {
    if (!data) return [];
    return Object.entries(data.totals).sort(([a], [b]) => a.localeCompare(b));
  }, [data]);
  const sum = useMemo(
    () =>
      rows.reduce(
        (t, [, x]) => ({
          gbv: t.gbv + x.gbv,
          otaCommission: t.otaCommission + x.otaCommission,
          paymentFee: t.paymentFee + x.paymentFee,
          netSales: t.netSales + x.netSales,
          stayNights: t.stayNights + x.stayNights,
          adjustments: t.adjustments + x.adjustments,
        }),
        { gbv: 0, otaCommission: 0, paymentFee: 0, netSales: 0, stayNights: 0, adjustments: 0 },
      ),
    [rows],
  );

  if (error && !data) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
        Revenue ledger: {error} <button onClick={load} className="ml-2 underline">Retry</button>
      </div>
    );
  }
  if (!data) return <div className="h-24 animate-pulse rounded-xl bg-gray-100" />;

  const closed = data.status === 'closed';
  const running = month >= data.currentMonth;
  const cleaningToCheck = computed.filter((c) => !c.reconciles).map((c) => c.unitId);
  const today = new Date();
  const nudge = !closed && !running && nextMonth(month) === data.currentMonth && today.getDate() >= 5;

  return (
    <div className={`rounded-xl border p-4 shadow-sm ${closed ? 'border-emerald-200 bg-emerald-50/40' : 'border-gray-200 bg-white'}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold text-gray-900">Revenue ledger · {monthLabel(month)}</p>
          {closed ? (
            <p className="text-xs text-emerald-700">
              Closed {data.closedAt ? dateTime(data.closedAt) : ''} by {data.closedBy}
              {data.note ? ` — ${data.note}` : ''}
            </p>
          ) : running ? (
            <p className="text-xs text-gray-500">Still running — it can be closed from 1 {monthLabel(nextMonth(month))}.</p>
          ) : (
            <p className="text-xs text-gray-500">Open — revenue still follows Beds24. Close it to freeze it and issue owner statements.</p>
          )}
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
            closed ? 'bg-emerald-100 text-emerald-800' : 'bg-gray-100 text-gray-600'
          }`}
        >
          {closed ? 'Closed ✓' : 'Open'}
        </span>
      </div>

      {nudge && (
        <p className="mt-2 rounded-md bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
          {monthLabel(month)} is still open — target: close it by 10 {monthLabel(data.currentMonth)}.
        </p>
      )}

      {!closed && !running && (
        <div className="mt-3 rounded-lg bg-gray-50 p-3">
          <ul className="space-y-1 text-xs">
            <Check ok={data.earlierOpen.length === 0}>
              {data.earlierOpen.length === 0
                ? 'Earlier months are closed'
                : `Close ${data.earlierOpen.map(monthLabel).join(', ')} first`}
            </Check>
            <Check ok={data.pendingForMonth.length === 0}>
              {data.pendingForMonth.length === 0
                ? 'No pending revenue changes for this month'
                : `${data.pendingForMonth.length} pending revenue change${data.pendingForMonth.length === 1 ? '' : 's'} — decide below`}
            </Check>
            <Check ok={data.unallocated.length === 0}>
              {data.unallocated.length === 0
                ? 'Every booking has an apartment'
                : `No apartment yet: ${data.unallocated.map((u) => `${u.reservationNumber} (${u.apartment}, ${u.nights} n)`).join(', ')} — assign in Beds24`}
            </Check>
            {data.legacyUnplaced > 0 && (
              <li className="flex gap-2">
                <span className="w-4 shrink-0 font-bold text-gray-400">i</span>
                <span className="text-gray-500">
                  {data.legacyUnplaced} pre-Beds24 stay{data.legacyUnplaced === 1 ? '' : 's'} on a room type, not an apartment —
                  they can&apos;t be placed and are frozen as they are
                </span>
              </li>
            )}
            <Check ok={computed.length > 0 && cleaningToCheck.length === 0} warn>
              {computed.length === 0
                ? 'Cleaning status not loaded (the settlement cards below did not load)'
                : cleaningToCheck.length === 0
                  ? 'Cleanings reconciled on every card'
                  : `Cleanings to check on ${cleaningToCheck.join(', ')} — not locked by the close, but check before issuing`}
            </Check>
            <li className="flex gap-2 pt-1">
              <input id="refunds-recorded" type="checkbox" checked={refunds} onChange={(e) => setRefunds(e.target.checked)} className="mt-0.5" />
              <label htmlFor="refunds-recorded" className="text-gray-700">
                Every refund I know of for {monthLabel(month)} is recorded (OTA refunds never reach Beds24)
              </label>
            </li>
          </ul>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Note (optional)"
              className="flex-1 rounded-md border border-gray-200 bg-white px-2 py-1.5 text-xs"
            />
            <button
              onClick={close}
              disabled={!data.canClose || !refunds || busy !== null}
              className="rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
            >
              {busy === 'close' ? 'Closing…' : `Close ${monthLabel(month)}`}
            </button>
          </div>
        </div>
      )}

      {error && <p className="mt-2 rounded-md bg-rose-50 px-3 py-1.5 text-xs text-rose-700">{error}</p>}

      {rows.length > 0 && (
        <div className="mt-3">
          <button onClick={() => setShowTotals((o) => !o)} className="text-xs font-medium text-gray-600 hover:underline">
            {closed ? 'Frozen revenue' : 'What closing would freeze'}: {formatCurrency(sum.gbv)} gross · {formatCurrency(sum.netSales)} net
            sales {showTotals ? '▾' : '▸'}
          </button>
          {showTotals && (
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-gray-100 text-left text-gray-500">
                    <th className="py-1 pr-3">Apartment</th>
                    <th className="py-1 pr-3 text-right">Gross</th>
                    <th className="py-1 pr-3 text-right">OTA comm.</th>
                    <th className="py-1 pr-3 text-right">Pay. fees</th>
                    <th className="py-1 pr-3 text-right">Net sales</th>
                    <th className="py-1 pr-3 text-right">Nights</th>
                    {sum.adjustments !== 0 && <th className="py-1 text-right">of which adjustments</th>}
                  </tr>
                </thead>
                <tbody className="tabular-nums">
                  {[...rows, ['Total', sum] as const].map(([apt, x]) => (
                    <tr key={apt} className={apt === 'Total' ? 'border-t border-gray-200 font-semibold' : ''}>
                      <td className="py-1 pr-3">{apt}</td>
                      <td className="py-1 pr-3 text-right">{formatCurrency(x.gbv)}</td>
                      <td className="py-1 pr-3 text-right">{formatCurrency(x.otaCommission)}</td>
                      <td className="py-1 pr-3 text-right">{formatCurrency(x.paymentFee)}</td>
                      <td className="py-1 pr-3 text-right">{formatCurrency(x.netSales)}</td>
                      <td className="py-1 pr-3 text-right">{x.stayNights}</td>
                      {sum.adjustments !== 0 && <td className="py-1 text-right">{formatCurrency(x.adjustments)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-2 text-[11px] text-gray-500">
        <span>
          {data.lastSync
            ? `Last re-check ${dateTime(data.lastSync.at)} (${data.lastSync.by}) · ${data.lastSync.updated + data.lastSync.added} updated · ${data.lastSync.pendingTotal} pending`
            : 'Not re-checked yet'}
        </span>
        <div className="flex items-center gap-3">
          {data.pending.length > 0 && (
            <button onClick={() => setShowChanges((o) => !o)} className="font-semibold text-amber-700 hover:underline">
              {data.pending.length} closed-month change{data.pending.length === 1 ? '' : 's'} to review {showChanges ? '▾' : '▸'}
            </button>
          )}
          <button
            onClick={() => post({ action: 'sync' }, 'sync')}
            disabled={busy !== null}
            className="rounded-md border border-gray-200 bg-white px-2.5 py-1 font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
          >
            {busy === 'sync' ? 'Checking…' : 'Re-check now'}
          </button>
        </div>
      </div>

      {showChanges && data.pending.length > 0 && (
        <div className="mt-3">
          <RevenueChangesList changes={data.pending} canDecide currentMonth={data.currentMonth} onDecided={load} />
        </div>
      )}
    </div>
  );
}
