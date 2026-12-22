'use client';
/**
 * Invoices & payments for one agreement — always shown under the stays once
 * the client can be invoiced (or has invoices); the "Invoices" pill in the
 * header jumps here.
 *
 * Top: where the client stands — booked in Beds24, invoiced, paid,
 * outstanding / overdue, not invoiced yet (utils/corporateBilling.ts) — and
 * anything that needs a hand: a stay whose invoiced total no longer matches
 * Beds24, a scheduled invoice with nothing left to bill.
 * Then every invoice of the agreement with its state and actions (preview,
 * PDF, Drive, send / resend, mark paid, void; reschedule or cancel while
 * scheduled). Issued PDFs are filed to Drive on issue/send; ones the cron
 * issued are filed when this panel or the Corporate tab next loads.
 * Below, two ways to make new ones:
 *
 *   Monthly schedule — one invoice per calendar month of the stays. Issue
 *     timing + due rule fill in each month's dates, every date stays editable,
 *     and the daily cron (09:00 UTC = 10:00 Prague) issues + emails each on its issue date.
 *   Ad hoc — one invoice over any range of nights: send now, issue only, or
 *     schedule for a date.
 *
 * Amounts in the forms are previews from the server (live Beds24 bookings
 * when readable). A scheduled invoice's amount is only fixed when it's issued.
 */
import { forwardRef, useCallback, useEffect, useMemo, useState } from 'react';
import {
  DUE_RULE_PRESETS,
  ISSUE_TIMING_PRESETS,
  daysPastDue,
  describeDueRule,
  dueDateFor,
  firstDayOfMonth,
  issueDateFor,
  lastDayOfMonth,
  monthLabel,
  monthsWithNights,
  needsPaymentCheck,
  overlappingInvoice,
  type CorporateInvoice,
  type DueRule,
  type InvoicePreview,
} from '@/utils/corporateInvoice';
import { addDays } from '@/utils/corporateSchedule';
import { countsTowardsAgreement, formatStayDate, type AgreementDetail } from '@/utils/corporateShared';
import type { AgreementBilling } from '@/utils/corporateBilling';
import { pragueToday } from '@/utils/periodUtils';
import { InvoiceStatusBadge, smallInputCls, inputCls, Field } from './ui';
import {
  czkExact,
  downloadInvoicePdf,
  fileMissingInvoicesToDrive,
  invoiceAction,
  invoiceDate,
  openInvoiceHtml,
  type InvoiceAction,
} from './invoiceApi';

interface Props {
  agreement: AgreementDetail;
  /** May act on invoices (send, mark paid, void…). */
  canEdit: boolean;
  /** May make new ones — the billing details are complete. */
  canCreate: boolean;
  /** The agreement's invoices, loaded by the agreement panel; null while loading. */
  invoices: CorporateInvoice[] | null;
  loadError: string | null;
  /** Re-read the invoices (after any action here). */
  onReload: () => Promise<void>;
  /** Roll-up of stays × invoices; null until the invoices are in. */
  billing: AgreementBilling | null;
  /** Open straight on a form — e.g. "Schedule the missing invoice" after Add reservation. */
  initialForm?: Form;
}

type Form = 'none' | 'monthly' | 'adhoc';

const InvoicePanel = forwardRef<HTMLDivElement, Props>(function InvoicePanel(
  { agreement, canEdit, canCreate, invoices, loadError, onReload: reload, billing, initialForm = 'none' },
  ref,
) {
  const [form, setForm] = useState<Form>(canCreate ? initialForm : 'none');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const today = pragueToday();

  // An issued invoice without its PDF in Drive (issued by the cron) → file it
  // now and show the links. Shares the Corporate tab's one catch-up run.
  const missingDrive = canEdit && (invoices ?? []).some((i) => i.invoiceNumber && i.status !== 'void' && i.driveUrl === null);
  useEffect(() => {
    if (!missingDrive) return;
    let live = true;
    void fileMissingInvoicesToDrive().then(async (r) => {
      if (!live || !r || r.filed.length === 0) return;
      setNotice(`Filed to Drive: ${r.filed.join(', ')}.`);
      await reload();
    });
    return () => {
      live = false;
    };
  }, [missingDrive, reload]);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function act(inv: CorporateInvoice, action: InvoiceAction, extra: Record<string, unknown> = {}, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    await run(`${action}:${inv.id}`, async () => {
      const r = await invoiceAction(inv.id, action, extra);
      const bits: string[] = [];
      if (r.invoice?.invoiceNumber && (action === 'issue' || action === 'send')) bits.push(`${r.invoice.invoiceNumber} ${action === 'send' ? 'sent' : 'issued'}.`);
      if (r.outcome === 'deferred') bits.push('The mail server deferred the acknowledgement — it is most likely delivered; check the Sent folder.');
      if (r.notes?.length) bits.push(...r.notes);
      if (r.revenueError) bits.push(`Revenue record failed (${r.revenueError}) — add it in Accounting → Revenue.`);
      if (action === 'fileToDrive') bits.push(r.filed ? `${inv.invoiceNumber} filed to Drive.` : `${inv.invoiceNumber} was already in Drive.`);
      if (r.driveError) bits.push(`Not filed to Drive (${r.driveError}) — press "File to Drive" on its row.`);
      if (bits.length) setNotice(bits.join(' '));
      await reload();
    });
  }

  const sorted = invoices ?? [];
  const emptyScheduled = new Set(billing?.emptyScheduled ?? []);
  /** Old invoice id → the number of the invoice that replaced it. */
  const replacedBy = new Map(
    sorted.filter((i) => i.billTo?.replaces && i.invoiceNumber).map((i) => [i.billTo!.replaces!.invoiceId, i.invoiceNumber!]),
  );

  async function replace(inv: CorporateInvoice) {
    await run(`replace:${inv.id}`, async () => {
      const { previews, verified } = await fetchPreviews(agreement.id, [{ from: inv.periodFrom, to: inv.periodTo }], inv.id);
      if (!verified) throw new Error("Beds24 can't be read right now, so the new amount can't be checked — try again in a minute.");
      const p = previews[0];
      if (!p || p.totalCzk <= 0) throw new Error('Nothing booked and priced in this period any more — void the invoice instead.');
      const due = inv.dueDate >= today ? inv.dueDate : addDays(today, 7);
      const ok = window.confirm(
        `Replace ${inv.invoiceNumber} (${czkExact(inv.amountCzk ?? 0)}) with a new invoice for ${periodText(inv)}?\n\n` +
          `New amount: ${czkExact(p.totalCzk)} · due ${formatStayDate(due)}\n` +
          (p.notes.length ? `${p.notes.join('\n')}\n` : '') +
          `\nIt is issued today with "replaces ${inv.invoiceNumber} — please do not pay the original" printed on it and in the email, ` +
          `sent to ${agreement.billingEmail} now, and ${inv.invoiceNumber} is voided.`,
      );
      if (!ok) return;
      const r = await invoiceAction(inv.id, 'replace');
      const bits: string[] = [];
      if (r.invoice) {
        bits.push(
          `${r.invoice.invoiceNumber} issued (${czkExact(r.invoice.amountCzk ?? 0)})` +
            (r.sendError ? '' : ` and sent to ${r.invoice.sentTo ?? agreement.billingEmail}`) +
            `; ${inv.invoiceNumber} ${r.replaced ? 'is void' : 'was NOT voided'}.`,
        );
      }
      if (r.sendError) bits.push(`Sending failed: ${r.sendError} — use Send on the new invoice.`);
      if (r.voidError) bits.push(`Void ${inv.invoiceNumber} by hand: ${r.voidError}`);
      if (r.outcome === 'deferred') bits.push('The mail server deferred the acknowledgement — it is most likely delivered.');
      if (r.revenueError) bits.push(`Revenue record failed (${r.revenueError}) — add it in Accounting → Revenue.`);
      if (r.driveError) bits.push(`Not filed to Drive (${r.driveError}) — press "File to Drive" on its row.`);
      setNotice(bits.join(' '));
      await reload();
    });
  }

  return (
    <div ref={ref} className="mx-4 sm:mx-6 my-4 rounded-lg border border-emerald-200 bg-emerald-50/30 scroll-mt-4">
      <div className="px-4 py-3 border-b border-emerald-100 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-900">Invoices &amp; payments</h3>
        {agreement.billingEmail && (
          <span className="text-xs text-gray-500">
            to {agreement.billingEmail} · payment by bank transfer
          </span>
        )}
        <span className="flex-1" />
        {canCreate && (
          <>
            <button
              onClick={() => setForm(form === 'monthly' ? 'none' : 'monthly')}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                form === 'monthly' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-emerald-700 border-emerald-300 hover:bg-emerald-50'
              }`}
            >
              Monthly schedule
            </button>
            <button
              onClick={() => setForm(form === 'adhoc' ? 'none' : 'adhoc')}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border ${
                form === 'adhoc' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-emerald-700 border-emerald-300 hover:bg-emerald-50'
              }`}
            >
              Ad hoc invoice
            </button>
          </>
        )}
      </div>

      {billing && sorted.length > 0 && <BillingSummary agreement={agreement} billing={billing} />}

      {(error || notice || loadError) && (
        <div className="px-4 pt-3 space-y-2">
          {loadError && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Invoices could not be loaded: {loadError}</div>}
          {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}
          {notice && <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</div>}
        </div>
      )}

      {/* ── Existing invoices ── */}
      <div className="px-4 py-3">
        {invoices === null ? (
          loadError ? null : <p className="text-sm text-gray-400">Loading invoices…</p>
        ) : sorted.length === 0 ? (
          <p className="text-sm text-gray-500">
            No invoices yet.{canCreate ? ' Schedule monthly invoices, or make a single one for any range of nights.' : ''}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-[11px] uppercase tracking-wide text-gray-500">
                <tr>
                  <th className="text-left py-1.5 pr-3 font-medium">Invoice</th>
                  <th className="text-left py-1.5 pr-3 font-medium">Period</th>
                  <th className="text-right py-1.5 pr-3 font-medium">Amount</th>
                  <th className="text-left py-1.5 pr-3 font-medium">Issue</th>
                  <th className="text-left py-1.5 pr-3 font-medium">Due</th>
                  <th className="text-left py-1.5 pr-3 font-medium">Status</th>
                  <th className="text-right py-1.5 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-emerald-100">
                {sorted.map((inv) => (
                  <InvoiceRow
                    key={inv.id}
                    inv={inv}
                    today={today}
                    canEdit={canEdit}
                    busy={busy}
                    onAct={act}
                    onRun={run}
                    nothingToBill={emptyScheduled.has(inv.id)}
                    replacedBy={replacedBy.get(inv.id) ?? null}
                    onReplace={() => void replace(inv)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {canCreate && form === 'monthly' && invoices && (
        <MonthlyForm
          agreement={agreement}
          existing={invoices}
          today={today}
          onDone={async (msg) => {
            setForm('none');
            setNotice(msg);
            await reload();
          }}
        />
      )}
      {canCreate && form === 'adhoc' && invoices && (
        <AdhocForm
          agreement={agreement}
          existing={invoices}
          today={today}
          onDone={async (msg) => {
            setForm('none');
            setNotice(msg);
            await reload();
          }}
        />
      )}
    </div>
  );
});

export default InvoicePanel;

// ─── Where the client stands ─────────────────────────────────────────────────

function Tile({ label, value, sub, tone = 'default', title }: { label: string; value: string; sub?: string; tone?: 'default' | 'good' | 'warn' | 'bad'; title?: string }) {
  const color = { default: 'text-gray-900', good: 'text-green-700', warn: 'text-amber-700', bad: 'text-red-600' }[tone];
  return (
    <div title={title} className="min-w-[110px]">
      <div className="text-[10px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`text-sm font-semibold tabular-nums ${color}`}>{value}</div>
      {sub && <div className="text-[10px] text-gray-500">{sub}</div>}
    </div>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function BillingSummary({ agreement, billing: b }: { agreement: AgreementDetail; billing: AgreementBilling }) {
  const staysById = new Map(agreement.stays.map((s) => [s.id, s]));
  return (
    <div className="px-4 pt-3 space-y-2">
      <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-md border border-emerald-100 bg-white px-3 py-2">
        <Tile label="Booked in Beds24" value={czkExact(b.bookedCzk)} title="Live Beds24 price of the booked stays" />
        <Tile label="Invoiced" value={czkExact(b.invoicedCzk)} sub={count(b.invoicedCount, 'invoice')} />
        <Tile label="Paid" value={czkExact(b.paidCzk)} sub={count(b.paidCount, 'invoice')} tone={b.paidCount > 0 ? 'good' : 'default'} />
        <Tile
          label="Outstanding"
          value={czkExact(b.outstandingCzk)}
          sub={b.overdueCount > 0 ? `${czkExact(b.overdueCzk)} overdue` : b.outstandingCount > 0 ? `${count(b.outstandingCount, 'invoice')}, not due yet` : 'nothing open'}
          tone={b.overdueCount > 0 ? 'bad' : b.outstandingCount > 0 ? 'warn' : 'default'}
        />
        <Tile
          label="Not invoiced yet"
          value={czkExact(b.notInvoicedCzk)}
          sub={b.scheduledCount > 0 ? `${count(b.scheduledCount, 'invoice')} scheduled` : undefined}
          title="Booked in Beds24 minus everything invoiced so far — scheduled invoices bill their part when they are issued"
        />
      </div>
      {b.mismatched.map((id) => {
        const stay = staysById.get(id);
        const sb = b.byStay[id];
        if (!stay || sb.gapCzk === null) return null;
        const label = `Stay ${stay.seq}${stay.reservationNumber ? ` (${stay.reservationNumber})` : ''}`;
        const booked = stay.status === 'created' ? (stay.priceCzk ?? 0) : 0;
        return (
          <div key={id} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <span className="font-semibold">{label}:</span>{' '}
            {stay.status === 'cancelled'
              ? `cancelled, but ${czkExact(sb.invoicedCzk)} of it is on issued invoices.`
              : `every night is invoiced, ${czkExact(sb.invoicedCzk)} against ${czkExact(booked)} booked in Beds24 — ${
                  sb.gapCzk > 0 ? `${czkExact(sb.gapCzk)} is on no invoice` : `${czkExact(-sb.gapCzk)} more invoiced than booked`
                }.`}{' '}
            Issued invoices keep their amounts; the booking changed after some of its nights were billed.
          </div>
        );
      })}
    </div>
  );
}

// ─── One invoice ─────────────────────────────────────────────────────────────

function periodText(inv: Pick<CorporateInvoice, 'billedMonth' | 'periodFrom' | 'periodTo'>): string {
  return inv.billedMonth ? monthLabel(inv.billedMonth) : `${formatStayDate(inv.periodFrom)} → ${formatStayDate(addDays(inv.periodTo, 1))}`;
}

function InvoiceRow({
  inv,
  today,
  canEdit,
  busy,
  onAct,
  onRun,
  nothingToBill = false,
  replacedBy = null,
  onReplace,
}: {
  inv: CorporateInvoice;
  today: string;
  canEdit: boolean;
  busy: string | null;
  /** Scheduled, but no booked or planned night is left in its period. */
  nothingToBill?: boolean;
  /** Number of the invoice that replaced this (void) one. */
  replacedBy?: string | null;
  onReplace: () => void;
  onAct: (inv: CorporateInvoice, action: InvoiceAction, extra?: Record<string, unknown>, confirmText?: string) => Promise<void>;
  onRun: (key: string, fn: () => Promise<void>) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [issueDate, setIssueDate] = useState(inv.issueDate);
  const [dueDate, setDueDate] = useState(inv.dueDate);
  const overdue = needsPaymentCheck(inv, today);
  const nights = inv.lines?.reduce((n, l) => n + l.nights, 0) ?? null;
  const btn = 'px-2 py-1 rounded border text-[11px] disabled:opacity-40';
  const disabled = busy !== null;
  const email = inv.billTo?.billingEmail ?? 'the invoice email';

  return (
    <tr className={inv.status === 'void' ? 'text-gray-400' : ''}>
      <td className="py-2 pr-3 whitespace-nowrap">
        {inv.invoiceNumber ? <span className="font-mono text-xs">{inv.invoiceNumber}</span> : <span className="text-xs text-gray-400 italic">not issued yet</span>}
        <div className="text-[10px] text-gray-400">{inv.kind === 'monthly' ? 'monthly' : 'ad hoc'}</div>
        {inv.billTo?.replaces && <div className="text-[10px] text-indigo-600">replaces {inv.billTo.replaces.invoiceNumber}</div>}
        {replacedBy && <div className="text-[10px] text-indigo-600">replaced by {replacedBy}</div>}
      </td>
      <td className="py-2 pr-3 whitespace-nowrap">
        {periodText(inv)}
        {nights !== null && <div className="text-[10px] text-gray-400">{nights} nights · {inv.lines?.length} stays</div>}
      </td>
      <td className="py-2 pr-3 text-right whitespace-nowrap tabular-nums">
        {inv.amountCzk !== null ? czkExact(inv.amountCzk) : <span className="text-[11px] text-gray-400">at issue</span>}
      </td>
      <td className="py-2 pr-3 whitespace-nowrap text-xs">
        {editing ? (
          <input type="date" className={smallInputCls} value={issueDate} min={today} onChange={(e) => setIssueDate(e.target.value)} />
        ) : (
          invoiceDate(inv.issueDate)
        )}
      </td>
      <td className="py-2 pr-3 whitespace-nowrap text-xs">
        {editing ? (
          <input type="date" className={smallInputCls} value={dueDate} min={issueDate} onChange={(e) => setDueDate(e.target.value)} />
        ) : (
          <>
            {invoiceDate(inv.dueDate)}
            {inv.dueRule && <div className="text-[10px] text-gray-400">{describeDueRule(inv.dueRule)}</div>}
          </>
        )}
      </td>
      <td className="py-2 pr-3">
        <div className="flex flex-col gap-0.5 items-start">
          <InvoiceStatusBadge status={inv.status} />
          {overdue && <span className="text-[10px] font-semibold text-red-600">{daysPastDue(inv.dueDate, today)} d overdue</span>}
          {inv.sentAt && inv.status !== 'scheduled' && (
            <span className="text-[10px] text-gray-400">
              sent {invoiceDate(inv.sentAt)}
              {inv.sendCount > 1 ? ` (${inv.sendCount}×)` : ''}
            </span>
          )}
          {inv.status === 'paid' && inv.paidAt && (
            <span className="text-[10px] text-green-700">
              paid {invoiceDate(inv.paidAt)} · {inv.paidSource === 'bank' ? 'bank match' : 'by hand'}
            </span>
          )}
          {inv.error && <span className="text-[10px] text-amber-700 max-w-[240px] whitespace-normal">{inv.error}</span>}
          {nothingToBill && (
            <span className="text-[10px] font-medium text-amber-700 max-w-[240px] whitespace-normal">
              No booked night left in this period — the morning run will hold it. Cancel it if nothing more is coming.
            </span>
          )}
        </div>
      </td>
      <td className="py-2 text-right whitespace-nowrap">
        <div className="inline-flex flex-wrap justify-end gap-1">
          <button onClick={() => openInvoiceHtml(inv.id)} className={`${btn} border-gray-200 text-gray-600 hover:bg-gray-50`}>
            {inv.invoiceNumber ? 'View' : 'Preview'}
          </button>
          {inv.invoiceNumber && (
            <button
              onClick={() => void onRun(`pdf:${inv.id}`, () => downloadInvoicePdf(inv.id))}
              disabled={disabled}
              className={`${btn} border-gray-200 text-gray-600 hover:bg-gray-50`}
            >
              {busy === `pdf:${inv.id}` ? '…' : 'PDF'}
            </button>
          )}
          {inv.invoiceNumber && inv.status !== 'void' && inv.driveUrl && (
            <a
              href={inv.driveUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="The PDF in Drive (Baker House - Příjmy)"
              className={`${btn} border-gray-200 text-gray-600 hover:bg-gray-50`}
            >
              Drive
            </a>
          )}
          {canEdit && inv.invoiceNumber && inv.status !== 'void' && inv.driveUrl === null && (
            <button
              onClick={() => void onAct(inv, 'fileToDrive')}
              disabled={disabled}
              title="Not in Drive yet — put the PDF in Baker House - Příjmy, where the accountant's statements folder picks it up"
              className={`${btn} border-amber-300 text-amber-700 hover:bg-amber-50`}
            >
              {busy === `fileToDrive:${inv.id}` ? 'Filing…' : 'File to Drive'}
            </button>
          )}
          {canEdit && inv.status === 'scheduled' && !editing && (
            <>
              <button
                onClick={() =>
                  void onAct(inv, 'send', {}, `Issue this invoice now (${periodText(inv)}) and email it to ${email}? The amount is fixed from the bookings as they stand.`)
                }
                disabled={disabled}
                className={`${btn} border-emerald-300 text-emerald-700 hover:bg-emerald-50 font-medium`}
              >
                {busy === `send:${inv.id}` ? 'Sending…' : 'Send now'}
              </button>
              <button onClick={() => setEditing(true)} disabled={disabled} className={`${btn} border-gray-200 text-gray-600 hover:bg-gray-50`}>
                Dates
              </button>
              <button
                onClick={() => void onAct(inv, 'cancel', {}, `Cancel the scheduled invoice for ${periodText(inv)}? It was never issued.`)}
                disabled={disabled}
                className={`${btn} border-rose-200 text-rose-700 hover:bg-rose-50`}
              >
                Cancel
              </button>
            </>
          )}
          {canEdit && editing && (
            <>
              <button
                onClick={() => void onAct(inv, 'reschedule', { issueDate, dueDate }).then(() => setEditing(false))}
                disabled={disabled || dueDate < issueDate}
                className={`${btn} border-indigo-300 text-indigo-700 hover:bg-indigo-50 font-medium`}
              >
                Save
              </button>
              <button onClick={() => setEditing(false)} className={`${btn} border-gray-200 text-gray-500`}>
                ✕
              </button>
            </>
          )}
          {canEdit && (inv.status === 'issued' || inv.status === 'sent' || inv.status === 'paid') && (
            <button
              onClick={() =>
                void onAct(
                  inv,
                  'send',
                  {},
                  inv.status === 'issued' ? `Email ${inv.invoiceNumber} to ${email}?` : `Send ${inv.invoiceNumber} again to ${email}?`,
                )
              }
              disabled={disabled}
              className={`${btn} border-emerald-300 text-emerald-700 hover:bg-emerald-50`}
            >
              {busy === `send:${inv.id}` ? 'Sending…' : inv.status === 'issued' ? 'Send' : 'Resend'}
            </button>
          )}
          {canEdit && (inv.status === 'issued' || inv.status === 'sent') && (
            <>
              <button
                onClick={onReplace}
                disabled={disabled}
                title="Wrong amount? Issue a new invoice for the same nights, computed from Beds24 as it stands, with 'replaces this invoice' on it — emailed now; this one is voided"
                className={`${btn} border-indigo-300 text-indigo-700 hover:bg-indigo-50`}
              >
                {busy === `replace:${inv.id}` ? 'Replacing…' : 'Replace'}
              </button>
              <button
                onClick={() => {
                  const d = window.prompt(`Mark ${inv.invoiceNumber} as paid. Payment date (YYYY-MM-DD):`, today);
                  if (d !== null) void onAct(inv, 'markPaid', { paidAt: d.trim() || today });
                }}
                disabled={disabled}
                className={`${btn} border-green-300 text-green-700 hover:bg-green-50`}
              >
                Mark paid
              </button>
              <button
                onClick={() =>
                  void onAct(
                    inv,
                    'void',
                    {},
                    `Void ${inv.invoiceNumber}? Its number stays used, and its revenue record is marked a mistake. Tell the company if it was already sent.`,
                  )
                }
                disabled={disabled}
                className={`${btn} border-rose-200 text-rose-700 hover:bg-rose-50`}
              >
                Void
              </button>
            </>
          )}
          {canEdit && inv.status === 'paid' && (
            <button
              onClick={() => void onAct(inv, 'unmarkPaid', {}, `Undo "paid" on ${inv.invoiceNumber}?`)}
              disabled={disabled}
              className={`${btn} border-gray-200 text-gray-500 hover:bg-gray-50`}
            >
              Undo paid
            </button>
          )}
        </div>
      </td>
    </tr>
  );
}

// ─── Shared preview bits ─────────────────────────────────────────────────────

async function fetchPreviews(
  agreementId: string,
  ranges: { from: string; to: string }[],
  excludeInvoiceId?: string,
): Promise<{ previews: InvoicePreview[]; verified: boolean }> {
  const res = await fetch('/api/corporate/invoices/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agreementId, ranges, excludeInvoiceId }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

function presetKeyFor(rule: DueRule): string {
  return DUE_RULE_PRESETS.find((p) => JSON.stringify(p.rule) === JSON.stringify(rule))?.key ?? 'custom';
}

/** Due-rule picker: the common presets plus a custom rule. */
function DueRulePicker({ rule, onChange }: { rule: DueRule; onChange: (r: DueRule) => void }) {
  const key = presetKeyFor(rule);
  const [custom, setCustom] = useState(key === 'custom');
  return (
    <div className="space-y-2">
      <select
        className={inputCls}
        value={custom ? 'custom' : key}
        onChange={(e) => {
          if (e.target.value === 'custom') {
            setCustom(true);
            return;
          }
          setCustom(false);
          const p = DUE_RULE_PRESETS.find((x) => x.key === e.target.value);
          if (p) onChange(p.rule);
        }}
      >
        {DUE_RULE_PRESETS.map((p) => (
          <option key={p.key} value={p.key}>
            {p.label}
          </option>
        ))}
        <option value="custom">Custom…</option>
      </select>
      {custom && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
          <select
            className={`${smallInputCls} w-auto`}
            value={rule.kind}
            onChange={(e) =>
              onChange(e.target.value === 'days_after_issue' ? { kind: 'days_after_issue', days: 14 } : { kind: 'day_of_month', day: 15, monthOffset: 0 })
            }
          >
            <option value="days_after_issue">Days after issue</option>
            <option value="day_of_month">Fixed day of a month</option>
          </select>
          {rule.kind === 'days_after_issue' ? (
            <>
              <input
                type="number"
                min={0}
                max={120}
                className={`${smallInputCls} w-16`}
                value={rule.days}
                onChange={(e) => onChange({ kind: 'days_after_issue', days: Math.max(0, Math.min(120, Number(e.target.value) || 0)) })}
              />
              <span>days after the issue date</span>
            </>
          ) : (
            <>
              <span>day</span>
              <input
                type="number"
                min={1}
                max={31}
                className={`${smallInputCls} w-16`}
                value={rule.day}
                onChange={(e) => onChange({ ...rule, day: Math.max(1, Math.min(31, Number(e.target.value) || 1)) })}
              />
              <span>of the</span>
              <select
                className={`${smallInputCls} w-auto`}
                value={rule.monthOffset}
                onChange={(e) => onChange({ ...rule, monthOffset: Number(e.target.value) as -1 | 0 | 1 })}
              >
                <option value={-1}>previous month</option>
                <option value={0}>billed month</option>
                <option value={1}>following month</option>
              </select>
              <span className="text-gray-400">(31 = last day)</span>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PreviewNotes({ preview }: { preview: InvoicePreview }) {
  if (preview.notes.length === 0 && preview.pending.length === 0) return null;
  return (
    <div className="space-y-0.5">
      {preview.pending.length > 0 && (
        <div className="text-[11px] text-amber-700">
          {preview.pending.length} stay(s) in this period not booked yet (stay {preview.pending.map((p) => p.seq).join(', ')}) — not billed; a scheduled invoice waits until
          they are created or skipped.
        </div>
      )}
      {preview.notes.map((n) => (
        <div key={n} className="text-[11px] text-gray-500">
          {n}
        </div>
      ))}
    </div>
  );
}

// ─── Monthly schedule ────────────────────────────────────────────────────────

interface MonthRow {
  month: string;
  include: boolean;
  issueDate: string;
  dueDate: string;
  /** User typed a date → stop recomputing it from the rules. */
  touched: boolean;
  clash: string | null;
}

function MonthlyForm({
  agreement,
  existing,
  today,
  onDone,
}: {
  agreement: AgreementDetail;
  existing: CorporateInvoice[];
  today: string;
  onDone: (msg: string) => Promise<void>;
}) {
  const [timingKey, setTimingKey] = useState(ISSUE_TIMING_PRESETS[0].key);
  const [rule, setRule] = useState<DueRule>(DUE_RULE_PRESETS.find((p) => p.key === 'prev-end')!.rule);
  const [includePayment, setIncludePayment] = useState(true);
  const [previews, setPreviews] = useState<Record<string, InvoicePreview>>({});
  const [verified, setVerified] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const timing = ISSUE_TIMING_PRESETS.find((p) => p.key === timingKey)!.timing;
  const months = useMemo(() => monthsWithNights(agreement.stays.filter((s) => countsTowardsAgreement(s.status))), [agreement.stays]);

  const computeRow = useCallback(
    (month: string, prev?: MonthRow): MonthRow => {
      const clashInv = overlappingInvoice(existing, firstDayOfMonth(month), lastDayOfMonth(month));
      const clash = clashInv ? (clashInv.invoiceNumber ?? `scheduled ${periodText(clashInv)}`) : null;
      if (prev?.touched) return { ...prev, clash };
      const issueDate = issueDateFor(timing, month, today);
      return { month, include: prev?.include ?? !clash, issueDate, dueDate: dueDateFor(rule, month, issueDate), touched: false, clash };
    },
    [existing, timing, rule, today],
  );

  const [rows, setRows] = useState<MonthRow[]>(() => months.map((m) => computeRow(m)));
  // Rules changed → recompute every row the operator hasn't hand-edited.
  useEffect(() => {
    setRows((prev) => months.map((m) => computeRow(m, prev.find((r) => r.month === m))));
  }, [months, computeRow]);

  useEffect(() => {
    if (months.length === 0) return;
    let cancelled = false;
    fetchPreviews(
      agreement.id,
      months.map((m) => ({ from: firstDayOfMonth(m), to: lastDayOfMonth(m) })),
    )
      .then((r) => {
        if (cancelled) return;
        setPreviews(Object.fromEntries(months.map((m, i) => [m, r.previews[i]])));
        setVerified(r.verified);
      })
      .catch((e) => !cancelled && setError((e as Error).message));
    return () => {
      cancelled = true;
    };
  }, [agreement.id, months]);

  const chosen = rows.filter((r) => r.include && !r.clash);
  const invalid = chosen.filter((r) => r.dueDate < r.issueDate || r.issueDate < today);
  const total = chosen.reduce((s, r) => s + (previews[r.month]?.totalCzk ?? 0), 0);

  async function submit() {
    if (!window.confirm(`Schedule ${chosen.length} monthly invoice(s) for ${agreement.companyName}? Each is issued and emailed to ${agreement.billingEmail} in the morning run (10:00 Prague, 11:00 in summer) on its issue date.`))
      return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/corporate/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agreementId: agreement.id,
          mode: 'monthly',
          includePaymentDetails: includePayment,
          dueRule: chosen.every((r) => !r.touched) ? rule : null,
          months: chosen.map((r) => ({ month: r.month, issueDate: r.issueDate, dueDate: r.dueDate })),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      await onDone(`${json.created} monthly invoice(s) scheduled.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const setRow = (month: string, patch: Partial<MonthRow>) => setRows((rs) => rs.map((r) => (r.month === month ? { ...r, ...patch } : r)));

  return (
    <div className="mx-4 mb-4 rounded-lg border border-emerald-200 bg-white p-4 space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <Field label="Issue each invoice" hint="Never earlier than today.">
          <select className={inputCls} value={timingKey} onChange={(e) => setTimingKey(e.target.value)}>
            {ISSUE_TIMING_PRESETS.map((p) => (
              <option key={p.key} value={p.key}>
                {p.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Payment due">
          <DueRulePicker rule={rule} onChange={setRule} />
        </Field>
        <Field label="On the invoice">
          <label className="flex items-center gap-2 text-sm text-gray-700 mt-2">
            <input type="checkbox" checked={includePayment} onChange={(e) => setIncludePayment(e.target.checked)} />
            Bank details + payment QR
          </label>
        </Field>
      </div>

      {months.length === 0 ? (
        <p className="text-sm text-gray-500">This agreement has no stays to invoice.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wide text-gray-500">
              <tr>
                <th className="py-1.5 pr-2" />
                <th className="text-left py-1.5 pr-3 font-medium">Month</th>
                <th className="text-right py-1.5 pr-3 font-medium">Nights</th>
                <th className="text-right py-1.5 pr-3 font-medium">Amount (now)</th>
                <th className="text-left py-1.5 pr-3 font-medium">Issue</th>
                <th className="text-left py-1.5 pr-3 font-medium">Due</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => {
                const p = previews[r.month];
                const badDue = r.dueDate < r.issueDate;
                return (
                  <tr key={r.month} className={r.clash ? 'text-gray-400' : ''}>
                    <td className="py-2 pr-2 align-top">
                      <input type="checkbox" checked={r.include && !r.clash} disabled={!!r.clash} onChange={(e) => setRow(r.month, { include: e.target.checked })} />
                    </td>
                    <td className="py-2 pr-3 align-top whitespace-nowrap">
                      {monthLabel(r.month)}
                      {r.clash && <div className="text-[11px]">already invoiced ({r.clash})</div>}
                      {p && !r.clash && <PreviewNotes preview={p} />}
                    </td>
                    <td className="py-2 pr-3 align-top text-right tabular-nums">{p ? p.nights : '…'}</td>
                    <td className="py-2 pr-3 align-top text-right tabular-nums whitespace-nowrap">{p ? czkExact(p.totalCzk) : '…'}</td>
                    <td className="py-2 pr-3 align-top">
                      <input
                        type="date"
                        className={smallInputCls}
                        value={r.issueDate}
                        min={today}
                        disabled={!!r.clash}
                        onChange={(e) => setRow(r.month, { issueDate: e.target.value, touched: true })}
                      />
                    </td>
                    <td className="py-2 pr-3 align-top">
                      <input
                        type="date"
                        className={`${smallInputCls} ${badDue && !r.clash ? 'border-red-300 bg-red-50' : ''}`}
                        value={r.dueDate}
                        disabled={!!r.clash}
                        onChange={(e) => setRow(r.month, { dueDate: e.target.value, touched: true })}
                      />
                      {badDue && !r.clash && <div className="text-[10px] text-red-600">before the issue date</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {verified === false && (
        <p className="text-[11px] text-amber-700">Beds24 couldn&apos;t be read here — amounts come from the agreement. The cron re-checks against Beds24 before issuing.</p>
      )}
      {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void submit()}
          disabled={busy || chosen.length === 0 || invalid.length > 0}
          className="px-3 py-2 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium disabled:opacity-50"
        >
          {busy ? 'Scheduling…' : `Schedule ${chosen.length} invoice${chosen.length === 1 ? '' : 's'}`}
        </button>
        <span className="text-xs text-gray-500">
          ≈ {czkExact(total)} in total today. Each goes out in the morning run (10:00 Prague, 11:00 in summer) on its issue date to {agreement.billingEmail}; its
          amount is fixed then, from the bookings as they stand.
        </span>
      </div>
      {chosen.some((r) => r.issueDate === today) && (
        <p className="text-[11px] text-amber-700">
          {chosen.filter((r) => r.issueDate === today).map((r) => monthLabel(r.month)).join(', ')} is dated today. Scheduling doesn&apos;t send it; if
          today&apos;s run has passed it goes out tomorrow (dated tomorrow). To send it today, press <span className="font-semibold">Send now</span> on its row
          after scheduling.
        </p>
      )}
    </div>
  );
}

// ─── Ad hoc ──────────────────────────────────────────────────────────────────

type Delivery = 'send' | 'issue' | 'schedule';

function AdhocForm({
  agreement,
  existing,
  today,
  onDone,
}: {
  agreement: AgreementDetail;
  existing: CorporateInvoice[];
  today: string;
  onDone: (msg: string) => Promise<void>;
}) {
  const s = agreement.summary;
  const [periodFrom, setPeriodFrom] = useState(s.firstArrival ?? agreement.startDate ?? today);
  const [periodTo, setPeriodTo] = useState(s.lastDeparture ? addDays(s.lastDeparture, -1) : (agreement.endDate ?? today));
  const [delivery, setDelivery] = useState<Delivery>('send');
  const [scheduleDate, setScheduleDate] = useState(addDays(today, 1));
  const [dueDate, setDueDate] = useState(addDays(today, 14));
  const [includePayment, setIncludePayment] = useState(true);
  const [preview, setPreview] = useState<InvoicePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const issueDate = delivery === 'schedule' ? scheduleDate : today;
  const rangeOk = periodFrom && periodTo && periodFrom <= periodTo;
  const clash = rangeOk ? overlappingInvoice(existing, periodFrom, periodTo) : null;

  useEffect(() => {
    if (!rangeOk) return;
    let cancelled = false;
    const t = setTimeout(() => {
      fetchPreviews(agreement.id, [{ from: periodFrom, to: periodTo }])
        .then((r) => !cancelled && setPreview(r.previews[0]))
        .catch((e) => !cancelled && setError((e as Error).message));
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [agreement.id, periodFrom, periodTo, rangeOk]);

  const quickDue = [
    { label: '+7 d', date: addDays(issueDate, 7) },
    { label: '+14 d', date: addDays(issueDate, 14) },
    { label: '+30 d', date: addDays(issueDate, 30) },
    { label: 'end of month', date: lastDayOfMonth(issueDate.slice(0, 7)) },
  ];

  const problem = !rangeOk
    ? 'Pick the first and last night'
    : clash
      ? `Overlaps ${clash.invoiceNumber ?? 'a scheduled invoice'} (${periodText(clash)})`
      : !preview
        ? 'Loading preview…'
        : preview.totalCzk <= 0
          ? 'Nothing booked and priced in this range'
          : dueDate < issueDate
            ? 'The due date is before the issue date'
            : delivery === 'schedule' && scheduleDate <= today
              ? 'A scheduled invoice must be dated after today'
              : null;

  async function submit() {
    if (!preview) return;
    const what = `${czkExact(preview.totalCzk)} for ${formatStayDate(periodFrom)} → ${formatStayDate(addDays(periodTo, 1))}`;
    const confirmText =
      delivery === 'send'
        ? `Issue the invoice (${what}) and email it to ${agreement.billingEmail} now?`
        : delivery === 'issue'
          ? `Issue the invoice (${what}) without emailing it? It gets its number now.`
          : `Schedule the invoice for ${formatStayDate(scheduleDate)} (amount fixed then; today ${what})?`;
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/corporate/invoices', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agreementId: agreement.id,
          mode: 'adhoc',
          periodFrom,
          periodTo,
          delivery,
          issueDate: delivery === 'schedule' ? scheduleDate : undefined,
          dueDate,
          includePaymentDetails: includePayment,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      const parts: string[] = [];
      if (delivery === 'schedule') parts.push(`Invoice scheduled for ${formatStayDate(scheduleDate)}.`);
      else parts.push(`${json.issued} issued${delivery === 'send' && !json.sendError ? ` and sent to ${agreement.billingEmail}` : ''}.`);
      if (json.outcome === 'deferred') parts.push('The mail server deferred the acknowledgement — most likely delivered.');
      if (json.sendError) parts.push(`Sending failed: ${json.sendError} — use Send on the invoice row.`);
      if (json.revenueError) parts.push(`Revenue record failed (${json.revenueError}).`);
      if (json.driveError) parts.push(`Not filed to Drive (${json.driveError}) — press "File to Drive" on its row.`);
      await onDone(parts.join(' '));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-4 mb-4 rounded-lg border border-emerald-200 bg-white p-4 space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <Field label="First night">
          <input type="date" className={inputCls} value={periodFrom} onChange={(e) => setPeriodFrom(e.target.value)} />
        </Field>
        <Field label="Last night" hint={rangeOk ? `checkout ${formatStayDate(addDays(periodTo, 1))}` : undefined}>
          <input type="date" className={inputCls} value={periodTo} min={periodFrom} onChange={(e) => setPeriodTo(e.target.value)} />
        </Field>
        <Field label="Due date">
          <input type="date" className={inputCls} value={dueDate} min={issueDate} onChange={(e) => setDueDate(e.target.value)} />
          <div className="flex flex-wrap gap-1 mt-1">
            {quickDue.map((q) => (
              <button key={q.label} type="button" onClick={() => setDueDate(q.date)} className="px-1.5 py-0.5 rounded border border-gray-200 text-[10px] text-gray-600 hover:bg-gray-50">
                {q.label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="On the invoice">
          <label className="flex items-center gap-2 text-sm text-gray-700 mt-2">
            <input type="checkbox" checked={includePayment} onChange={(e) => setIncludePayment(e.target.checked)} />
            Bank details + payment QR
          </label>
        </Field>
      </div>

      {preview && (
        <div className="rounded-md border border-gray-100">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-[11px] uppercase tracking-wide text-gray-500">
              <tr>
                <th className="text-left px-3 py-1.5 font-medium">Stay</th>
                <th className="text-left px-3 py-1.5 font-medium">Nights billed</th>
                <th className="text-left px-3 py-1.5 font-medium">Guest</th>
                <th className="text-right px-3 py-1.5 font-medium">Nights</th>
                <th className="text-right px-3 py-1.5 font-medium">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {preview.lines.map((l) => (
                <tr key={l.stayId}>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    #{l.seq} <span className="text-gray-400 text-xs">{l.reservationNumber}</span>
                  </td>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    {formatStayDate(l.from)} → {formatStayDate(l.until)}
                    {l.nights !== l.stayNights && <span className="text-[10px] text-gray-400"> (of {l.stayNights})</span>}
                  </td>
                  <td className="px-3 py-1.5 text-gray-600">{l.guestName || '—'}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums">{l.nights}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{czkExact(l.amountCzk)}</td>
                </tr>
              ))}
              <tr className="font-semibold">
                <td className="px-3 py-1.5" colSpan={3}>
                  Total
                </td>
                <td className="px-3 py-1.5 text-right tabular-nums">{preview.nights}</td>
                <td className="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{czkExact(preview.totalCzk)}</td>
              </tr>
            </tbody>
          </table>
          <div className="px-3 py-2">
            <PreviewNotes preview={preview} />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-4 text-sm text-gray-700">
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={delivery === 'send'} onChange={() => setDelivery('send')} />
          Send now to {agreement.billingEmail}
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={delivery === 'issue'} onChange={() => setDelivery('issue')} />
          Issue only (send later)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" checked={delivery === 'schedule'} onChange={() => setDelivery('schedule')} />
          Schedule for
          <input
            type="date"
            className={`${smallInputCls} w-36`}
            value={scheduleDate}
            min={addDays(today, 1)}
            onChange={(e) => {
              setScheduleDate(e.target.value);
              setDelivery('schedule');
            }}
          />
        </label>
      </div>

      {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => void submit()}
          disabled={busy || problem !== null}
          className="px-3 py-2 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-medium disabled:opacity-50"
        >
          {busy ? 'Working…' : delivery === 'send' ? 'Issue & send invoice' : delivery === 'issue' ? 'Issue invoice' : 'Schedule invoice'}
        </button>
        {problem && <span className="text-xs text-amber-700">{problem}</span>}
      </div>
    </div>
  );
}
