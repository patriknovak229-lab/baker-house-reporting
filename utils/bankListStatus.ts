/**
 * Display-only helpers for the Bank tab list: the derived "Reconcilable" status
 * and the known-payee colour coding. Pure and read-only — nothing here changes a
 * transaction's stored state, any link, or a matching rule (that all lives in
 * bankInvoiceMatch / the reconcile routes).
 */
import type { BankTransaction, BankTransactionState } from '@/types/bankTransaction';
import type { SupplierInvoice } from '@/types/supplierInvoice';
import type { BankCostRule } from '@/types/bankCostWhitelist';
import { matchesCostRule } from '@/types/bankCostWhitelist';
import { counterpartyKeys, findSuggestion, learnCounterparties } from '@/utils/bankInvoiceMatch';
import { findKnownSupplier } from '@/utils/supplierRegistry';

/** What the Status filter and badge show: the stored state, plus "reconcilable". */
export type BankStatusKey = BankTransactionState | 'reconcilable';

/** All supplier invoices linked to a debit (single legacy id or split-delivery array). */
export function linkedInvoiceIds(tx: BankTransaction): string[] {
  if (tx.invoiceIds && tx.invoiceIds.length > 0) return tx.invoiceIds;
  return tx.invoiceId ? [tx.invoiceId] : [];
}

/**
 * Unmatched debits that have a candidate invoice — Auto-match didn't take them
 * (not confident enough), but the reconcile drawer pre-selects this invoice.
 * A dismissed hint ("Not a match") drops the row back to plain Unmatched.
 */
export function findReconcilable(
  transactions: BankTransaction[],
  invoices: SupplierInvoice[],
): Map<string, SupplierInvoice> {
  const memory = learnCounterparties(transactions, invoices);
  const out = new Map<string, SupplierInvoice>();
  for (const tx of transactions) {
    if (tx.direction !== 'debit' || tx.state !== 'unmatched' || tx.suggestionDismissed) continue;
    const candidate = findSuggestion(tx, invoices, memory);
    if (candidate) out.set(tx.id, candidate);
  }
  return out;
}

/** An incoming refund that settles supplier credit note(s) — listed under Refunds too. */
export function isCreditNoteRefund(tx: BankTransaction, creditNoteIds: Set<string>): boolean {
  return tx.direction === 'credit' && tx.state === 'reconciled'
    && linkedInvoiceIds(tx).some((id) => creditNoteIds.has(id));
}

/** The single status a row shows in the Status column. */
export function displayStatus(tx: BankTransaction, reconcilable: Map<string, unknown>): BankStatusKey {
  return reconcilable.has(tx.id) ? 'reconcilable' : tx.state;
}

/** Does a row belong under one Status-filter chip? */
export function matchesStatus(
  tx: BankTransaction,
  key: BankStatusKey,
  reconcilable: Map<string, unknown>,
  creditNoteIds: Set<string>,
): boolean {
  if (key === 'reconcilable') return reconcilable.has(tx.id);
  if (key === 'unmatched') return tx.state === 'unmatched' && !reconcilable.has(tx.id);
  if (key === 'refund') return tx.state === 'refund' || isCreditNoteRefund(tx, creditNoteIds);
  return tx.state === key;
}

// ── Known-payee colour coding ────────────────────────────────────────────────

export interface PayeeTag {
  /** recurring = a whitelisted standing order (rent, parking); known = a supplier we've dealt with */
  kind: 'recurring' | 'known';
  /** Supplier the payee is known as, when we can tell */
  supplier?: string;
  /** Tooltip: why the payee counts as known */
  reason: string;
}

/**
 * Tag outgoing payments whose payee is known, strongest signal first:
 *  1. a recurring-cost whitelist rule (or the row is already a recurring cost);
 *  2. a linked invoice from a known supplier (same set as the Costs tab chips:
 *     whitelisted, in the supplier registry, or 2+ invoices);
 *  3. the same bank account / merchant name was reconciled to a supplier on
 *     ANOTHER payment (a repeat payee — useful on unmatched rows, where the
 *     invoice is usually just not imported yet);
 *  4. the bank's counterparty name matches the supplier registry (IKEA, Alza…).
 * Incoming payments are never tagged — guests and OTAs aren't suppliers.
 */
export function classifyPayees(
  transactions: BankTransaction[],
  invoices: SupplierInvoice[],
  knownInvoiceIds: Set<string>,
  costRules: BankCostRule[],
): Map<string, PayeeTag> {
  const invById = new Map(invoices.map((i) => [i.id, i]));
  const linkedOf = (tx: BankTransaction) => linkedInvoiceIds(tx)
    .map((id) => invById.get(id))
    .filter((i): i is SupplierInvoice => !!i);

  // counterparty key → supplier name → number of reconciled debits
  const seen = new Map<string, Map<string, number>>();
  for (const tx of transactions) {
    if (tx.direction !== 'debit' || tx.state !== 'reconciled') continue;
    const names = new Set(linkedOf(tx).map((i) => i.supplierName));
    if (names.size === 0) continue;
    for (const key of counterpartyKeys(tx)) {
      const bySupplier = seen.get(key) ?? new Map<string, number>();
      for (const name of names) bySupplier.set(name, (bySupplier.get(name) ?? 0) + 1);
      seen.set(key, bySupplier);
    }
  }

  const tags = new Map<string, PayeeTag>();
  for (const tx of transactions) {
    if (tx.direction !== 'debit') continue;

    const rule = costRules.find((r) => matchesCostRule(tx, r));
    if (rule || tx.state === 'recurring_cost') {
      tags.set(tx.id, { kind: 'recurring', reason: rule ? `Whitelisted recurring payment · ${rule.label}` : 'Recurring cost' });
      continue;
    }

    const linked = linkedOf(tx);
    const knownInv = linked.find((i) => knownInvoiceIds.has(i.id));
    if (knownInv) {
      tags.set(tx.id, { kind: 'known', supplier: knownInv.supplierName, reason: `Known supplier · ${knownInv.supplierName}` });
      continue;
    }

    // Repeat payee — count only OTHER payments (a reconciled row counted itself above)
    const ownNames = tx.state === 'reconciled' ? new Set(linked.map((i) => i.supplierName)) : new Set<string>();
    let best: { name: string; n: number } | null = null;
    for (const key of counterpartyKeys(tx)) {
      for (const [name, n] of seen.get(key) ?? []) {
        const others = n - (ownNames.has(name) ? 1 : 0);
        if (others > 0 && (!best || others > best.n)) best = { name, n: others };
      }
    }
    if (best) {
      tags.set(tx.id, {
        kind: 'known', supplier: best.name,
        reason: `Repeat payee · ${best.n} other payment${best.n !== 1 ? 's' : ''} matched to ${best.name}`,
      });
      continue;
    }

    const registry = findKnownSupplier(tx.counterpartyName, null);
    if (registry) tags.set(tx.id, { kind: 'known', supplier: registry.name, reason: `Known supplier · ${registry.name}` });
  }
  return tags;
}
