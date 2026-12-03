'use client';
import { useState, useMemo } from 'react';
import type { BankTransaction } from '@/types/bankTransaction';
import { IGNORE_CATEGORIES, RECURRING_COST_CATEGORIES } from '@/types/bankTransaction';
import type { SupplierInvoice } from '@/types/supplierInvoice';
import type { SettlementGroup } from '@/types/settlementGroup';
import { formatCurrency, formatMonthDate } from '@/utils/formatters';
import { type BankStatusKey, type PayeeTag, displayStatus } from '@/utils/bankListStatus';

type SortCol = 'date' | 'counterparty' | 'amount';
type SortDir = 'asc' | 'desc';

interface Props {
  transactions: BankTransaction[];
  allTransactions: BankTransaction[];
  invoices: SupplierInvoice[];
  groups: SettlementGroup[];
  expandedGroups: Set<string>;
  /** Unmatched debits with a candidate invoice (tx id → invoice) — the "Reconcilable" rows */
  reconcilable: Map<string, SupplierInvoice>;
  /** Outgoing payments to known / whitelisted / repeat payees (tx id → why) */
  payeeTags: Map<string, PayeeTag>;
  onSelect: (tx: BankTransaction) => void;
  onToggleGroup: (id: string) => void;
  onOpenGroup: (group: SettlementGroup) => void;
  onDismissSuggestion?: (tx: BankTransaction) => void;
}

const STATE_BADGE: Record<BankStatusKey, { label: string; className: string }> = {
  unmatched:      { label: 'Unmatched',      className: 'bg-amber-100 text-amber-700'    },
  reconcilable:   { label: '✦ Reconcilable', className: 'bg-fuchsia-100 text-fuchsia-700 ring-1 ring-fuchsia-300' },
  reconciled:     { label: 'Reconciled',     className: 'bg-green-100 text-green-700'    },
  recurring_cost: { label: 'Recurring cost', className: 'bg-blue-100 text-blue-700'      },
  ignored:        { label: 'Ignored',        className: 'bg-gray-100 text-gray-500'      },
  non_deductible: { label: 'Non-deductible', className: 'bg-rose-100 text-rose-600'      },
  revenue:        { label: 'Revenue',        className: 'bg-indigo-100 text-indigo-600'  },
  refund:         { label: 'Refund',         className: 'bg-teal-100 text-teal-700'      },
  partial_refund: { label: 'Part. refund',   className: 'bg-teal-50 text-teal-600'       },
  net_settlement: { label: 'Net settlement', className: 'bg-cyan-100 text-cyan-700'      },
  grouped:        { label: 'Settlement',     className: 'bg-violet-100 text-violet-700'  },
  money_movement: { label: 'Money movement', className: 'bg-slate-200 text-slate-700'    },
};

function getRevenueBadgeInfo(tx: { state: string; revenueInvoiceId?: string }): { label: string; className: string } | null {
  if (!tx.revenueInvoiceId) return null;
  if (tx.state === 'reconciled') return STATE_BADGE.reconciled;
  return { label: 'Revenue (linked)', className: 'bg-indigo-200 text-indigo-700' };
}

/** Small "auto" chip on links made by the Auto-match button; the tooltip says why */
function AutoTag({ reason }: { reason?: string }) {
  if (!reason) return null;
  return (
    <span className="ml-1.5 px-1.5 py-px rounded bg-indigo-50 text-indigo-500 text-[10px] font-medium align-middle"
      title={`Auto-matched: ${reason}`}>auto</span>
  );
}

function SortIcon({ col, active, dir }: { col: SortCol; active: SortCol; dir: SortDir }) {
  if (col !== active) return <span className="ml-1 text-gray-300">↕</span>;
  return <span className="ml-1 text-indigo-500">{dir === 'asc' ? '↑' : '↓'}</span>;
}

type DisplayRow =
  | { type: 'group_header'; group: SettlementGroup; groupTxs: BankTransaction[] }
  | { type: 'transaction'; tx: BankTransaction; inGroup: boolean };

export default function BankTransactionList({
  transactions, allTransactions, invoices, groups, expandedGroups, reconcilable, payeeTags,
  onSelect, onToggleGroup, onOpenGroup, onDismissSuggestion,
}: Props) {
  const [sortCol, setSortCol] = useState<SortCol>('date');
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  function toggleSort(col: SortCol) {
    if (sortCol === col) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortCol(col); setSortDir('desc'); }
  }

  const sorted = useMemo(() => {
    const arr = [...transactions];
    arr.sort((a, b) => {
      let cmp = 0;
      if (sortCol === 'date')              cmp = a.date.localeCompare(b.date);
      else if (sortCol === 'counterparty') cmp = (a.counterpartyName ?? '').localeCompare(b.counterpartyName ?? '');
      else if (sortCol === 'amount')       cmp = a.amount - b.amount;
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return arr;
  }, [transactions, sortCol, sortDir]);

  // Build display rows: inject group_header rows and collapse grouped txs when unexpanded
  const displayRows = useMemo((): DisplayRow[] => {
    const groupMap = new Map(groups.map((g) => [g.id, g]));
    const seenGroupIds = new Set<string>();
    const rows: DisplayRow[] = [];

    for (const tx of sorted) {
      if (tx.state === 'grouped' && tx.settlementGroupId) {
        const gid   = tx.settlementGroupId;
        const group = groupMap.get(gid);
        if (!group) {
          // Group missing — show as plain row
          rows.push({ type: 'transaction', tx, inGroup: false });
          continue;
        }
        if (!seenGroupIds.has(gid)) {
          seenGroupIds.add(gid);
          const groupTxs = allTransactions.filter((t) => group.transactionIds.includes(t.id));
          rows.push({ type: 'group_header', group, groupTxs });
        }
        if (expandedGroups.has(gid)) {
          rows.push({ type: 'transaction', tx, inGroup: true });
        }
        // If collapsed — skip individual row
      } else {
        rows.push({ type: 'transaction', tx, inGroup: false });
      }
    }
    return rows;
  }, [sorted, groups, allTransactions, expandedGroups]);

  if (displayRows.length === 0) {
    return (
      <div className="text-center py-16 text-gray-400 text-sm">
        No transactions match — try adjusting your filters.
      </div>
    );
  }

  const invoiceMap = new Map(invoices.map((inv) => [inv.id, inv]));
  const txMap      = new Map(allTransactions.map((t) => [t.id, t]));

  const thClass = 'px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wide select-none cursor-pointer hover:text-gray-700 whitespace-nowrap';

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-100">
            <th className={`text-left ${thClass}`} onClick={() => toggleSort('date')}>
              Date <SortIcon col="date" active={sortCol} dir={sortDir} />
            </th>
            <th className={`text-left ${thClass}`} onClick={() => toggleSort('counterparty')}>
              Counterparty <SortIcon col="counterparty" active={sortCol} dir={sortDir} />
            </th>
            <th className={`text-right ${thClass}`} onClick={() => toggleSort('amount')}>
              Amount <SortIcon col="amount" active={sortCol} dir={sortDir} />
            </th>
            <th className={`text-left ${thClass} hidden sm:table-cell`}>VS</th>
            <th className={`text-left ${thClass} hidden md:table-cell`}>Linked to</th>
            <th className={`text-left ${thClass}`}>Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-50">
          {displayRows.map((row, i) => {
            if (row.type === 'group_header') {
              const { group, groupTxs } = row;
              const cumulative     = groupTxs.reduce((s, t) => s + t.amount, 0);
              const isExpanded     = expandedGroups.has(group.id);
              const invoiceCount   = group.invoiceIds.length;
              return (
                <tr key={`group-${group.id}`} className="bg-violet-50 hover:bg-violet-100 transition-colors cursor-pointer">
                  {/* Chevron + name */}
                  <td className="px-4 py-3" colSpan={1}>
                    <button
                      onClick={(e) => { e.stopPropagation(); onToggleGroup(group.id); }}
                      className="text-violet-500 hover:text-violet-700 mr-2 text-base leading-none"
                    >
                      {isExpanded ? '▾' : '▸'}
                    </button>
                  </td>
                  <td
                    className="px-2 py-3 cursor-pointer"
                    colSpan={2}
                    onClick={() => onOpenGroup(group)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-violet-800 truncate">{group.name}</p>
                        <p className="text-xs text-violet-500">
                          {groupTxs.length} payment{groupTxs.length !== 1 ? 's' : ''}
                        </p>
                      </div>
                      <p className="text-sm font-bold text-green-700 whitespace-nowrap">
                        +{formatCurrency(cumulative)}
                      </p>
                    </div>
                  </td>
                  <td className="px-4 py-3 hidden sm:table-cell" onClick={() => onOpenGroup(group)} />
                  <td className="px-4 py-3 hidden md:table-cell" onClick={() => onOpenGroup(group)}>
                    {invoiceCount > 0 ? (
                      <span className="text-xs text-violet-600 font-medium">
                        {invoiceCount} invoice{invoiceCount !== 1 ? 's' : ''} attached
                      </span>
                    ) : (
                      <span className="text-xs text-amber-500 font-medium">No invoices</span>
                    )}
                  </td>
                  <td className="px-4 py-3" onClick={() => onOpenGroup(group)}>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-violet-100 text-violet-700">
                      Settlement group
                    </span>
                  </td>
                </tr>
              );
            }

            // Normal transaction row
            const { tx, inGroup } = row;
            const badge = STATE_BADGE[displayStatus(tx, reconcilable)];
            const candidate = reconcilable.get(tx.id);
            const payee     = payeeTags.get(tx.id);
            const linkedInvoiceIdList = tx.invoiceIds?.length ? tx.invoiceIds : (tx.invoiceId ? [tx.invoiceId] : []);
            const linkedInvoices = linkedInvoiceIdList
              .map((invId) => invoiceMap.get(invId))
              .filter((inv): inv is SupplierInvoice => !!inv);
            const linkedInvoice = linkedInvoices[0];
            const linkedTx      = tx.linkedTransactionId ? txMap.get(tx.linkedTransactionId) : undefined;
            const ignoreCat     = tx.ignoreCategory
              ? IGNORE_CATEGORIES.find((c) => c.id === tx.ignoreCategory)?.label
              : undefined;
            const costCat       = tx.costCategory
              ? RECURRING_COST_CATEGORIES.find((c) => c.id === tx.costCategory)?.label
              : undefined;

            // An incoming refund settling supplier credit note(s) — shown as a refund, not revenue
            const isCreditNoteRefund = tx.direction === 'credit' && linkedInvoices.length > 0
              && linkedInvoices.every((inv) => inv.documentType === 'credit_note');
            const revenueBadgeOverride = isCreditNoteRefund ? STATE_BADGE.refund : getRevenueBadgeInfo(tx);

            return (
              <tr
                key={tx.id}
                onClick={() => onSelect(tx)}
                className={`cursor-pointer transition-colors ${
                  candidate ? 'bg-fuchsia-50/50 hover:bg-fuchsia-50' : `hover:bg-gray-50 ${inGroup ? 'bg-violet-50/30' : ''}`
                }`}
              >
                <td className={`px-4 py-3 text-gray-600 whitespace-nowrap ${inGroup ? 'pl-10' : ''} ${
                  candidate ? 'shadow-[inset_3px_0_0_var(--color-fuchsia-400)]' : ''
                }`}>
                  {formatMonthDate(tx.date)}
                </td>
                <td className="px-4 py-3 max-w-[240px]">
                  {/* When the bank gives no counterparty name (standing orders, transfers),
                      fall back to the payment purpose so the row isn't just "—".
                      Known / whitelisted payees get a coloured chip (legend above the table). */}
                  <p className="truncate text-gray-800 leading-6" title={payee?.reason}>
                    <span className={
                      payee?.kind === 'recurring' ? 'px-1.5 py-0.5 rounded-md bg-blue-50 ring-1 ring-blue-200 text-blue-950'
                      : payee ? 'px-1.5 py-0.5 rounded-md bg-sky-50 ring-1 ring-sky-200 text-sky-950'
                      : ''
                    }>
                      {payee?.kind === 'recurring' && <span className="mr-1 text-blue-500" aria-hidden>↻</span>}
                      {tx.counterpartyName || tx.description || tx.myDescription || '—'}
                    </span>
                  </p>
                  {tx.counterpartyAccount && (
                    <p className="text-xs text-gray-400 truncate">{tx.counterpartyAccount}</p>
                  )}
                  {/* Payment purpose from CSV cols O ("Popis pro mě") / P ("Zpráva pro příjemce") —
                      shown as a hint here so you can look the invoice up without opening the row. */}
                  {tx.counterpartyName && (tx.description || tx.myDescription) && (
                    <p className="text-xs text-gray-500 truncate" title={tx.description || tx.myDescription || ''}>
                      {tx.description || tx.myDescription}
                    </p>
                  )}
                </td>
                <td className="px-4 py-3 text-right whitespace-nowrap font-medium">
                  <span className={tx.direction === 'debit' ? 'text-gray-800' : 'text-green-600'}>
                    {tx.direction === 'debit' ? '−' : '+'}{formatCurrency(tx.amount)}
                  </span>
                  {tx.originalCurrency && tx.originalAmount != null && (
                    <p className="text-xs text-gray-400 mt-0.5">
                      {tx.direction === 'debit' ? '−' : '+'}{tx.originalAmount.toLocaleString('cs-CZ', { style: 'currency', currency: tx.originalCurrency, maximumFractionDigits: 2 })}
                    </p>
                  )}
                </td>
                <td className="px-4 py-3 text-gray-500 hidden sm:table-cell">
                  {tx.variableSymbol ?? '—'}
                </td>
                <td className="px-4 py-3 hidden md:table-cell">
                  {tx.state === 'net_settlement' ? (
                    <span className="text-xs text-cyan-700">
                      {(tx.deductedInvoiceIds?.length ?? 0)} fee{(tx.deductedInvoiceIds?.length ?? 0) !== 1 ? 's' : ''} deducted
                      {tx.grossAmount != null && <span className="text-gray-400"> · gross {formatCurrency(tx.grossAmount)}</span>}
                    </span>
                  ) : tx.state === 'grouped' && tx.settlementGroupId ? (
                    <span className="text-xs text-violet-600 font-medium">
                      {groups.find((g) => g.id === tx.settlementGroupId)?.name ?? 'Settlement group'}
                      <AutoTag reason={tx.autoMatchReason} />
                    </span>
                  ) : tx.revenueInvoiceId ? (
                    <span className="text-xs text-indigo-600 font-medium">
                      Revenue invoice linked
                      <AutoTag reason={tx.autoMatchReason} />
                    </span>
                  ) : isCreditNoteRefund ? (
                    <span className="text-xs text-teal-700"
                      title={linkedInvoices.map((inv) => `${inv.invoiceNumber}${inv.originalInvoiceNumber ? ` (for #${inv.originalInvoiceNumber})` : ''}`).join('\n')}>
                      Refund · credit note {linkedInvoices.map((inv) => inv.invoiceNumber).join(', ')} · {linkedInvoices[0].supplierName}
                      <AutoTag reason={tx.autoMatchReason} />
                    </span>
                  ) : linkedInvoices.length > 1 ? (
                    <span className="text-xs text-gray-700"
                      title={linkedInvoices.map((inv) => `${inv.invoiceNumber} · ${inv.supplierName}`).join('\n')}>
                      {linkedInvoices.length} invoices · {linkedInvoices[0].supplierName}
                    </span>
                  ) : linkedInvoice ? (
                    <span className="text-xs text-gray-700">
                      {linkedInvoice.invoiceNumber} · {linkedInvoice.supplierName}
                      {tx.state === 'reconciled' && <AutoTag reason={tx.autoMatchReason} />}
                    </span>
                  ) : linkedTx ? (
                    <span className="text-xs text-teal-700">
                      {linkedTx.counterpartyName ?? '—'} · {formatCurrency(linkedTx.amount)}
                    </span>
                  ) : candidate ? (
                    // Not auto-matched, but a candidate invoice exists — opening the row pre-selects it
                    <span className="inline-flex items-center gap-1 max-w-full rounded-md border border-dashed border-fuchsia-300 bg-fuchsia-50 pl-2 pr-1 py-0.5 text-xs text-fuchsia-800"
                      title={`Candidate invoice — open the row to confirm the match\n${candidate.supplierName} · ${candidate.invoiceNumber} · ${formatMonthDate(candidate.invoiceDate)}`}>
                      <span aria-hidden>✦</span>
                      <span className="truncate">
                        <span className="font-medium">{candidate.invoiceNumber}</span> · {candidate.supplierName}
                        <span className="text-fuchsia-500"> · {formatCurrency(candidate.amountCZK)}</span>
                      </span>
                      {onDismissSuggestion && (
                        <button
                          onClick={(e) => { e.stopPropagation(); onDismissSuggestion(tx); }}
                          className="ml-0.5 w-4 h-4 flex-shrink-0 flex items-center justify-center rounded text-fuchsia-300 hover:text-red-500 hover:bg-white"
                          title="Not a match — hide"
                          aria-label="Not a match — hide"
                        >×</button>
                      )}
                    </span>
                  ) : tx.state === 'recurring_cost' ? (
                    <span className="text-xs text-blue-600">{costCat ?? 'Recurring'}{tx.costNote ? ` · ${tx.costNote}` : ''}</span>
                  ) : ignoreCat ? (
                    <span className="text-xs text-gray-400">{ignoreCat}{tx.ignoreNote ? ` · ${tx.ignoreNote}` : ''}</span>
                  ) : tx.ignoreNote ? (
                    <span className="text-xs text-gray-400">{tx.ignoreNote}</span>
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${revenueBadgeOverride ? revenueBadgeOverride.className : badge.className}`}>
                    {revenueBadgeOverride ? revenueBadgeOverride.label : badge.label}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
