'use client';
import { useState } from 'react';
import type { RevenueChangeView } from '@/types/revenueLedger';
import type { FieldChange } from '@/utils/revenueLedgerSync';
import { formatCurrencyExact, formatMonthDate } from '@/utils/formatters';

/**
 * Pending revenue changes that would move a CLOSED month — the review list
 * shown on the Commission tab and behind the Transactions pill
 * (docs/durable-revenue-plan.md §8). Accept books the difference into the
 * current month as adjustments; Reject keeps the closed figures and needs a
 * reason. Admin only: the API enforces it, `canDecide` only hides the buttons.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

const SOURCE_LABEL: Record<string, string> = {
  beds24: 'Beds24 / channel',
  overlay: 'Drawer change',
  'stripe-fee': 'Stripe fee',
  'room-move': 'Room move',
  engine: 'Revenue rules (code)',
};

const FIELD_LABEL: Record<string, string> = {
  price: 'Price',
  commissionAmount: 'Commission',
  paymentChargeAmount: 'Payment fee',
  checkInDate: 'Check-in',
  checkOutDate: 'Check-out',
  numberOfNights: 'Nights',
  room: 'Apartment',
  linkedRooms: 'Apartments',
  linkedRoomShares: 'Apartment shares',
  roomSegments: 'Room moves',
  status: 'Beds24 status',
  isCancelled: 'Cancelled',
  paymentRefunded: 'Marked refunded',
  nonArrival: 'Non-arrival',
  platformRefund: 'Refund',
  cancellationFee: 'Cancellation fee',
  stayShortened: 'Shortened stay',
  channel: 'Channel',
  engineVersion: 'Revenue rules version',
};

function fmtValue(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('cs-CZ') : v.toLocaleString('cs-CZ', { maximumFractionDigits: 2 });
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map(fmtValue).join(', ');
  if (typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== null && x !== undefined)
      .map(([k, x]) => `${k} ${fmtValue(x)}`)
      .join(' · ');
  }
  return String(v);
}

function DiffLine({ d }: { d: FieldChange }) {
  return (
    <li className="flex flex-wrap gap-x-1.5">
      <span className="text-gray-500">{FIELD_LABEL[d.field] ?? d.field}:</span>
      <span className="text-gray-400 line-through decoration-gray-300">{fmtValue(d.before)}</span>
      <span className="text-gray-400">→</span>
      <span className="font-medium text-gray-800">{fmtValue(d.after)}</span>
    </li>
  );
}

export default function RevenueChangesList({
  changes,
  canDecide,
  currentMonth,
  onDecided,
}: {
  changes: RevenueChangeView[];
  canDecide: boolean;
  /** The open month an accepted difference is booked into. */
  currentMonth: string;
  onDecided: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function decide(c: RevenueChangeView, action: 'accept' | 'reject', note: string) {
    if (action === 'accept') {
      const msg =
        `Accept this change to ${c.reservationNumber}?\n\n` +
        `${formatCurrencyExact(c.totalGbv)} gross (${formatCurrencyExact(c.totalNetSales)} net sales) ` +
        `will be booked into ${monthLabel(currentMonth)}. The closed months stay as they are.`;
      if (!confirm(msg)) return;
    }
    setBusy(c.id);
    setError(null);
    try {
      const res = await fetch('/api/revenue-ledger/changes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: c.id, action, note }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      setRejecting(null);
      setReason('');
      onDecided();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed');
    } finally {
      setBusy(null);
    }
  }

  if (changes.length === 0) {
    return <p className="text-sm text-gray-400">No pending changes to closed months.</p>;
  }

  return (
    <div className="space-y-3">
      {error && <p className="rounded-md bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</p>}
      {changes.map((c) => (
        <div key={c.id} className="rounded-lg border border-amber-200 bg-white p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-gray-900">{c.reservationNumber}</span>
              <span className="text-xs text-gray-500">
                {c.channel} · {c.room} · {formatMonthDate(c.checkInDate)} → {formatMonthDate(c.checkOutDate)}
              </span>
              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                {SOURCE_LABEL[c.source] ?? c.source}
              </span>
            </div>
            <span className="text-xs text-gray-400">detected {formatMonthDate(c.detectedAt.slice(0, 10))}</span>
          </div>

          <ul className="mt-2 space-y-0.5 text-xs">
            {c.fieldDiff.map((d) => (
              <DiffLine key={d.field} d={d} />
            ))}
          </ul>

          <div className="mt-2 rounded-md bg-amber-50 px-2.5 py-2 text-xs text-amber-900">
            {c.delta.map((d) => (
              <div key={`${d.month}|${d.apartment}`} className="flex justify-between gap-3">
                <span>
                  {monthLabel(d.month)} · {d.apartment}
                </span>
                <span className="tabular-nums">
                  {formatCurrencyExact(d.gbv)} gross · {formatCurrencyExact(d.gbv - d.otaCommission - d.paymentFee)} net
                </span>
              </div>
            ))}
            <div className="mt-1 border-t border-amber-200 pt-1 font-medium">
              Accepting books {formatCurrencyExact(c.totalGbv)} gross ({formatCurrencyExact(c.totalNetSales)} net) into{' '}
              {monthLabel(currentMonth)}.
            </div>
          </div>

          {canDecide && (
            <div className="mt-2">
              {rejecting === c.id ? (
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    autoFocus
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Why the closed figure stays (required)"
                    className="flex-1 rounded-md border border-gray-200 px-2 py-1.5 text-xs"
                  />
                  <div className="flex gap-2">
                    <button
                      onClick={() => decide(c, 'reject', reason)}
                      disabled={busy === c.id || !reason.trim()}
                      className="rounded-md bg-gray-800 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                    >
                      Reject
                    </button>
                    <button
                      onClick={() => {
                        setRejecting(null);
                        setReason('');
                      }}
                      className="rounded-md border border-gray-200 px-3 py-1.5 text-xs text-gray-600"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2">
                  <button
                    onClick={() => decide(c, 'accept', '')}
                    disabled={busy === c.id}
                    className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {busy === c.id ? '…' : 'Accept'}
                  </button>
                  <button
                    onClick={() => setRejecting(c.id)}
                    disabled={busy === c.id}
                    className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
                  >
                    Reject…
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
