'use client';

import { useState, useEffect, useCallback } from 'react';
import TestMessagePanel from './TestMessagePanel';
import { usePolling } from '@/components/shared/usePolling';
import type { InvoiceRequest } from '@/types/invoiceRequest';

interface AutoReplyLogEntry {
  id: string;
  beds24MessageId: number;
  beds24SentMessageId: number | null;
  bookingId: number;
  reservationNumber: string;
  category: string;
  confidence: number;
  language: string;
  action: string;
  sentText: string | null;
  guestMessage?: string;
  detail?: string;
  decidedAt: string;
}

type CategoryVerdict = 'ready' | 'almost' | 'review' | 'insufficient' | 'automated';

interface CategoryStat {
  category: string;
  surfaced: number;
  decided: number;
  approved: number;
  edited: number;
  dismissed: number;
  sent: number;
  cleanRate: number | null;
  dismissRate: number | null;
  avgEditSize: number | null;
  verdict: CategoryVerdict;
}

interface LogResponse {
  lastPollAt: string | null;
  logTotal: number;
  log: AutoReplyLogEntry[];
  categoryStats: CategoryStat[];
  statsWindow: number;
  autoSendCategories: string[];
  activeInvoiceRequests: InvoiceRequest[];
  allInvoiceRequests: InvoiceRequest[];
}

// Categories that can't be flipped to auto-send from the UI.
const NON_AUTOSENDABLE = new Set(['other', 'invoice-request']);

// All defined detector categories — for the reassign dropdown + the filter.
const CATEGORIES = [
  'parking',
  'wifi',
  'minibar',
  'early-checkin',
  'late-checkout',
  'invoice-request',
  'acknowledgement',
  'air-conditioning',
  'bathroom',
  'checkout',
  'other',
] as const;

/**
 * /auto-reply-log
 *
 * Diagnostic page for the messaging auto-reply pipeline. Shows the recent
 * audit trail + active invoice requests + last-poll timestamp so the
 * operator can verify webhook delivery and see what the LLM categoriser
 * decided for each message.
 *
 * Protected by NextAuth via proxy.ts (and the API route requires
 * admin/super). Linked from the dashboard footer / kebab menu — not part
 * of AppShell since it's a debug surface, not a primary tab.
 */
export default function AutoReplyLogPage() {
  const [data, setData] = useState<LogResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  // Categories flipped to auto-send. Synced from the server; toggled optimistically.
  const [autoSend, setAutoSend] = useState<string[]>([]);
  const [savingCat, setSavingCat] = useState<string | null>(null);
  // Recent-actions category filter (server-side: latest 100 of the category).
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [recategorizing, setRecategorizing] = useState<number | null>(null);

  const toggleAutoSend = useCallback(
    async (category: string, enable: boolean) => {
      const prev = autoSend;
      const next = enable
        ? [...new Set([...prev, category])]
        : prev.filter((c) => c !== category);
      setAutoSend(next); // optimistic
      setSavingCat(category);
      try {
        const res = await fetch('/api/auto-reply-log/autosend', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ categories: next }),
        });
        if (!res.ok) {
          const b = await res.json().catch(() => ({}));
          throw new Error(b?.error ?? `HTTP ${res.status}`);
        }
        const body = await res.json();
        if (Array.isArray(body.categories)) setAutoSend(body.categories);
      } catch (e) {
        setAutoSend(prev); // revert
        alert(e instanceof Error ? e.message : 'Failed to update auto-send');
      } finally {
        setSavingCat(null);
      }
    },
    [autoSend],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const url = categoryFilter
        ? `/api/auto-reply-log?category=${encodeURIComponent(categoryFilter)}`
        : '/api/auto-reply-log';
      const res = await fetch(url);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const json = (await res.json()) as LogResponse;
      setData(json);
      setAutoSend(json.autoSendCategories ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load');
    } finally {
      setLoading(false);
    }
  }, [categoryFilter]);

  const recategorize = useCallback(
    async (beds24MessageId: number, category: string) => {
      setRecategorizing(beds24MessageId);
      try {
        const res = await fetch('/api/auto-reply-log/recategorize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ beds24MessageId, category }),
        });
        if (!res.ok) {
          const b = await res.json().catch(() => ({}));
          throw new Error(b?.error ?? `HTTP ${res.status}`);
        }
        await load(); // refresh stats + the (possibly filtered) list
      } catch (e) {
        alert(e instanceof Error ? e.message : 'Failed to reassign category');
      } finally {
        setRecategorizing(null);
      }
    },
    [load],
  );

  useEffect(() => {
    load();
  }, [load]);

  // Auto-refresh every 30 s (while the tab is visible) so operators can watch
  // real-time activity. The initial load is the effect above.
  usePolling(load, 30_000, { enabled: autoRefresh, immediate: false });

  return (
    <div className="min-h-screen bg-gray-50 p-4 sm:p-8">
      <div className="max-w-6xl mx-auto">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-gray-900">Auto-reply log</h1>
            <p className="text-sm text-gray-500 mt-1">
              Last 100 actions from the guest-message webhook pipeline.{' '}
              {data?.lastPollAt && (
                <>Last webhook poll: <span className="font-mono text-gray-700">{formatTs(data.lastPollAt)}</span>.</>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-600 flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              Auto-refresh (30 s)
            </label>
            <button
              onClick={load}
              disabled={loading}
              className="px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 hover:bg-indigo-700 rounded-md disabled:opacity-50"
            >
              {loading ? 'Refreshing…' : 'Refresh now'}
            </button>
          </div>
        </header>

        {error && (
          <div className="mb-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {/* Category readiness for auto-send — data-driven graduation view */}
        {data && data.categoryStats.length > 0 && (
          <section className="mb-8">
            <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-1">
              Category readiness for auto-send
            </h2>
            <p className="text-xs text-gray-500 mb-3 max-w-3xl">
              How the operator has been treating each category&rsquo;s AI drafts across the last{' '}
              <span className="font-mono text-gray-700">{data.statsWindow}</span> log rows.{' '}
              <b>Clean</b> = draft sent untouched · <b>Edited</b> = changed before sending ·{' '}
              <b>Dismissed</b> = thrown away. A category is{' '}
              <span className="font-semibold text-emerald-700">Ready</span> when it has ≥10
              decisions, ≥85% clean and ≤10% dismissed. Flip <b>Auto-send</b> on to let a category
              reply <b>without operator review</b>; default is Review (you approve each).
            </p>
            <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50 text-gray-700">
                  <tr>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Category</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Drafts surfaced for review">Surfaced</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Operator decisions: approved + edited + dismissed">Decided</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Sent untouched">Clean</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Edited before sending">Edited</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Discarded, never sent">Dismissed</th>
                    <th className="px-3 py-2 text-right text-xs font-medium uppercase tracking-wide" title="Avg fraction of words changed on the drafts that were edited">Avg edit</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Verdict</th>
                    <th className="px-3 py-2 text-center text-xs font-medium uppercase tracking-wide" title="Flip on to auto-send this category without operator review">Auto-send</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.categoryStats.map((s) => (
                    <tr key={s.category} className="hover:bg-gray-50">
                      <td className="px-3 py-2">
                        <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${categoryClass(s.category)}`}>
                          {s.category}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-500">{s.surfaced}</td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-700">{s.decided}</td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-700 whitespace-nowrap">
                        {s.approved}
                        <span className="text-gray-400"> ({pct(s.cleanRate)})</span>
                      </td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-700">{s.edited}</td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-700 whitespace-nowrap">
                        {s.dismissed}
                        <span className="text-gray-400"> ({pct(s.dismissRate)})</span>
                      </td>
                      <td className="px-3 py-2 text-right text-xs font-mono text-gray-500">
                        {s.avgEditSize == null ? '—' : pct(s.avgEditSize)}
                      </td>
                      <td className="px-3 py-2">
                        <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${verdictClass(s.verdict)}`}>
                          {verdictLabel(s.verdict)}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-center">
                        {NON_AUTOSENDABLE.has(s.category) ? (
                          <span className="text-xs text-gray-300" title="Never auto-sends">—</span>
                        ) : (
                          <button
                            onClick={() => toggleAutoSend(s.category, !autoSend.includes(s.category))}
                            disabled={savingCat === s.category}
                            className={`px-2 py-0.5 rounded-full text-xs font-medium transition-colors disabled:opacity-50 ${
                              autoSend.includes(s.category)
                                ? 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300'
                                : 'bg-gray-100 text-gray-500 ring-1 ring-gray-200 hover:bg-gray-200'
                            }`}
                            title={autoSend.includes(s.category)
                              ? 'Auto-sending — click to require review'
                              : 'In review — click to auto-send'}
                          >
                            {autoSend.includes(s.category) ? 'Auto ✓' : 'Review'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <TestMessagePanel />

        {/* Active invoice requests — most actionable surface */}
        {data && data.activeInvoiceRequests.length > 0 && (
          <section className="mb-8">
            <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide mb-2">
              Active invoice requests ({data.activeInvoiceRequests.length})
            </h2>
            <div className="rounded-lg border border-amber-200 bg-amber-50 overflow-hidden">
              <table className="min-w-full text-sm">
                <thead className="bg-amber-100/60 text-amber-900">
                  <tr>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Status</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Reservation</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Company</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">ICO</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Email</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Asks</th>
                    <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Last asked</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-200">
                  {data.activeInvoiceRequests.map((r) => (
                    <tr key={r.id}>
                      <td className="px-3 py-2">
                        <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${
                          r.status === 'awaiting-info' ? 'bg-amber-200 text-amber-900' : 'bg-gray-200 text-gray-800'
                        }`}>
                          {r.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">{r.reservationNumber}</td>
                      <td className="px-3 py-2">{r.companyName ?? <span className="text-gray-400 italic">missing</span>}</td>
                      <td className="px-3 py-2 font-mono text-xs">{r.ico ?? <span className="text-gray-400 italic">missing</span>}</td>
                      <td className="px-3 py-2 font-mono text-xs">{r.email ?? <span className="text-gray-400 italic">missing</span>}</td>
                      <td className="px-3 py-2 text-xs">{r.asksCount ?? 0}</td>
                      <td className="px-3 py-2 text-xs text-gray-600">
                        {r.lastAskedAt ? formatTs(r.lastAskedAt) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Audit log */}
        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-gray-700 uppercase tracking-wide">
              Recent actions ({data?.log.length ?? 0}
              {data?.logTotal != null ? ` of ${data.logTotal} total` : ''})
              {categoryFilter && (
                <span className="ml-2 normal-case font-normal text-gray-500">
                  · latest 100 of <b className="text-gray-700">{categoryFilter}</b>
                </span>
              )}
            </h2>
            <label className="text-xs text-gray-600 flex items-center gap-1.5">
              Filter category
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="text-xs border border-gray-300 rounded px-2 py-1 bg-white"
              >
                <option value="">All</option>
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white overflow-hidden">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-gray-700">
                <tr>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">When</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Reservation</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Category</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Conf</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Lang</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Guest message</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Action</th>
                  <th className="px-3 py-2 text-left text-xs font-medium uppercase tracking-wide">Reply / Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {!data || data.log.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-3 py-8 text-center text-gray-400 text-sm italic">
                      {loading ? 'Loading…' : 'No entries yet — webhook hasn’t fired or hasn’t processed anything.'}
                    </td>
                  </tr>
                ) : (
                  data.log.map((e) => (
                    <tr key={e.id} className="hover:bg-gray-50">
                      <td className="px-3 py-2 text-xs text-gray-600 whitespace-nowrap">{formatTs(e.decidedAt)}</td>
                      <td className="px-3 py-2 font-mono text-xs">{e.reservationNumber}</td>
                      <td className="px-3 py-2">
                        <select
                          value={e.category}
                          disabled={recategorizing === e.beds24MessageId}
                          onChange={(ev) => recategorize(e.beds24MessageId, ev.target.value)}
                          title="Reassign category — updates the readiness stats for this message"
                          className={`text-xs font-medium rounded px-1.5 py-0.5 border-0 cursor-pointer disabled:opacity-50 ${categoryClass(e.category)}`}
                        >
                          {CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2 text-xs font-mono">
                        {e.confidence != null ? e.confidence.toFixed(2) : '—'}
                      </td>
                      <td className="px-3 py-2 text-xs font-mono">{e.language || '—'}</td>
                      <td className="px-3 py-2 text-xs text-gray-700 max-w-xs">
                        {e.guestMessage ? (
                          <details>
                            <summary className="cursor-pointer truncate hover:text-indigo-700">
                              {e.guestMessage.split('\n')[0].slice(0, 80)}
                            </summary>
                            <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-gray-600 bg-gray-50 p-2 rounded">
                              {e.guestMessage}
                            </pre>
                          </details>
                        ) : (
                          <span className="text-gray-300">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <span className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${actionClass(e.action)}`}>
                          {e.action}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-xs text-gray-700 max-w-md">
                        {e.sentText ? (
                          <details>
                            <summary className="cursor-pointer truncate hover:text-indigo-700">
                              {e.sentText.split('\n')[0].slice(0, 100)}
                            </summary>
                            <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-gray-600 bg-gray-50 p-2 rounded">
                              {e.sentText}
                            </pre>
                          </details>
                        ) : (
                          <span className="text-gray-400 italic">{e.detail ?? '—'}</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

function formatTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function categoryClass(category: string): string {
  switch (category) {
    case 'parking': return 'bg-blue-100 text-blue-800 ring-1 ring-blue-200';
    case 'wifi': return 'bg-cyan-100 text-cyan-800 ring-1 ring-cyan-200';
    case 'minibar': return 'bg-amber-100 text-amber-800 ring-1 ring-amber-200';
    case 'early-checkin': return 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-200';
    case 'late-checkout': return 'bg-pink-100 text-pink-800 ring-1 ring-pink-200';
    case 'invoice-request': return 'bg-violet-100 text-violet-800 ring-1 ring-violet-200';
    default: return 'bg-gray-100 text-gray-700 ring-1 ring-gray-200';
  }
}

function actionClass(action: string): string {
  switch (action) {
    case 'sent':
    case 'sent-with-task':
      return 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-200';
    // Handled end to end, but deliberately without messaging the guest.
    case 'task-only':
      return 'bg-sky-100 text-sky-800 ring-1 ring-sky-200';
    case 'skipped-other':
    case 'skipped-no-template':
    case 'skipped-rate-limit':
      return 'bg-gray-100 text-gray-600 ring-1 ring-gray-200';
    case 'errored':
      return 'bg-red-100 text-red-800 ring-1 ring-red-200';
    default:
      return 'bg-gray-100 text-gray-700 ring-1 ring-gray-200';
  }
}

/** Format a 0–1 rate as a whole-number percentage, or “—” when unknown. */
function pct(rate: number | null): string {
  if (rate == null) return '—';
  return `${Math.round(rate * 100)}%`;
}

function verdictClass(verdict: CategoryVerdict): string {
  switch (verdict) {
    case 'ready':
      return 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-200';
    case 'almost':
      return 'bg-amber-100 text-amber-800 ring-1 ring-amber-200';
    case 'review':
      return 'bg-indigo-100 text-indigo-800 ring-1 ring-indigo-200';
    case 'automated':
      return 'bg-violet-100 text-violet-800 ring-1 ring-violet-200';
    case 'insufficient':
    default:
      return 'bg-gray-100 text-gray-600 ring-1 ring-gray-200';
  }
}

function verdictLabel(verdict: CategoryVerdict): string {
  switch (verdict) {
    case 'ready':
      return '✅ Ready';
    case 'almost':
      return '🟡 Almost';
    case 'review':
      return 'Keep reviewing';
    case 'automated':
      return 'Automated flow';
    case 'insufficient':
    default:
      return 'Need more data';
  }
}
