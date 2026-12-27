import QRCodeLib from "qrcode";
import type { Reservation, InvoiceData, InvoiceModification, InvoiceSplit, PaymentStatus } from "@/types/reservation";
import { formatDate, formatCurrencyExact } from "./formatters";

/**
 * A Czech/Slovak DIČ for a *company* is the country prefix plus its 8-digit
 * IČO, so the IČO is recoverable when the guest only gave us the DIČ. Returns
 * null for foreign VAT numbers ("PL5251985295" — no IČO exists, and stripping
 * the prefix would invent one) and for Czech personal tax IDs (birth number:
 * 9-10 digits, not an IČO).
 */
export function deriveIcoFromDic(dic: string | null | undefined): string | null {
  if (!dic) return null;
  const m = dic.toUpperCase().replace(/\s/g, "").match(/^(?:CZ|SK)(\d{8})$/);
  return m ? m[1] : null;
}

/** The billing identity we need before an invoice can be raised unattended. */
export interface InvoiceIdentityFields {
  companyName: string | null;
  ico: string | null;
  dic: string | null;
  email: string | null;
}

/** What a mandatory field is called in the ask to the guest and in the drawer. */
export type InvoiceMandatoryField = "companyName" | "companyId" | "email";

/**
 * SINGLE SOURCE OF TRUTH for "do we have enough to invoice this guest?" —
 * shared by the chat flow's auto-complete gate, the daily send cron and the
 * drawer's collection panel, so the operator never sees "collected" next to a
 * request the pipeline still thinks is incomplete.
 *
 * companyAddress is never mandatory. The identifier is IČO **or** a VAT/DIČ:
 * a Polish, German or Slovak company has no Czech 8-digit IČO, and demanding
 * one stranded every foreign request in awaiting-info while we nagged the
 * guest for a number that does not exist.
 */
export function missingInvoiceFields(
  fields: InvoiceIdentityFields,
): InvoiceMandatoryField[] {
  const out: InvoiceMandatoryField[] = [];
  if (!fields.companyName) out.push("companyName");
  if (!fields.ico && !fields.dic) out.push("companyId");
  if (!fields.email) out.push("email");
  return out;
}

/**
 * What to actually ASK the guest for, which is not the same as what is missing.
 *
 * While we have no company identifier yet, we do not ask for the company name:
 * a Czech IČO resolves to the registered name through ARES, so asking for both
 * spends the guest's patience on a field we are about to look up — and the
 * registered name is the better one for a tax document anyway.
 *
 * If the identifier that comes back turns out to be a foreign VAT number that
 * ARES cannot resolve, the name is still missing on the next pass and gets
 * asked for then. No extra state: it falls out of asking for whatever is
 * missing at the time.
 */
export function invoiceFieldsToAskFor(
  missing: InvoiceMandatoryField[],
): InvoiceMandatoryField[] {
  if (missing.includes("companyId") && missing.includes("companyName")) {
    return missing.filter((f) => f !== "companyName");
  }
  return missing;
}

/**
 * Where a dismissed invoice request belongs if the operator undoes the
 * dismissal. Derived from the stored fields rather than remembered, so there's
 * no extra column to migrate and no chance of restoring a status the data no
 * longer supports: a complete set is a finished request, an incomplete one goes
 * back to the agent's queue.
 *
 * Only ever applied to requests the drawer's collection panel could dismiss
 * (awaiting-info / accepted / auto-completed) — a legacy `pending` row is
 * dismissed from the Accept/Reject banner, which has no undo.
 */
export function restoredInvoiceRequestStatus(
  fields: InvoiceIdentityFields,
): "auto-completed" | "awaiting-info" {
  return missingInvoiceFields(fields).length === 0 ? "auto-completed" : "awaiting-info";
}

/**
 * The reservation already has what the chat agent is still chasing the guest
 * for: the invoice has been issued or sent, or the invoice details stored on
 * the reservation (typed in the drawer, or set when the booking was made) fill
 * every gap the request has. The 24h reminder must not go out then — it used to
 * re-ask guests for an email the operator had already put on the invoice.
 * Callers pass invoiceData with the billing email already cleaned
 * of channel-conduit aliases.
 */
export function invoiceRequestSettledOnReservation(
  fields: InvoiceIdentityFields,
  reservation: { invoiceData?: Partial<InvoiceData> | null; invoiceStatus?: string } | null | undefined,
): boolean {
  if (!reservation) return false;
  if (reservation.invoiceStatus === "Issued" || reservation.invoiceStatus === "Sent") return true;
  const stored = reservation.invoiceData;
  if (!stored) return false;
  return missingInvoiceFields({
    companyName: fields.companyName || stored.companyName?.trim() || null,
    ico: fields.ico || stored.ico?.trim() || null,
    dic: fields.dic || stored.vatNumber?.trim() || null,
    email: fields.email || stored.billingEmail?.trim() || null,
  }).length === 0;
}

/** A past stay whose invoice still hasn't gone out. */
export interface UnsentInvoice {
  reservation: Reservation;
  checkOut: string;
  daysOverdue: number;
  /** What a send is short of, from what a send would actually use. */
  missing: InvoiceMandatoryField[];
  /** The chat agent is still waiting on the guest for the rest. */
  awaitingGuest: boolean;
}

/**
 * Past stays the guest asked to be invoiced for, where nothing has been
 * emailed. Two ways a booking lands here, and both were invisible once the
 * stay was over:
 *   - the agent collected the details and queued the checkout-dated send task,
 *     but the send never happened (details incomplete for the unattended run,
 *     or the checkout fell outside its 3-day catch-up window);
 *   - the agent is still stuck waiting on the guest, so no task exists at all.
 *
 * Oldest first: the longest-unsent invoice is the one to chase.
 */
export function unsentInvoices(reservations: Reservation[], today: string): UnsentInvoice[] {
  const rows: UnsentInvoice[] = [];
  for (const r of reservations) {
    if (r.isCancelled) continue;
    if (r.invoiceStatus === "Sent") continue;
    if (!r.checkOutDate || r.checkOutDate >= today) continue;

    // A rejected request means the operator already said "no invoice wanted".
    const live = (r.invoiceRequests ?? []).find((ir) => ir.status !== "rejected");
    const hasOpenTask = (r.issues ?? []).some((i) => i.category === "invoice" && !i.resolved);
    if (!hasOpenTask && !live) continue;

    const d = r.invoiceData;
    rows.push({
      reservation: r,
      checkOut: r.checkOutDate,
      daysOverdue: Math.round(
        (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${r.checkOutDate}T00:00:00Z`)) / 86_400_000,
      ),
      // Saved details are what a send uses; the collected ones are the fallback
      // for a request the agent never got to write onto the reservation.
      missing: missingInvoiceFields({
        companyName: d?.companyName?.trim() || live?.companyName || null,
        ico: d?.ico?.trim() || live?.ico || null,
        dic: d?.vatNumber?.trim() || live?.dic || null,
        email: d?.billingEmail?.trim() || live?.email || null,
      }),
      awaitingGuest: live?.status === "awaiting-info",
    });
  }
  return rows.sort((a, b) => a.checkOut.localeCompare(b.checkOut));
}

/** Count calendar nights between two ISO date strings (exclusive end, same as reservations). */
function nightsBetween(from: string, to: string): number {
  const a = new Date(from + "T00:00:00");
  const b = new Date(to + "T00:00:00");
  return Math.max(0, Math.round((b.getTime() - a.getTime()) / 86_400_000));
}

/** Short date label, e.g. "3 Apr". */
function shortDate(iso: string): string {
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

const GOLD = "#B08D57";
const DARK_BROWN = "#3B2F2F";
const MID_BROWN = "#6b5b4e";
const GREEN = "#2F7A4D";
const AMBER = "#8A6414";
const RED = "#A1452F";

/** Bilingual chip copy + colours per payment status. */
const PAYMENT_STATUS_LABELS: Record<string, { text: string; color: string; bg: string }> = {
  "Paid":           { text: "UHRAZENO / PAID",                    color: GREEN,     bg: "#EDF6F0" },
  "Partially Paid": { text: "ČÁSTEČNĚ UHRAZENO / PARTIALLY PAID", color: AMBER,     bg: "#FBF4E4" },
  "Unpaid":         { text: "NEUHRAZENO / UNPAID",                color: RED,       bg: "#FBF0ED" },
  "Refunded":       { text: "VRÁCENO / REFUNDED",                 color: MID_BROWN, bg: "#F4F1ED" },
};

export const PAYMENT_IBAN = "CZ2001000001311073630227";
export const PAYMENT_SWIFT = "KOMBCZPP";
export const PAYMENT_ACCOUNT_DISPLAY = "131-1073630227/0100";

export interface PaymentQRInfo {
  spdString: string;
  vs: string;
  amountCZK: number;
}

export function generateInvoiceNumber(reservationNumber: string): string {
  return `INV-${reservationNumber.slice(3)}`;
}

/**
 * Invoice number for one part of a split booking: `INV-<beds24Id>-<seq>`.
 * Keyed on the split's stable `seq`, not its position, so deleting one split
 * never renumbers an invoice that has already gone out.
 */
export function splitInvoiceNumber(reservationNumber: string, seq: number): string {
  return `${generateInvoiceNumber(reservationNumber)}-${seq}`;
}

/** Round to whole haléře — the smallest unit a Czech invoice can state. */
export function roundHaler(amountCzk: number): number {
  return Math.round(amountCzk * 100) / 100;
}

/**
 * Divide `totalCzk` into one amount per entry in `weights`, in proportion to
 * those weights, so that every amount is a whole number of haléře AND the
 * amounts sum back to `totalCzk` EXACTLY.
 *
 * Used wherever one price becomes several figures on paper:
 *   - line items for a stay split across date ranges (weights = nights each)
 *   - "Split evenly" across N invoices (weights = all 1s)
 *
 * The exactness is the whole point. These numbers go to a guest's accounting
 * team, and parts that don't add up to the stay are a discrepancy they chase.
 * Proportional division almost never lands on whole haléře — 100.00 over three
 * nights is 33.333… each — so a leftover haléř or two always has to be placed
 * somewhere deliberately.
 *
 * Contract:
 *   allocateCzk(100, [1, 1, 1])  → three amounts summing to exactly 100
 *   allocateCzk(3687.67, [1, 1]) → two amounts summing to exactly 3687.67
 *   allocateCzk(900, [2, 1])     → [600, 300]
 *   allocateCzk(100, [])         → []
 *   weights that are all zero    → divide evenly rather than returning zeros
 */
export function allocateCzk(totalCzk: number, weights: number[]): number[] {
  if (weights.length === 0) return [];

  // Work in whole haléře as integers. Doing this on the crown floats would
  // reintroduce the drift the exact amounts exist to avoid.
  const totalHaler = Math.round(totalCzk * 100);
  const weightSum = weights.reduce((sum, w) => sum + (Number(w) || 0), 0);
  // Nothing to divide in proportion to → share equally.
  const effective = weightSum > 0 ? weights.map((w) => Number(w) || 0) : weights.map(() => 1);
  const effectiveSum = weightSum > 0 ? weightSum : weights.length;

  const exact = effective.map((w) => (totalHaler * w) / effectiveSum);
  const amounts = exact.map(Math.floor);
  // Flooring always undershoots, never by more than one haléř per part.
  let leftover = totalHaler - amounts.reduce((sum, h) => sum + h, 0);

  // Largest remainder: the parts that lost most to flooring get the spare
  // haléře first. Each part then lands within one haléř of its fair share,
  // rather than the last invoice quietly absorbing all of the correction —
  // these go to different companies, and a visible gap invites questions.
  const byRemainder = exact
    .map((value, index) => ({ index, frac: value - Math.floor(value) }))
    .sort((a, b) => b.frac - a.frac);

  for (const { index } of byRemainder) {
    if (leftover <= 0) break;
    amounts[index] += 1;
    leftover -= 1;
  }

  return amounts.map((haler) => haler / 100);
}

/**
 * Slack allowed when comparing split amounts against the booking price.
 *
 * Half a haléř — enough to absorb the binary floating-point error in summing
 * decimal amounts (0.1 + 0.2 !== 0.3), and nothing more. It used to be a whole
 * crown, because the parts were seeded as whole crowns and an odd price could
 * not be divided evenly. Now that a part can carry haléře the parts add up
 * exactly, so a crown of slack would just be a crown of silent overbilling.
 */
export const SPLIT_ROUNDING_TOLERANCE_CZK = 0.005;

/**
 * How much of the booking the splits account for. `over` is the guard the
 * drawer alerts on — the parts of a bill may add up to less than the booking
 * (the rest is simply not invoiced) but never to more.
 */
export function splitTotals(bookingPrice: number, splits: InvoiceSplit[] | undefined): {
  allocated: number;
  remaining: number;
  over: boolean;
} {
  const allocated = (splits ?? []).reduce((sum, s) => sum + (Number(s.amountCzk) || 0), 0);
  const remaining = bookingPrice - allocated;
  return { allocated, remaining, over: remaining < -SPLIT_ROUNDING_TOLERANCE_CZK };
}

/**
 * Deterministic RevenueInvoice id. One per issued document: the booking itself,
 * or one per split. Deterministic so re-issuing updates the record in place
 * instead of double-counting the revenue.
 */
export function revenueInvoiceId(reservationNumber: string, seq?: number): string {
  return seq == null ? `rev-${reservationNumber}` : `rev-${reservationNumber}-${seq}`;
}

/**
 * Who the stay was for, as the invoice line item names them: the lead guest,
 * then everyone recorded on the booking with them (`additionalGuests`, from the
 * Beds24 comment line the New Booking modal writes). A company paying for two
 * colleagues wants both names on the document it books as an expense.
 */
export function invoiceGuestNames(
  res: Pick<Reservation, "firstName" | "lastName" | "additionalGuests">,
): string {
  const lead = `${res.firstName ?? ""} ${res.lastName ?? ""}`.trim();
  return [lead, ...(res.additionalGuests ?? [])].filter(Boolean).join(", ");
}

/**
 * Payment status as the drawer shows it: a manual override always wins over the
 * Beds24/Stripe-derived value. Read-only — this never changes payment state.
 */
export function effectivePaymentStatus(res: Reservation): PaymentStatus | null {
  return res.paymentStatusOverride ?? res.paymentStatus ?? null;
}

/**
 * How the guest's money reached us, for the invoice status band.
 *
 *  - Booking.com / Airbnb collect from the guest themselves.
 *  - Direct-Web is the rental site, whose checkout is Stripe-only (it writes
 *    deposit = price into Beds24 straight from the Stripe webhook).
 *  - Direct-Phone goes through Stripe whenever a payment link was actually
 *    paid, which is exactly what a settled AdditionalPayment records.
 *
 * Returns null when we genuinely cannot tell — legacy `Direct` bookings typed
 * straight into the Beds24 UI carry no instrument at all, and guessing one on
 * an accounting document is worse than saying nothing.
 */
export function resolvePaymentChannel(res: Reservation): { cs: string; en: string } | null {
  if (res.channel === "Booking.com") return { cs: "Booking.com", en: "Booking.com" };
  if (res.channel === "Airbnb") return { cs: "Airbnb", en: "Airbnb" };

  const settledStripePayment = (res.additionalPayments ?? []).some(
    p => p.status === "paid" || p.status === "partially-refunded" || p.status === "refunded"
  );
  if (res.channel === "Direct-Web" || settledStripePayment) {
    return { cs: "platební bránu Stripe", en: "Stripe payment gateway" };
  }
  return null;
}

/**
 * Status band: payment status, how it was paid, and the confirmed-and-valid
 * statement. Purely derived from the reservation — nothing here writes back.
 */
function buildStatusBandHTML(res: Reservation, ownTotal: boolean): string {
  const status = effectivePaymentStatus(res);
  const chip = status ? PAYMENT_STATUS_LABELS[status] : undefined;
  const paidChannel = resolvePaymentChannel(res);
  const isPaidish = status === "Paid" || status === "Partially Paid";

  const methodLine = isPaidish && paidChannel
    ? `Uhrazeno přes ${paidChannel.cs} / Paid via ${paidChannel.en}`
    : "";

  // Outstanding balance only makes sense against the booking's own price, so
  // it is suppressed on any document carrying its own total — a modified
  // variant or one part of a split.
  const outstandingLine =
    status === "Partially Paid" && !ownTotal && typeof res.amountPaid === "number"
      ? `Uhrazeno / Paid: ${formatCurrencyExact(res.amountPaid)} · Zbývá uhradit / Outstanding: ${formatCurrencyExact(Math.max(0, res.price - res.amountPaid))}`
      : "";

  const cancelled = res.isCancelled === true || (res.status ?? "").toLowerCase().startsWith("cancel");
  const bookingStateLine = cancelled
    ? "Rezervace byla zrušena. / This reservation has been cancelled."
    : "Rezervace je potvrzená a platná. / This reservation is confirmed and valid.";

  return `
  <!-- Payment + booking status -->
  <div style="padding:10px 20px 12px;border-top:1px solid #EFEAE4">
    <div style="color:${GOLD};font-weight:bold;font-size:10px;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px">Stav / Status</div>
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      ${chip ? `<span style="display:inline-block;border:1px solid ${chip.color};background:${chip.bg};color:${chip.color};font-size:11px;font-weight:bold;letter-spacing:0.4px;padding:3px 10px;border-radius:11px">${chip.text}</span>` : ""}
      ${methodLine ? `<span style="font-size:12px;color:${DARK_BROWN};font-weight:500">${methodLine}</span>` : ""}
    </div>
    ${outstandingLine ? `<div style="font-size:11px;color:${MID_BROWN};margin-top:5px">${outstandingLine}</div>` : ""}
    <div style="font-size:12px;color:${cancelled ? RED : MID_BROWN};margin-top:6px">${bookingStateLine}</div>
  </div>`;
}

/**
 * Extras that don't belong to the booking itself — what one part of a split
 * bills, and to whom. Kept as an options bag so the six positional params
 * above stay as they are for every existing caller.
 *
 * Deliberately nothing that marks the document as part of a split: each
 * invoice has to read as a standalone invoice to the party receiving it.
 */
export interface InvoiceRenderOptions {
  /** Bill this amount instead of the booking price (one part of a split). */
  amountOverride?: number;
  /** Name on the line item; defaults to the booking guest. */
  guestName?: string;
}

export function buildInvoiceHTML(
  res: Reservation,
  invoiceData: InvoiceData,
  invoiceNum: string,
  payment?: { qrDataUrl: string; info: PaymentQRInfo },
  forEmail = false,
  modification?: InvoiceModification,
  opts?: InvoiceRenderOptions
): string {
  const today = new Date().toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric",
  });

  // ── Details grid cells ──────────────────────────────────────────────────────
  const cell = (label: string, value: string) => `
    <div>
      <div style="color:${GOLD};font-size:9px;font-weight:bold;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:3px">${label}</div>
      <div style="color:${DARK_BROWN};font-weight:500;font-size:13px">${value}</div>
    </div>`;

  let detailCells: string;
  if (modification) {
    const datesHtml = modification.dateRanges
      .map(r => `${shortDate(r.from)} – ${shortDate(r.to)}`)
      .join("<br/>");
    detailCells = [
      cell("Pokoj / Room", modification.room || res.room),
      cell("Datum / Dates", datesHtml),
      cell("Nocí / Nights", String(modification.numberOfNights)),
      cell("Hostů / Guests", String(modification.numberOfGuests)),
      cell("Rezervace / Booking", res.reservationNumber),
    ].join("");
  } else {
    detailCells = [
      cell("Pokoj / Room", res.room),
      cell("Příjezd / Check-in", formatDate(res.checkInDate)),
      cell("Odjezd / Check-out", formatDate(res.checkOutDate)),
      cell("Nocí / Nights", String(res.numberOfNights)),
      cell("Hostů / Guests", String(res.numberOfGuests)),
      cell("Rezervace / Booking", res.reservationNumber),
    ].join("");
  }

  // Resolve overridable line-item bits (defaults to Beds24-derived values).
  const guestNameLine = modification?.guestName?.trim()
    || opts?.guestName?.trim()
    || invoiceGuestNames(res);
  const lineDescription = modification?.lineDescription?.trim()
    || "Ubytování / Accommodation";

  // Invoice total: a modification may override the amount (self-contained to
  // this invoice — never touches res.price / the booking). Falls back to the
  // booking price when no override is set.
  // A split bills its own share; a modification may override the total; both
  // are self-contained to the document — neither touches res.price.
  const invoiceTotal = opts?.amountOverride != null
    ? opts.amountOverride
    : modification?.amount != null ? modification.amount : res.price;

  // ── Line items ──────────────────────────────────────────────────────────────
  let lineItemsHtml: string;
  if (modification && modification.dateRanges.length > 0) {
    const totalNights = modification.numberOfNights > 0 ? modification.numberOfNights : 1;
    const avgPPN = invoiceTotal / totalNights; // price per night (average)

    // Distribute the invoice total across the ranges, in proportion to their
    // nights, to the haléř — the line items must sum to the Total row.
    const ranges = modification.dateRanges;
    const nightsList = ranges.map(r => nightsBetween(r.from, r.to));
    const linePrices = allocateCzk(invoiceTotal, nightsList);

    lineItemsHtml = ranges.map((r, i) => {
      const isLast = i === ranges.length - 1;
      const borderStyle = isLast ? "border-bottom:1px solid #EFEAE4" : "border-bottom:1px solid #f0ebe4";
      return `<div style="display:grid;grid-template-columns:1fr auto auto auto;gap:8px;padding-bottom:6px;margin-bottom:${isLast ? "0" : "4px"};${borderStyle};font-size:13px">
      <span>${lineDescription}<br/><span style="font-size:11px;color:${MID_BROWN}">${guestNameLine} · ${shortDate(r.from)} – ${shortDate(r.to)}</span></span>
      <span style="text-align:right;min-width:40px">${nightsList[i]}</span>
      <span style="text-align:right;min-width:80px">${formatCurrencyExact(avgPPN)}</span>
      <span style="text-align:right;min-width:80px">${formatCurrencyExact(linePrices[i])}</span>
    </div>`;
    }).join("");
  } else {
    const unitPrice = res.numberOfNights > 0 ? invoiceTotal / res.numberOfNights : invoiceTotal;
    lineItemsHtml = `<div style="display:grid;grid-template-columns:1fr auto auto auto;gap:8px;padding-bottom:8px;border-bottom:1px solid #EFEAE4;font-size:13px">
      <span>${lineDescription}<br/><span style="font-size:11px;color:${MID_BROWN}">${guestNameLine}</span></span>
      <span style="text-align:right;min-width:40px">${res.numberOfNights}</span>
      <span style="text-align:right;min-width:80px">${formatCurrencyExact(unitPrice)}</span>
      <span style="text-align:right;min-width:80px">${formatCurrencyExact(invoiceTotal)}</span>
    </div>`;
  }

  // ── Payment + booking status band ──────────────────────────────────────────
  const statusBandHtml = buildStatusBandHTML(
    res,
    opts?.amountOverride != null || modification?.amount != null,
  );

  return `<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8" />
  <title>${invoiceNum}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Great+Vibes&display=swap" rel="stylesheet" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: sans-serif; background: #fff; color: ${DARK_BROWN}; }
    .invoice { max-width: 720px; margin: 0 auto; padding: 0; }
    @media print {
      body { margin: 0; }
      .invoice { max-width: 100%; }
    }
    @page { size: A4; margin: 14mm 18mm; }
  </style>
  ${!forEmail ? `<script>
    document.fonts.ready.then(function() {
      window.print();
      window.addEventListener('afterprint', function() { window.close(); });
    });
  </script>` : ''}
</head>
<body>
<div class="invoice">

  <!-- Brand -->
  <div style="font-family:'Great Vibes',cursive;font-size:52px;color:${GOLD};text-align:center;padding:18px 24px 4px;line-height:1.1">
    Baker House Apartments
  </div>

  <!-- Provider + Invoice number -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid ${GOLD};padding:10px 20px 14px;gap:16px">
    <div style="flex:1">
      <div style="color:${GOLD};font-weight:bold;font-size:10px;text-transform:uppercase;letter-spacing:1px;margin-bottom:4px">Dodavatel / Provider</div>
      <div style="font-weight:bold;font-size:13px">Truthseeker s.r.o.</div>
      <div style="color:${MID_BROWN};font-size:12px">Šumavská 493/10, 602 00 Brno</div>
      <div style="color:${MID_BROWN};font-size:12px">IČ: 19876106</div>
      <div style="font-style:italic;color:${GOLD};font-size:11px;margin-top:2px">Nejsme plátci DPH / Non-VAT payer</div>
    </div>
    <div style="text-align:right;flex-shrink:0">
      <div style="font-size:16px;font-weight:bold;margin-bottom:4px">FAKTURA č. / INVOICE No. ${invoiceNum}</div>
      <div style="color:${MID_BROWN};font-size:12px">Datum / Date: ${today}</div>
      <div style="color:${MID_BROWN};font-size:12px">Rezervace: #${res.reservationNumber}</div>
    </div>
  </div>

  <!-- Customer -->
  <div style="padding:12px 20px;border-bottom:1px solid #EFEAE4">
    <div style="color:${GOLD};font-weight:bold;font-size:10px;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px">Odběratel / Customer</div>
    <div style="font-weight:bold;font-size:13px">${invoiceData.companyName}</div>
    <div style="color:${MID_BROWN};font-size:12px">${invoiceData.companyAddress}</div>
    ${invoiceData.ico ? `<div style="color:${MID_BROWN};font-size:12px">IČO: ${invoiceData.ico}</div>` : ""}
    ${invoiceData.vatNumber ? `<div style="color:${MID_BROWN};font-size:12px">DIČ: ${invoiceData.vatNumber}</div>` : ""}
  </div>

  <!-- Booking details grid -->
  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:12px 20px;border-bottom:1px solid #EFEAE4;background:#fdfaf7">
    ${detailCells}
  </div>

  <!-- Line items -->
  <div style="padding:12px 20px">
    <div style="display:grid;grid-template-columns:1fr auto auto auto;gap:8px;border-bottom:1px solid #d4c4b0;padding-bottom:5px;margin-bottom:6px;color:${GOLD};font-size:10px;font-weight:bold;text-transform:uppercase;letter-spacing:0.5px">
      <span>Popis / Description</span>
      <span style="text-align:right;min-width:40px">Nocí</span>
      <span style="text-align:right;min-width:80px">Cena / night</span>
      <span style="text-align:right;min-width:80px">Celkem</span>
    </div>
    ${lineItemsHtml}
    <div style="display:flex;justify-content:space-between;margin-top:8px;font-weight:bold;font-size:15px">
      <span>Celkem / Total</span>
      <span style="color:${GOLD}">${formatCurrencyExact(invoiceTotal)}</span>
    </div>
  </div>
${statusBandHtml}
  ${payment ? `
  <!-- Payment QR -->
  <div style="padding:12px 20px;border-top:1px solid #EFEAE4;display:flex;align-items:center;gap:16px;background:#fdfaf7">
    <div style="flex-shrink:0;background:#fff;padding:6px;border:1px solid #e8e0d6;border-radius:6px">
      <img src="${payment.qrDataUrl}" width="100" height="100" style="display:block" />
    </div>
    <div>
      <div style="color:${GOLD};font-weight:bold;font-size:10px;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px">Platba / Payment</div>
      <div style="font-size:11px;color:${MID_BROWN};margin-bottom:2px">Číslo účtu: ${PAYMENT_ACCOUNT_DISPLAY}</div>
      <div style="font-size:11px;color:${MID_BROWN};margin-bottom:2px">IBAN: ${PAYMENT_IBAN.replace(/(.{4})/g, "$1 ").trim()}</div>
      <div style="font-size:11px;color:${MID_BROWN};margin-bottom:2px">SWIFT: ${PAYMENT_SWIFT}</div>
      <div style="font-size:11px;color:${MID_BROWN};margin-bottom:2px">VS: ${payment.info.vs}</div>
      <div style="font-size:12px;color:${DARK_BROWN};font-weight:bold;margin-top:4px">
        Částka / Amount: ${formatCurrencyExact(payment.info.amountCZK)}
      </div>
    </div>
  </div>` : ""}

  <!-- Footer -->
  <div style="border-top:1px solid #EFEAE4;padding:14px 20px 16px;text-align:center;background:#fdfaf7">
    <div style="color:${MID_BROWN};margin-bottom:2px;font-size:11px">Děkujeme za Vaši návštěvu! / Thank you for your stay!</div>
    <div style="font-family:'Great Vibes',cursive;font-size:34px;color:${GOLD};line-height:1.2">Patrik &amp; Zuzana</div>
    <a href="https://www.bakerhouseapartments.cz" style="font-size:13px;color:${GOLD};font-weight:600;text-decoration:none;display:block;margin-top:4px">www.bakerhouseapartments.cz</a>
    ${invoiceData.billingEmail ? `<div style="font-size:10px;color:#aaa;margin-top:1px">Billing: ${invoiceData.billingEmail}</div>` : ""}
  </div>

</div>
</body>
</html>`;
}

export async function printInvoice(
  res: Reservation,
  invoiceData: InvoiceData,
  paymentQRInfo?: PaymentQRInfo,
  modification?: InvoiceModification,
  opts?: InvoiceRenderOptions & { invoiceNumber?: string }
): Promise<void> {
  const invoiceNum = opts?.invoiceNumber ?? generateInvoiceNumber(res.reservationNumber);

  let payment: { qrDataUrl: string; info: PaymentQRInfo } | undefined;
  if (paymentQRInfo) {
    const qrDataUrl = await QRCodeLib.toDataURL(paymentQRInfo.spdString, {
      width: 200,
      margin: 1,
      errorCorrectionLevel: "M",
    });
    payment = { qrDataUrl, info: paymentQRInfo };
  }

  const html = buildInvoiceHTML(res, invoiceData, invoiceNum, payment, false, modification, opts);
  const printWindow = window.open("", "_blank", "width=900,height=700");
  if (!printWindow) {
    alert("Pop-up blocked — please allow pop-ups for this page to print invoices.");
    return;
  }
  printWindow.document.write(html);
  printWindow.document.close();
  printWindow.focus();
}
