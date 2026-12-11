'use client';
/**
 * "Add reservation" — one more stay under an EXISTING corporate agreement.
 *
 * The company asks for something outside the agreed pattern (extra nights, a
 * colleague in a second apartment, an earlier arrival). Instead of a new
 * agreement with the client retyped, the stay is added to this one, so it
 * runs on the same terms as the stays made at setup:
 *
 *   - priced by the agreement's rule (flat rate × nights, or the Beds24 web
 *     offer − the agreed discount), editable;
 *   - booked in Beds24 by the same …/create-bookings step (Corporate marker
 *     and flag, invoice notes, commission %);
 *   - billed by the agreement's invoices — every scheduled invoice takes all
 *     created stays whose nights fall in its range.
 *
 * Before saving, the form shows availability (same planner verdict as the
 * wizard — advisory, Beds24's own check is final) and which invoice each
 * night lands on, so a month that is already invoiced, or has no invoice
 * yet, is visible before the booking exists.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Reservation } from '@/types/reservation';
import { pragueToday } from '@/utils/periodUtils';
import { evaluateAvailability } from '@/utils/corporateAvailability';
import { addDays, computeStayPrice, isYmd, nightsBetween } from '@/utils/corporateSchedule';
import {
  countsTowardsAgreement,
  formatCzk,
  formatStayDate,
  formatStayRange,
  type AgreementDetail,
  type CorporateStay,
  type ScheduledAgreement,
  type StayPriceSource,
} from '@/utils/corporateShared';
import {
  invoiceCoverage,
  monthLabel,
  monthOf,
  type CorporateInvoice,
  type CoverageSegment,
} from '@/utils/corporateInvoice';
import { commissionCzk } from '@/utils/corporateCommission';
import { listInvoices } from './invoiceApi';
import {
  AvailabilityChip,
  Field,
  PRICE_SOURCE_LABEL,
  RoomTypeOptions,
  inputCls,
  joinGuestName,
  roomShortLabel,
  splitGuestName,
} from './ui';

interface Props {
  agreement: ScheduledAgreement<AgreementDetail>;
  /** The Invoice pill is available (billing details complete). */
  canInvoice: boolean;
  onClose: () => void;
  /** The agreement as the server holds it after the add (and the booking). */
  onAdded: (agreement: AgreementDetail) => void;
  /** Open the agreement's Invoices panel on its monthly schedule form. */
  onScheduleInvoices: () => void;
}

interface CreateResult {
  ok: boolean;
  reservationNumber: string | null;
  error: string | null;
}

interface Outcome {
  stay: CorporateStay;
  /** null = not sent to Beds24 (saved as planned). */
  booking: CreateResult | null;
  /** The create call itself failed (network / server) — the stay stays planned. */
  bookingError: string | null;
}

type QuoteState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; listPrice: number | null; source: 'offers' | 'calendar-nominal' | 'none'; error: string | null }
  | { kind: 'error'; error: string };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json as T;
}

const toNum = (s: string): number | null => {
  const t = s.trim().replace(/\s/g, '').replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

export default function AddReservationModal({ agreement, canInvoice, onClose, onAdded, onScheduleInvoices }: Props) {
  const today = pragueToday();
  const guests = agreement.adults + agreement.children;
  const pct = agreement.commissionPercent;

  const [arrival, setArrival] = useState('');
  const [departure, setDeparture] = useState('');
  const [roomId, setRoomId] = useState<number | null>(null); // null = planner's pick
  const [guestName, setGuestName] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [price, setPrice] = useState('');
  const [priceTouched, setPriceTouched] = useState(false);
  const [quote, setQuote] = useState<QuoteState>({ kind: 'idle' });

  const [reservations, setReservations] = useState<Reservation[] | null>(null);
  const [reservationsError, setReservationsError] = useState<string | null>(null);
  const [invoices, setInvoices] = useState<CorporateInvoice[] | null>(null);
  const [invoicesError, setInvoicesError] = useState<string | null>(null);

  const [saving, setSaving] = useState<'book' | 'plan' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  // Dashboard reservations (availability) and the agreement's invoices (coverage).
  useEffect(() => {
    let live = true;
    fetch('/api/bookings')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: Reservation[] = await res.json();
        if (live) setReservations(data);
      })
      .catch((e) => live && setReservationsError((e as Error).message));
    listInvoices(agreement.id)
      .then((inv) => live && setInvoices(inv))
      .catch((e) => live && setInvoicesError((e as Error).message));
    return () => {
      live = false;
    };
  }, [agreement.id]);

  const datesValid = isYmd(arrival) && isYmd(departure) && departure > arrival;
  const nights = datesValid ? nightsBetween(arrival, departure) : 0;

  // Room: the planner's pick among the agreed types until the operator chooses one.
  const judged = useMemo(() => {
    if (!datesValid) return null;
    const stay = { arrival, departure };
    return roomId === null
      ? evaluateAvailability(reservations, stay, agreement.roomIds, agreement.preferredRoomId, guests, today)
      : evaluateAvailability(reservations, stay, [roomId], roomId, guests, today);
  }, [datesValid, arrival, departure, roomId, reservations, agreement.roomIds, agreement.preferredRoomId, guests, today]);
  const effectiveRoom = roomId ?? judged?.roomId ?? agreement.preferredRoomId ?? agreement.roomIds[0];

  // Dynamic pricing: ask Beds24 for the web offer whenever dates or room change.
  const quoteSeq = useRef(0);
  useEffect(() => {
    if (agreement.pricingMode !== 'dynamic' || !datesValid) {
      setQuote({ kind: 'idle' });
      return;
    }
    const seq = ++quoteSeq.current;
    setQuote({ kind: 'loading' });
    const timer = setTimeout(() => {
      api<{ segments: { price: number | null; source: 'offers' | 'calendar-nominal' | 'none'; error?: string }[] }>(
        '/api/corporate/quote',
        {
          method: 'POST',
          body: JSON.stringify({
            adults: agreement.adults,
            children: agreement.children,
            segments: [{ roomId: effectiveRoom, from: arrival, to: departure }],
          }),
        },
      )
        .then((json) => {
          if (seq !== quoteSeq.current) return;
          const q = json.segments?.[0];
          setQuote({ kind: 'done', listPrice: q?.price ?? null, source: q?.source ?? 'none', error: q?.error ?? null });
        })
        .catch((e) => seq === quoteSeq.current && setQuote({ kind: 'error', error: (e as Error).message }));
    }, 350);
    return () => clearTimeout(timer);
  }, [agreement.pricingMode, agreement.adults, agreement.children, datesValid, arrival, departure, effectiveRoom]);

  const listPrice = quote.kind === 'done' ? quote.listPrice : null;
  const computed = datesValid
    ? computeStayPrice({
        mode: agreement.pricingMode,
        nights,
        flatNightPriceCzk: agreement.flatNightPriceCzk,
        listPriceCzk: listPrice,
        discountPercent: agreement.discountPercent,
      })
    : null;
  const priceValue = priceTouched ? toNum(price) : computed;
  const priceSource: StayPriceSource | null =
    priceValue === null
      ? null
      : priceValue !== computed
        ? 'manual'
        : agreement.pricingMode === 'flat'
          ? 'flat'
          : quote.kind === 'done' && (quote.source === 'offers' || quote.source === 'calendar-nominal')
            ? quote.source
            : 'manual';

  const coverage = useMemo(
    () => (datesValid && invoices ? invoiceCoverage({ arrival, departure }, invoices) : null),
    [datesValid, arrival, departure, invoices],
  );

  /** Wanted stays of this agreement that share a night with the new dates. */
  const overlapping = datesValid
    ? agreement.stays.filter((s) => countsTowardsAgreement(s.status) && s.arrival < departure && s.departure > arrival)
    : [];

  const formProblem = !datesValid
    ? 'Pick the arrival and departure dates'
    : priceValue === null || priceValue <= 0
      ? agreement.pricingMode === 'dynamic' && quote.kind === 'loading'
        ? 'Waiting for the web price…'
        : 'Enter a price above 0'
      : null;

  function changeArrival(v: string) {
    setArrival(v);
    if (isYmd(v) && (!isYmd(departure) || departure <= v)) setDeparture(addDays(v, 1));
  }

  async function submit(book: boolean) {
    if (formProblem || priceValue === null) return;
    if (
      book &&
      !window.confirm(
        `Add ${formatStayRange(arrival, departure)} (${nights} night${nights === 1 ? '' : 's'}, ${roomShortLabel(effectiveRoom)}) ` +
          `for ${agreement.companyName} at ${formatCzk(priceValue)} and create it in Beds24 as a confirmed direct booking?`,
      )
    )
      return;
    setSaving(book ? 'book' : 'plan');
    setError(null);
    try {
      const { first, last } = splitGuestName(guestName);
      const added = await api<{ agreement: AgreementDetail; stayId: string }>(
        `/api/corporate/agreements/${encodeURIComponent(agreement.id)}/stays`,
        {
          method: 'POST',
          body: JSON.stringify({
            arrival,
            departure,
            roomId: effectiveRoom,
            priceCzk: priceValue,
            listPriceCzk: listPrice,
            priceSource,
            guestFirstName: first,
            guestLastName: last,
            guestPhone: guestPhone.trim() || null,
            guestEmail: guestEmail.trim() || null,
          }),
        },
      );
      let fresh = added.agreement;
      let booking: CreateResult | null = null;
      let bookingError: string | null = null;
      if (book) {
        try {
          const created = await api<{ results: CreateResult[]; agreement: AgreementDetail }>(
            `/api/corporate/agreements/${encodeURIComponent(agreement.id)}/create-bookings`,
            { method: 'POST', body: JSON.stringify({ stayIds: [added.stayId] }) },
          );
          booking = created.results[0] ?? null;
          if (created.agreement) fresh = created.agreement;
          // Nudge the shared bookings cache so Transactions shows it now.
          void fetch('/api/bookings?fullSync=true').catch(() => {});
        } catch (e) {
          bookingError = (e as Error).message;
        }
      }
      const stay = fresh.stays.find((s) => s.id === added.stayId);
      onAdded(fresh);
      if (stay) setOutcome({ stay, booking, bookingError });
      else onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(null);
    }
  }

  function addAnother() {
    setOutcome(null);
    setArrival('');
    setDeparture('');
    setRoomId(null);
    setGuestName('');
    setGuestPhone('');
    setGuestEmail('');
    setPrice('');
    setPriceTouched(false);
  }

  const defaultGuest = joinGuestName(agreement.guestFirstName, agreement.guestLastName);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center p-3 sm:p-6 overflow-y-auto text-left whitespace-normal"
      onClick={() => !saving && onClose()}
    >
      <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl my-4" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-gray-100 flex items-start justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-gray-900">Add reservation</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              {agreement.companyName} · same terms as the agreement:{' '}
              {agreement.pricingMode === 'flat'
                ? `flat ${formatCzk(agreement.flatNightPriceCzk ?? 0)} per night`
                : `web price${agreement.discountPercent > 0 ? ` − ${agreement.discountPercent} %` : ''}`}
              {pct > 0 && ` · ${pct} % commission`} · {agreement.adults} adult{agreement.adults === 1 ? '' : 's'}
              {agreement.children > 0 && `, ${agreement.children} child${agreement.children === 1 ? '' : 'ren'}`}
            </p>
          </div>
          <button onClick={onClose} disabled={saving !== null} className="px-2 text-gray-400 hover:text-gray-600 text-sm" title="Close">
            ✕
          </button>
        </div>

        {outcome ? (
          <ResultView
            outcome={outcome}
            agreement={agreement}
            invoices={invoices}
            canInvoice={canInvoice}
            onAddAnother={addAnother}
            onScheduleInvoices={onScheduleInvoices}
            onClose={onClose}
          />
        ) : (
          <div className="px-5 py-4 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Arrival">
                <input type="date" className={inputCls} value={arrival} onChange={(e) => changeArrival(e.target.value)} />
              </Field>
              <Field label="Departure" hint={datesValid ? `${nights} night${nights === 1 ? '' : 's'}` : 'Checkout morning'}>
                <input
                  type="date"
                  className={inputCls}
                  value={departure}
                  min={isYmd(arrival) ? addDays(arrival, 1) : undefined}
                  onChange={(e) => setDeparture(e.target.value)}
                />
              </Field>
              <Field label="Room type">
                <select
                  className={inputCls}
                  value={effectiveRoom}
                  onChange={(e) => setRoomId(Number(e.target.value))}
                >
                  <RoomTypeOptions agreed={agreement.roomIds} />
                </select>
              </Field>
            </div>

            {datesValid && (
              <div className="flex flex-wrap items-start gap-2 text-xs">
                <span className="text-gray-500 pt-0.5">Availability:</span>
                {reservations || reservationsError ? (
                  judged && <AvailabilityChip a={judged.availability} />
                ) : (
                  <span className="text-gray-400 pt-0.5">checking…</span>
                )}
                {reservationsError && (
                  <span className="text-amber-700 pt-0.5">
                    unknown ({reservationsError}) — Beds24 still refuses the booking if nothing is free.
                  </span>
                )}
              </div>
            )}

            {overlapping.length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Shares nights with{' '}
                {overlapping
                  .map((s) => `stay ${s.seq} (${formatStayRange(s.arrival, s.departure)}, ${roomShortLabel(s.roomId)})`)
                  .join(', ')}{' '}
                — this adds a second apartment for those nights.
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field
                label="Price for the stay (CZK)"
                hint={
                  agreement.pricingMode === 'flat'
                    ? datesValid
                      ? `${formatCzk(agreement.flatNightPriceCzk ?? 0)} × ${nights} = ${formatCzk(computed ?? 0)}`
                      : undefined
                    : quote.kind === 'loading'
                      ? 'Getting the web price from Beds24…'
                      : quote.kind === 'error'
                        ? `Web price unavailable (${quote.error}) — type a price`
                        : quote.kind === 'done' && listPrice !== null
                          ? `web ${formatCzk(listPrice)}${agreement.discountPercent > 0 ? ` − ${agreement.discountPercent} %` : ''}${quote.source === 'calendar-nominal' ? ' (nominal, no live offer)' : ''}`
                          : quote.kind === 'done'
                            ? `Beds24 could not price these dates${quote.error ? ` (${quote.error})` : ''} — type a price`
                            : undefined
                }
              >
                <input
                  className={`${inputCls} text-right tabular-nums`}
                  inputMode="decimal"
                  value={priceTouched ? price : computed === null ? '' : String(computed)}
                  onChange={(e) => {
                    setPrice(e.target.value);
                    setPriceTouched(true);
                  }}
                  placeholder="CZK"
                />
                {priceTouched && computed !== null && toNum(price) !== computed && (
                  <button
                    type="button"
                    onClick={() => {
                      setPriceTouched(false);
                      setPrice('');
                    }}
                    className="mt-1 text-[11px] text-indigo-600 hover:underline"
                  >
                    Use the agreement price ({formatCzk(computed)})
                  </button>
                )}
              </Field>
              <div className="sm:col-span-2 text-xs text-gray-600 pt-6 space-y-0.5">
                {priceValue !== null && priceValue > 0 && datesValid ? (
                  <>
                    <div>
                      {formatCzk(priceValue)} · {formatCzk(priceValue / nights)}/night
                      {priceSource && <span className="text-gray-400"> · {PRICE_SOURCE_LABEL[priceSource]}</span>}
                    </div>
                    {pct > 0 && (
                      <div className="text-rose-600">
                        −{formatCzk(commissionCzk(priceValue, pct))} commission ({pct} %) · written to the Beds24 booking
                      </div>
                    )}
                  </>
                ) : null}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Guest" optional hint={defaultGuest ? `Empty = ${defaultGuest} (default guest)` : 'Empty = “<company> TBA”'}>
                <input className={inputCls} placeholder="First Last" value={guestName} onChange={(e) => setGuestName(e.target.value)} />
              </Field>
              <Field label="Guest phone" optional>
                <input className={inputCls} value={guestPhone} onChange={(e) => setGuestPhone(e.target.value)} />
              </Field>
              <Field label="Guest email" optional>
                <input className={inputCls} value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} />
              </Field>
            </div>

            {datesValid && (
              <div className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2">
                <div className="text-[11px] uppercase tracking-wide text-gray-400 mb-1">Invoicing</div>
                {invoicesError ? (
                  <p className="text-xs text-amber-700">Could not read the invoices ({invoicesError}).</p>
                ) : coverage === null ? (
                  <p className="text-xs text-gray-400">checking…</p>
                ) : (
                  <CoverageList segments={coverage} canInvoice={canInvoice} />
                )}
              </div>
            )}

            {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                onClick={() => void submit(true)}
                disabled={saving !== null || formProblem !== null || agreement.status === 'cancelled'}
                title={formProblem ?? 'Save the reservation and create it in Beds24 now'}
                className="px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50 shadow-sm"
              >
                {saving === 'book' ? 'Adding & booking…' : 'Add & create in Beds24'}
              </button>
              <button
                onClick={() => void submit(false)}
                disabled={saving !== null || formProblem !== null}
                title={formProblem ?? 'Save it as a planned stay — create the booking later from the stays table'}
                className="px-3 py-2 rounded-md bg-white border border-gray-200 text-gray-700 text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
              >
                {saving === 'plan' ? 'Saving…' : 'Add as planned'}
              </button>
              <span className="text-xs text-gray-400">{formProblem}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── After saving ────────────────────────────────────────────────────────────

function ResultView({
  outcome,
  agreement,
  invoices,
  canInvoice,
  onAddAnother,
  onScheduleInvoices,
  onClose,
}: {
  outcome: Outcome;
  agreement: AgreementDetail;
  invoices: CorporateInvoice[] | null;
  canInvoice: boolean;
  onAddAnother: () => void;
  onScheduleInvoices: () => void;
  onClose: () => void;
}) {
  const { stay, booking, bookingError } = outcome;
  const coverage = invoices ? invoiceCoverage(stay, invoices) : null;
  const what = `${formatStayRange(stay.arrival, stay.departure)} · ${stay.nights} night${stay.nights === 1 ? '' : 's'} · ${roomShortLabel(stay.roomId)} · ${formatCzk(stay.priceCzk ?? 0)}`;
  const heldMonths = (coverage ?? []).filter((c) => c.state === 'scheduled' && c.invoice?.billedMonth).map((c) => monthLabel(c.invoice!.billedMonth!));
  const needsSchedule = canInvoice && (coverage ?? []).some((c) => c.state === 'none');

  let tone: 'ok' | 'warn' | 'info' = 'info';
  let headline: string;
  let detail: string | null = null;
  if (booking?.ok) {
    tone = 'ok';
    headline = `${booking.reservationNumber} created in Beds24 — stay ${stay.seq} of ${agreement.companyName}.`;
  } else if (booking && !booking.ok) {
    tone = 'warn';
    headline = `Saved as stay ${stay.seq}, but Beds24 refused the booking: ${booking.error ?? 'no reason given'}.`;
    detail =
      'It is marked Failed in the stays table — change the room or price and Retry, or Skip it.' +
      (heldMonths.length > 0 ? ` While it is Failed, the ${heldMonths.join(' / ')} invoice holds on its issue day.` : '');
  } else if (bookingError) {
    tone = 'warn';
    headline = `Saved as stay ${stay.seq}, but the booking could not be sent: ${bookingError}.`;
    detail = 'It is Planned — press Create on its row once Beds24 is reachable.';
  } else {
    headline = `Saved as planned stay ${stay.seq} — nothing sent to Beds24 yet.`;
    detail = 'Press Create on its row (or “Create bookings in Beds24”) when the company confirms.';
  }

  const toneCls =
    tone === 'ok'
      ? 'border-green-200 bg-green-50 text-green-800'
      : tone === 'warn'
        ? 'border-amber-200 bg-amber-50 text-amber-800'
        : 'border-indigo-100 bg-indigo-50 text-indigo-800';

  return (
    <div className="px-5 py-4 space-y-4">
      <div className={`rounded-md border px-3 py-2 text-sm ${toneCls}`}>
        <div className="font-medium">{headline}</div>
        <div className="text-xs mt-0.5 opacity-90">{what}</div>
        {detail && <div className="text-xs mt-1">{detail}</div>}
      </div>

      <div className="rounded-md border border-gray-100 bg-gray-50 px-3 py-2">
        <div className="text-[11px] uppercase tracking-wide text-gray-400 mb-1">Invoicing</div>
        {coverage ? <CoverageList segments={coverage} canInvoice={canInvoice} /> : <p className="text-xs text-gray-400">Invoices could not be read.</p>}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {needsSchedule && (
          <button
            onClick={onScheduleInvoices}
            className="px-3 py-2 rounded-full bg-white border border-emerald-300 text-emerald-700 text-sm font-medium hover:bg-emerald-50"
          >
            Schedule the missing invoice →
          </button>
        )}
        <button
          onClick={onAddAnother}
          className="px-3 py-2 rounded-md bg-white border border-gray-200 text-gray-700 text-sm font-medium hover:bg-gray-50"
        >
          Add another
        </button>
        <span className="flex-1" />
        <button onClick={onClose} className="px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium">
          Done
        </button>
      </div>
    </div>
  );
}

// ─── Which invoice bills which nights ────────────────────────────────────────

function segmentRange(c: CoverageSegment): string {
  const nights = `${c.nights} night${c.nights === 1 ? '' : 's'}`;
  return c.from === c.to ? `${formatStayDate(c.from)} · ${nights}` : `${formatStayDate(c.from)} – ${formatStayDate(c.to)} · ${nights}`;
}

export function CoverageList({ segments, canInvoice }: { segments: CoverageSegment[]; canInvoice: boolean }) {
  if (segments.length === 0) return null;
  return (
    <ul className="space-y-1 text-xs">
      {segments.map((c) => {
        const inv = c.invoice;
        if (c.state === 'scheduled' && inv) {
          return (
            <li key={c.from} className="text-emerald-800">
              ✓ {segmentRange(c)} → on the{' '}
              {inv.billedMonth ? `${monthLabel(inv.billedMonth)} invoice` : `invoice for ${formatStayDate(inv.periodFrom)} – ${formatStayDate(inv.periodTo)}`}{' '}
              (scheduled, issued {formatStayDate(inv.issueDate)}), with the agreement&apos;s other stays.
            </li>
          );
        }
        if (c.state === 'invoiced' && inv) {
          return (
            <li key={c.from} className="text-amber-800">
              ⚠ {segmentRange(c)} → {inv.invoiceNumber ?? 'an invoice'} ({inv.status}) already covers these nights and was issued before
              this reservation — they are <b>not</b> on it, and no other invoice can bill them yet.
            </li>
          );
        }
        return (
          <li key={c.from} className="text-gray-700">
            • {segmentRange(c)} → no invoice yet
            {canInvoice
              ? ` — schedule ${monthLabel(monthOf(c.from))} under Invoice → Monthly schedule (or an ad hoc invoice).`
              : ' — complete the billing details to invoice.'}
          </li>
        );
      })}
    </ul>
  );
}
