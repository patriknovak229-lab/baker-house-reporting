'use client';
/**
 * One agreement, stay by stay.
 *
 * Header: who, what pattern, what price, how invoiced, with inline editing of
 * the contact/billing facts, and "Add reservation" for a stay outside the
 * pattern on the same terms. Body: every stay with its Beds24
 * status, and the per-stay actions — fill in the guest (pushed to Beds24 once
 * the booking exists), re-price or change the room while still planned, skip,
 * create, retry a failure, cancel a created booking. A created stay shows its
 * LIVE Beds24 booking (the API overlays it — utils/corporateLiveStays.ts), with
 * what was agreed underneath when Beds24 changed it, and what of it has been
 * invoiced and paid. Under the stays: Invoices & payments (InvoicePanel).
 *
 * Every mutation goes through the API and the agreement is re-read from the
 * server afterwards, so what is on screen is always what Postgres holds.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { describeNights } from '@/utils/corporateSchedule';
import {
  BILLING_CADENCE_LABELS,
  formatCzk,
  formatStayDate,
  formatStayRange,
  hasSchedule,
  type AgreementDetail as AgreementDetailDto,
  type BillingCadence,
  type CorporateStay,
} from '@/utils/corporateShared';
import {
  AgreementStatusBadge,
  CopyText,
  Field,
  PRICE_SOURCE_LABEL,
  RoomTypeOptions,
  StayStatusBadge,
  inputCls,
  joinGuestName,
  roomLabelFor,
  roomShortLabel,
  smallInputCls,
  splitGuestName,
} from './ui';
import { downloadOfferPdf, offerFromAgreement } from './offer';
import InvoicePanel from './InvoicePanel';
import CleaningPlanModal from './CleaningPlanModal';
import AddReservationModal from './AddReservationModal';
import { missingBillingDetails, type CorporateInvoice } from '@/utils/corporateInvoice';
import { agreementBilling, type StayBilling } from '@/utils/corporateBilling';
import { describeChanges } from '@/utils/corporateLiveStays';
import { isInsideStay } from '@/utils/corporateCleaning';
import { pragueToday } from '@/utils/periodUtils';
import { czkExact, listInvoices } from './invoiceApi';
import {
  MAX_COMMISSION_PERCENT,
  agreementCommissionCzk,
  commissionCzk,
  describeCommissionSync,
  type CommissionSyncResult,
} from '@/utils/corporateCommission';

interface Props {
  agreement: AgreementDetailDto;
  canEdit: boolean;
  onChanged: (agreement: AgreementDetailDto) => void;
  onDeleted: () => void;
  onClose: () => void;
  /** Open the wizard to give a client-only agreement its schedule and stays. */
  onSetUpStays: () => void;
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json as T;
}

export default function AgreementDetail({ agreement, canEdit, onChanged, onDeleted, onClose, onSetUpStays }: Props) {
  /** false = client only: company saved, no stay pattern yet. */
  const scheduled = hasSchedule(agreement);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [lastRun, setLastRun] = useState<{ created: number; failed: number } | null>(null);
  const [guestPush, setGuestPush] = useState<{ updated: string[]; failed: { stayId: string; error: string }[] } | null>(null);
  /** The agreement's invoices — shared by the stays (invoiced / paid) and the Invoices panel. */
  const [invoices, setInvoices] = useState<CorporateInvoice[] | null>(null);
  const [invoiceLoadError, setInvoiceLoadError] = useState<string | null>(null);
  const invoicesRef = useRef<HTMLDivElement>(null);
  /** Form the Invoices panel opens on; bumping `invoiceKey` remounts it there. */
  const [invoiceForm, setInvoiceForm] = useState<'none' | 'monthly'>('none');
  const [invoiceKey, setInvoiceKey] = useState(0);
  const [showAddReservation, setShowAddReservation] = useState(false);
  /** Beds24 vs the commission % — read on open, refreshed after every push. */
  const [commission, setCommission] = useState<CommissionSyncResult | null>(null);
  /** Outcome of the last commission write, shown as a banner. */
  const [commissionPush, setCommissionPush] = useState<CommissionSyncResult | null>(null);
  /** The Invoice pill appears once a Czech invoice could be addressed and sent. */
  const billingMissing = missingBillingDetails(agreement);

  const reloadInvoices = useCallback(async () => {
    try {
      setInvoices(await listInvoices(agreement.id));
      setInvoiceLoadError(null);
    } catch (e) {
      setInvoiceLoadError((e as Error).message);
    }
  }, [agreement.id]);
  useEffect(() => {
    void reloadInvoices();
  }, [reloadInvoices]);
  const billing = useMemo(
    () => (invoices ? agreementBilling(agreement.stays, invoices, pragueToday()) : null),
    [agreement.stays, invoices],
  );
  /** Invoices & payments: shown once the client can be invoiced, or as soon as it has invoices. */
  const showInvoicePanel = scheduled && (billingMissing.length === 0 || (invoices?.length ?? 0) > 0);
  const scrollToInvoices = () => invoicesRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const s = agreement.summary;
  const pct = agreement.commissionPercent;
  const commissionTotal = agreementCommissionCzk(agreement.stays, pct);
  const commissionState = commission ? describeCommissionSync(commission.items) : null;
  const commissionDrift = commission?.items.some((i) => i.action === 'update') ?? false;

  // Compare Beds24 with the % whenever the % or the number of booked stays
  // changes (one Beds24 read per 50 bookings). Nothing to compare without a %.
  useEffect(() => {
    if (pct <= 0 || s.created === 0) return;
    let stale = false;
    fetch(`/api/corporate/agreements/${encodeURIComponent(agreement.id)}/commission`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (stale) return;
        setCommission(
          res.ok
            ? (json.commission as CommissionSyncResult)
            : { percent: pct, items: [], updated: [], failed: [], error: json.error ?? `HTTP ${res.status}` },
        );
      })
      .catch((e) => {
        if (!stale) setCommission({ percent: pct, items: [], updated: [], failed: [], error: (e as Error).message });
      });
    return () => {
      stale = true;
    };
  }, [agreement.id, pct, s.created]);
  const toCreate = agreement.stays.filter((st) => st.status === 'planned' || st.status === 'failed');
  const unpriced = toCreate.filter((st) => st.priceCzk === null || st.priceCzk <= 0);
  /** Average over priced, counting stays — matches the preview's figure. */
  const pricedNights = agreement.stays
    .filter((st) => (st.status === 'planned' || st.status === 'created' || st.status === 'failed') && st.priceCzk !== null)
    .reduce((n, st) => n + st.nights, 0);
  const avgNight = pricedNights > 0 ? s.priceCzk / pricedNights : null;

  async function downloadOffer() {
    if (!hasSchedule(agreement)) return;
    await run('offer', () => downloadOfferPdf(offerFromAgreement(agreement), agreement.id));
  }

  async function refresh() {
    const json = await api<{ agreement: AgreementDetailDto }>(`/api/corporate/agreements/${encodeURIComponent(agreement.id)}`);
    onChanged(json.agreement);
  }

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function createBookings(stayIds?: string[]) {
    const label = stayIds ? `${stayIds.length} stay${stayIds.length === 1 ? '' : 's'}` : `${toCreate.length} planned stays`;
    if (!window.confirm(`Create ${label} in Beds24 for ${agreement.companyName}? Each becomes a confirmed direct booking.`)) return;
    await run('create', async () => {
      const json = await api<{ created: number; failed: number; agreement: AgreementDetailDto }>(
        `/api/corporate/agreements/${encodeURIComponent(agreement.id)}/create-bookings`,
        { method: 'POST', body: JSON.stringify(stayIds ? { stayIds } : {}) },
      );
      setLastRun({ created: json.created, failed: json.failed });
      onChanged(json.agreement);
      // Nudge the shared bookings cache so Transactions shows the new bookings
      // on its next load instead of waiting out the sync guard.
      void fetch('/api/bookings?fullSync=true').catch(() => {});
    });
  }

  async function patchAgreement(body: Record<string, unknown>) {
    await run('agreement', async () => {
      const json = await api<{
        agreement: AgreementDetailDto;
        guestPush?: { updated: string[]; failed: { stayId: string; error: string }[] };
        commissionPush?: CommissionSyncResult | null;
      }>(`/api/corporate/agreements/${encodeURIComponent(agreement.id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      onChanged(json.agreement);
      const push = json.guestPush;
      const touched = push && push.updated.length + push.failed.length > 0;
      setGuestPush(touched ? push : null);
      const cPush = json.commissionPush ?? null;
      setCommissionPush(cPush && (cPush.items.length > 0 || cPush.error) ? cPush : null);
      // Renamed bookings / new commission: refresh the shared cache so
      // Transactions and Performance show them now.
      if ((push && push.updated.length > 0) || (cPush && cPush.updated.length > 0)) {
        void fetch('/api/bookings?fullSync=true').catch(() => {});
      }
    });
  }

  async function syncCommission(apply: boolean) {
    await run(apply ? 'commission-push' : 'commission-check', async () => {
      const json = await api<{ commission: CommissionSyncResult }>(
        `/api/corporate/agreements/${encodeURIComponent(agreement.id)}/commission`,
        apply ? { method: 'POST' } : undefined,
      );
      setCommission(json.commission);
      if (apply) {
        setCommissionPush(json.commission);
        if (json.commission.updated.length > 0) void fetch('/api/bookings?fullSync=true').catch(() => {});
      }
    });
  }

  function saveDetails(body: Record<string, unknown>) {
    const raw = String(body.commissionPercent ?? '').trim().replace(',', '.');
    const next = raw === '' ? 0 : Number(raw);
    if (Number.isFinite(next) && next !== pct && s.created > 0) {
      const ok = window.confirm(
        `Change the commission from ${pct} % to ${next} %?\n\n` +
          `It is rewritten on all ${s.created} booked stay${s.created === 1 ? '' : 's'} in Beds24 (past ones too), ` +
          'so Performance, Analytics and live owner settlements change for those months. Owner settlements already issued stay as issued.',
      );
      if (!ok) return;
    }
    void patchAgreement(body).then(() => setEditing(false));
  }

  async function deleteAgreement() {
    const what =
      agreement.stays.length === 0
        ? `Delete the client ${agreement.companyName}? It has no stays.`
        : `Delete the agreement with ${agreement.companyName} and its ${agreement.stays.length} planned stays? Nothing exists in Beds24 yet.`;
    if (!window.confirm(what)) return;
    await run('delete', async () => {
      await api(`/api/corporate/agreements/${encodeURIComponent(agreement.id)}`, { method: 'DELETE' });
      onDeleted();
    });
  }

  return (
    <div>
      {/* ── Header ── */}
      <div className="px-4 sm:px-6 py-4 border-b border-gray-100 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-semibold text-gray-900">{agreement.companyName}</h2>
            <AgreementStatusBadge status={agreement.status} />
            <span className="font-mono text-[11px] text-gray-400">{agreement.id}</span>
          </div>
          {hasSchedule(agreement) ? (
            <p className="text-sm text-gray-600 mt-1">
              {describeNights(agreement.nightWeekdays)} · {formatStayDate(agreement.startDate)} → {formatStayDate(agreement.endDate)} ·{' '}
              {agreement.roomIds.map(roomShortLabel).join(' / ')}
              {agreement.roomIds.length > 1 && (
                <span className="text-gray-400"> (prefer {roomShortLabel(agreement.preferredRoomId ?? agreement.roomIds[0])})</span>
              )}
            </p>
          ) : (
            <p className="text-sm text-gray-600 mt-1">
              <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">Client only</span>{' '}
              No stays yet — set up the nights, rooms and price when the company asks for them.
            </p>
          )}
          <p className="text-sm text-gray-600">
            {agreement.pricingMode === 'flat'
              ? `Flat ${formatCzk(agreement.flatNightPriceCzk ?? 0)} per night · `
              : agreement.pricingMode === 'dynamic'
                ? `Web price${agreement.discountPercent > 0 ? ` minus ${agreement.discountPercent}%` : ''} · `
                : ''}
            {pct > 0 && `${pct} % commission to the company · `}
            {agreement.adults} adult{agreement.adults === 1 ? '' : 's'}
            {agreement.children > 0 ? `, ${agreement.children} child${agreement.children === 1 ? '' : 'ren'}` : ''} · invoiced{' '}
            {BILLING_CADENCE_LABELS[agreement.billingCadence].toLowerCase()}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {canEdit && !scheduled && agreement.status !== 'cancelled' && (
            <button
              onClick={onSetUpStays}
              disabled={busy !== null}
              title="Pick the nights, rooms and price — the stays are previewed before anything is saved"
              className="px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50 shadow-sm"
            >
              Set up stays →
            </button>
          )}
          {canEdit && toCreate.length > 0 && agreement.status !== 'cancelled' && (
            <button
              onClick={() => void createBookings()}
              disabled={busy !== null || unpriced.length > 0}
              title={unpriced.length > 0 ? `${unpriced.length} stay(s) have no price yet` : undefined}
              className="px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50 shadow-sm"
            >
              {busy === 'create' ? 'Creating…' : `Create ${toCreate.length} booking${toCreate.length === 1 ? '' : 's'} in Beds24`}
            </button>
          )}
          {canEdit && scheduled && agreement.status !== 'cancelled' && (
            <button
              onClick={() => setShowAddReservation(true)}
              disabled={busy !== null}
              title="Book another stay for this company — same price rule, commission and invoicing as the agreement"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-full text-sm font-medium shadow-sm border bg-white border-indigo-300 text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Add reservation
            </button>
          )}
          {showInvoicePanel && (
            <button
              onClick={scrollToInvoices}
              title="Invoices & payments — sent invoices, what is paid and what is outstanding; create and schedule new ones"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-full text-sm font-medium shadow-sm border bg-white border-emerald-300 text-emerald-700 hover:bg-emerald-50"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              Invoices
              {billing && billing.overdueCount > 0 ? (
                <span className="rounded-full bg-red-100 px-1.5 text-[11px] font-semibold text-red-700">{billing.overdueCount} overdue</span>
              ) : billing && billing.outstandingCount > 0 ? (
                <span className="rounded-full bg-amber-100 px-1.5 text-[11px] font-semibold text-amber-800">{billing.outstandingCount} open</span>
              ) : null}
            </button>
          )}
          {scheduled && <button
            onClick={() => void downloadOffer()}
            disabled={busy !== null || s.stays - s.skipped - s.cancelled === 0}
            title="PDF offer for the company: dates, apartment types, nights, rate per night, total"
            className="px-3 py-2 rounded-md bg-white border border-emerald-200 text-emerald-700 text-sm font-medium hover:bg-emerald-50 disabled:opacity-50 shadow-sm"
          >
            {busy === 'offer' ? 'Preparing PDF…' : 'Offer PDF'}
          </button>}
          {canEdit && (
            <button
              onClick={() => setEditing((v) => !v)}
              className="px-3 py-2 rounded-md bg-white border border-gray-200 text-gray-700 text-sm font-medium hover:bg-gray-50 shadow-sm"
            >
              {editing ? 'Close editor' : 'Edit details'}
            </button>
          )}
          <button onClick={onClose} className="px-2 py-2 text-gray-400 hover:text-gray-600 text-sm" title="Close">
            ✕
          </button>
        </div>
      </div>

      {(error || lastRun || guestPush || commissionPush) && (
        <div className="px-4 sm:px-6 pt-3 space-y-2">
          {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}
          {lastRun && (
            <div
              className={`rounded-md border px-3 py-2 text-sm ${
                lastRun.failed > 0 ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-green-200 bg-green-50 text-green-800'
              }`}
            >
              {lastRun.created} booking{lastRun.created === 1 ? '' : 's'} created
              {lastRun.failed > 0 ? `, ${lastRun.failed} refused by Beds24 — see the rows marked Failed.` : '.'}
            </div>
          )}
          {guestPush && (
            <div
              className={`rounded-md border px-3 py-2 text-sm ${
                guestPush.failed.length > 0 ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-green-200 bg-green-50 text-green-800'
              }`}
            >
              Guest updated on {guestPush.updated.length} booking{guestPush.updated.length === 1 ? '' : 's'} in Beds24
              {guestPush.failed.length > 0
                ? `; ${guestPush.failed.length} not updated (${guestPush.failed.map((f) => f.stayId).join(', ')}) — edit those stays to retry. ${guestPush.failed[0].error}`
                : '.'}
            </div>
          )}
          {commissionPush && (
            <div
              className={`rounded-md border px-3 py-2 text-sm ${
                commissionPush.error || commissionPush.failed.length > 0
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-green-200 bg-green-50 text-green-800'
              }`}
            >
              {commissionPush.error
                ? `Commission saved here, but not in Beds24 — ${commissionPush.error}. Use “Push to Beds24” once Beds24 is reachable.`
                : <>
                    Commission {commissionPush.percent} % written to {commissionPush.updated.length} booking
                    {commissionPush.updated.length === 1 ? '' : 's'} in Beds24
                    {commissionPush.updated.length === 0 && ' (all already matched)'}
                    {commissionPush.failed.length > 0
                      ? `; ${commissionPush.failed.length} not updated (${commissionPush.failed.map((f) => f.stayId).join(', ')}) — use “Push to Beds24” to retry. ${commissionPush.failed[0].error}`
                      : '.'}
                  </>}
            </div>
          )}
        </div>
      )}

      {/* ── Facts + editor ── */}
      <div className="px-4 sm:px-6 py-4 grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
        <FactBlock title="Billing">
          <Fact label="Address" value={agreement.companyAddress} />
          <Fact label="IČO" value={agreement.ico} />
          <Fact label="DIČ / VAT" value={agreement.vatNumber} />
          <Fact label="Invoice email" value={agreement.billingEmail} />
          <Fact
            label="Commission"
            value={pct > 0 ? `${pct} % · −${formatCzk(commissionTotal)} on ${formatCzk(s.priceCzk)}` : null}
          />
          {pct > 0 && s.created > 0 && (
            <div className="flex gap-2">
              <dt className="w-24 shrink-0 text-gray-400">In Beds24</dt>
              <dd className="min-w-0">
                {commission === null || busy === 'commission-check' ? (
                  <span className="text-gray-400">checking…</span>
                ) : commission.error ? (
                  <span className="text-amber-700">{commission.error}</span>
                ) : (
                  <span className={commissionState?.tone === 'warn' ? 'text-amber-700' : 'text-emerald-700'}>
                    {commissionState?.tone === 'ok' ? '✓ ' : '⚠ '}
                    {commissionState?.text}
                  </span>
                )}
                <span className="ml-2 inline-flex gap-2">
                  {canEdit && (commissionDrift || commission?.error) && (
                    <button
                      onClick={() => void syncCommission(true)}
                      disabled={busy !== null}
                      className="text-indigo-600 hover:underline disabled:opacity-50"
                      title="Write the expected commission to every booking that differs"
                    >
                      {busy === 'commission-push' ? 'Pushing…' : 'Push to Beds24'}
                    </button>
                  )}
                  {commission !== null && (
                    <button
                      onClick={() => void syncCommission(false)}
                      disabled={busy !== null}
                      className="text-gray-400 hover:text-gray-600 hover:underline disabled:opacity-50"
                    >
                      re-check
                    </button>
                  )}
                </span>
              </dd>
            </div>
          )}
          {billingMissing.length > 0 && (
            <p className="text-[11px] text-amber-700 pt-1">To invoice, add: {billingMissing.join(', ')} (Edit details).</p>
          )}
        </FactBlock>
        <FactBlock title="Company contact">
          <Fact label="Name" value={agreement.repName} />
          <Fact label="Phone" value={agreement.repPhone} />
          <Fact label="Email" value={agreement.repEmail} />
        </FactBlock>
        <FactBlock title="Default guest">
          <Fact label="Name" value={joinGuestName(agreement.guestFirstName, agreement.guestLastName) || null} />
          <Fact label="Phone" value={agreement.guestPhone} />
          <Fact label="Email" value={agreement.guestEmail} />
          <Fact label="Nationality" value={agreement.nationality} />
        </FactBlock>
        {agreement.notes && (
          <div className="md:col-span-3 text-gray-600">
            <span className="text-[11px] uppercase tracking-wide text-gray-400 mr-2">Notes</span>
            {agreement.notes}
          </div>
        )}
        <div className="md:col-span-3 text-[11px] text-gray-400">
          Created {new Date(agreement.createdAt).toLocaleString('en-GB')} by {agreement.createdBy}
          {s.firstArrival && s.lastDeparture && (
            <>
              {' '}· stays {formatStayDate(s.firstArrival)} → {formatStayDate(s.lastDeparture)} · {s.nights} nights · {formatCzk(s.priceCzk)}
              {avgNight !== null && ` · avg ${formatCzk(avgNight)}/night`}
              {pct > 0 && ` · commission −${formatCzk(commissionTotal)} · net ${formatCzk(s.priceCzk - commissionTotal)}`}
              {s.unpriced > 0 && ` (${s.unpriced} unpriced)`}
            </>
          )}
        </div>
      </div>

      {editing && canEdit && (
        <AgreementEditor
          agreement={agreement}
          busy={busy === 'agreement'}
          onSave={saveDetails}
          onDelete={s.created === 0 && s.cancelled === 0 ? () => void deleteAgreement() : undefined}
          onStatus={(status) => void patchAgreement({ status })}
        />
      )}

      {showAddReservation && hasSchedule(agreement) && (
        <AddReservationModal
          agreement={agreement}
          canInvoice={billingMissing.length === 0}
          onClose={() => setShowAddReservation(false)}
          onAdded={(fresh) => {
            setLastRun(null);
            onChanged(fresh);
          }}
          onScheduleInvoices={() => {
            setShowAddReservation(false);
            setInvoiceForm('monthly');
            setInvoiceKey((k) => k + 1);
            // The panel remounts on its monthly form this render; scroll once it's there.
            setTimeout(scrollToInvoices, 50);
          }}
        />
      )}

      {/* ── Stays ── (none while client only) */}
      <div className={`border-t border-gray-100 ${scheduled ? '' : 'hidden'}`}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-[11px] uppercase tracking-wide text-gray-500">
              <tr>
                <th className="text-left px-4 py-2 font-medium">#</th>
                <th className="text-left px-3 py-2 font-medium">Dates</th>
                <th className="text-right px-3 py-2 font-medium">Nights</th>
                <th className="text-left px-3 py-2 font-medium">Room</th>
                <th className="text-left px-3 py-2 font-medium">Guest</th>
                <th className="text-right px-3 py-2 font-medium">Price</th>
                <th className="text-left px-3 py-2 font-medium">Status</th>
                {canEdit && <th className="text-right px-4 py-2 font-medium">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {agreement.stays.map((stay) => (
                <StayRow
                  key={stay.id}
                  stay={stay}
                  agreement={agreement}
                  canEdit={canEdit}
                  busy={busy}
                  onRun={run}
                  onRefresh={refresh}
                  onCreate={() => void createBookings([stay.id])}
                  billing={billing?.byStay[stay.id]}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showInvoicePanel && (
        <InvoicePanel
          key={invoiceKey}
          ref={invoicesRef}
          agreement={agreement}
          canEdit={canEdit}
          canCreate={canEdit && billingMissing.length === 0}
          invoices={invoices}
          loadError={invoiceLoadError}
          onReload={reloadInvoices}
          billing={billing}
          initialForm={invoiceForm}
        />
      )}
    </div>
  );
}

/** "−1 632 Kč comm." under a stay's price — what the company bills back on it. */
function StayCommission({ stay, percent }: { stay: CorporateStay; percent: number }) {
  if (percent <= 0 || !stay.priceCzk || stay.status === 'skipped' || stay.status === 'cancelled') return null;
  return (
    <div className="text-[10px] text-rose-500 tabular-nums" title={`${percent} % commission invoiced back by the company`}>
      −{formatCzk(commissionCzk(stay.priceCzk, percent))} comm.
    </div>
  );
}

/**
 * "invoiced 51 718 · paid 27 518" under a created stay's price, from the
 * invoice lines; amber when every night is invoiced but the total differs
 * from Beds24.
 */
function StayBillingLine({ stay, billing: b }: { stay: CorporateStay; billing: StayBilling }) {
  if (stay.status !== 'created' && b.invoicedCzk === 0) return null;
  if (b.invoicedCzk === 0 && b.scheduledNights === 0) {
    return <div className="text-[10px] text-gray-400">not invoiced yet</div>;
  }
  const off = b.gapCzk !== null && Math.abs(b.gapCzk) >= 1;
  return (
    <div
      className={`text-[10px] tabular-nums ${off ? 'text-amber-700' : 'text-gray-500'}`}
      title={
        `${b.invoicedNights} of ${stay.nights} nights on issued invoices` +
        (b.scheduledNights > 0 ? `, ${b.scheduledNights} on scheduled ones` : '') +
        (off ? ` — ${b.gapCzk! > 0 ? `${czkExact(b.gapCzk!)} of the Beds24 price is on no invoice` : `${czkExact(-b.gapCzk!)} more invoiced than Beds24's price`}` : '')
      }
    >
      {b.invoicedCzk > 0 ? <>invoiced {czkExact(b.invoicedCzk)}</> : <>{b.scheduledNights} n scheduled</>}
      {b.paidCzk > 0 && (
        <>
          {' · '}
          <span className="text-green-700">paid {czkExact(b.paidCzk)}</span>
        </>
      )}
      {off && <div>{b.gapCzk! > 0 ? `${czkExact(b.gapCzk!)} not invoiced` : `${czkExact(-b.gapCzk!)} over-invoiced`}</div>}
    </div>
  );
}

function FactBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-wide text-gray-400 mb-1">{title}</div>
      <dl className="space-y-0.5">{children}</dl>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex gap-2">
      <dt className="w-24 shrink-0 text-gray-400">{label}</dt>
      <dd className={value ? 'text-gray-800 break-all' : 'text-gray-300'}>{value ?? '—'}</dd>
    </div>
  );
}

// ─── Inline agreement editor ─────────────────────────────────────────────────

function AgreementEditor({
  agreement,
  busy,
  onSave,
  onDelete,
  onStatus,
}: {
  agreement: AgreementDetailDto;
  busy: boolean;
  onSave: (body: Record<string, unknown>) => void;
  onDelete?: () => void;
  onStatus: (status: 'active' | 'completed' | 'cancelled') => void;
}) {
  const [f, setF] = useState({
    companyName: agreement.companyName,
    companyAddress: agreement.companyAddress ?? '',
    ico: agreement.ico ?? '',
    vatNumber: agreement.vatNumber ?? '',
    billingEmail: agreement.billingEmail ?? '',
    billingCadence: agreement.billingCadence as BillingCadence,
    repName: agreement.repName ?? '',
    repPhone: agreement.repPhone ?? '',
    repEmail: agreement.repEmail ?? '',
    guestFirstName: agreement.guestFirstName ?? '',
    guestLastName: agreement.guestLastName ?? '',
    guestPhone: agreement.guestPhone ?? '',
    guestEmail: agreement.guestEmail ?? '',
    commissionPercent: String(agreement.commissionPercent),
    notes: agreement.notes ?? '',
  });
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));

  return (
    <div className="mx-4 sm:mx-6 mb-4 rounded-lg border border-indigo-100 bg-indigo-50/40 p-4 space-y-4">
      <p className="text-xs text-gray-500">
        Schedule, room types and pricing are fixed once an agreement is saved — they define the stays. Change contacts, billing and the
        commission here; for a new pattern create a new agreement.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <Field label="Company name">
          <input className={inputCls} value={f.companyName} onChange={(e) => set('companyName', e.target.value)} />
        </Field>
        <Field label="Address" optional>
          <input className={inputCls} value={f.companyAddress} onChange={(e) => set('companyAddress', e.target.value)} />
        </Field>
        <Field label="IČO" optional>
          <input className={inputCls} value={f.ico} onChange={(e) => set('ico', e.target.value)} />
        </Field>
        <Field label="DIČ / VAT" optional>
          <input className={inputCls} value={f.vatNumber} onChange={(e) => set('vatNumber', e.target.value)} />
        </Field>
        <Field label="Invoice email" optional>
          <input className={inputCls} value={f.billingEmail} onChange={(e) => set('billingEmail', e.target.value)} />
        </Field>
        <Field label="Invoicing">
          <select className={inputCls} value={f.billingCadence} onChange={(e) => set('billingCadence', e.target.value)}>
            {Object.entries(BILLING_CADENCE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Contact name" optional>
          <input className={inputCls} value={f.repName} onChange={(e) => set('repName', e.target.value)} />
        </Field>
        <Field label="Contact phone" optional>
          <input className={inputCls} value={f.repPhone} onChange={(e) => set('repPhone', e.target.value)} />
        </Field>
        <Field label="Contact email" optional>
          <input className={inputCls} value={f.repEmail} onChange={(e) => set('repEmail', e.target.value)} />
        </Field>
        <Field label="Default guest first name" optional hint="Also renamed on upcoming bookings without their own guest.">
          <input className={inputCls} value={f.guestFirstName} onChange={(e) => set('guestFirstName', e.target.value)} />
        </Field>
        <Field label="Default guest last name" optional>
          <input className={inputCls} value={f.guestLastName} onChange={(e) => set('guestLastName', e.target.value)} />
        </Field>
        <Field label="Default guest phone" optional>
          <input className={inputCls} value={f.guestPhone} onChange={(e) => set('guestPhone', e.target.value)} />
        </Field>
        <Field label="Default guest email" optional>
          <input className={inputCls} value={f.guestEmail} onChange={(e) => set('guestEmail', e.target.value)} />
        </Field>
        <Field
          label="Commission / rebate (%)"
          optional
          hint="Share of each booking's total the company invoices back. Rewritten on every booked stay in Beds24 when changed."
        >
          <input
            className={inputCls}
            type="number"
            min={0}
            max={MAX_COMMISSION_PERCENT}
            step={0.5}
            value={f.commissionPercent}
            onChange={(e) => set('commissionPercent', e.target.value)}
          />
        </Field>
        <div className="sm:col-span-2 lg:col-span-3">
          <Field label="Notes" optional>
            <input className={inputCls} value={f.notes} onChange={(e) => set('notes', e.target.value)} />
          </Field>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => onSave(f)}
          disabled={busy || !f.companyName.trim()}
          className="px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save details'}
        </button>
        <span className="flex-1" />
        {agreement.status !== 'completed' && agreement.status !== 'draft' && (
          <button
            onClick={() => onStatus('completed')}
            disabled={busy}
            className="px-3 py-2 rounded-md bg-white border border-gray-200 text-gray-700 text-sm hover:bg-gray-50"
          >
            Mark completed
          </button>
        )}
        {agreement.status === 'cancelled' ? (
          <button
            onClick={() => onStatus('active')}
            disabled={busy}
            className="px-3 py-2 rounded-md bg-white border border-gray-200 text-gray-700 text-sm hover:bg-gray-50"
          >
            Reactivate
          </button>
        ) : (
          <button
            onClick={() => {
              if (window.confirm('Cancel this agreement? Bookings already in Beds24 stay as they are — cancel them stay by stay if needed.'))
                onStatus('cancelled');
            }}
            disabled={busy}
            className="px-3 py-2 rounded-md bg-white border border-rose-200 text-rose-700 text-sm hover:bg-rose-50"
          >
            Cancel agreement
          </button>
        )}
        {onDelete && (
          <button
            onClick={onDelete}
            disabled={busy}
            className="px-3 py-2 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-sm font-medium"
            title="Only possible while nothing exists in Beds24"
          >
            Delete
          </button>
        )}
      </div>
    </div>
  );
}

// ─── One stay row ────────────────────────────────────────────────────────────

function StayRow({
  stay,
  agreement,
  canEdit,
  busy,
  onRun,
  onRefresh,
  onCreate,
  billing,
}: {
  stay: CorporateStay;
  agreement: AgreementDetailDto;
  canEdit: boolean;
  busy: string | null;
  /** Invoiced / paid on this stay; undefined while the invoices load (or none apply). */
  billing?: StayBilling;
  onRun: (key: string, fn: () => Promise<void>) => Promise<void>;
  onRefresh: () => Promise<void>;
  onCreate: () => void;
}) {
  const [editGuest, setEditGuest] = useState(false);
  const [guestName, setGuestName] = useState(joinGuestName(stay.guestFirstName, stay.guestLastName));
  const [guestPhone, setGuestPhone] = useState(stay.guestPhone ?? '');
  const [guestEmail, setGuestEmail] = useState(stay.guestEmail ?? '');
  const [price, setPrice] = useState(stay.priceCzk === null ? '' : String(stay.priceCzk));
  const [showCleanings, setShowCleanings] = useState(false);

  const inheritedName = joinGuestName(agreement.guestFirstName, agreement.guestLastName);
  const ownName = joinGuestName(stay.guestFirstName, stay.guestLastName);
  const ownPhone = stay.guestPhone ?? agreement.guestPhone ?? agreement.repPhone ?? '';
  const editable = stay.status === 'planned' || stay.status === 'failed';
  const rowBusy = busy === `stay:${stay.id}`;
  /** The booking as created, when Beds24 has changed it since (dates, price, room, cancelled). */
  const agreed = stay.beds24?.agreed ?? null;
  const changed = stay.beds24?.changes ?? [];
  const cleaningsOutside = (stay.cleaningPlan?.dates ?? []).filter((d) => !isInsideStay(stay.arrival, stay.departure, d));
  const cleaningsInside = (stay.cleaningPlan?.dates.length ?? 0) - cleaningsOutside.length;

  async function patch(body: Record<string, unknown>) {
    await onRun(`stay:${stay.id}`, async () => {
      await api(`/api/corporate/stays/${encodeURIComponent(stay.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
      await onRefresh();
    });
  }

  async function saveGuest() {
    const { first, last } = splitGuestName(guestName);
    await patch({
      guestFirstName: first,
      guestLastName: last,
      guestPhone: guestPhone.trim() || null,
      guestEmail: guestEmail.trim() || null,
    });
    setEditGuest(false);
  }

  async function savePrice() {
    const n = Number(price.replace(',', '.'));
    if (!Number.isFinite(n) || n < 0) return;
    if (n === (stay.priceCzk ?? -1)) return;
    await patch({ priceCzk: n });
  }

  async function cancelStay() {
    const reason = window.prompt(
      `Cancel ${stay.reservationNumber} (${formatStayRange(stay.arrival, stay.departure)}) in Beds24? The nights go back on sale.\n\nReason (optional):`,
    );
    if (reason === null) return;
    await onRun(`stay:${stay.id}`, async () => {
      await api(`/api/corporate/stays/${encodeURIComponent(stay.id)}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) });
      await onRefresh();
      void fetch('/api/bookings?fullSync=true').catch(() => {});
    });
  }

  const dim = stay.status === 'skipped' || stay.status === 'cancelled';

  return (
    <tr className={dim ? 'bg-gray-50/60 text-gray-400' : ''}>
      <td className="px-4 py-2 text-xs tabular-nums">{stay.seq}</td>
      <td className="px-3 py-2 whitespace-nowrap">
        {formatStayRange(stay.arrival, stay.departure)}
        {agreed && changed.includes('dates') && (
          <div className="text-[10px] text-amber-700" title="As the app created the booking — Beds24 has changed it since">
            agreed {formatStayRange(agreed.arrival, agreed.departure)}
          </div>
        )}
      </td>
      <td className="px-3 py-2 text-right tabular-nums">
        {stay.nights}
        {agreed && changed.includes('dates') && agreed.nights !== stay.nights && (
          <div className="text-[10px] text-amber-700">was {agreed.nights}</div>
        )}
      </td>
      <td className="px-3 py-2 whitespace-nowrap">
        {canEdit && editable ? (
          <select
            className={smallInputCls}
            value={stay.roomId}
            disabled={rowBusy}
            onChange={(e) => void patch({ roomId: Number(e.target.value) })}
            title="Room type for this stay"
          >
            <RoomTypeOptions agreed={agreement.roomIds} />
          </select>
        ) : (
          <span title={roomLabelFor(stay.roomId)}>{roomShortLabel(stay.roomId)}</span>
        )}
        {stay.beds24?.unit && <div className="text-[10px] text-gray-400" title="Apartment in Beds24">{stay.beds24.unit}</div>}
        {agreed && changed.includes('room') && (
          <div className="text-[10px] text-amber-700">was {roomShortLabel(agreed.roomId)}</div>
        )}
      </td>
      <td className="px-3 py-2 min-w-[180px]">
        {editGuest ? (
          <div className="space-y-1">
            <input
              className={smallInputCls}
              placeholder="First Last"
              value={guestName}
              onChange={(e) => setGuestName(e.target.value)}
              autoFocus
            />
            <input className={smallInputCls} placeholder="Phone" value={guestPhone} onChange={(e) => setGuestPhone(e.target.value)} />
            <input className={smallInputCls} placeholder="Email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} />
            <div className="flex gap-1">
              <button
                onClick={() => void saveGuest()}
                disabled={rowBusy}
                className="px-2 py-1 rounded bg-indigo-600 text-white text-[11px] font-medium disabled:opacity-50"
              >
                {rowBusy ? 'Saving…' : stay.status === 'created' ? 'Save & update Beds24' : 'Save'}
              </button>
              <button onClick={() => setEditGuest(false)} className="px-2 py-1 rounded text-[11px] text-gray-500 hover:bg-gray-100">
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={!canEdit || stay.status === 'cancelled'}
            onClick={() => setEditGuest(true)}
            className="text-left group disabled:cursor-default"
            title={canEdit ? 'Edit the guest for this stay' : undefined}
          >
            {ownName ? (
              <span className="text-gray-800 group-hover:underline">{ownName}</span>
            ) : inheritedName ? (
              <span className="text-gray-600 italic group-hover:underline">{inheritedName}</span>
            ) : (
              <span className="text-amber-600 group-hover:underline">guest TBA</span>
            )}
            {ownPhone && <div className="text-[11px] text-gray-400">{ownPhone}</div>}
          </button>
        )}
      </td>
      <td className="px-3 py-2 text-right whitespace-nowrap">
        {canEdit && editable ? (
          <div>
            <input
              className={`${smallInputCls} text-right w-24 ml-auto`}
              value={price}
              disabled={rowBusy}
              onChange={(e) => setPrice(e.target.value)}
              onBlur={() => void savePrice()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              }}
              placeholder="CZK"
            />
            {stay.priceSource && <div className="text-[10px] text-gray-400">{PRICE_SOURCE_LABEL[stay.priceSource]}</div>}
            <StayCommission stay={stay} percent={agreement.commissionPercent} />
          </div>
        ) : (
          <div>
            <span className={stay.priceCzk === null ? 'text-amber-600' : 'tabular-nums'}>
              {stay.priceCzk === null ? 'no price' : formatCzk(stay.priceCzk)}
            </span>
            {agreed && changed.includes('price') ? (
              <div className="text-[10px] text-amber-700" title="Price in Beds24 now; the agreed price was">
                Beds24 · was {agreed.priceCzk === null ? 'no price' : formatCzk(agreed.priceCzk)}
              </div>
            ) : (
              stay.priceSource && <div className="text-[10px] text-gray-400">{PRICE_SOURCE_LABEL[stay.priceSource]}</div>
            )}
            <StayCommission stay={stay} percent={agreement.commissionPercent} />
            {billing && <StayBillingLine stay={stay} billing={billing} />}
          </div>
        )}
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-col gap-0.5">
          <StayStatusBadge status={stay.status} />
          {stay.reservationNumber && <CopyText value={stay.reservationNumber} />}
          {stay.beds24 && changed.length > 0 && (
            <span
              className="text-[10px] font-medium text-amber-700"
              title={`Changed in Beds24 after the app booked it${stay.beds24.modifiedAt ? ` (last change ${new Date(stay.beds24.modifiedAt).toLocaleString('en-GB')})` : ''}. This row shows Beds24; invoices bill Beds24's dates and price.`}
            >
              {stay.beds24.cancelled ? 'cancelled in Beds24' : `${describeChanges(changed)} changed in Beds24`}
            </span>
          )}
          {stay.cleaningPlan && stay.cleaningPlan.dates.length > 0 && stay.status !== 'cancelled' && (
            <span
              className={`text-[11px] ${cleaningsOutside.length > 0 ? 'text-amber-700' : 'text-teal-700'}`}
              title={
                cleaningsOutside.length > 0
                  ? `Outside the stay now, not sent to the cleaning app: ${cleaningsOutside.join(', ')}. Edit cleanings to remove them.`
                  : stay.cleaningPlan.dates.join(', ')
              }
            >
              🧹 {cleaningsOutside.length > 0 ? `${cleaningsInside} of ${stay.cleaningPlan.dates.length}` : stay.cleaningPlan.dates.length} mid-stay cleaning
              {stay.cleaningPlan.dates.length === 1 ? '' : 's'}
              {cleaningsOutside.length > 0 && ' in the stay'}
            </span>
          )}
          {stay.status === 'failed' && stay.error && (
            <span className="text-[11px] text-red-600 max-w-[260px] whitespace-normal">{stay.error}</span>
          )}
        </div>
      </td>
      {canEdit && (
        <td className="px-4 py-2 text-right whitespace-nowrap">
          <div className="inline-flex gap-1">
            {editable && (
              <>
                <button
                  onClick={onCreate}
                  disabled={busy !== null || stay.priceCzk === null || stay.priceCzk <= 0 || agreement.status === 'cancelled'}
                  title={stay.priceCzk === null ? 'Set a price first' : 'Create this booking in Beds24'}
                  className="px-2 py-1 rounded border border-indigo-200 text-indigo-700 text-[11px] font-medium hover:bg-indigo-50 disabled:opacity-40"
                >
                  {stay.status === 'failed' ? 'Retry' : 'Create'}
                </button>
                <button
                  onClick={() => void patch({ status: 'skipped' })}
                  disabled={busy !== null}
                  className="px-2 py-1 rounded border border-gray-200 text-gray-600 text-[11px] hover:bg-gray-50 disabled:opacity-40"
                >
                  Skip
                </button>
              </>
            )}
            {stay.status === 'skipped' && (
              <button
                onClick={() => void patch({ status: 'planned' })}
                disabled={busy !== null}
                className="px-2 py-1 rounded border border-gray-200 text-gray-600 text-[11px] hover:bg-gray-50 disabled:opacity-40"
              >
                Unskip
              </button>
            )}
            {stay.status === 'created' && (
              <button
                onClick={() => setShowCleanings(true)}
                disabled={busy !== null}
                title="Mid-stay cleanings for this stay (cleaning app: Úklid během pobytu)"
                className="px-2 py-1 rounded border border-teal-200 text-teal-700 text-[11px] hover:bg-teal-50 disabled:opacity-40"
              >
                {stay.cleaningPlan ? 'Edit cleanings' : 'Assign cleanings'}
              </button>
            )}
            {stay.status === 'created' && (
              <button
                onClick={() => void cancelStay()}
                disabled={busy !== null}
                className="px-2 py-1 rounded border border-rose-200 text-rose-700 text-[11px] hover:bg-rose-50 disabled:opacity-40"
              >
                Cancel
              </button>
            )}
          </div>
          {showCleanings && (
            <CleaningPlanModal stay={stay} onClose={() => setShowCleanings(false)} onSaved={onRefresh} />
          )}
        </td>
      )}
    </tr>
  );
}
