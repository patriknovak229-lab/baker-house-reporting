/**
 * SERVER ONLY. Corporate invoices: what an invoice bills, issuing (number +
 * frozen snapshot + revenue record) and payment state. Rendering, emailing and
 * the cron step live in utils/corporateInvoiceSend.ts — they pull in headless
 * Chromium, which the preview and the Transactions payment check must not.
 *
 * WHERE THE NUMBERS COME FROM
 * ---------------------------
 * A stay's dates and price are agreed in the agreement, but once the booking
 * exists Beds24 is the truth (price/date edits happen there — same rule as
 * shorten-stay, see docs/corporate.md). So lines are built from our stay rows
 * OVERLAID with the live Beds24 booking: its dates and price when it differs,
 * and a booking cancelled in Beds24 is left off. Every difference is reported
 * as a note so the operator sees it in the preview.
 *
 * When Beds24 can't be read (local dev has no token, or an outage) the manual
 * path still works from our stay rows and says so; the CRON refuses to issue
 * unverified invoices and alerts instead — nobody is watching when it runs.
 *
 * Only CREATED stays are billed. A planned/failed stay inside the range is a
 * night the company expects but that isn't booked: the preview warns, and the
 * cron holds that invoice until the operator creates or skips the stay.
 */
import type { Reservation } from '@/types/reservation';
import type { RevenueInvoice } from '@/types/revenueInvoice';
import { buildReservationSet } from '@/utils/beds24Reservations';
import { getAgreementDetail } from '@/data-access/corporate';
import {
  deleteScheduledInvoice,
  getInvoice,
  insertInvoices,
  listInvoicesForAgreement,
  newInvoiceId,
  numberAndFreezeInvoice,
  updateInvoice,
  amountToDb,
} from '@/data-access/corporateInvoices';
import { readAllRevenueInvoices, writeAllRevenueInvoices } from '@/utils/revenueInvoicesStore';
import {
  buildInvoiceLines,
  missingBillingDetails,
  monthLabel,
  priorInvoiceLines,
  type CorporateBillTo,
  type CorporateInvoice,
  type InvoicePreview,
  type InvoiceSourceStay,
  type PriorInvoiceLine,
} from '@/utils/corporateInvoice';
import { addDays, nightsBetween } from '@/utils/corporateSchedule';
import { formatStayDate, type AgreementDetail, type CorporateStay } from '@/utils/corporateShared';
import { offerDate } from '@/utils/corporateOfferHtml';

// ─── Beds24 overlay ──────────────────────────────────────────────────────────

/** All reservations by number, or null when Beds24 can't be read. */
export async function loadReservationsByNumber(): Promise<Map<string, Reservation> | null> {
  try {
    const all = await buildReservationSet();
    const map = new Map<string, Reservation>();
    // Active first, so a cancelled duplicate never shadows the live booking.
    for (const r of all) if (!map.has(r.reservationNumber) || (map.get(r.reservationNumber)?.isCancelled && !r.isCancelled)) map.set(r.reservationNumber, r);
    return map;
  } catch (err) {
    console.error('[corporate-invoice] Beds24 reservations unavailable:', err instanceof Error ? err.message : err);
    return null;
  }
}


function joinGuestNameServer(first: string | null, last: string | null): string {
  return [first, last].map((x) => (x ?? '').trim()).filter(Boolean).join(' ');
}

function stayGuestName(stay: CorporateStay, agreement: AgreementDetail): string {
  return (
    joinGuestNameServer(stay.guestFirstName, stay.guestLastName) ||
    joinGuestNameServer(agreement.guestFirstName, agreement.guestLastName)
  );
}

/**
 * What an invoice over `periodFrom` … `periodTo` (inclusive nights) would bill
 * right now. `prior` = lines of the agreement's other issued invoices, so a
 * stay whose booking changed after earlier nights were invoiced is trued up
 * (buildInvoiceLines).
 */
export function previewFromData(
  agreement: AgreementDetail,
  periodFrom: string,
  periodTo: string,
  reservations: Map<string, Reservation> | null,
  prior: PriorInvoiceLine[] = [],
): InvoicePreview {
  const notes: string[] = [];
  const sources: InvoiceSourceStay[] = [];
  const rangeEnd = addDays(periodTo, 1);
  const inRange = (arrival: string, departure: string) => arrival < rangeEnd && departure > periodFrom;

  const pending = agreement.stays
    .filter((s) => (s.status === 'planned' || s.status === 'failed') && inRange(s.arrival, s.departure))
    .map((s) => ({ seq: s.seq, arrival: s.arrival, departure: s.departure, status: s.status }));

  for (const stay of agreement.stays) {
    if (stay.status !== 'created') continue;
    const label = `Stay ${stay.seq}${stay.reservationNumber ? ` (${stay.reservationNumber})` : ''}`;
    let arrival = stay.arrival;
    let departure = stay.departure;
    let price = stay.priceCzk ?? 0;
    let guestName = stayGuestName(stay, agreement);
    let source: InvoiceSourceStay['source'] = 'agreement';

    const res = reservations && stay.reservationNumber ? reservations.get(stay.reservationNumber) : undefined;
    if (reservations && stay.reservationNumber && !res) {
      if (inRange(arrival, departure)) notes.push(`${label}: not found in Beds24 — billed from the agreement.`);
    } else if (res) {
      if (res.isCancelled) {
        if (inRange(arrival, departure)) notes.push(`${label}: cancelled in Beds24 — left off the invoice.`);
        continue;
      }
      source = 'beds24';
      if (res.checkInDate !== arrival || res.checkOutDate !== departure) {
        if (inRange(res.checkInDate, res.checkOutDate) || inRange(arrival, departure)) {
          notes.push(
            `${label}: Beds24 dates ${formatStayDate(res.checkInDate)} → ${formatStayDate(res.checkOutDate)} differ from the agreement (${formatStayDate(arrival)} → ${formatStayDate(departure)}) — billing Beds24's.`,
          );
        }
        arrival = res.checkInDate;
        departure = res.checkOutDate;
      }
      if (Math.round(res.price) !== Math.round(price)) {
        if (inRange(arrival, departure)) {
          notes.push(`${label}: Beds24 price ${Math.round(res.price).toLocaleString('cs-CZ')} Kč differs from the agreed ${Math.round(price).toLocaleString('cs-CZ')} Kč — billing Beds24's.`);
        }
        price = res.price;
      }
      const resName = `${res.firstName ?? ''} ${res.lastName ?? ''}`.trim();
      // "<Company> TBA" is our own placeholder — never print it as a guest.
      if (resName && !/\bTBA$/i.test(resName)) guestName = resName;
    }
    if (price <= 0 && inRange(arrival, departure)) notes.push(`${label}: no price — billed as 0 Kč.`);
    sources.push({
      stayId: stay.id,
      seq: stay.seq,
      reservationNumber: stay.reservationNumber,
      roomId: stay.roomId,
      guestName,
      arrival,
      departure,
      priceCzk: Math.max(0, price),
      source,
    });
  }

  if (!reservations) notes.unshift('Beds24 could not be read — dates and prices come from the agreement, not the live bookings.');
  const built = buildInvoiceLines(sources, periodFrom, periodTo, prior);
  for (const l of built.lines) {
    if (!l.adjustment) continue;
    const czk = (n: number) => `${Math.round(n).toLocaleString('cs-CZ')} Kč`;
    const a = l.adjustment;
    notes.push(
      `Stay ${l.seq}${l.reservationNumber ? ` (${l.reservationNumber})` : ''}: ${a.amountCzk > 0 ? '+' : '−'}${czk(Math.abs(a.amountCzk))} balance — ` +
        `${a.priorInvoiceNumbers.join(', ')} billed ${czk(a.priorInvoicedCzk)} for its earlier nights, ${czk(a.priorDueCzk)} at today's price ${czk(l.stayPriceCzk)}.`,
    );
  }
  return { periodFrom, periodTo, ...built, notes, pending, verified: reservations !== null };
}

export type { InvoicePreview };

export async function previewInvoice(
  agreement: AgreementDetail,
  periodFrom: string,
  periodTo: string,
  reservations?: Map<string, Reservation> | null,
  opts: { excludeInvoiceIds?: string[] } = {},
): Promise<InvoicePreview> {
  const [res, invoices] = await Promise.all([
    reservations === undefined ? loadReservationsByNumber() : Promise.resolve(reservations),
    listInvoicesForAgreement(agreement.id),
  ]);
  return previewFromData(agreement, periodFrom, periodTo, res, priorInvoiceLines(invoices, opts.excludeInvoiceIds));
}

// ─── Issuing ─────────────────────────────────────────────────────────────────

export function billToFromAgreement(a: AgreementDetail): CorporateBillTo {
  return {
    companyName: a.companyName.trim(),
    companyAddress: (a.companyAddress ?? '').trim(),
    ico: (a.ico ?? '').trim(),
    vatNumber: (a.vatNumber ?? '').trim(),
    billingEmail: (a.billingEmail ?? '').trim(),
  };
}

export class InvoiceError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * Number and freeze a scheduled invoice as of `today`. Throws InvoiceError
 * when it can't be issued (nothing to bill, billing details missing, someone
 * else issued it first). The revenue record is written right after; its
 * failure is reported, not thrown — the invoice exists by then.
 */
export async function issueInvoice(
  invoiceId: string,
  opts: {
    today: string;
    reservations?: Map<string, Reservation> | null;
    requireVerified?: boolean;
    requireBooked?: boolean;
    /** Printed on the document: this invoice replaces that one (see replaceInvoice). */
    replaces?: CorporateBillTo['replaces'];
  },
): Promise<{ invoice: CorporateInvoice; preview: InvoicePreview; revenueError: string | null }> {
  const inv = await getInvoice(invoiceId);
  if (!inv) throw new InvoiceError('Invoice not found', 404);
  if (inv.invoiceNumber || inv.status !== 'scheduled') throw new InvoiceError(`Invoice is already ${inv.status}`, 409);

  const agreement = await getAgreementDetail(inv.agreementId);
  if (!agreement) throw new InvoiceError('Agreement not found', 404);
  const missing = missingBillingDetails(agreement);
  if (missing.length > 0) throw new InvoiceError(`Billing details missing: ${missing.join(', ')}`);

  // The invoice being replaced bills the same nights — never a prior for its replacement.
  const preview = await previewInvoice(agreement, inv.periodFrom, inv.periodTo, opts.reservations, {
    excludeInvoiceIds: opts.replaces ? [opts.replaces.invoiceId] : [],
  });
  if (opts.requireVerified && !preview.verified) throw new InvoiceError('Beds24 could not be read to verify the stays');
  if (opts.requireBooked && preview.pending.length > 0) {
    throw new InvoiceError(
      `${preview.pending.length} stay(s) in this period are not booked in Beds24 yet (stay ${preview.pending.map((p) => p.seq).join(', ')}) — create or skip them first`,
    );
  }
  if (preview.lines.length === 0 || preview.totalCzk <= 0) throw new InvoiceError('Nothing to invoice in this period — no booked, priced nights');

  const year = Number(opts.today.slice(0, 4));
  const issued = await numberAndFreezeInvoice(inv.id, year, {
    issueDate: opts.today,
    amountCzk: amountToDb(preview.totalCzk),
    lines: preview.lines,
    billTo: { ...billToFromAgreement(agreement), ...(opts.replaces ? { replaces: opts.replaces } : {}) },
  });
  if (!issued) throw new InvoiceError('Someone else issued this invoice a moment ago — reload', 409);

  let revenueError: string | null = null;
  try {
    await upsertRevenueRecord(issued);
  } catch (err) {
    revenueError = err instanceof Error ? err.message : String(err);
    console.error(`[corporate-invoice] revenue record for ${issued.invoiceNumber} failed:`, err);
  }
  return { invoice: issued, preview, revenueError };
}

// ─── Revenue record (Accounting → Revenue, bank auto-match) ─────────────────

export const revenueIdFor = (invoiceId: string) => `rev-${invoiceId}`;

export function describePeriod(inv: Pick<CorporateInvoice, 'billedMonth' | 'periodFrom' | 'periodTo'>): string {
  return inv.billedMonth ? monthLabel(inv.billedMonth) : `${offerDate(inv.periodFrom)} – ${offerDate(addDays(inv.periodTo, 1))}`;
}

/** The issued PDF as filed in Drive — kept on the revenue record. */
export interface InvoiceDriveFile {
  fileId: string;
  fileName: string;
  url: string;
}

/**
 * The issued invoice as a revenue record: category accommodation_direct,
 * pending until Accounting's auto-match pairs it with the company's transfer
 * (by the VS = invoice number digits, or the company name + exact amount).
 *
 * `drive` records the PDF filed to "Baker House - Příjmy", which is what
 * Statements → invoice folder copies for the accountant. Without it the record
 * keeps whatever file it already had. Also (re)creates a record that failed to
 * write at issue time.
 */
export async function upsertRevenueRecord(inv: CorporateInvoice, drive?: InvoiceDriveFile): Promise<void> {
  if (!inv.invoiceNumber || inv.amountCzk === null || !inv.billTo) return;
  const all = await readAllRevenueInvoices();
  const id = revenueIdFor(inv.id);
  const prev = all.find((r) => r.id === id);
  const record: RevenueInvoice = {
    id,
    sourceType: 'issued',
    category: prev?.category ?? 'accommodation_direct',
    status: prev?.status ?? 'pending',
    invoiceNumber: inv.invoiceNumber,
    invoiceDate: inv.issueDate,
    dueDate: inv.dueDate,
    amountCZK: inv.amountCzk,
    clientName: inv.billTo.companyName,
    description: `Corporate ${describePeriod(inv)} · ${inv.agreementId}`,
    bankTransactionId: prev?.bankTransactionId,
    reconciledAt: prev?.reconciledAt,
    driveFileId: drive?.fileId ?? prev?.driveFileId,
    driveFileName: drive?.fileName ?? prev?.driveFileName,
    driveUrl: drive?.url ?? prev?.driveUrl,
    createdAt: prev?.createdAt ?? new Date().toISOString(),
  };
  const next = prev ? all.map((r) => (r.id === id ? record : r)) : [...all, record];
  await writeAllRevenueInvoices(next);
}

/** Void → the revenue record becomes a "mistake" (kept, out of the P&L and matching). */
async function markRevenueRecordMistake(inv: CorporateInvoice): Promise<void> {
  const all = await readAllRevenueInvoices();
  const id = revenueIdFor(inv.id);
  if (!all.some((r) => r.id === id)) return;
  await writeAllRevenueInvoices(all.map((r) => (r.id === id ? { ...r, category: 'mistake' as const } : r)));
}

/**
 * Bank matching happens in Accounting, on the revenue record. Carry it over:
 * an issued/sent invoice whose record is reconciled is paid. Returns the
 * invoices with any newly paid ones updated.
 */
export async function syncPaidFromBank(invoices: CorporateInvoice[], revenueRecords?: RevenueInvoice[]): Promise<CorporateInvoice[]> {
  const open = invoices.filter((i) => (i.status === 'issued' || i.status === 'sent') && i.invoiceNumber);
  if (open.length === 0) return invoices;
  let revenue: RevenueInvoice[];
  try {
    revenue = revenueRecords ?? (await readAllRevenueInvoices());
  } catch (err) {
    console.error('[corporate-invoice] revenue read for paid sync failed:', err);
    return invoices;
  }
  const byId = new Map(revenue.map((r) => [r.id, r]));
  const updated = new Map<string, CorporateInvoice>();
  for (const inv of open) {
    const rec = byId.get(revenueIdFor(inv.id));
    if (!rec || rec.status !== 'reconciled') continue;
    const paidAt = (rec.reconciledAt ?? new Date().toISOString()).slice(0, 10);
    const next = await updateInvoice(inv.id, { status: 'paid', paidAt, paidSource: 'bank' }).catch(() => null);
    if (next) updated.set(inv.id, next);
  }
  return invoices.map((i) => updated.get(i.id) ?? i);
}

/** Each invoice with the Drive link of its filed PDF (null = not filed yet). */
export function attachDriveLinks(invoices: CorporateInvoice[], revenue: RevenueInvoice[]): CorporateInvoice[] {
  const byId = new Map(revenue.map((r) => [r.id, r]));
  return invoices.map((inv) => {
    const rec = byId.get(revenueIdFor(inv.id));
    const driveUrl = rec?.driveFileId ? rec.driveUrl || `https://drive.google.com/file/d/${rec.driveFileId}/view` : null;
    return { ...inv, driveUrl };
  });
}

// ─── Payment state ───────────────────────────────────────────────────────────

export async function voidInvoice(invoiceId: string): Promise<CorporateInvoice> {
  const inv = await getInvoice(invoiceId);
  if (!inv) throw new InvoiceError('Invoice not found', 404);
  if (inv.status === 'paid') throw new InvoiceError('A paid invoice cannot be voided — undo "paid" first if that was a mistake');
  if (inv.invoiceNumber) {
    const revenue = (await readAllRevenueInvoices()).find((r) => r.id === revenueIdFor(inv.id));
    if (revenue && (revenue.status === 'reconciled' || revenue.bankTransactionId)) {
      throw new InvoiceError('This invoice is already matched to a bank payment in Accounting — unlink it there first');
    }
    await markRevenueRecordMistake(inv);
  }
  const updated = await updateInvoice(inv.id, { status: 'void' });
  if (!updated) throw new InvoiceError('Invoice not found', 404);
  return updated;
}

// ─── Replacing a wrong invoice ───────────────────────────────────────────────

/**
 * Replace an issued/sent, unpaid invoice with a new one over the same nights:
 * the new invoice is issued today with a "replaces <number>" note on the
 * document (billTo.replaces), THEN the old one is voided (number stays used,
 * revenue record → mistake). The amount is computed fresh — live Beds24 and
 * the true-up against the other issued invoices — so a wrong amount is
 * corrected by fixing the booking (or the engine), never typed in.
 *
 * Order on purpose: if issuing fails nothing changed (the half-made row is
 * removed); if voiding fails the new invoice stands and `voidError` says to
 * void the old one by hand. Not emailed here — the route sends it.
 */
export async function replaceInvoice(
  oldId: string,
  opts: { today: string; dueDate?: string | null; createdBy: string },
): Promise<{ invoice: CorporateInvoice; preview: InvoicePreview; revenueError: string | null; voided: CorporateInvoice | null; voidError: string | null }> {
  const old = await getInvoice(oldId);
  if (!old) throw new InvoiceError('Invoice not found', 404);
  if (old.status === 'paid') throw new InvoiceError('A paid invoice cannot be replaced — undo "paid" first if that was a mistake');
  if (!old.invoiceNumber || (old.status !== 'issued' && old.status !== 'sent')) {
    throw new InvoiceError(`Only an issued or sent invoice can be replaced (this one is ${old.status})`);
  }
  const revenue = (await readAllRevenueInvoices()).find((r) => r.id === revenueIdFor(old.id));
  if (revenue && (revenue.status === 'reconciled' || revenue.bankTransactionId)) {
    throw new InvoiceError('This invoice is already matched to a bank payment in Accounting — unlink it there first');
  }
  // Keep the original due date while it is still ahead; otherwise a week from today.
  const dueDate = opts.dueDate ?? (old.dueDate >= opts.today ? old.dueDate : addDays(opts.today, 7));
  if (dueDate < opts.today) throw new InvoiceError('The due date cannot be before today');

  const id = newInvoiceId();
  await insertInvoices([
    {
      id,
      agreementId: old.agreementId,
      kind: old.kind,
      status: 'scheduled',
      periodFrom: old.periodFrom,
      periodTo: old.periodTo,
      billedMonth: old.billedMonth,
      issueDate: opts.today,
      dueDate,
      dueRule: dueDate === old.dueDate ? old.dueRule : null,
      includePaymentDetails: old.includePaymentDetails,
      createdBy: opts.createdBy,
    },
  ]);
  let issued: Awaited<ReturnType<typeof issueInvoice>>;
  try {
    // The whole point is the right amount: never fall back to the agreed figures.
    issued = await issueInvoice(id, {
      today: opts.today,
      requireVerified: true,
      replaces: { invoiceId: old.id, invoiceNumber: old.invoiceNumber, issueDate: old.issueDate },
    });
  } catch (err) {
    await deleteScheduledInvoice(id).catch(() => {});
    throw err;
  }

  let voided: CorporateInvoice | null = null;
  let voidError: string | null = null;
  try {
    voided = await voidInvoice(old.id);
  } catch (err) {
    voidError = err instanceof Error ? err.message : String(err);
    console.error(`[corporate-invoice] ${issued.invoice.invoiceNumber} issued, but voiding ${old.invoiceNumber} failed:`, err);
  }
  return { ...issued, voided, voidError };
}

/** Nights in the range — for labels. */
export function rangeNights(periodFrom: string, periodTo: string): number {
  return nightsBetween(periodFrom, addDays(periodTo, 1));
}
