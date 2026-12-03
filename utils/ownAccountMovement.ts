/**
 * Money movements between the company's own accounts (operating ⇄ savings).
 * They move liquidity, not value — no revenue, no cost, no VAT — so they are
 * labelled `money_movement` and kept out of every statement.
 *
 * Recognition (used by the Auto-match button and the CSV import):
 *   - the counterparty account is one of our own accounts, or
 *   - the counterparty name is the company itself ("TRUTHSEEKER s.r.o.").
 * Only open rows are touched: unmatched debits, uncategorised credits, and debits
 * someone already ignored as a plain "Account transfer". Anything linked to an
 * invoice, settlement or refund stays as it is.
 */
import type { BankTransaction } from '@/types/bankTransaction';

/** Our own bank accounts other than the one the statements come from. */
export const OWN_ACCOUNTS = ['114546730/0100'] as const; // KB savings account

/** The company's name as banks print it on transfers. */
const OWN_NAME = 'truthseeker';

const normAccount = (a: string) => a.replace(/\s+/g, '').replace(/^0+/, '').toLowerCase();
const normName = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Why this row is a movement between own accounts, or null when it isn't one. */
export function ownAccountReason(tx: BankTransaction): string | null {
  const acc = tx.counterpartyAccount ? normAccount(tx.counterpartyAccount) : '';
  if (acc && OWN_ACCOUNTS.some((a) => normAccount(a) === acc)) return `own account ${tx.counterpartyAccount}`;
  if (tx.counterpartyName && normName(tx.counterpartyName).includes(OWN_NAME)) return `own company name "${tx.counterpartyName}"`;
  return null;
}

/** Rows Auto-match may relabel — nothing that is already linked to something. */
function isOpen(tx: BankTransaction): boolean {
  if (tx.revenueInvoiceId || tx.settlementGroupId || tx.linkedTransactionId) return false;
  if (tx.invoiceId || (tx.invoiceIds?.length ?? 0) > 0 || (tx.deductedInvoiceIds?.length ?? 0) > 0) return false;
  if (tx.direction === 'debit') return tx.state === 'unmatched' || (tx.state === 'ignored' && tx.ignoreCategory === 'transfer');
  return tx.state === 'revenue';
}

export function findMoneyMovements(transactions: BankTransaction[]): { tx: BankTransaction; reason: string }[] {
  const out: { tx: BankTransaction; reason: string }[] = [];
  for (const tx of transactions) {
    if (!isOpen(tx)) continue;
    const why = ownAccountReason(tx);
    if (why) out.push({ tx, reason: `money movement · ${why}` });
  }
  return out;
}

/** The patch that labels a row as a money movement (shared by drawer action + auto-match). */
export function moneyMovementPatch(now: string, reason?: string, note?: string): Partial<BankTransaction> {
  return {
    state: 'money_movement',
    ignoreCategory: undefined,
    ignoreNote: note || undefined,
    costCategory: undefined,
    costNote: undefined,
    reconciledAt: now,
    ignoredAt: undefined,
    autoMatchReason: reason,
  };
}
