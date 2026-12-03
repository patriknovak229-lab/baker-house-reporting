import { describe, expect, it } from 'vitest';
import type { BankTransaction } from '@/types/bankTransaction';
import type { SupplierInvoice } from '@/types/supplierInvoice';
import type { BankCostRule } from '@/types/bankCostWhitelist';
import { classifyPayees, displayStatus, findReconcilable, matchesStatus } from './bankListStatus';

let seq = 0;
function debit(p: Partial<BankTransaction> & { date: string; amount: number }): BankTransaction {
  return { id: `tx${++seq}`, direction: 'debit', currency: 'CZK', state: 'unmatched', importedAt: '2026-10-01T00:00:00Z', ...p };
}
function invoice(p: Partial<SupplierInvoice> & { invoiceDate: string; amountCZK: number; supplierName: string }): SupplierInvoice {
  return {
    id: `inv${++seq}`, invoiceNumber: `N${seq}`, category: 'consumables', status: 'pending',
    sourceType: 'drive', createdAt: '2026-10-09T00:00:00Z', ...p,
  };
}
const LAUNDRY = { supplierName: 'Homola Pavel', supplierICO: '12345678' };
const ACCT = '377377203/0300';

describe('findReconcilable / matchesStatus', () => {
  // Invoice number on the payment = a suggestion, but two equal invoices keep Auto-match off
  const inv = invoice({ ...LAUNDRY, invoiceNumber: '202602364', invoiceDate: '2026-09-28', amountCZK: 5788 });
  const withCandidate = debit({ date: '2026-09-30', amount: 5788, variableSymbol: '202602364', counterpartyAccount: ACCT });
  const noCandidate = debit({ date: '2026-09-30', amount: 999, counterpartyName: 'Unknown shop' });
  const dismissed = { ...withCandidate, id: 'dismissed', suggestionDismissed: true };
  const reconcilable = findReconcilable([withCandidate, noCandidate, dismissed], [inv]);

  it('flags unmatched debits that have a candidate invoice, unless the hint was dismissed', () => {
    expect([...reconcilable.keys()]).toEqual([withCandidate.id]);
    expect(reconcilable.get(withCandidate.id)?.id).toBe(inv.id);
  });

  it('keeps Reconcilable and Unmatched disjoint', () => {
    const creditNotes = new Set<string>();
    expect(displayStatus(withCandidate, reconcilable)).toBe('reconcilable');
    expect(matchesStatus(withCandidate, 'reconcilable', reconcilable, creditNotes)).toBe(true);
    expect(matchesStatus(withCandidate, 'unmatched', reconcilable, creditNotes)).toBe(false);
    expect(matchesStatus(noCandidate, 'unmatched', reconcilable, creditNotes)).toBe(true);
    expect(matchesStatus(dismissed, 'unmatched', reconcilable, creditNotes)).toBe(true);
  });

  it('lists credit-note refunds under Refunds', () => {
    const cn = invoice({ ...LAUNDRY, documentType: 'credit_note', invoiceDate: '2026-09-01', amountCZK: -200, status: 'reconciled' });
    const refund: BankTransaction = { ...debit({ date: '2026-09-05', amount: 200 }), direction: 'credit', state: 'reconciled', invoiceIds: [cn.id] };
    expect(matchesStatus(refund, 'refund', new Map(), new Set([cn.id]))).toBe(true);
  });
});

describe('classifyPayees', () => {
  const rule: BankCostRule = {
    id: 'r1', label: 'Rent K201–203', costCategory: 'rent', counterpartyAccount: '5766081003/0800', createdAt: '2026-10-10',
  };

  it('tags whitelisted standing orders as recurring', () => {
    const rent = debit({ date: '2026-09-01', amount: 30000, counterpartyAccount: '5766081003/0800' });
    expect(classifyPayees([rent], [], new Set(), [rule]).get(rent.id)?.kind).toBe('recurring');
  });

  it('tags a payee that was matched to a supplier on another payment — not on its only payment', () => {
    const paidInv = invoice({ ...LAUNDRY, invoiceDate: '2026-08-01', amountCZK: 4000, status: 'reconciled' });
    const first = debit({ date: '2026-08-02', amount: 4000, counterpartyAccount: ACCT, state: 'reconciled', invoiceIds: [paidInv.id] });
    const next = debit({ date: '2026-09-02', amount: 5000, counterpartyAccount: ACCT });

    const onlyOne = classifyPayees([first], [paidInv], new Set(), []);
    expect(onlyOne.has(first.id)).toBe(false);

    const tags = classifyPayees([first, next], [paidInv], new Set(), []);
    expect(tags.get(next.id)).toMatchObject({ kind: 'known', supplier: 'Homola Pavel' });
    expect(tags.get(first.id)).toBeUndefined(); // `next` is unmatched, so it doesn't vouch for `first`
  });

  it('tags payments linked to a known supplier invoice and registry names; never credits', () => {
    const inv = invoice({ ...LAUNDRY, invoiceDate: '2026-08-01', amountCZK: 4000, status: 'reconciled' });
    const linked = debit({ date: '2026-08-02', amount: 4000, state: 'reconciled', invoiceIds: [inv.id] });
    const ikea = debit({ date: '2026-08-03', amount: 1200, counterpartyName: 'IKEA BRNO OD' });
    const credit: BankTransaction = { ...debit({ date: '2026-08-04', amount: 900, counterpartyName: 'IKEA BRNO OD' }), direction: 'credit', state: 'revenue' };
    const tags = classifyPayees([linked, ikea, credit], [inv], new Set([inv.id]), []);
    expect(tags.get(linked.id)?.kind).toBe('known');
    expect(tags.get(ikea.id)?.supplier).toBe('IKEA Česká republika, s.r.o.');
    expect(tags.has(credit.id)).toBe(false);
  });
});
