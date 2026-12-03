import { describe, expect, it } from 'vitest';
import type { BankTransaction } from '@/types/bankTransaction';
import { findMoneyMovements, ownAccountReason } from './ownAccountMovement';

let seq = 0;
const tx = (p: Partial<BankTransaction>): BankTransaction => ({
  id: `t${++seq}`, date: '2026-11-13', amount: 60000, direction: 'credit', currency: 'CZK',
  state: 'revenue', importedAt: '2026-12-01T00:00:00Z', ...p,
});

describe('own-account money movements', () => {
  it('recognises the savings account and the company name', () => {
    expect(ownAccountReason(tx({ counterpartyAccount: '114546730/0100' }))).toMatch(/own account/);
    expect(ownAccountReason(tx({ counterpartyName: 'TRUTHSEEKER s.r.o.' }))).toMatch(/own company name/);
    expect(ownAccountReason(tx({ counterpartyAccount: '377377203/0300', counterpartyName: 'Homola' }))).toBeNull();
  });

  it('labels only open rows', () => {
    const own = { counterpartyAccount: '114546730/0100', counterpartyName: 'TRUTHSEEKER s.r.o.' };
    const rows = [
      tx({ ...own }),                                                            // open credit → yes
      tx({ ...own, direction: 'debit', state: 'unmatched' }),                    // open debit → yes
      tx({ ...own, direction: 'debit', state: 'ignored', ignoreCategory: 'transfer' }), // plain transfer → yes
      tx({ ...own, direction: 'debit', state: 'ignored', ignoreCategory: 'tax' }),      // other ignore → no
      tx({ ...own, state: 'reconciled', revenueInvoiceId: 'r1' }),               // linked → no
      tx({ ...own, state: 'money_movement' }),                                   // already → no
      tx({ counterpartyName: 'Booking.com' }),                                   // not ours → no
    ];
    expect(findMoneyMovements(rows).map((m) => m.tx.id)).toEqual([rows[0].id, rows[1].id, rows[2].id]);
  });
});
