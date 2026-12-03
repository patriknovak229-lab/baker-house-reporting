'use client';
import { useState, useEffect, useCallback, useMemo } from 'react';
import type { BankTransaction } from '@/types/bankTransaction';
import type { SupplierInvoice } from '@/types/supplierInvoice';
import type { SettlementGroup } from '@/types/settlementGroup';
import type { BankCostRule } from '@/types/bankCostWhitelist';
import { formatCurrency } from '@/utils/formatters';
import {
  type BankStatusKey, classifyPayees, findReconcilable, linkedInvoiceIds, matchesStatus,
} from '@/utils/bankListStatus';
import BankImportModal from './BankImportModal';
import BankTransactionList from './BankTransactionList';
import ReconcileDrawer from './ReconcileDrawer';
import SettlementGroupDrawer from './SettlementGroupDrawer';

interface ImportResult {
  imported: number;
  duplicates: number;
  autoReconciled: number;
  autoClassified?: number;
  transactions: BankTransaction[];
}

interface Props {
  invoices: SupplierInvoice[];
  onInvoiceUpdate: (inv: SupplierInvoice) => void;
  /** Shared transactions from AccountingPage — keeps Bank and Revenue tabs in sync */
  transactions: BankTransaction[];
  onTransactionsChange: (txs: BankTransaction[]) => void;
  /** Invoice ids whose supplier is known (whitelisted / registry / repeat) — same set as the Costs tab */
  knownSupplierInvoiceIds?: Set<string>;
}

type PeriodPreset = 'all' | 'this_month' | 'last_month' | 'this_quarter' | 'this_year';

/** Status filter chips — the dot colours match the Status column badges in BankTransactionList. */
const STATUS_FILTERS: { value: BankStatusKey; label: string; dot: string }[] = [
  { value: 'unmatched',      label: 'Unmatched costs',   dot: 'bg-amber-400'   },
  { value: 'reconcilable',   label: 'Reconcilable',      dot: 'bg-fuchsia-500' },
  { value: 'revenue',        label: 'Unmatched revenue', dot: 'bg-indigo-400'  },
  { value: 'reconciled',     label: 'Reconciled',        dot: 'bg-green-500'   },
  { value: 'recurring_cost', label: 'Recurring costs',   dot: 'bg-blue-500'    },
  { value: 'grouped',        label: 'Settlement groups', dot: 'bg-violet-500'  },
  { value: 'net_settlement', label: 'Net settlements',   dot: 'bg-cyan-500'    },
  { value: 'refund',         label: 'Refunds',           dot: 'bg-teal-500'    },
  { value: 'partial_refund', label: 'Partial refunds',   dot: 'bg-teal-300'    },
  { value: 'money_movement', label: 'Money movements',   dot: 'bg-slate-500'   },
  { value: 'ignored',        label: 'Ignored',           dot: 'bg-gray-400'    },
  { value: 'non_deductible', label: 'Non-deductible',    dot: 'bg-rose-500'    },
];

const NO_KNOWN_INVOICES = new Set<string>();

const PERIOD_PRESETS: { value: PeriodPreset; label: string }[] = [
  { value: 'all',          label: 'All time' },
  { value: 'this_month',   label: 'This month' },
  { value: 'last_month',   label: 'Last month' },
  { value: 'this_quarter', label: 'This quarter' },
  { value: 'this_year',    label: 'This year' },
];

function getPeriodRange(preset: PeriodPreset): { from: string; to: string } | null {
  if (preset === 'all') return null;
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth(); // 0-indexed

  if (preset === 'this_month') {
    const mm = String(m + 1).padStart(2, '0');
    return { from: `${y}-${mm}-01`, to: `${y}-${mm}-31` };
  }
  if (preset === 'last_month') {
    const lm = m === 0 ? 11 : m - 1;
    const ly = m === 0 ? y - 1 : y;
    const mm = String(lm + 1).padStart(2, '0');
    return { from: `${ly}-${mm}-01`, to: `${ly}-${mm}-31` };
  }
  if (preset === 'this_quarter') {
    const q = Math.floor(m / 3);
    const qm = String(q * 3 + 1).padStart(2, '0');
    const qe = String(q * 3 + 3).padStart(2, '0');
    return { from: `${y}-${qm}-01`, to: `${y}-${qe}-31` };
  }
  if (preset === 'this_year') {
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  return null;
}

export default function BankPage({
  invoices, onInvoiceUpdate, transactions, onTransactionsChange, knownSupplierInvoiceIds = NO_KNOWN_INVOICES,
}: Props) {
  const [groups, setGroups]               = useState<SettlementGroup[]>([]);
  const [costRules, setCostRules]         = useState<BankCostRule[]>([]);
  const [loading, setLoading]             = useState(true);
  /** Selected Status chips — empty = all statuses */
  const [statuses, setStatuses]           = useState<Set<BankStatusKey>>(new Set());
  const [period, setPeriod]               = useState<PeriodPreset>('all');
  const [search, setSearch]               = useState('');
  const [drawerTx, setDrawerTx]           = useState<BankTransaction | null>(null);
  const [drawerGroup, setDrawerGroup]     = useState<SettlementGroup | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [showImport, setShowImport]       = useState(false);
  const [importBanner, setImportBanner]   = useState<ImportResult | null>(null);
  const [matching, setMatching]           = useState(false);
  const [matchBanner, setMatchBanner]     = useState<{ invoices: number; payouts: number; settlements: number; issued: number; refunds: number; stripe: number; stripeToReview: number; total: number } | null>(null);
  const [cursorYear, setCursorYear]       = useState(() => new Date().getFullYear());
  const [cursorMonth, setCursorMonth]     = useState(() => new Date().getMonth()); // 0-indexed

  function shiftMonth(delta: number) {
    const next = cursorMonth + delta;
    setCursorYear((y) => y + Math.floor(next / 12));
    setCursorMonth(((next % 12) + 12) % 12);
  }
  function resetMonth() {
    const d = new Date();
    setCursorYear(d.getFullYear());
    setCursorMonth(d.getMonth());
  }

  const loadData = useCallback(async () => {
    try {
      const [grpRes, rulesRes] = await Promise.all([
        fetch('/api/settlement-groups'),
        // Recurring-cost whitelist — only colours known payees, so a failure is non-fatal
        fetch('/api/bank-transactions/cost-whitelist').catch(() => null),
      ]);
      if (grpRes.ok) setGroups(await grpRes.json());
      if (rulesRes?.ok) setCostRules(await rulesRes.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadData(); }, [loadData]);

  // Thin wrapper so internal code can still call setTransactions
  function setTransactions(updater: BankTransaction[] | ((prev: BankTransaction[]) => BankTransaction[])) {
    const next = typeof updater === 'function' ? updater(transactions) : updater;
    onTransactionsChange(next);
  }

  async function handleAutoMatch() {
    setMatching(true);
    setMatchBanner(null);
    try {
      const res = await fetch('/api/bank-transactions/reconcile', { method: 'POST' });
      if (res.ok) {
        const data = await res.json() as { matched: number; payouts: number; settlements: number; issued: number; refunds: number; stripe?: number; stripeToReview?: number; total?: number; transactions: BankTransaction[] };
        setTransactions(data.transactions);
        setMatchBanner({
          invoices: data.matched, payouts: data.payouts, settlements: data.settlements, issued: data.issued, refunds: data.refunds,
          stripe: data.stripe ?? 0, stripeToReview: data.stripeToReview ?? 0,
          total: data.total ?? data.matched + data.payouts + data.issued + data.refunds,
        });
        if (data.payouts > 0 || (data.stripe ?? 0) > 0) void loadData(); // settlement groups changed
        for (const tx of data.transactions) {
          if (tx.state !== 'reconciled') continue;
          for (const invId of linkedInvoiceIds(tx)) {
            const inv = invoices.find((i) => i.id === invId);
            if (inv && inv.status !== 'reconciled') {
              onInvoiceUpdate({ ...inv, status: 'reconciled', bankTransactionId: tx.id, reconciledAt: tx.reconciledAt });
            }
          }
        }
      }
    } finally {
      setMatching(false);
    }
  }

  function handleImported(result: ImportResult) {
    setTransactions(result.transactions);
    setShowImport(false);
    setImportBanner(result);
    for (const tx of result.transactions) {
      if (tx.state !== 'reconciled') continue;
      for (const invId of linkedInvoiceIds(tx)) {
        const inv = invoices.find((i) => i.id === invId);
        if (inv && inv.status !== 'reconciled') {
          onInvoiceUpdate({ ...inv, status: 'reconciled', bankTransactionId: tx.id, reconciledAt: tx.reconciledAt });
        }
      }
    }
  }

  function handleDrawerSave(updated: BankTransaction) {
    setTransactions((prev) => {
      const next = prev.map((t) => (t.id === updated.id ? updated : t));

      // Refund — also update linked debit
      if ((updated.state === 'refund' || updated.state === 'partial_refund') && updated.linkedTransactionId) {
        return next.map((t) =>
          t.id === updated.linkedTransactionId
            ? { ...t, linkedTransactionId: updated.id, state: 'reconciled' as const, reconciledAt: updated.reconciledAt }
            : t,
        );
      }
      // Reset refund — restore linked debit
      const prev_ = prev.find((t) => t.id === updated.id);
      if (
        (updated.state === 'revenue' || updated.state === 'unmatched') &&
        prev_?.linkedTransactionId &&
        (prev_?.state === 'refund' || prev_?.state === 'partial_refund')
      ) {
        return next.map((t) =>
          t.id === prev_.linkedTransactionId
            ? { ...t, linkedTransactionId: undefined, state: 'unmatched' as const, reconciledAt: undefined }
            : t,
        );
      }
      return next;
    });

    const isStillSettledElsewhere = (invId: string, updatedId: string) =>
      transactions.some((t) => t.id !== updatedId && (t.deductedInvoiceIds ?? []).includes(invId));

    if (updated.state === 'reconciled') {
      const prev = transactions.find((t) => t.id === updated.id);
      const prevIds = prev ? linkedInvoiceIds(prev) : [];
      const newIds  = linkedInvoiceIds(updated);
      for (const invId of newIds) {
        const inv = invoices.find((i) => i.id === invId);
        if (inv) onInvoiceUpdate({ ...inv, status: 'reconciled', bankTransactionId: updated.id, reconciledAt: updated.reconciledAt });
      }
      // Invoices dropped from the selection go back to pending
      for (const invId of prevIds.filter((x) => !newIds.includes(x))) {
        const inv = invoices.find((i) => i.id === invId);
        if (inv) onInvoiceUpdate({ ...inv, status: 'pending', bankTransactionId: undefined, reconciledAt: undefined });
      }
    } else if (updated.state === 'net_settlement') {
      for (const invId of updated.deductedInvoiceIds ?? []) {
        const inv = invoices.find((i) => i.id === invId);
        if (inv) {
          const existing = inv.settlementTransactionIds ?? [];
          const merged   = existing.includes(updated.id) ? existing : [...existing, updated.id];
          onInvoiceUpdate({
            ...inv, status: 'reconciled',
            bankTransactionId: inv.bankTransactionId ?? updated.id,
            reconciledAt: inv.reconciledAt ?? updated.reconciledAt,
            settlementTransactionIds: merged,
          });
        }
      }
      const prev = transactions.find((t) => t.id === updated.id);
      for (const prevId of prev?.deductedInvoiceIds ?? []) {
        if (!(updated.deductedInvoiceIds ?? []).includes(prevId)) {
          const inv = invoices.find((i) => i.id === prevId);
          if (!inv) continue;
          const remaining = (inv.settlementTransactionIds ?? []).filter((tid) => tid !== updated.id);
          if (remaining.length > 0) {
            onInvoiceUpdate({ ...inv, settlementTransactionIds: remaining, bankTransactionId: inv.bankTransactionId === updated.id ? remaining[0] : inv.bankTransactionId });
          } else if (!isStillSettledElsewhere(prevId, updated.id)) {
            onInvoiceUpdate({ ...inv, status: 'pending', bankTransactionId: undefined, reconciledAt: undefined, settlementTransactionIds: undefined });
          }
        }
      }
    } else if (updated.state === 'unmatched' || updated.state === 'recurring_cost' || updated.state === 'ignored' || updated.state === 'money_movement' || updated.state === 'non_deductible' || updated.state === 'revenue') {
      const prev = transactions.find((t) => t.id === updated.id);
      for (const invId of prev ? linkedInvoiceIds(prev) : []) {
        const inv = invoices.find((i) => i.id === invId);
        if (inv) onInvoiceUpdate({ ...inv, status: 'pending', bankTransactionId: undefined, reconciledAt: undefined });
      }
      for (const prevId of prev?.deductedInvoiceIds ?? []) {
        const inv = invoices.find((i) => i.id === prevId);
        if (!inv) continue;
        const remaining = (inv.settlementTransactionIds ?? []).filter((tid) => tid !== updated.id);
        if (remaining.length > 0) {
          onInvoiceUpdate({ ...inv, settlementTransactionIds: remaining, bankTransactionId: inv.bankTransactionId === updated.id ? remaining[0] : inv.bankTransactionId });
        } else if (!isStillSettledElsewhere(prevId, updated.id)) {
          onInvoiceUpdate({ ...inv, status: 'pending', bankTransactionId: undefined, reconciledAt: undefined, settlementTransactionIds: undefined });
        }
      }
    }

    setDrawerTx(null);
  }

  // Called when ReconcileDrawer creates or updates a settlement group
  function handleGroupSave(group: SettlementGroup | null, isNew: boolean) {
    if (!group) return;
    if (isNew) {
      setGroups((prev) => [group, ...prev]);
    } else {
      setGroups((prev) => prev.map((g) => (g.id === group.id ? group : g)));
    }
  }

  // Called by SettlementGroupDrawer when group is mutated or deleted
  function handleGroupUpdate(updated: SettlementGroup | null) {
    if (!updated) {
      setGroups((prev) => prev.filter((g) => g.id !== drawerGroup?.id));
      setDrawerGroup(null);
    } else {
      setGroups((prev) => prev.map((g) => (g.id === updated.id ? updated : g)));
      setDrawerGroup(updated);
    }
  }

  function handleTxUpdateFromGroup(tx: BankTransaction) {
    setTransactions((prev) => prev.map((t) => (t.id === tx.id ? tx : t)));
  }

  // "Not a match" — persist that the suggested match was dismissed so the list hint stops showing
  async function handleDismissSuggestion(tx: BankTransaction) {
    try {
      const res = await fetch(`/api/bank-transactions/${tx.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'dismiss_suggestion' }),
      });
      if (res.ok) {
        const updated = await res.json() as BankTransaction;
        setTransactions((prev) => prev.map((t) => (t.id === tx.id ? updated : t)));
      }
    } catch { /* non-fatal — the hint reappears on next load if this failed */ }
  }

  function handleInvoiceUpdateFromGroup(inv: SupplierInvoice) {
    onInvoiceUpdate(inv);
  }

  function handleToggleGroup(id: string) {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const periodRange = useMemo(() => getPeriodRange(period), [period]);

  const creditNoteIds = useMemo(
    () => new Set(invoices.filter((i) => i.documentType === 'credit_note').map((i) => i.id)),
    [invoices],
  );

  // Unmatched debits with a candidate invoice → the "Reconcilable" status (display only)
  const reconcilable = useMemo(() => findReconcilable(transactions, invoices), [transactions, invoices]);

  // Outgoing payments to known / whitelisted / repeat payees → colour-coded counterparty
  const payeeTags = useMemo(
    () => classifyPayees(transactions, invoices, knownSupplierInvoiceIds, costRules),
    [transactions, invoices, knownSupplierInvoiceIds, costRules],
  );

  // Period + search first; the Status chips count within this set
  const baseFiltered = useMemo(() => {
    let result = periodRange
      ? transactions.filter((t) => t.date >= periodRange.from && t.date <= periodRange.to)
      : transactions;

    const q = search.trim().toLowerCase();
    if (q) {
      const invById = new Map(invoices.map((i) => [i.id, i]));
      result = result.filter((t) => [
        t.counterpartyName, t.counterpartyAccount, t.variableSymbol, t.description, t.myDescription,
        t.ignoreNote, t.costNote, payeeTags.get(t.id)?.supplier,
        // Linked invoice — so "Homola" finds the laundry even where the bank says "PRANI A MANDLOVANI"
        ...linkedInvoiceIds(t).flatMap((id) => [invById.get(id)?.supplierName, invById.get(id)?.invoiceNumber]),
      ].some((v) => (v ?? '').toLowerCase().includes(q)));
    }
    return result;
  }, [transactions, invoices, periodRange, search, payeeTags]);

  const statusCounts = useMemo(() => {
    const counts = new Map<BankStatusKey, number>();
    for (const f of STATUS_FILTERS) {
      const rows = baseFiltered.filter((t) => matchesStatus(t, f.value, reconcilable, creditNoteIds));
      // Settlement groups count as groups (one list row each), not as their payments
      counts.set(f.value, f.value === 'grouped' ? new Set(rows.map((t) => t.settlementGroupId ?? t.id)).size : rows.length);
    }
    return counts;
  }, [baseFiltered, reconcilable, creditNoteIds]);

  const filtered = useMemo(() => {
    if (statuses.size === 0) return baseFiltered;
    return baseFiltered.filter((t) => [...statuses].some((s) => matchesStatus(t, s, reconcilable, creditNoteIds)));
  }, [baseFiltered, statuses, reconcilable, creditNoteIds]);

  function toggleStatus(s: BankStatusKey) {
    setStatuses((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });
  }

  // ── Summary stats — driven by the month cursor so the cards can browse history ─
  const monthPrefix = `${cursorYear}-${String(cursorMonth + 1).padStart(2, '0')}`;
  const yearStartC  = `${cursorYear}-01-01`;
  const yearEndC    = `${cursorYear}-12-31`;
  const monthLabel  = new Date(cursorYear, cursorMonth, 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  const nowRef       = new Date();
  const isCurrentMonth = cursorYear === nowRef.getFullYear() && cursorMonth === nowRef.getMonth();

  const debits  = transactions.filter((t) => t.direction === 'debit');
  const credits = transactions.filter((t) => t.direction === 'credit');

  const monthOut  = debits .filter((t) => t.date.startsWith(monthPrefix)).reduce((s, t) => s + t.amount, 0);
  const yearOut   = debits .filter((t) => t.date >= yearStartC && t.date <= yearEndC).reduce((s, t) => s + t.amount, 0);
  const monthIn   = credits.filter((t) => t.date.startsWith(monthPrefix)).reduce((s, t) => s + t.amount, 0);
  const yearIn    = credits.filter((t) => t.date >= yearStartC && t.date <= yearEndC).reduce((s, t) => s + t.amount, 0);

  const unmatchedCosts   = debits .filter((t) => t.state === 'unmatched').length;
  const groupCount       = groups.length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-gray-900">Bank Reconciliation</h2>
          <p className="text-sm text-gray-500 mt-0.5">Match bank payments to supplier invoices and incoming revenue</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => { void handleAutoMatch(); }}
            disabled={matching || unmatchedCosts === 0}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 text-gray-700 text-sm font-medium rounded-lg hover:bg-gray-50 disabled:opacity-50"
            title={unmatchedCosts === 0 ? 'No unmatched costs to process' : 'Re-run auto-matching against pending invoices'}
          >
            {matching
              ? <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
              : <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
            }
            Auto-match
          </button>
          <button
            onClick={() => setShowImport(true)}
            className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg hover:bg-indigo-700"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
            </svg>
            Import CSV
          </button>
        </div>
      </div>

      {/* Import result banner */}
      {importBanner && (
        <div className="flex items-start justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3 gap-3">
          <div className="flex items-start gap-2.5">
            <span className="w-2 h-2 rounded-full bg-green-500 flex-shrink-0 mt-1.5" />
            <div>
              <p className="text-sm font-medium text-green-800">Import complete</p>
              <p className="text-xs text-green-600 mt-0.5">
                {importBanner.imported} imported · {importBanner.duplicates} duplicates skipped · {importBanner.autoReconciled} auto-reconciled
                {importBanner.autoClassified ? ` · ${importBanner.autoClassified} auto-classified` : ''}
              </p>
            </div>
          </div>
          <button onClick={() => setImportBanner(null)} className="text-green-400 hover:text-green-600 flex-shrink-0">×</button>
        </div>
      )}

      {/* Auto-match result banner */}
      {matchBanner !== null && (
        <div className="flex items-start justify-between bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3 gap-3">
          <div className="flex items-start gap-2.5">
            <span className="w-2 h-2 rounded-full bg-indigo-500 flex-shrink-0 mt-1.5" />
            <div>
              <p className="text-sm font-medium text-indigo-800">Auto-match complete</p>
              <p className="text-xs text-indigo-600 mt-0.5">
                {matchBanner.total === 0
                  ? 'No confident matches found'
                  : [
                      matchBanner.invoices > 0 && `${matchBanner.invoices} payment${matchBanner.invoices !== 1 ? 's' : ''} → supplier invoices`,
                      matchBanner.payouts > 0 && `${matchBanner.payouts} OTA payout${matchBanner.payouts !== 1 ? 's' : ''} → ${matchBanner.settlements} settlement${matchBanner.settlements !== 1 ? 's' : ''}`,
                      matchBanner.issued > 0 && `${matchBanner.issued} incoming payment${matchBanner.issued !== 1 ? 's' : ''} → issued invoices`,
                      matchBanner.refunds > 0 && `${matchBanner.refunds} refund${matchBanner.refunds !== 1 ? 's' : ''} → credit notes`,
                      matchBanner.stripe > 0 && `${matchBanner.stripe} Stripe payout${matchBanner.stripe !== 1 ? 's' : ''} → settlements`,
                    ].filter(Boolean).join(' · ') || `${matchBanner.total} link${matchBanner.total !== 1 ? 's' : ''} made — reload to see details`}
              </p>
              {matchBanner.stripeToReview > 0 && (
                <p className="text-xs text-amber-700 mt-0.5">
                  {matchBanner.stripeToReview} Stripe payout{matchBanner.stripeToReview !== 1 ? 's need' : ' needs'} a look — open it and use the “Stripe payout” tab
                </p>
              )}
            </div>
          </div>
          <button onClick={() => setMatchBanner(null)} className="text-indigo-400 hover:text-indigo-600 flex-shrink-0">×</button>
        </div>
      )}

      {/* Month navigator — drives the month/year summary cards */}
      <div className="flex items-center gap-2">
        <button
          onClick={() => shiftMonth(-1)}
          className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50"
          title="Previous month"
        >‹</button>
        <span className="text-sm font-medium text-gray-700 w-28 text-center">{monthLabel}</span>
        <button
          onClick={() => shiftMonth(1)}
          className="w-7 h-7 flex items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50"
          title="Next month"
        >›</button>
        {!isCurrentMonth && (
          <button onClick={resetMonth} className="text-xs text-indigo-600 hover:text-indigo-700 ml-1">
            This month
          </button>
        )}
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">Out · {monthLabel}</p>
          <p className="text-lg font-semibold text-gray-800">{formatCurrency(monthOut)}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">Out · {cursorYear}</p>
          <p className="text-lg font-semibold text-gray-800">{formatCurrency(yearOut)}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">In · {monthLabel}</p>
          <p className="text-lg font-semibold text-green-700">{formatCurrency(monthIn)}</p>
        </div>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">In · {cursorYear}</p>
          <p className="text-lg font-semibold text-green-700">{formatCurrency(yearIn)}</p>
        </div>
        <button
          type="button"
          onClick={() => setStatuses(new Set<BankStatusKey>(['unmatched', 'reconcilable']))}
          className="text-left bg-white border border-gray-100 rounded-xl p-4 hover:border-amber-200 transition-colors"
          title="Show unmatched costs"
        >
          <p className="text-xs text-gray-500 mb-1">Unmatched costs</p>
          <p className={`text-lg font-semibold ${unmatchedCosts > 0 ? 'text-amber-600' : 'text-gray-800'}`}>{unmatchedCosts}</p>
          <p className="text-xs text-gray-400 mt-0.5">
            payments
            {reconcilable.size > 0 && <span className="text-fuchsia-600 font-medium"> · {reconcilable.size} reconcilable</span>}
          </p>
        </button>
        <div className="bg-white border border-gray-100 rounded-xl p-4">
          <p className="text-xs text-gray-500 mb-1">Settlement groups</p>
          <p className={`text-lg font-semibold ${groupCount > 0 ? 'text-violet-600' : 'text-gray-800'}`}>{groupCount}</p>
          <p className="text-xs text-gray-400 mt-0.5">active</p>
        </div>
      </div>

      {/* Period presets */}
      <div className="flex gap-1 p-1 bg-gray-100 rounded-xl w-fit">
        {PERIOD_PRESETS.map((p) => (
          <button
            key={p.value}
            onClick={() => setPeriod(p.value)}
            className={`px-3 py-1.5 rounded-lg text-sm transition-colors whitespace-nowrap ${
              period === p.value
                ? 'bg-white shadow-sm text-gray-900 font-medium'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>

      {/* Status filter — multi-select chips; none selected = every status */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold uppercase tracking-wide text-gray-400 mr-1">Status</span>
        <button
          onClick={() => setStatuses(new Set())}
          className={`px-3 py-1.5 rounded-full border text-sm transition-colors ${
            statuses.size === 0
              ? 'bg-indigo-50 border-indigo-300 text-indigo-800 font-medium'
              : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'
          }`}
        >
          All <span className="ml-1 text-xs text-gray-400 tabular-nums">{baseFiltered.length}</span>
        </button>
        {STATUS_FILTERS.map((f) => {
          const active = statuses.has(f.value);
          const count  = statusCounts.get(f.value) ?? 0;
          return (
            <button
              key={f.value}
              onClick={() => toggleStatus(f.value)}
              aria-pressed={active}
              title={active ? 'Click to remove from the filter' : 'Click to add to the filter'}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-sm transition-colors whitespace-nowrap ${
                active
                  ? 'bg-indigo-50 border-indigo-300 text-indigo-800 font-medium'
                  : `bg-white border-gray-200 text-gray-600 hover:border-gray-300 ${count === 0 ? 'opacity-50' : ''}`
              }`}
            >
              <span className={`w-2 h-2 rounded-full ${f.dot}`} />
              {f.label}
              <span className={`text-xs tabular-nums ${active ? 'text-indigo-500' : 'text-gray-400'}`}>{count}</span>
            </button>
          );
        })}
      </div>

      {/* Transaction list — search toolbar on top of the table */}
      <div className="bg-white border border-gray-100 rounded-xl overflow-hidden">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3 px-4 py-3 border-b border-gray-100">
          <div className="relative w-full lg:max-w-md">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 11a6 6 0 11-12 0 6 6 0 0112 0z" />
            </svg>
            <input
              type="search"
              placeholder="Search counterparty, supplier, VS, invoice no.…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setSearch(''); }}
              aria-label="Search transactions"
              className="w-full h-10 pl-9 pr-9 rounded-lg border border-gray-200 bg-gray-50 text-sm text-gray-800 placeholder:text-gray-400 focus:bg-white focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 [&::-webkit-search-cancel-button]:hidden"
            />
            {search && (
              <button
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-md text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                title="Clear search"
                aria-label="Clear search"
              >×</button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-500 lg:ml-auto">
            <span className="inline-flex items-center gap-1.5" title="Whitelisted, in the supplier registry, or paid before">
              <span className="w-3 h-3 rounded bg-sky-100 ring-1 ring-sky-300" /> Known supplier
            </span>
            <span className="inline-flex items-center gap-1.5" title="Matches a recurring-cost whitelist rule">
              <span className="w-3 h-3 rounded bg-blue-100 ring-1 ring-blue-300" /> Whitelisted recurring
            </span>
            <span className="inline-flex items-center gap-1.5" title="Not auto-matched, but a candidate invoice was found">
              <span className="w-3 h-3 rounded bg-fuchsia-100 ring-1 ring-fuchsia-300" /> Reconcilable
            </span>
            <span className="text-gray-400 tabular-nums">{filtered.length} shown</span>
          </div>
        </div>
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          </div>
        ) : (
          <BankTransactionList
            transactions={filtered}
            allTransactions={transactions}
            invoices={invoices}
            groups={groups}
            expandedGroups={expandedGroups}
            reconcilable={reconcilable}
            payeeTags={payeeTags}
            onSelect={setDrawerTx}
            onToggleGroup={handleToggleGroup}
            onOpenGroup={setDrawerGroup}
            onDismissSuggestion={handleDismissSuggestion}
          />
        )}
      </div>

      {/* Modals / drawers */}
      {showImport && (
        <BankImportModal onImported={handleImported} onClose={() => setShowImport(false)} />
      )}

      {drawerTx && (
        <ReconcileDrawer
          transaction={drawerTx}
          transactions={transactions}
          invoices={invoices}
          groups={groups}
          onSave={handleDrawerSave}
          onGroupSave={handleGroupSave}
          onClose={() => setDrawerTx(null)}
        />
      )}

      {drawerGroup && (
        <SettlementGroupDrawer
          group={drawerGroup}
          transactions={transactions}
          invoices={invoices}
          onClose={() => setDrawerGroup(null)}
          onGroupUpdate={handleGroupUpdate}
          onTxUpdate={handleTxUpdateFromGroup}
          onInvoiceUpdate={handleInvoiceUpdateFromGroup}
        />
      )}
    </div>
  );
}
