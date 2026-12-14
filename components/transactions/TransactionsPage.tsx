'use client';
import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import type { StayLink, Reservation, PaymentStatus, RatingStatus, InvoiceStatus, InvoiceData, CustomerFlag, Issue, IssueCategory } from "@/types/reservation";
import type { AdditionalPayment } from "@/types/additionalPayment";
import type { Voucher } from "@/types/voucher";
import type { SplitPayment } from "@/types/splitPayment";
import type { InvoiceRequest } from "@/types/invoiceRequest";
import { unsentInvoices } from "@/utils/invoiceUtils";
import { EARLY_CHECKIN_TIME, LATE_CHECKOUT_TIME } from "@/utils/ratePerks";
import {
  invoiceAutoSendBlocker,
  invoiceNeedsOperator,
  INVOICE_BLOCKER_LABEL,
} from "@/utils/invoiceAutoSendRules";
import UnsentInvoicesPanel from "./UnsentInvoicesPanel";
import InvoicePaymentChecks, { type OverdueInvoice } from "./InvoicePaymentChecks";
import type { EmailSendLogEntry } from "@/types/emailSendLog";
import type { RoomMoveNotice } from "@/types/roomMove";
import type { UnreadBookingSummary } from "@/app/api/messages/unread/route";
import type { PendingDraft, PendingOther } from "@/app/api/webhook/beds24-message/route";
import FilterPanel, { bookingStatusOf, makeInitialFilters } from "./FilterPanel";
import OccupancyCalendar from "./OccupancyCalendar";
import type { Filters } from "./FilterPanel";
import ReservationTable from "./ReservationTable";
import ReservationDrawer from "./ReservationDrawer";
import CreateBookingModal from "./CreateBookingModal";
import BlackoutModal from "./BlackoutModal";
import StayRestrictionModal from "./StayRestrictionModal";
import { RESTRICTION_LABEL, type StayRestriction } from "@/utils/stayRestrictions";
import PaymentLinkModal from "./PaymentLinkModal";
import CreateVoucherModal from "./CreateVoucherModal";
import PriceCheckModal from "./PriceCheckModal";
import MassMessageModal from "./MassMessageModal";
import StayRequestModal from "./StayRequestModal";
import TranslateModal from "./TranslateModal";
import PayLaterOverview from "./PayLaterOverview";
import { PayLaterStatusContext, usePayLaterStatuses } from "./payLaterStatus";
import { CreateNotificationModal, GeneralTaskModal } from "./TeamForms";
import { addresseeLabel, authorLabel, daysOverdue, type GeneralTask, type TeamFeed } from "@/utils/teamItems";
import ReservationForm, { reservationFormId, type OpenReservationForm, type ReservationFormKind } from "./ReservationForms";
import { focusFloatingPanel } from "@/components/shared/FloatingPanel";
import { getEffectiveFlags } from "@/utils/flagUtils";
import { normalizeForSearch, phoneDigits } from "@/utils/stringUtils";
import { isRateTypeInScope, effectiveRateType } from "@/utils/rateType";
import { computeTurnoverClashes } from "@/utils/turnoverClash";
import { apartmentRoom } from "@/utils/reservationApartments";
import { planForClash, planForUnallocated } from "@/utils/roomAllocation";
import { confirmedLinks, stayChainIndex, staySuggestions } from "@/utils/stayChains";
import { reservationsOf } from "@/utils/paymentAllocations";
import type { ScheduledPaymentLink } from "@/types/scheduledPaymentLink";
import { ScheduledLinkAlertsPill, ScheduledLinkRow, needsAttention } from "./ScheduledLinks";
import { signalsText, type StayLinkAction } from "./StayLinks";
import { pragueToday } from "@/utils/periodUtils";
import { formatDate } from "@/utils/formatters";
import { ratingClass } from "@/utils/rating";
import { useSession } from "next-auth/react";
import { can, canMutate } from "@/utils/roles";
import type { Role } from "@/utils/roles";
import RevenueChangesList from "@/components/accounting/RevenueChangesList";
import type { RevenueChangeView } from "@/types/revenueLedger";
import { errandAlerts, type ErrandsSnapshot } from "@/utils/errands";

// ─── Local state persistence (Redis-backed) ──────────────────────────────────
// Locally managed fields are not stored in Beds24. They are persisted in Redis
// via /api/local-state so they are shared across devices and browsers.

type LocalFields = {
  additionalEmail?: string;
  phone?: string;
  paymentStatusOverride?: PaymentStatus | null;
  paymentStatusOverrideAuto?: boolean;
  notes?: string;
  manualFlagOverrides?: Partial<Record<CustomerFlag, boolean>>;
  ratingStatus?: RatingStatus;
  manualRating?: import('@/types/reservation').GuestRating | null;
  rateTypeOverride?: import('@/types/reservation').RateType | null;
  perkOverrides?: import('@/utils/ratePerks').PerkOverrides;
  invoiceData?: InvoiceData | null;
  invoiceStatus?: InvoiceStatus;
  issues?: Issue[];
  parkingOverride?: string;
  parkingUse?: import('@/types/reservation').ParkingUse | null;
  extraParkingSpaces?: string[];
  invoiceModifications?: import('@/types/reservation').InvoiceModification[];
  invoiceSplits?: import('@/types/reservation').InvoiceSplit[];
  postStayAcknowledgedAt?: string;
  guestNoteDismissed?: import('@/types/reservation').GuestNoteDismissal | null;
  postStaySnapshot?: import('@/types/reservation').BookingSnapshot;
  nonArrival?: import('@/types/reservation').NonArrival | null;
  nonArrivalNetPriceCzk?: number | null;
  platformRefund?: import('@/types/reservation').PlatformRefund | null;
  cancellationFee?: import('@/types/reservation').CancellationFee | null;
  stayShortened?: import('@/types/reservation').StayShortening | null;
  stayLink?: import('@/types/reservation').StayLink | null;
  stayLinkRejected?: string[];
};

function extractLocalFields(r: Reservation): LocalFields {
  const local: LocalFields = {};
  if (r.additionalEmail) local.additionalEmail = r.additionalEmail;
  if (r.phone) local.phone = r.phone;
  if (r.paymentStatusOverride !== null) local.paymentStatusOverride = r.paymentStatusOverride;
  // Kept so saving any other field doesn't turn the reconciler's status into a "manual" one.
  if (r.paymentStatusOverride && r.paymentStatusOverrideAuto) local.paymentStatusOverrideAuto = true;
  if (r.notes) local.notes = r.notes;
  if (Object.keys(r.manualFlagOverrides).length > 0) local.manualFlagOverrides = r.manualFlagOverrides;
  if (r.ratingStatus !== "none") local.ratingStatus = r.ratingStatus;
  if (r.manualRating) local.manualRating = r.manualRating;
  if (r.rateTypeOverride != null) local.rateTypeOverride = r.rateTypeOverride;
  if (r.perkOverrides && Object.keys(r.perkOverrides).length > 0) local.perkOverrides = r.perkOverrides;
  if (r.invoiceData) local.invoiceData = r.invoiceData;
  if (r.invoiceStatus !== "Not Issued") local.invoiceStatus = r.invoiceStatus;
  if (r.issues && r.issues.length > 0) local.issues = r.issues;
  if (r.parkingOverride !== undefined) local.parkingOverride = r.parkingOverride;
  // null is sent on purpose (operator cleared the answer): /api/local-state keeps
  // a stored answer when the key is ABSENT, so a stale tab can't wipe a guest's reply.
  if (r.parkingUse !== undefined) local.parkingUse = r.parkingUse;
  if (r.extraParkingSpaces && r.extraParkingSpaces.length > 0) local.extraParkingSpaces = r.extraParkingSpaces;
  if (r.invoiceModifications && r.invoiceModifications.length > 0) local.invoiceModifications = r.invoiceModifications;
  if (r.invoiceSplits && r.invoiceSplits.length > 0) local.invoiceSplits = r.invoiceSplits;
  if (r.postStayAcknowledgedAt) local.postStayAcknowledgedAt = r.postStayAcknowledgedAt;
  // Absent when restored: the POST replaces the reservation's whole entry.
  if (r.guestNoteDismissed) local.guestNoteDismissed = r.guestNoteDismissed;
  if (r.postStaySnapshot) local.postStaySnapshot = r.postStaySnapshot;
  if (r.nonArrival) local.nonArrival = r.nonArrival;
  if (r.nonArrivalNetPriceCzk != null) local.nonArrivalNetPriceCzk = r.nonArrivalNetPriceCzk;
  if (r.platformRefund) local.platformRefund = r.platformRefund;
  if (r.cancellationFee) local.cancellationFee = r.cancellationFee;
  if (r.stayShortened) local.stayShortened = r.stayShortened;
  if (r.stayLink) local.stayLink = r.stayLink;
  if (r.stayLinkRejected && r.stayLinkRejected.length > 0) local.stayLinkRejected = r.stayLinkRejected;
  return local;
}

/**
 * Diff a reservation's CURRENT state against the snapshot captured at
 * the last acknowledgment. Returns a list of human-readable change
 * descriptions, or empty if no diff (or no snapshot to compare against).
 *
 * Only checks the fields stored in BookingSnapshot — these are what
 * operators typically care about when a channel re-import drifts a
 * past booking (dates, price, room, channel, guest count).
 */
function computePostStayDiff(r: Reservation): string[] {
  const snap = r.postStaySnapshot;
  if (!snap) return [];
  const diffs: string[] = [];
  if (snap.checkInDate !== r.checkInDate)     diffs.push(`Check-in: ${snap.checkInDate} → ${r.checkInDate}`);
  if (snap.checkOutDate !== r.checkOutDate)   diffs.push(`Check-out: ${snap.checkOutDate} → ${r.checkOutDate}`);
  if (snap.numberOfNights !== r.numberOfNights) diffs.push(`Nights: ${snap.numberOfNights} → ${r.numberOfNights}`);
  if (snap.numberOfGuests !== r.numberOfGuests) diffs.push(`Guests: ${snap.numberOfGuests} → ${r.numberOfGuests}`);
  if (Math.round(snap.price) !== Math.round(r.price)) {
    diffs.push(`Price: ${snap.price.toLocaleString('cs-CZ')} → ${r.price.toLocaleString('cs-CZ')} Kč`);
  }
  if (snap.room !== r.room)         diffs.push(`Room: ${snap.room} → ${r.room}`);
  if (snap.channel !== r.channel)   diffs.push(`Channel: ${snap.channel} → ${r.channel}`);
  return diffs;
}

function mergeLocal(reservations: Reservation[], state: Record<string, LocalFields>): Reservation[] {
  return reservations.map((r) => {
    const local = state[r.reservationNumber];
    return local ? { ...r, ...local } : r;
  });
}

// Persists local fields. Throws on failure so the caller can show error feedback;
// callers that don't care can wrap in their own try/catch.
async function persistOverride(reservationNumber: string, fields: LocalFields): Promise<void> {
  const res = await fetch('/api/local-state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reservationNumber, fields }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data?.error ?? `HTTP ${res.status}`);
  }
}

/**
 * Patch this reservation's entries in the maps the cleaning app reads
 * (`baker:reservation-rate-perks`, `baker:reservation-ops-tasks` and
 * `baker:reservation-cleaning-requests`). Sends only
 * booking facts — every note and task text is read server-side from the stored
 * override, never from this body.
 */
async function publishRatePerks(r: Reservation): Promise<void> {
  const res = await fetch('/api/rate-perks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reservationNumber: r.reservationNumber,
      rateType: effectiveRateType(r),
      reservationDate: r.reservationDate,
      channel: r.channel,
      apartments: r.apartmentReservationNumbers,
      room: r.room,
      linkedRooms: r.linkedRooms,
      checkInDate: r.checkInDate,
      checkOutDate: r.checkOutDate,
      cancelled: r.isCancelled,
      paidExtras: r.paidExtras,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Why this invoice task will not be auto-sent, or null when the cron will
 * handle it unattended. Shared by the pending-tasks filter and the row badge
 * so the panel never hides a row for one reason and labels it for another.
 */
function invoiceBlockerFor(reservation: Reservation, issue: Issue, todayYmd: string) {
  return invoiceAutoSendBlocker({
    invoiceStatus: reservation.invoiceStatus,
    held: (reservation.issues ?? []).some(
      (i) => i.category === "invoice" && !i.resolved && !!i.holdAutoSend,
    ),
    splitCount: reservation.invoiceSplits?.length ?? 0,
    taskDate: issue.actionableDate,
    todayYmd,
    isCancelled: reservation.isCancelled,
    isBlackout: reservation.isBlackout,
    ico: reservation.invoiceData?.ico,
    vatNumber: reservation.invoiceData?.vatNumber,
    billingEmail: reservation.invoiceData?.billingEmail,
  });
}

const UNREAD_POLL_INTERVAL_MS = 30_000;
// Move notices only change when an operator moves something, and whoever does
// that refetches immediately — this poll exists purely so a SECOND operator's
// move shows up without a reload, so it can be lazy.
const ROOM_MOVES_POLL_INTERVAL_MS = 120_000;
/** Operator notifications should land within a minute of being sent. */
const TEAM_POLL_INTERVAL_MS = 60_000;

/** Czech translation state for one entry in the approval panel. */
type PanelTxState = 'loading' | 'error' | { text: string; lang: string };

/** Read-only Czech rendering of a panel translation (guest message or draft).
 *  Renders nothing when absent, when the source is already Czech, or empty. */
function PanelCzech({
  entry,
  tone,
  onRefresh,
}: {
  entry: PanelTxState | undefined;
  tone: 'violet' | 'indigo';
  onRefresh?: () => void;
}) {
  const muted = tone === 'violet' ? 'text-violet-400' : 'text-indigo-400';
  if (!entry) return null;
  if (entry === 'loading') return <div className={`text-[11px] italic mt-0.5 ${muted}`}>Překládám…</div>;
  if (entry === 'error') return <div className={`text-[11px] italic mt-0.5 ${muted}`}>Překlad nedostupný</div>;
  if (!entry.text || entry.lang === 'cs') return null;
  const box =
    tone === 'violet'
      ? 'bg-violet-100/50 text-violet-800 ring-violet-200'
      : 'bg-indigo-100/50 text-indigo-800 ring-indigo-200';
  return (
    <div className={`text-[12px] mt-1 mb-1 rounded px-2 py-1 ring-1 ${box} flex items-start gap-1.5`}>
      <span className="shrink-0" aria-hidden>🇨🇿</span>
      <span className="flex-1 whitespace-pre-wrap">{entry.text}</span>
      {onRefresh && (
        <button
          type="button"
          onClick={onRefresh}
          title="Re-translate the current text"
          className="shrink-0 opacity-60 hover:opacity-100"
        >
          ↻
        </button>
      )}
    </div>
  );
}

const LANG_LABELS: Record<string, string> = {
  en: 'English', de: 'German', fr: 'French', it: 'Italian', es: 'Spanish',
  pl: 'Polish', ru: 'Russian', sk: 'Slovak', uk: 'Ukrainian', nl: 'Dutch',
  pt: 'Portuguese', hu: 'Hungarian', cs: 'Czech',
};
function langLabel(code: string): string {
  return LANG_LABELS[code.toLowerCase()] ?? code.toUpperCase();
}

/**
 * Cross-remount session cache. AppShell mounts/unmounts each tab's component on
 * switch, so without this the page re-ran its full load — and a Beds24 sync —
 * every time the operator came back to Transactions. We keep the last loaded
 * data at module scope and hydrate from it on remount, so a sync happens ONLY
 * on first load, a hard page reload (which re-inits the module and clears
 * these), or an explicit "Sync". The cache is kept current with optimistic
 * edits via an effect below, so returning shows the latest local state.
 */
let cachedReservations: Reservation[] = [];
let cachedLastSynced: Date | null = null;
let cachedRestrictions: StayRestriction[] = [];
let hasLoadedOnce = false;

export default function TransactionsPage() {
  const { data: session } = useSession();
  const role = (session?.user as { role?: Role } | undefined)?.role;

  const [reservations, setReservations] = useState<Reservation[]>(cachedReservations);
  const [isLoading, setIsLoading] = useState(!hasLoadedOnce);
  const [error, setError] = useState<string | null>(null);
  const [lastSynced, setLastSynced] = useState<Date | null>(cachedLastSynced);
  const [unreadBookingIds, setUnreadBookingIds] = useState<Set<number>>(new Set());
  // Enriched per-booking metadata fetched alongside the unread badge poll.
  // Drives the "X unread messages" pill panel near the top of the page.
  const [unreadBookings, setUnreadBookings] = useState<UnreadBookingSummary[]>([]);
  const [unreadPanelOpen, setUnreadPanelOpen] = useState(false);
  // Room-move notices — server-persisted, so they survive reloads and are
  // visible to every operator until one of them dismisses.
  const [roomMoves, setRoomMoves] = useState<RoomMoveNotice[]>([]);
  const [roomMovesPanelOpen, setRoomMovesPanelOpen] = useState(false);
  // Errands ("before arrival" room tasks): who is on site today/tomorrow and
  // who the cleaning app gave each one to (utils/errands.ts).
  const [errandsSnapshot, setErrandsSnapshot] = useState<ErrandsSnapshot | null>(null);
  const [errandPanelOpen, setErrandPanelOpen] = useState(false);
  const [staySuggestionsPanelOpen, setStaySuggestionsPanelOpen] = useState(false);
  const [staySuggestionBusy, setStaySuggestionBusy] = useState<string | null>(null);
  const [dismissingMoves, setDismissingMoves] = useState<Set<string>>(new Set());
  // Pending operator-approval drafts (Section A in the panel) and queued
  // `other`-category messages (Section B). Both arrive from the same
  // /api/messages/unread poll. Edit state is per-messageId so the
  // operator can tweak one draft without losing changes on the others.
  const [pendingDrafts, setPendingDrafts] = useState<PendingDraft[]>([]);
  const [pendingOthers, setPendingOthers] = useState<PendingOther[]>([]);
  const [draftEdits, setDraftEdits] = useState<Record<number, string>>({});
  const [draftBusy, setDraftBusy] = useState<Record<number, 'sending' | 'dismissing' | undefined>>({});
  // Czech translations for the approval panel, keyed `${messageId}:guest` /
  // `${messageId}:draft`. Auto-filled so the operator can read foreign-language
  // guest messages and AI drafts; the editable draft itself stays in the
  // guest's language (that's what actually gets sent).
  const [panelTx, setPanelTx] = useState<Record<string, PanelTxState>>({});
  // "Show translation" previews of the outgoing (guest-language) message,
  // keyed by messageId. `czech` records the source the preview was made from,
  // so we can tell when the operator has edited since previewing — and send
  // that exact checked translation on approve.
  const [previewTx, setPreviewTx] = useState<
    Record<number, { czech: string; translated: string } | 'loading' | 'error'>
  >({});
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showBlackoutModal, setShowBlackoutModal] = useState(false);
  const [showRestrictionModal, setShowRestrictionModal] = useState(false);
  /** Set when the No Check-in/out form is open to MODIFY a restriction. */
  const [editingRestriction, setEditingRestriction] = useState<StayRestriction | null>(null);
  // Beds24 check-in/out restrictions. Kept apart from `reservations` because
  // they close no night, so nothing that counts stays should ever see them.
  const [restrictions, setRestrictions] = useState<StayRestriction[]>(cachedRestrictions);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showVoucherModal, setShowVoucherModal] = useState(false);
  const [showPriceCheck, setShowPriceCheck] = useState(false);
  const [showMassMessageModal, setShowMassMessageModal] = useState(false);
  const [showStayRequest, setShowStayRequest] = useState(false);
  const [showTranslate, setShowTranslate] = useState(false);
  const [showPayLater, setShowPayLater] = useState(false);
  // Pay-later status per booking, refreshed with every bookings sync (list badge).
  const payLaterStatuses = usePayLaterStatuses(lastSynced?.getTime() ?? 0);
  const [showNotificationForm, setShowNotificationForm] = useState(false);
  const [showGeneralTaskForm, setShowGeneralTaskForm] = useState(false);
  // Operator-to-operator notifications + general (non-reservation) tasks —
  // server-persisted (/api/team), filtered to what this operator should see.
  const [team, setTeam] = useState<TeamFeed | null>(null);
  const [notificationsPanelOpen, setNotificationsPanelOpen] = useState(false);
  const [expandedNotifications, setExpandedNotifications] = useState<Set<string>>(new Set());
  const [readingNotifications, setReadingNotifications] = useState<Set<string>>(new Set());
  const [expandedGeneralTask, setExpandedGeneralTask] = useState<string | null>(null);
  const [resolvingGeneralTask, setResolvingGeneralTask] = useState<string | null>(null);
  // Floating forms opened from the drawer (email guest, payment link, voucher) —
  // mounted here so closing the drawer doesn't wipe them. See ReservationForms.tsx.
  const [reservationForms, setReservationForms] = useState<OpenReservationForm[]>([]);
  const openReservationForm = (kind: ReservationFormKind, r: Reservation) => {
    setReservationForms((list) =>
      list.some((f) => f.kind === kind && f.reservationNumber === r.reservationNumber)
        ? list
        : [...list, { kind, reservationNumber: r.reservationNumber, snapshot: r }],
    );
    focusFloatingPanel(reservationFormId(kind, r.reservationNumber));
  };
  const closeReservationForm = (kind: ReservationFormKind, reservationNumber: string) =>
    setReservationForms((list) => list.filter((f) => !(f.kind === kind && f.reservationNumber === reservationNumber)));
  const [paymentAlertOpen, setPaymentAlertOpen] = useState(false);
  // Scheduled payment links (types/scheduledPaymentLink.ts) — the alert pill lists those needing the operator.
  const [scheduledLinks, setScheduledLinks] = useState<ScheduledPaymentLink[]>([]);
  const [scheduledAlertOpen, setScheduledAlertOpen] = useState(false);
  const scheduledLinkAlerts = useMemo(() => scheduledLinks.filter(needsAttention), [scheduledLinks]);
  // Linked stays (prolongations) — Request Payment offers one link for the whole stay.
  const stayChainByRes = useMemo(() => stayChainIndex(reservations), [reservations]);
  // Single source of truth for "are we saving / did we save / did it fail" so
  // the drawer can render one consistent toast for any onUpdate-driven write.
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const saveStatusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchRestrictions = useCallback(async () => {
    try {
      const res = await fetch("/api/bookings/restrictions");
      if (!res.ok) return; // keep what we had; the calendar just misses the grey marks
      const body: { restrictions?: StayRestriction[] } = await res.json();
      cachedRestrictions = body.restrictions ?? [];
      setRestrictions(cachedRestrictions);
    } catch {
      /* same: a failed read never blocks the reservations load */
    }
  }, []);

  const fetchReservations = useCallback(async (opts?: { fullSync?: boolean }) => {
    // Restrictions refresh alongside every reservations load, but on their own:
    // they're a separate Beds24 read and must never fail the bookings sync.
    void fetchRestrictions();
    // A forced sync (manual "Sync", error/conflict "Retry/Refresh", phone-booking
    // creation) appends ?fullSync=true to bypass the server's 90s min-sync guard.
    // Automatic refetches (mount / tab-switch remount) omit it so they coalesce.
    // `=== true` keeps event/object args from the other call sites (onClick,
    // onPaymentCreated, …) safely resolving to a guarded refresh.
    const fullSync = opts?.fullSync === true;
    setIsLoading(true);
    setError(null);
    try {
      const [bookingsRes, localStateRes, additionalPaymentsRes, vouchersRes, splitPaymentsRes, invoiceRequestsRes, emailLogRes, scheduledLinksRes] = await Promise.all([
        fetch(`/api/bookings${fullSync ? "?fullSync=true" : ""}`),
        fetch("/api/local-state"),
        fetch("/api/stripe/additional-payments"),
        fetch("/api/vouchers"),
        fetch("/api/stripe/split-payments"),
        fetch("/api/invoice-requests"),
        fetch("/api/email-send-log"),
        fetch("/api/stripe/scheduled-links"),
      ]);
      if (!bookingsRes.ok) {
        const json = await bookingsRes.json().catch(() => ({}));
        throw new Error(json.error ?? `HTTP ${bookingsRes.status}`);
      }
      const data: Reservation[] = await bookingsRes.json();
      const localState: Record<string, LocalFields> = localStateRes.ok
        ? await localStateRes.json().catch(() => ({}))
        : {};
      const allAdditionalPayments: AdditionalPayment[] = additionalPaymentsRes.ok
        ? await additionalPaymentsRes.json().catch(() => [])
        : [];
      const allVouchers: Voucher[] = vouchersRes.ok
        ? await vouchersRes.json().catch(() => [])
        : [];
      const splitPaymentsBody = splitPaymentsRes.ok
        ? await splitPaymentsRes.json().catch(() => ({}))
        : {};
      const allSplitPayments: SplitPayment[] = Array.isArray(splitPaymentsBody?.payments)
        ? splitPaymentsBody.payments
        : [];
      const allInvoiceRequests: InvoiceRequest[] = invoiceRequestsRes.ok
        ? await invoiceRequestsRes.json().catch(() => [])
        : [];
      const allEmailLogEntries: EmailSendLogEntry[] = emailLogRes.ok
        ? await emailLogRes.json().catch(() => [])
        : [];

      const allScheduledLinks: ScheduledPaymentLink[] = scheduledLinksRes.ok
        ? await scheduledLinksRes.json().catch(() => [])
        : [];
      setScheduledLinks(Array.isArray(allScheduledLinks) ? allScheduledLinks : []);

      // Group additional payments by reservation for merge. A combined
      // (linked-stay) payment goes on EVERY booking it covers.
      const apByRes = new Map<string, AdditionalPayment[]>();
      for (const ap of allAdditionalPayments) {
        for (const rn of reservationsOf(ap)) {
          const group = apByRes.get(rn) ?? [];
          group.push(ap);
          apByRes.set(rn, group);
        }
      }

      // Scheduled payment links → every booking they cover.
      const slByRes = new Map<string, ScheduledPaymentLink[]>();
      for (const sl of Array.isArray(allScheduledLinks) ? allScheduledLinks : []) {
        for (const a of sl.allocations) {
          const group = slByRes.get(a.reservationNumber) ?? [];
          group.push(sl);
          slByRes.set(a.reservationNumber, group);
        }
      }

      // Group vouchers by reservationNumber for merge.
      // A voucher attaches to a reservation if it was either CREATED FOR it
      // or REDEEMED ON it — both keys are valid joins so the operator sees
      // the voucher in the drawer regardless of which side they came from.
      // Deduped via Set so a voucher with both fields equal isn't doubled.
      const vByRes = new Map<string, Voucher[]>();
      for (const v of allVouchers) {
        const targets = new Set<string>();
        if (v.reservationNumber) targets.add(v.reservationNumber);
        if (v.redeemedOnReservationNumber) targets.add(v.redeemedOnReservationNumber);
        for (const resNum of targets) {
          const group = vByRes.get(resNum) ?? [];
          group.push(v);
          vByRes.set(resNum, group);
        }
      }

      // Group split payments by reservationNumber for merge
      const spByRes = new Map<string, SplitPayment[]>();
      for (const sp of allSplitPayments) {
        const group = spByRes.get(sp.reservationNumber) ?? [];
        group.push(sp);
        spByRes.set(sp.reservationNumber, group);
      }

      // Group invoice requests by reservationNumber for merge
      const irByRes = new Map<string, InvoiceRequest[]>();
      for (const ir of allInvoiceRequests) {
        const group = irByRes.get(ir.reservationNumber) ?? [];
        group.push(ir);
        irByRes.set(ir.reservationNumber, group);
      }

      // Group email-send-log entries by reservationNumber, sorted newest first
      // (drawer renders the most recent one most prominently).
      const elByRes = new Map<string, EmailSendLogEntry[]>();
      for (const el of allEmailLogEntries) {
        const group = elByRes.get(el.reservationNumber) ?? [];
        group.push(el);
        elByRes.set(el.reservationNumber, group);
      }
      for (const group of elByRes.values()) {
        group.sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      }

      // Stripe fees are aggregated server-side in /api/bookings now, so we just
      // attach the AdditionalPayments + Vouchers + SplitPayments + InvoiceRequests
      // and let the API's value flow through.
      const merged = mergeLocal(data, localState).map((r) => {
        const aps = apByRes.get(r.reservationNumber);
        const vs = vByRes.get(r.reservationNumber);
        const sps = spByRes.get(r.reservationNumber);
        const irs = irByRes.get(r.reservationNumber);
        const els = elByRes.get(r.reservationNumber);
        const sls = slByRes.get(r.reservationNumber);
        return {
          ...r,
          ...(aps ? { additionalPayments: aps } : {}),
          ...(vs ? { vouchers: vs } : {}),
          ...(sps ? { splitPayments: sps } : {}),
          ...(irs ? { invoiceRequests: irs } : {}),
          ...(els ? { emailSendLog: els } : {}),
          ...(sls ? { scheduledLinks: sls } : {}),
        };
      });
      setReservations(merged);
      const now = new Date();
      setLastSynced(now);
      // Populate the cross-remount cache so a tab switch back doesn't re-sync.
      cachedLastSynced = now;
      hasLoadedOnce = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load reservations");
    } finally {
      setIsLoading(false);
    }
  }, [fetchRestrictions]);

  useEffect(() => {
    // Sync only on first load. Tab-switch remounts hydrate from the module
    // cache (above); an explicit "Sync"/Retry or a hard page reload re-syncs.
    if (!hasLoadedOnce) fetchReservations();
  }, [fetchReservations]);

  // Keep the cross-remount cache in step with the current reservations —
  // including optimistic onUpdate edits — so returning to this tab shows the
  // latest local state without triggering a fresh sync.
  useEffect(() => {
    if (hasLoadedOnce) cachedReservations = reservations;
  }, [reservations]);

  // ── Room-move notices ──
  const fetchRoomMoves = useCallback(async () => {
    try {
      const res = await fetch('/api/bookings/room-moves');
      if (!res.ok) return;
      const body: { moves?: RoomMoveNotice[] } = await res.json();
      setRoomMoves(body.moves ?? []);
    } catch {
      // Fail silently — a missing notice must never block the page. The next
      // poll picks it up.
    }
  }, []);

  useEffect(() => {
    fetchRoomMoves();
    const id = setInterval(fetchRoomMoves, ROOM_MOVES_POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchRoomMoves]);

  // ── Errands: on-site cleaners + who got which errand ──
  const fetchErrands = useCallback(async () => {
    try {
      const res = await fetch('/api/errands', { cache: 'no-store' });
      if (!res.ok) return;
      setErrandsSnapshot(await res.json());
    } catch {
      // Keep the last snapshot; the next poll retries.
    }
  }, []);

  useEffect(() => {
    fetchErrands();
    const id = setInterval(fetchErrands, ROOM_MOVES_POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchErrands]);

  /** Acknowledge notices. `all` clears every open one. */
  const dismissRoomMoves = useCallback(
    async (ids: string[], all = false) => {
      const target = all ? roomMoves.map((m) => m.id) : ids;
      if (target.length === 0) return;
      setDismissingMoves((prev) => new Set([...prev, ...target]));
      try {
        const res = await fetch('/api/bookings/room-moves', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(all ? { all: true } : { ids }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        // Drop locally so the pill updates instantly; the poll reconciles.
        setRoomMoves((prev) => prev.filter((m) => !target.includes(m.id)));
      } catch {
        // Leave the notice in place on failure — silently hiding an
        // undismissed notice is the one outcome worse than a stale one.
        fetchRoomMoves();
      } finally {
        setDismissingMoves((prev) => {
          const next = new Set(prev);
          for (const id of target) next.delete(id);
          return next;
        });
      }
    },
    [roomMoves, fetchRoomMoves],
  );

  // ── Corporate invoice payment checks ──
  // Only for roles that can see Corporate; for everyone else the pill never
  // appears (the route would 403 anyway). Fetched once per page load and after
  // every action in the panel — due dates move by the day, not the minute.
  const fetchOverdueInvoices = useCallback(async () => {
    try {
      const res = await fetch('/api/corporate/invoices/overdue');
      if (!res.ok) return;
      const json = await res.json();
      setOverdueInvoices(json.invoices ?? []);
    } catch {
      // Never block the page; the next load retries.
    }
  }, []);

  useEffect(() => {
    if (can(role, "corporate")) void fetchOverdueInvoices();
  }, [role, fetchOverdueInvoices]);

  // ── Closed-month revenue changes (docs/durable-revenue-plan.md §8) ──
  // Only admins can decide them (accounting), so only they see the pill.
  // Detected by the daily ledger sync; fetched once per page load and after
  // every decision.
  const fetchLedgerChanges = useCallback(async () => {
    try {
      const res = await fetch('/api/revenue-ledger/changes');
      if (!res.ok) return;
      const json = await res.json();
      setLedgerChanges(json.pending ?? []);
    } catch {
      // Never block the page; the next load retries.
    }
  }, []);

  useEffect(() => {
    if (can(role, "accounting")) void fetchLedgerChanges();
  }, [role, fetchLedgerChanges]);

  // ── Team notifications + general tasks ──
  const fetchTeam = useCallback(async () => {
    try {
      const res = await fetch('/api/team');
      if (!res.ok) return;
      setTeam(await res.json());
    } catch {
      // Same as room moves: never block the page; the next poll retries.
    }
  }, []);

  useEffect(() => {
    fetchTeam();
    const id = setInterval(fetchTeam, TEAM_POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchTeam]);

  /** Mark notifications read for me — they leave my banner, not anyone else's. */
  const markNotificationsRead = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      setReadingNotifications((prev) => new Set([...prev, ...ids]));
      try {
        const res = await fetch('/api/team/notifications', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setTeam((t) => (t ? { ...t, notifications: t.notifications.filter((n) => !ids.includes(n.id)) } : t));
      } catch {
        fetchTeam();
      } finally {
        setReadingNotifications((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    },
    [fetchTeam],
  );

  const resolveGeneralTask = useCallback(
    async (id: string) => {
      setResolvingGeneralTask(id);
      try {
        const res = await fetch('/api/team/tasks', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, done: true }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setTeam((t) => (t ? { ...t, tasks: t.tasks.filter((x) => x.id !== id) } : t));
      } catch {
        fetchTeam();
      } finally {
        setResolvingGeneralTask(null);
      }
    },
    [fetchTeam],
  );

  // Poll for unread guest messages every 30s — drives both the table-level
  // blinking badge AND the new "unread messages" pill panel.
  useEffect(() => {
    async function pollUnread() {
      try {
        const res = await fetch('/api/messages/unread');
        if (!res.ok) return;
        const body: {
          bookingIds: number[];
          bookings?: UnreadBookingSummary[];
          pendingDrafts?: PendingDraft[];
          pendingOthers?: PendingOther[];
        } = await res.json();
        setUnreadBookingIds(new Set(body.bookingIds));
        setUnreadBookings(body.bookings ?? []);
        setPendingDrafts(body.pendingDrafts ?? []);
        setPendingOthers(body.pendingOthers ?? []);
      } catch {
        // fail silently — badge just won't update until next poll
      }
    }
    pollUnread();
    const id = setInterval(pollUnread, UNREAD_POLL_INTERVAL_MS);
    return () => clearInterval(id);
  }, []);

  // Approve a pending draft: optionally with edited text, send via the
  // /api/messages/draft/[messageId] endpoint, then locally drop the
  // entry so the panel updates immediately (next poll reconciles).
  const approveDraft = useCallback(
    async (messageId: number, text: string, preTranslated = false, sourceText?: string) => {
      if (!text.trim()) return;
      setDraftBusy((prev) => ({ ...prev, [messageId]: 'sending' }));
      try {
        const res = await fetch(`/api/messages/draft/${messageId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, preTranslated, sourceText: sourceText ?? text }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data?.error ?? `HTTP ${res.status}`);
        }
        setPendingDrafts((prev) => prev.filter((d) => d.beds24MessageId !== messageId));
        setPendingOthers((prev) => prev.filter((o) => o.beds24MessageId !== messageId));
        setDraftEdits((prev) => {
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      } catch (err) {
        alert(err instanceof Error ? err.message : 'Send failed');
      } finally {
        setDraftBusy((prev) => {
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
      }
    },
    [],
  );

  const dismissDraft = useCallback(async (messageId: number) => {
    setDraftBusy((prev) => ({ ...prev, [messageId]: 'dismissing' }));
    try {
      const res = await fetch(`/api/messages/draft/${messageId}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error ?? `HTTP ${res.status}`);
      }
      setPendingDrafts((prev) => prev.filter((d) => d.beds24MessageId !== messageId));
      setPendingOthers((prev) => prev.filter((o) => o.beds24MessageId !== messageId));
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Dismiss failed');
    } finally {
      setDraftBusy((prev) => {
        const next = { ...prev };
        delete next[messageId];
        return next;
      });
    }
  }, []);

  // Translate a panel entry (guest message or draft) to Czech via /api/translate.
  const translatePanel = useCallback(async (key: string, text: string) => {
    if (!text?.trim()) return;
    setPanelTx((prev) => ({ ...prev, [key]: 'loading' }));
    try {
      const res = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? 'translate failed');
      setPanelTx((prev) => ({ ...prev, [key]: { text: data.translatedText, lang: data.detectedLanguage } }));
    } catch {
      setPanelTx((prev) => ({ ...prev, [key]: 'error' }));
    }
  }, []);

  // "Show translation": preview the outgoing message in the guest's language
  // using the SAME Sonnet translator the send step uses, so what the operator
  // checks is what gets sent.
  const previewTranslation = useCallback(async (messageId: number, czech: string, targetLang: string) => {
    if (!czech.trim() || !targetLang) return;
    setPreviewTx((prev) => ({ ...prev, [messageId]: 'loading' }));
    try {
      const res = await fetch('/api/translate-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: czech, targetLang }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? 'translate failed');
      setPreviewTx((prev) => ({ ...prev, [messageId]: { czech, translated: data.translated } }));
    } catch {
      setPreviewTx((prev) => ({ ...prev, [messageId]: 'error' }));
    }
  }, []);

  // Auto-translate each pending guest message to Czech, once (plus any legacy
  // guest-language draft). Czech AI drafts skip translation — the operator
  // edits them directly. Guarded by `panelTx[key]` so the 30s poll never
  // re-fires a done / loading / errored entry; converges per key.
  useEffect(() => {
    const rows = [
      ...pendingDrafts.map((d) => ({
        id: d.beds24MessageId,
        guest: d.guestMessageText,
        draft: d.draftLanguage === 'cs' ? '' : d.draftText,
      })),
      ...pendingOthers.map((o) => ({ id: o.beds24MessageId, guest: o.guestMessageText, draft: o.draftText })),
    ];
    for (const r of rows) {
      const gk = `${r.id}:guest`;
      const dk = `${r.id}:draft`;
      if (r.guest?.trim() && !panelTx[gk]) translatePanel(gk, r.guest);
      if (r.draft?.trim() && !panelTx[dk]) translatePanel(dk, r.draft);
    }
  }, [pendingDrafts, pendingOthers, panelTx, translatePanel]);

  const [search, setSearch] = useState("");
  // Lazy initializer → opens scoped to the current month (see makeInitialFilters).
  const [filters, setFilters] = useState<Filters>(makeInitialFilters);
  const [selectedReservation, setSelectedReservation] = useState<Reservation | null>(null);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [taskAlertOpen, setTaskAlertOpen] = useState(false);
  const [earlyCheckinPanelOpen, setEarlyCheckinPanelOpen] = useState(false);
  const [lateCheckoutPanelOpen, setLateCheckoutPanelOpen] = useState(false);
  const [unallocatedPanelOpen, setUnallocatedPanelOpen] = useState(false);
  /** One "Stay Restrictions" pill covers check-in/out restrictions, active
   *  blackouts and turnover clashes: long-lived, often not actionable, so
   *  they stay out of the way until clicked. */
  const [stayRestrictionsOpen, setStayRestrictionsOpen] = useState(false);
  /** Per-blackout deletion state (reservationNumber → pending). Keeps the
   *  "Remove" button responsive when the operator clicks multiple in
   *  quick succession. */
  const [removingBlackoutId, setRemovingBlackoutId] = useState<string | null>(null);
  const [removingRestrictionId, setRemovingRestrictionId] = useState<string | null>(null);
  const [postStayPanelOpen, setPostStayPanelOpen] = useState(false);
  const [ackingPostStayId, setAckingPostStayId] = useState<string | null>(null);
  const [unsentInvoicePanelOpen, setUnsentInvoicePanelOpen] = useState(false);
  /** Corporate invoices past due with no payment recorded ("check invoice payment"). */
  const [overdueInvoices, setOverdueInvoices] = useState<OverdueInvoice[]>([]);
  const [invoiceChecksOpen, setInvoiceChecksOpen] = useState(false);
  // Revenue changes that would move a CLOSED month (revenue ledger) — admin only.
  const [ledgerChanges, setLedgerChanges] = useState<RevenueChangeView[]>([]);
  const [ledgerPanelOpen, setLedgerPanelOpen] = useState(false);

  interface DataIssue {
    reservation: Reservation;
    problems: string[];
  }

  // ── Unresolved issues — overdue + actionable within the next 7 days ─────────
  // Overdue rows (actionableDate < today) are included with a flag so the table
  // can flag them visually. Sort: overdue oldest first, then upcoming soonest first.
  //
  // The full list is then split into three independent banner pills so the
  // operator sees a clean count per category instead of one big "X tasks":
  //   - earlyCheckin tasks → teal "X early check-ins" pill
  //   - lateCheckout tasks → orange "Y late checkout requests" pill
  //   - everything else (problem / invoice / cleaning / special) → red
  //                                                                 "Z pending tasks" pill
  const allUpcomingUnresolved = useMemo(() => {
    // Use local date (sv-SE locale = YYYY-MM-DD), same as date pickers in the drawer
    const today = new Date().toLocaleDateString("sv-SE");
    const d7 = new Date(); d7.setDate(d7.getDate() + 7);
    const in7 = d7.toLocaleDateString("sv-SE");
    const items: { reservation: Reservation; issue: Issue; overdue: boolean }[] = [];
    for (const r of reservations) {
      for (const issue of r.issues ?? []) {
        if (issue.resolved) continue;
        if (issue.actionableDate < today) {
          items.push({ reservation: r, issue, overdue: true });
        } else if (issue.actionableDate <= in7) {
          items.push({ reservation: r, issue, overdue: false });
        }
      }
    }
    return items.sort((a, b) => a.issue.actionableDate.localeCompare(b.issue.actionableDate));
  }, [reservations]);

  /** "Generic" pending tasks = everything that isn't the dedicated
   *  early-checkin / late-checkout / unsent-invoice request lanes. Keeps the
   *  original red pill focused on operator-actionable items: problems,
   *  invoices still coming up, mid-stay cleanings, special-treatment notes.
   *
   *  An OVERDUE invoice task moves to the "invoices unsent" pill instead of
   *  being counted twice — a past stay whose invoice never went out is a
   *  different job (chase details, send by hand) from a task due next week. */
  const upcomingUnresolved = useMemo(() => {
    const today = pragueToday();
    return allUpcomingUnresolved.filter((x) => {
      const cat = x.issue.category ?? "problem";
      // Stay requests (early check-in, late checkout, mid-stay cleaning) are
      // standard parts of the stay, not to-dos: the cleaner sees them on the
      // day and there is nothing to resolve (utils/stayRequests.ts).
      if (cat === "earlyCheckin" || cat === "lateCheckout" || cat === "cleaning") return false;
      if (cat === "invoice" && x.overdue) return false;
      // An invoice the cron will send by itself is an FYI, not a to-do. Listing
      // it buried the rows that DO need a human — "put wine in the room", an
      // invoice missing details — among entries where nothing is required.
      if (cat === "invoice" && !invoiceNeedsOperator(invoiceBlockerFor(x.reservation, x.issue, today))) {
        return false;
      }
      return true;
    });
  }, [allUpcomingUnresolved]);

  // Early check-in / late checkout requests become moot once their date
  // passes (the arrival/departure already happened), so — unlike the generic
  // pending-tasks pill — these two banners drop overdue rows and show only
  // upcoming (today … +7). Otherwise past requests linger indefinitely.
  const upcomingEarlyCheckins = useMemo(
    () => allUpcomingUnresolved.filter((x) => x.issue.category === "earlyCheckin" && !x.overdue),
    [allUpcomingUnresolved],
  );

  const upcomingLateCheckouts = useMemo(
    () => allUpcomingUnresolved.filter((x) => x.issue.category === "lateCheckout" && !x.overdue),
    [allUpcomingUnresolved],
  );

  /** Errands due tomorrow or today with nobody on site: the operator decides. */
  const errandAlertRows = useMemo(
    () => errandAlerts(reservations, errandsSnapshot?.onSite ?? null, pragueToday()),
    [reservations, errandsSnapshot],
  );

  /** Past stays the guest asked to be invoiced for, where nothing went out. */
  const unsentInvoiceRows = useMemo(
    () => unsentInvoices(reservations, pragueToday()),
    [reservations],
  );

  /** General tasks on the same window as reservation tasks: overdue, or due
   *  within the next 7 days. Already filtered server-side to mine / everyone's
   *  / ones I created. */
  const upcomingGeneralTasks = useMemo(() => {
    const today = pragueToday();
    const d7 = new Date(today + "T00:00:00"); d7.setDate(d7.getDate() + 7);
    const in7 = d7.toLocaleDateString("sv-SE");
    return (team?.tasks ?? [])
      .filter((t) => t.dueDate <= in7)
      .map((task) => ({ task, overdue: task.dueDate < today }));
  }, [team]);

  const pendingTaskCount = upcomingUnresolved.length + upcomingGeneralTasks.length;

  /** Reservation and general tasks in one list, by date (stable, so each
   *  kind keeps its own order within a day). */
  const pendingTaskRows = useMemo(
    () =>
      [
        ...upcomingUnresolved.map((x) => ({ kind: "reservation" as const, date: x.issue.actionableDate, ...x })),
        ...upcomingGeneralTasks.map((x) => ({ kind: "general" as const, date: x.task.dueDate, ...x })),
      ].sort((a, b) => a.date.localeCompare(b.date)),
    [upcomingUnresolved, upcomingGeneralTasks],
  );

  /** A general task's row in the Pending tasks table. Click expands the full
   *  text and who created it; "Done" resolves it for everyone. */
  const renderGeneralTaskRow = (task: GeneralTask, overdue: boolean) => {
    const expanded = expandedGeneralTask === task.id;
    const late = daysOverdue(task.dueDate, pragueToday());
    const textName = overdue ? "text-red-900" : "text-amber-900";
    const textMuted = overdue ? "text-red-600" : "text-amber-700";
    const textBody = overdue ? "text-red-700" : "text-amber-800";
    return (
      <tr
        key={task.id}
        className={`cursor-pointer ${overdue ? "bg-red-100/70 hover:bg-red-200/60" : "hover:bg-amber-100"}`}
        onClick={() => setExpandedGeneralTask(expanded ? null : task.id)}
      >
        <td className={`px-4 py-2 font-medium whitespace-nowrap align-top ${textName}`}>
          <span className="inline-flex items-center gap-1">
            <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
            </svg>
            General
          </span>
        </td>
        <td className={`px-4 py-2 text-xs whitespace-nowrap align-top ${textMuted}`}>
          General task · {addresseeLabel(task.assignee, team?.users ?? [], team?.me)}
        </td>
        <td className={`px-4 py-2 align-top ${textBody}`}>
          <div className={`whitespace-pre-wrap break-words ${expanded ? "" : "line-clamp-2"}`}>{task.text}</div>
          {expanded && (
            <div className={`mt-1 text-xs ${textMuted}`}>
              Created by {authorLabel(task, team?.users ?? [], team?.me)} ·{" "}
              {new Date(task.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
            </div>
          )}
        </td>
        <td className={`px-4 py-2 text-xs whitespace-nowrap align-top ${textMuted}`}>
          <div className="flex items-center gap-1.5">
            <span>{task.dueDate}</span>
            {overdue && (
              <span
                className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[9px] font-bold uppercase tracking-wide"
                title={`Was due ${late} day${late === 1 ? "" : "s"} ago`}
              >
                {late === 0 ? "Overdue" : `${late}d overdue`}
              </span>
            )}
            <button
              onClick={(e) => { e.stopPropagation(); resolveGeneralTask(task.id); }}
              disabled={resolvingGeneralTask === task.id}
              className="ml-1 px-2 py-0.5 rounded border border-emerald-300 bg-white text-emerald-700 text-[11px] font-medium hover:bg-emerald-50 disabled:opacity-50"
            >
              {resolvingGeneralTask === task.id ? "Saving…" : "Done"}
            </button>
          </div>
        </td>
      </tr>
    );
  };

  const overdueCount = useMemo(
    () =>
      upcomingUnresolved.filter((x) => x.overdue).length +
      upcomingGeneralTasks.filter((x) => x.overdue).length,
    [upcomingUnresolved, upcomingGeneralTasks],
  );

  // Late-checkout ↔ early-check-in turnover clashes (same room, same day) —
  // rate-perk-derived, so two back-to-back Flexi stays surface here for the
  // operator to manage with cleaners. Carries a move suggestion when possible.
  // A linked prolongation is one guest staying on, not a turnover.
  const turnoverClashes = useMemo(() => {
    const prevOf = confirmedLinks(reservations);
    return computeTurnoverClashes(reservations).filter(
      (c) => prevOf.get(c.incoming.reservationNumber) !== c.outgoing.reservationNumber,
    );
  }, [reservations]);

  /**
   * Back-to-back bookings that look like one guest's stay (same name, real
   * email or phone) but aren't linked yet — typically a prolongation sold as
   * a separate direct booking. Upcoming handovers only; linking hides the
   * turnover cleaning in the cleaning app, so the operator confirms each one.
   * See utils/stayChains.ts.
   */
  const pendingStaySuggestions = useMemo(
    () => staySuggestions(reservations, pragueToday()),
    [reservations],
  );

  /**
   * Reservations sitting on a virtual room with no physical allocation —
   * Beds24 couldn't auto-allocate (e.g. no single room is free for the
   * whole stay). Surfaced as a dedicated amber pill in the task bar so
   * the operator can jump into Beds24 and manually assign. This is
   * computed from `Reservation.isUnallocatedVR` (set in /api/bookings)
   * and clears itself the moment the operator transfers the booking.
   */
  const unallocatedReservations = useMemo(
    () => reservations.filter((r) => r.isUnallocatedVR && !r.isCancelled),
    [reservations],
  );

  /**
   * Per-unallocated-booking resolution plan: the fewest within-type moves to
   * give it a physical unit, computed from the live reservations in memory.
   * Recomputed whenever bookings change so a just-executed move clears it.
   */
  const unallocatedPlans = useMemo(() => {
    const today = pragueToday();
    const map: Record<string, ReturnType<typeof planForUnallocated>> = {};
    for (const r of unallocatedReservations) {
      map[r.reservationNumber] = planForUnallocated(reservations, r.reservationNumber, today);
    }
    return map;
  }, [unallocatedReservations, reservations]);

  /**
   * Double-bookings the resolver can fix: two live bookings in one Urban/Deluxe
   * unit on the same nights. Typically a guest changed dates on the OTA — the
   * channel only checks the ROOM TYPE has space, and Beds24 keeps them in their
   * old unit, which is taken on the new nights (BH-95599985). It's a room
   * assignment problem, so it joins the "Room assignment needed" panel with a
   * suggested fix. One row per clash, titled by the booking changed most
   * recently (usually the one whose dates moved). Clashes nobody can fix by a
   * reshuffle (both guests staying, same guest booked twice) stay on the red
   * banner only.
   */
  const clashRows = useMemo(() => {
    const today = pragueToday();
    const candidates = reservations
      .filter((r) => !r.isCancelled && !r.isBlackout && (r.overlapWith?.length ?? 0) > 0)
      .sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
    const seen = new Set<string>();
    const rows: { r: Reservation; result: Extract<ReturnType<typeof planForClash>, { plan: unknown }> }[] = [];
    for (const r of candidates) {
      if (seen.has(r.reservationNumber)) continue;
      const result = planForClash(reservations, r.reservationNumber, today);
      if ("error" in result) continue;
      seen.add(r.reservationNumber);
      for (const id of result.clashWith) seen.add(id.split("#")[0]);
      rows.push({ r, result });
    }
    return rows;
  }, [reservations]);

  /** Every row of the "Room assignment needed" panel, with its plan. */
  const assignmentRows = useMemo(
    () => [
      ...unallocatedReservations.map((r) => ({ r, kind: "unallocated" as const, clashWith: [] as string[] })),
      ...clashRows.map(({ r, result }) => ({ r, kind: "clash" as const, clashWith: result.clashWith })),
    ],
    [unallocatedReservations, clashRows],
  );
  const assignmentPlans = useMemo(() => {
    const map: Record<string, ReturnType<typeof planForUnallocated>> = { ...unallocatedPlans };
    for (const { r, result } of clashRows) map[r.reservationNumber] = result;
    return map;
  }, [unallocatedPlans, clashRows]);

  /** Booking# currently being applied to Beds24, + per-booking error text. */
  const [resolveBusy, setResolveBusy] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<Record<string, string>>({});

  const executeReallocation = useCallback(
    async (targetResNum: string) => {
      const result = assignmentPlans[targetResNum];
      const why = clashRows.some((c) => c.r.reservationNumber === targetResNum)
        ? "to fix a double-booking"
        : "to fit an arriving guest";
      if (!result || "error" in result || !result.plan.feasible) return;
      const { plan } = result;
      const moves = [
        ...plan.moves.map((m) => ({ reservationNumber: m.reservationNumber, toRoom: m.to })),
        ...plan.placements.map((p) => ({ reservationNumber: p.reservationNumber, toRoom: p.room })),
      ];
      setResolveBusy(targetResNum);
      setResolveError((prev) => {
        const next = { ...prev };
        delete next[targetResNum];
        return next;
      });
      try {
        const res = await fetch("/api/bookings/move", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ moves, reason: "Resolve unallocated reservation" }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);

        // Leave a task on every reservation that changed room, so the operator
        // can cleanly follow up — verify in Beds24, and (for a guest who was
        // already sent check-in info) send the room-change notice. Best-effort:
        // the move already succeeded, so a task-write hiccup mustn't surface as
        // a move failure (Beds24 + the Telegram alert are the source of truth).
        try {
          const todayIso = pragueToday();
          const stamp = Date.now();
          // Group by reservation before writing. A guest who booked several
          // apartments is ONE visible reservation holding several units, so the
          // solver addresses each unit as "BH-123#K.106" — and if two of their
          // apartments move, two writes would each start from the same stale
          // issues array and the second would drop the first one's task.
          const issuesByRes = new Map<string, Issue[]>();
          for (const m of plan.moves) {
            const [resNum, legUnit] = m.reservationNumber.split("#");
            const notice = m.needsGuestNotice
              ? " — ⚠ guest already sent check-in info: inform them of the new room / door code"
              : "";
            const whichApartment = legUnit ? ` (their ${legUnit} apartment)` : "";
            const nights = m.checkIn && m.checkOut ? ` for ${m.checkIn} → ${m.checkOut}` : "";
            const issue: Issue = {
              id: `${stamp}-${m.reservationNumber}`,
              category: "problem",
              text: `🔀 Room reassigned${whichApartment} ${m.from} → ${m.to}${nights} ${why}${notice}`,
              actionableDate: todayIso,
              resolved: false,
              createdAt: new Date().toISOString(),
            };
            issuesByRes.set(resNum, [...(issuesByRes.get(resNum) ?? []), issue]);
          }

          await Promise.all(
            [...issuesByRes.entries()].map(([resNum, newIssues]) => {
              const r = reservations.find((x) => x.reservationNumber === resNum);
              if (!r) return Promise.resolve();
              const fields = extractLocalFields(r);
              return persistOverride(r.reservationNumber, {
                ...fields,
                issues: [...(fields.issues ?? []), ...newIssues],
              });
            }),
          );
        } catch (taskErr) {
          console.error("[reallocation] move applied but follow-up task creation failed", taskErr);
        }

        await Promise.all([fetchReservations(), fetchRoomMoves()]);
      } catch (e) {
        setResolveError((prev) => ({
          ...prev,
          [targetResNum]: e instanceof Error ? e.message : "Move failed",
        }));
      } finally {
        setResolveBusy(null);
      }
    },
    [assignmentPlans, clashRows, fetchReservations, fetchRoomMoves, reservations],
  );

  /**
   * Active blackouts = blackouts that are still blocking future dates
   * (checkOutDate > today). Past blackouts stay in the data — they're
   * useful for occupancy/historical metrics — but they're not
   * actionable, so we hide them from the "remove blackout" panel.
   *
   * Sorted by start date so the soonest-active is at the top.
   */
  const activeBlackouts = useMemo(() => {
    const today = new Date().toLocaleDateString("sv-SE");
    return reservations
      .filter((r) => r.isBlackout && r.checkOutDate > today)
      .sort((a, b) => a.checkInDate.localeCompare(b.checkInDate));
  }, [reservations]);

  /**
   * Post-stay modifications: reservations whose `modifiedAt` is after
   * the checkout date. Catches the failure mode the operator described:
   * they extend a guest's stay in Beds24, then later a channel
   * (Booking.com / Airbnb) re-syncs and reverts the change to the
   * original dates. Either side of that flip-flop bumps `modifiedAt`,
   * so we surface it as a heads-up rather than silently letting the
   * data revert without the operator noticing.
   *
   * Already-acknowledged modifications drop out (the ack timestamp
   * stored on the reservation must be ≥ `modifiedAt` for the flag to
   * clear). Blackouts excluded — their data changes are operator-driven
   * by design.
   */
  const postStayChanges = useMemo(() => {
    const today = new Date().toLocaleDateString("sv-SE");
    return reservations
      .filter((r) => {
        if (r.isBlackout) return false;
        if (!r.checkOutDate || !r.modifiedAt) return false;
        if (r.checkOutDate >= today) return false;
        const modifiedDate = r.modifiedAt.slice(0, 10);
        if (modifiedDate <= r.checkOutDate) return false;
        if (r.postStayAcknowledgedAt && r.postStayAcknowledgedAt >= r.modifiedAt) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? ''));
  }, [reservations]);

  async function acknowledgePostStayChange(reservation: Reservation) {
    if (ackingPostStayId) return;
    if (!reservation.modifiedAt) return;
    setAckingPostStayId(reservation.reservationNumber);
    try {
      // Merge: keep all existing local overrides, just stamp the ack
      // AND snapshot the current state. The snapshot becomes the
      // baseline for future diff display — if Beds24 modifies the
      // booking again, the next alert will show exactly which fields
      // drifted from this state.
      //
      // We persist EVERY local field because /api/local-state POST
      // replaces (not merges) the per-reservation entry server-side.
      const fields = extractLocalFields(reservation);
      fields.postStayAcknowledgedAt = reservation.modifiedAt;
      fields.postStaySnapshot = {
        capturedAt: new Date().toISOString(),
        checkInDate:    reservation.checkInDate,
        checkOutDate:   reservation.checkOutDate,
        numberOfNights: reservation.numberOfNights,
        numberOfGuests: reservation.numberOfGuests,
        price:          reservation.price,
        room:           reservation.room,
        channel:        reservation.channel,
      };
      await persistOverride(reservation.reservationNumber, fields);
      await fetchReservations();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to acknowledge change');
    } finally {
      setAckingPostStayId(null);
    }
  }

  async function removeBlackout(reservationNumber: string) {
    if (removingBlackoutId) return; // one at a time
    if (!confirm('Remove this blackout? The room will be re-opened for sale on those dates.')) {
      return;
    }
    setRemovingBlackoutId(reservationNumber);
    try {
      const res = await fetch(
        `/api/bookings/blackout?id=${encodeURIComponent(reservationNumber)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error ?? `HTTP ${res.status}`);
      }
      // Force a fresh fetch so the calendar + reservation list update
      // immediately. The override-blackout fetch path also re-runs on
      // every /api/bookings GET, so the removed override drops out of
      // the synthetic-reservation list naturally.
      await fetchReservations();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to remove blackout');
    } finally {
      setRemovingBlackoutId(null);
    }
  }

  /** Restrictions still ahead (last day today or later), soonest first. */
  const activeRestrictions = useMemo(() => {
    const today = pragueToday();
    return restrictions
      .filter((r) => r.to >= today)
      .sort((a, b) => a.from.localeCompare(b.from) || a.unitLabel.localeCompare(b.unitLabel));
  }, [restrictions]);

  const stayRestrictionCount = activeRestrictions.length + activeBlackouts.length + turnoverClashes.length;

  async function removeRestriction(r: StayRestriction) {
    if (removingRestrictionId) return; // one at a time
    const days = r.from === r.to ? r.from : `${r.from} – ${r.to}`;
    const scope = r.rooms.length > 1 ? `all ${r.unitLabel} (${r.rooms.join(', ')})` : r.rooms[0];
    if (!confirm(`Remove "${RESTRICTION_LABEL[r.kind]}" on ${days} for ${scope}?`)) return;
    setRemovingRestrictionId(r.id);
    try {
      const res = await fetch(`/api/bookings/restrictions?id=${encodeURIComponent(r.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error ?? `HTTP ${res.status}`);
      }
      await fetchRestrictions();
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to remove restriction');
    } finally {
      setRemovingRestrictionId(null);
    }
  }

  // ── Unpaid additional payments (Stripe payment links not yet paid) ───────────
  const unpaidAdditionalPayments = useMemo(() => {
    const items: { reservation: Reservation; payment: AdditionalPayment }[] = [];
    const seen = new Set<string>(); // a combined payment sits on each booking it covers — list it once
    for (const r of reservations) {
      for (const ap of r.additionalPayments ?? []) {
        if (ap.status === "unpaid" && !seen.has(ap.id)) {
          seen.add(ap.id);
          items.push({ reservation: r, payment: ap });
        }
      }
    }
    return items.sort((a, b) => a.payment.createdAt.localeCompare(b.payment.createdAt));
  }, [reservations]);

  const dataIssues = useMemo<DataIssue[]>(() => {
    const today = new Date().toLocaleDateString("sv-SE"); // local YYYY-MM-DD
    return reservations
      .filter((r) => r.paymentStatus !== "Refunded" && !r.isCancelled)
      .flatMap((r) => {
        const problems: string[] = [];
        if (r.channel === "Booking.com") {
          if (r.commissionAmount === 0) problems.push("Commission missing");
        }
        if (r.channel === "Airbnb") {
          if (r.commissionAmount === 0) problems.push("Host fee missing");
        }
        // Rate type — current/future OTA stays or any booked since launch.
        // Missing when neither detected nor set manually.
        if (isRateTypeInScope(r, today) && !effectiveRateType(r)) {
          problems.push("Rate type missing");
        }
        return problems.length > 0 ? [{ reservation: r, problems }] : [];
      });
  }, [reservations]);

  // "Active" cutoff: checked out within the last 7 days, in-house, or upcoming.
  const activeCutoff = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toLocaleDateString("sv-SE"); // local YYYY-MM-DD
  }, []);

  const filtered = useMemo(() => {
    return reservations.filter((res) => {
      // Search (diacritic-insensitive; also matches phone by digits so a number
      // without its country code — e.g. "1577…" for "+49 1577 …" — still hits)
      if (search.trim()) {
        const q = normalizeForSearch(search);
        // Everyone on the booking — a guest added as an additional name is
        // findable too, not only the lead guest Beds24 files it under.
        const fullName = normalizeForSearch(
          [`${res.firstName} ${res.lastName}`, ...(res.additionalGuests ?? [])].join(' '),
        );
        const qDigits = phoneDigits(search);
        const resPhoneDigits = phoneDigits(res.phone);
        if (
          !res.reservationNumber.toLowerCase().includes(q) &&
          !fullName.includes(q) &&
          !normalizeForSearch(res.email).includes(q) &&
          !(qDigits.length >= 3 && resPhoneDigits.includes(qDigits))
        ) {
          return false;
        }
      }

      // Channel filter
      if (filters.channels.length > 0 && !filters.channels.includes(res.channel)) return false;

      // Room filter — also match if any linked room (package booking) matches
      if (
        filters.rooms.length > 0 &&
        !filters.rooms.includes(res.room) &&
        !res.linkedRooms?.some((r) => filters.rooms.includes(r))
      ) return false;

      // Payment status
      if (
        filters.paymentStatuses.length > 0 &&
        !filters.paymentStatuses.includes(res.paymentStatus)
      )
        return false;

      // Customer flags — uses effective flags (auto + overrides)
      if (filters.customerFlags.length > 0) {
        const effective = getEffectiveFlags(res, reservations);
        const hasAll = filters.customerFlags.every((f) => effective.includes(f));
        if (!hasAll) return false;
      }

      // Rate plan — matches the effective rate (manual override wins)
      if (filters.rateTypes.length > 0) {
        const rt = effectiveRateType(res);
        if (!rt || !filters.rateTypes.includes(rt)) return false;
      }

      // Guest rating — good / bad / unrated (matches the smiley in the table)
      if (filters.ratings.length > 0 && !filters.ratings.includes(ratingClass(res))) return false;

      // Booking status — confirmed / cancelled / non-arrival
      if (
        filters.bookingStatuses.length > 0 &&
        (res.isBlackout || !filters.bookingStatuses.includes(bookingStatusOf(res)))
      ) return false;

      // Cancelled bookings are hidden from the Active view (they would flood it
      // with a year of guest cancellations) — unless the operator asked for
      // them with the Booking Status filter. Non-arrivals stay — we're still
      // owed on them and they behave like a live reservation.
      if (
        filters.activeOnly &&
        res.isCancelled &&
        !res.nonArrival &&
        !filters.bookingStatuses.includes("cancelled")
      ) return false;

      // Active only — check-out within the last 7 days, in-house, or upcoming
      if (filters.activeOnly && res.checkOutDate < activeCutoff) return false;

      // Check-in range
      if (filters.checkInFrom && res.checkInDate < filters.checkInFrom) return false;
      if (filters.checkInTo && res.checkInDate > filters.checkInTo) return false;

      // Check-out range
      if (filters.checkOutFrom && res.checkOutDate < filters.checkOutFrom) return false;
      if (filters.checkOutTo && res.checkOutDate > filters.checkOutTo) return false;

      return true;
    });
  }, [reservations, search, filters, activeCutoff]);

  /**
   * Link two back-to-back bookings as one stay, unlink them, or mark them
   * "not the same guest". Always written on the LATER booking's overrides
   * (StayLink lives there), whichever booking the operator is looking at.
   */
  async function handleStayLink(earlier: Reservation, later: Reservation, action: StayLinkAction, source: StayLink["source"] = "manual") {
    const current = reservations.find((r) => r.reservationNumber === later.reservationNumber) ?? later;
    const rejected = new Set(current.stayLinkRejected ?? []);
    let updated: Reservation;
    if (action === "link") {
      rejected.delete(earlier.reservationNumber);
      updated = {
        ...current,
        stayLink: {
          prev: earlier.reservationNumber,
          source,
          linkedAt: new Date().toISOString(),
          linkedBy: (session?.user as { email?: string } | undefined)?.email ?? "",
        },
        stayLinkRejected: [...rejected],
      };
    } else if (action === "unlink") {
      updated = { ...current, stayLink: null };
    } else if (action === "reject") {
      rejected.add(earlier.reservationNumber);
      updated = {
        ...current,
        stayLink: current.stayLink?.prev === earlier.reservationNumber ? null : current.stayLink,
        stayLinkRejected: [...rejected],
      };
    } else {
      rejected.delete(earlier.reservationNumber);
      updated = { ...current, stayLinkRejected: [...rejected] };
    }
    setReservations((prev) => prev.map((r) => (r.reservationNumber === updated.reservationNumber ? updated : r)));
    setSelectedReservation((prev) => (prev && prev.reservationNumber === updated.reservationNumber ? updated : prev));
    try {
      await persistOverride(updated.reservationNumber, extractLocalFields(updated));
    } catch (err) {
      setReservations((prev) => prev.map((r) => (r.reservationNumber === current.reservationNumber ? current : r)));
      setSelectedReservation((prev) => (prev && prev.reservationNumber === current.reservationNumber ? current : prev));
      throw err;
    }
  }

  async function handleStaySuggestion(earlier: Reservation, later: Reservation, action: "link" | "reject") {
    const key = `${earlier.reservationNumber}>${later.reservationNumber}`;
    setStaySuggestionBusy(key);
    try {
      await handleStayLink(earlier, later, action, "suggestion");
    } catch (err) {
      alert(`Couldn't save: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStaySuggestionBusy(null);
    }
  }

  async function handleUpdate(updated: Reservation) {
    // Did anything the CLEANING app reads move? Its maps are otherwise only
    // rewritten by GET /api/bookings, so without this an operational task or an
    // ad-hoc perk would stay invisible to the cleaner until someone next loads
    // Transactions. `issues` covers add / resolve / delete of a room task.
    const before = reservations.find((r) => r.reservationNumber === updated.reservationNumber);
    const cleaningFeedChanged =
      JSON.stringify(before?.perkOverrides ?? {}) !== JSON.stringify(updated.perkOverrides ?? {}) ||
      (before?.rateTypeOverride ?? null) !== (updated.rateTypeOverride ?? null) ||
      JSON.stringify(before?.issues ?? []) !== JSON.stringify(updated.issues ?? []);

    // Optimistic UI: reflect the change locally before the server confirms.
    setReservations((prev) =>
      prev.map((r) => r.reservationNumber === updated.reservationNumber ? updated : r)
    );
    setSelectedReservation(updated);

    // Track save lifecycle so the drawer can surface "Saving… / Saved / Failed".
    if (saveStatusTimer.current) clearTimeout(saveStatusTimer.current);
    setSaveStatus('saving');
    try {
      await persistOverride(updated.reservationNumber, extractLocalFields(updated));
      // Override is stored — now push this reservation's perks and room tasks to
      // the shared maps so the cleaner sees them on their next page load.
      // Best-effort: the next bookings sync republishes authoritatively anyway.
      if (cleaningFeedChanged) {
        publishRatePerks(updated).catch((err) =>
          console.warn('[rate-perks] publish failed for', updated.reservationNumber, err)
        );
      }
      setSaveStatus('saved');
      saveStatusTimer.current = setTimeout(() => setSaveStatus('idle'), 2200);
    } catch (err) {
      console.error('[persistOverride] Failed to save changes for', updated.reservationNumber, err);
      setSaveStatus('error');
      saveStatusTimer.current = setTimeout(() => setSaveStatus('idle'), 5000);
    }
  }

  return (
    <div className="max-w-screen-2xl mx-auto px-6 py-6">
      {/* Availability calendar */}
      {!isLoading && (
        <OccupancyCalendar
          reservations={reservations}
          onReservationClick={setSelectedReservation}
          restrictions={restrictions}
          onRestrictionClick={role && canMutate(role, "transactions") ? removeRestriction : undefined}
        />
      )}

{/* large banner removed — compact pill lives above the filter instead */}

      {/* Page header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-5">
        <div>
          <h1 className="text-xl font-semibold text-gray-900">Reservations</h1>
          {(() => {
            // "Real" reservations = active guest stays: not blackouts, not
            // cancelled. Cancelled bookings are now ADMITTED into the list
            // (shown with a Cancelled flag, hidden from the Active view), so they
            // must be excluded from these headline counts. Non-arrivals are
            // cancelled-in-Beds24 too, so they get their own line.
            const realCount = reservations.filter((r) => !r.isBlackout && !r.isCancelled).length;
            const blackoutCount = reservations.filter((r) => r.isBlackout).length;
            const nonArrivalCount = reservations.filter((r) => r.nonArrival).length;
            const cancelledCount = reservations.filter((r) => r.isCancelled && !r.nonArrival).length;
            // "Served" = stays we've actually delivered: checked out (departure
            // in the past) OR currently in-house — i.e. the stay has started
            // (check-in today or earlier). Excludes future, blackouts, cancelled.
            const today = new Date().toLocaleDateString("sv-SE");
            const servedCount = reservations.filter(
              (r) => !r.isBlackout && !r.isCancelled && r.checkInDate <= today,
            ).length;
            return (
              <p
                className="text-sm text-gray-400 mt-0.5"
                title="“Real” = active guest stays (excludes blackouts and cancellations). Non-arrivals and cancellations are counted separately. “Served” = stays already checked out or currently in-house."
              >
                {realCount} reservation{realCount === 1 ? '' : 's'}
                {' '}
                <span className="text-gray-500">({servedCount} served)</span>
                {nonArrivalCount > 0 && <> · {nonArrivalCount} non-arrival{nonArrivalCount === 1 ? '' : 's'}</>}
                {blackoutCount > 0 && <> · {blackoutCount} blackout{blackoutCount === 1 ? '' : 's'}</>}
                {cancelledCount > 0 && <> · {cancelledCount} cancelled</>}
                {' · '}{filtered.length} shown
              </p>
            );
          })()}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="hidden sm:inline text-xs text-gray-400">
            Last synced:{" "}
            <span className="text-gray-600">
              {lastSynced ? lastSynced.toLocaleTimeString() : "—"}
            </span>
          </span>
          {role && canMutate(role, "transactions") && (
            <>
            <button
              onClick={() => { setShowPriceCheck(true); focusFloatingPanel("price-check"); }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-emerald-200 text-emerald-700 text-sm font-medium transition-colors hover:bg-emerald-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              Price Check
            </button>
            <button
              onClick={() => { setShowStayRequest(true); focusFloatingPanel("stay-request"); }}
              title="Check whether a stay request we have no reservation for can be accommodated — including a split itinerary and a shuffle of other guests — and what it would cost"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-cyan-200 text-cyan-700 text-sm font-medium transition-colors hover:bg-cyan-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
              Stay Request
            </button>
            <button
              onClick={() => { setShowVoucherModal(true); focusFloatingPanel("voucher"); }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-purple-200 text-purple-700 text-sm font-medium transition-colors hover:bg-purple-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 7h.01M7 3h5c.512 0 1.024.195 1.414.586l7 7a2 2 0 010 2.828l-7 7a2 2 0 01-2.828 0l-7-7A2 2 0 013 12V7a4 4 0 014-4z" />
              </svg>
              Create Voucher
            </button>
            <button
              onClick={() => { setShowPaymentModal(true); focusFloatingPanel("payment-link"); }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-indigo-200 text-indigo-700 text-sm font-medium transition-colors hover:bg-indigo-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
              </svg>
              Manual Payment
            </button>
            <button
              onClick={() => { setShowCreateModal(true); focusFloatingPanel("new-booking"); }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium transition-colors shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              New Booking
            </button>
            <button
              onClick={() => { setShowBlackoutModal(true); focusFloatingPanel("blackout"); }}
              title="Close a room for a date range without creating a reservation"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-sm font-medium transition-colors shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
              </svg>
              Black Out
            </button>
            <button
              onClick={() => { setEditingRestriction(null); setShowRestrictionModal(true); focusFloatingPanel("no-checkin-out"); }}
              title="Stop check-ins and/or check-outs on chosen days (e.g. cleaners off) without closing the nights"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium transition-colors shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2zM10 14l4 4m0-4l-4 4" />
              </svg>
              No Check-in/out
            </button>
            <button
              onClick={() => { setShowMassMessageModal(true); focusFloatingPanel("mass-message"); }}
              title="Broadcast a one-way message to a segment of current or upcoming guests"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-sky-500 hover:bg-sky-600 text-white text-sm font-medium transition-colors shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5.882V19.24a1.76 1.76 0 01-3.417.592l-2.147-6.15M18 13a3 3 0 100-6M5.436 13.683A4.001 4.001 0 017 6h1.832c4.1 0 7.625-1.234 9.168-3v14c-1.543-1.766-5.067-3-9.168-3H7a3.988 3.988 0 01-1.564-.317z" />
              </svg>
              Message Guests
            </button>
            <button
              onClick={() => { setShowTranslate(true); focusFloatingPanel("translate"); }}
              title="Translate a message from Czech or English into any language, then copy it into WhatsApp or an email"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-sky-200 text-sky-700 text-sm font-medium transition-colors hover:bg-sky-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 5h12M9 3v2m1.048 9.5A18.022 18.022 0 016.412 9m6.088 9h7M11 21l5-10 5 10M12.751 5C11.783 10.77 8.07 15.61 3 18.129" />
              </svg>
              Translate
            </button>
            {can(role, "payLater", "change") && (
              <button
                onClick={() => { setShowPayLater(true); focusFloatingPanel("pay-later"); }}
                title="Website bookings paid later: the mode switch and every scheduled card charge"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-sky-200 text-sky-700 text-sm font-medium transition-colors hover:bg-sky-50 shadow-sm"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" />
                </svg>
                Pay later
              </button>
            )}
            <button
              onClick={() => { setShowNotificationForm(true); focusFloatingPanel("team-notification"); }}
              title="Send a note to a colleague, to everyone, or to yourself — it shows in their Notifications banner"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-blue-200 text-blue-700 text-sm font-medium transition-colors hover:bg-blue-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
              </svg>
              Create Notification
            </button>
            <button
              onClick={() => { setShowGeneralTaskForm(true); focusFloatingPanel("general-task"); }}
              title="A to-do that isn't tied to a reservation — shows in Pending tasks"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-white border border-orange-200 text-orange-700 text-sm font-medium transition-colors hover:bg-orange-50 shadow-sm"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
              </svg>
              General Task
            </button>
            </>
          )}
          <button
            onClick={() => fetchReservations({ fullSync: true })}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-gray-200 bg-white text-sm font-medium text-gray-600 hover:bg-gray-50 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <svg
              className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
              />
            </svg>
            {isLoading ? "Syncing…" : "Sync"}
          </button>
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div className="mb-5 flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span>Failed to load reservations: {error}</span>
          <button onClick={() => fetchReservations({ fullSync: true })} className="ml-auto font-medium underline underline-offset-2 hover:text-red-900">
            Retry
          </button>
        </div>
      )}

      {/* Overlap alert — surfaces same-room double-bookings. Driven by the
          server-tagged `overlapWith` field. Each conflict appears once
          (pairs are de-duplicated by sorting endpoints). One room can only
          host one booking at a time, so any hit here means either a cache
          staleness bug or a real Beds24 double-book the operator needs to
          resolve. */}
      {(() => {
        const conflictPairs = new Set<string>();
        const pairList: Array<{ a: string; b: string; room: string }> = [];
        for (const r of reservations) {
          for (const other of r.overlapWith ?? []) {
            const key = [r.reservationNumber, other].sort().join('|');
            if (conflictPairs.has(key)) continue;
            conflictPairs.add(key);
            pairList.push({ a: r.reservationNumber, b: other, room: r.room });
          }
        }
        if (pairList.length === 0) return null;
        return (
          <div className="mb-5 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">
            <div className="flex items-start gap-3">
              <svg className="w-5 h-5 shrink-0 text-red-500 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
              </svg>
              <div className="flex-1 min-w-0">
                <p className="font-semibold text-red-900">
                  Same-room conflict detected ({pairList.length} {pairList.length === 1 ? 'pair' : 'pairs'})
                </p>
                <p className="text-[12px] text-red-700 mt-0.5">
                  Two or more reservations occupy the same room on overlapping dates — either a guest changed
                  dates on the OTA and Beds24 kept them in a unit that&apos;s now taken, or a cancellation
                  didn&apos;t reach the cache (verify on Beds24 and click Refresh). Within 1KK Urban / 1KK Deluxe
                  the <span className="font-semibold">Room assignment needed</span> panel suggests the fix.
                </p>
                <ul className="mt-2 space-y-0.5 text-[12px] font-mono">
                  {pairList.map((p) => (
                    <li key={`${p.a}|${p.b}`}>
                      {p.room}: <span className="font-semibold">{p.a}</span> ↔ <span className="font-semibold">{p.b}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <button
                onClick={() => fetchReservations({ fullSync: true })}
                className="font-medium underline underline-offset-2 hover:text-red-900"
              >
                Refresh
              </button>
            </div>
          </div>
        );
      })()}

      {/* Data issues panel */}
      {dataIssues.length > 0 && (
        <div className="mb-5 rounded-lg border border-amber-200 bg-amber-50 overflow-hidden">
          <button
            onClick={() => setIssuesOpen((o) => !o)}
            className="w-full flex items-center gap-3 px-4 py-3 text-sm text-amber-800 hover:bg-amber-100 transition-colors"
          >
            <svg className="w-4 h-4 shrink-0 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
            </svg>
            <span className="font-medium">
              {dataIssues.length} data {dataIssues.length === 1 ? "issue" : "issues"} detected
            </span>
            <span className="text-amber-500 text-xs ml-1">
              {(() => {
                const kinds = new Set(dataIssues.flatMap((d) => d.problems));
                const bits: string[] = [];
                if (kinds.has("Commission missing") || kinds.has("Host fee missing")) bits.push("commission");
                if (kinds.has("Rate type missing")) bits.push("rate plan");
                return bits.length > 0 ? `Missing ${bits.join(" + ")} data from Beds24` : "Needs attention";
              })()}
            </span>
            <svg
              className={`w-4 h-4 ml-auto text-amber-400 transition-transform ${issuesOpen ? "rotate-180" : ""}`}
              fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {issuesOpen && (
            <div className="border-t border-amber-200 px-4 pb-3">
              <table className="w-full text-sm mt-3">
                <thead>
                  <tr className="border-b border-amber-200">
                    {["Reservation", "Channel", "Check-in", "Issue"].map((h) => (
                      <th key={h} className={`pb-2 text-xs font-medium text-amber-700 uppercase tracking-wide ${h === "Issue" ? "text-right" : "text-left"}`}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-100">
                  {dataIssues.map(({ reservation: r, problems }) => (
                    <tr
                      key={r.reservationNumber}
                      className="hover:bg-amber-100 cursor-pointer"
                      onClick={() => { setSelectedReservation(r); setIssuesOpen(false); }}
                    >
                      <td className="py-2 font-medium text-amber-900">{r.reservationNumber}</td>
                      <td className="py-2 text-amber-700">{r.channel}</td>
                      <td className="py-2 text-amber-700">{r.checkInDate}</td>
                      <td className="py-2 text-right text-amber-600">{problems.join(" · ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Pending tasks + Unread messages pills — same row above the
          search bar so the operator's actionable surface is one glance.
          Panels expand BELOW the pill row (full width), not next to
          their pill, so the wide tables get the space they need. */}
      {(pendingTaskCount > 0
        || (team?.notifications.length ?? 0) > 0
        || unreadBookings.length > 0
        || upcomingEarlyCheckins.length > 0
        || errandAlertRows.length > 0
        || upcomingLateCheckouts.length > 0
        || turnoverClashes.length > 0
        || assignmentRows.length > 0
        || activeBlackouts.length > 0
        || activeRestrictions.length > 0
        || roomMoves.length > 0
        || pendingStaySuggestions.length > 0
        || unsentInvoiceRows.length > 0
        || overdueInvoices.length > 0
        || ledgerChanges.length > 0
        || postStayChanges.length > 0) && (
        <div className="mb-3 space-y-2">
          {/* Pills row. Desktop is three columns so Pending tasks sits in the
              middle of the screen: the small Stay Restrictions pill on the
              left, the other to-dos flowing right. Mobile is one wrapping row. */}
          <div className="flex flex-wrap items-center gap-2 lg:grid lg:grid-cols-[1fr_auto_1fr]">
            {stayRestrictionCount > 0 && (
              <button
                onClick={() => setStayRestrictionsOpen((o) => !o)}
                title={[
                  activeRestrictions.length > 0 &&
                    `${activeRestrictions.length} check-in/out ${activeRestrictions.length === 1 ? "restriction" : "restrictions"}`,
                  activeBlackouts.length > 0 &&
                    `${activeBlackouts.length} active ${activeBlackouts.length === 1 ? "blackout" : "blackouts"}`,
                  turnoverClashes.length > 0 &&
                    `${turnoverClashes.length} turnover ${turnoverClashes.length === 1 ? "clash" : "clashes"}`,
                ].filter(Boolean).join(" · ")}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-50 border border-amber-300 text-amber-800 text-xs font-medium hover:bg-amber-100 transition-colors lg:col-start-1 lg:row-start-1 lg:justify-self-start"
              >
                <svg className="w-3 h-3 shrink-0 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2zM10 14l4 4m0-4l-4 4" />
                </svg>
                Stay Restrictions
                <span className="px-1.5 rounded-full bg-amber-200/70 text-amber-900 text-[10px] font-semibold">
                  {stayRestrictionCount}
                </span>
                <svg
                  className={`w-3 h-3 transition-transform ${stayRestrictionsOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {pendingTaskCount > 0 && (
              <button
                onClick={() => setTaskAlertOpen((o) => !o)}
                // Pill is RED when anything is overdue (real urgency), AMBER
                // when everything's still upcoming (heads-up only). Stops the
                // "everything is red" anxiety when the only pending items
                // are e.g. invoice-send tasks dated for next week's checkout.
                // Larger than its neighbours: this is the row's main to-do.
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-[15px] font-semibold shadow-sm transition-colors lg:col-start-2 lg:row-start-1 ${
                  overdueCount > 0
                    ? 'bg-red-50 border border-red-300 text-red-700 hover:bg-red-100'
                    : 'bg-amber-50 border border-amber-300 text-amber-800 hover:bg-amber-100'
                }`}
              >
                <span
                  className={`flex items-center justify-center w-5 h-5 rounded-full text-white text-[11px] font-bold shrink-0 ${
                    overdueCount > 0 ? 'bg-red-500 animate-pulse' : 'bg-amber-500'
                  }`}
                >!</span>
                {pendingTaskCount} pending {pendingTaskCount === 1 ? "task" : "tasks"}
                {overdueCount > 0 && (
                  <span className="ml-1 px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold uppercase tracking-wide">
                    {overdueCount} overdue
                  </span>
                )}
                <span className={`text-sm font-normal ${overdueCount > 0 ? 'text-red-500' : 'text-amber-600'}`}>· next 7 days</span>
                <svg
                  className={`w-4 h-4 transition-transform ${taskAlertOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {/* Everything else. `contents` on mobile so these pills wrap in the
                same row; on desktop they're the right-hand column. */}
            <div className="contents lg:col-start-3 lg:row-start-1 lg:flex lg:flex-wrap lg:items-center lg:gap-2">
            {team && team.notifications.length > 0 && (
              <button
                onClick={() => setNotificationsPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-blue-50 border border-blue-300 text-blue-800 text-sm font-medium hover:bg-blue-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                </svg>
                {team.notifications.length} {team.notifications.length === 1 ? "notification" : "notifications"}
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-500 opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-600" />
                </span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${notificationsPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {overdueInvoices.length > 0 && (
              <button
                onClick={() => setInvoiceChecksOpen((o) => !o)}
                title={overdueInvoices.map((i) => `${i.invoiceNumber} · ${i.companyName} · ${i.daysPastDue} d overdue`).join("\n")}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-red-50 border border-red-300 text-red-700 text-sm font-medium hover:bg-red-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z" />
                </svg>
                Check invoice payment
                <span className="px-1.5 rounded-full bg-red-600 text-white text-[10px] font-bold">{overdueInvoices.length}</span>
                <span className="text-red-500 font-normal">· past due</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${invoiceChecksOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {ledgerChanges.length > 0 && (
              <button
                onClick={() => setLedgerPanelOpen((o) => !o)}
                title="Beds24, a drawer change or a code fix would change revenue in a month that is already closed. Accept books the difference into this month; Reject keeps the closed figure."
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-300 text-amber-800 text-sm font-medium hover:bg-amber-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                </svg>
                {ledgerChanges.length} closed-month revenue {ledgerChanges.length === 1 ? "change" : "changes"}
                <span className="text-amber-600 font-normal">· review</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${ledgerPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {unsentInvoiceRows.length > 0 && (
              <button
                onClick={() => setUnsentInvoicePanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-red-50 border border-red-200 text-red-700 text-sm font-medium hover:bg-red-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                {unsentInvoiceRows.length} {unsentInvoiceRows.length === 1 ? "invoice" : "invoices"} unsent
                <span className="text-red-500 font-normal">· stay already over</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${unsentInvoicePanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {assignmentRows.length > 0 && (
              <button
                onClick={() => setUnallocatedPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-300 text-amber-800 text-sm font-medium hover:bg-amber-100 transition-colors"
              >
                <span className="flex items-center justify-center w-4 h-4 rounded-full bg-amber-500 text-white text-[10px] font-bold shrink-0">⚠</span>
                {assignmentRows.length} room {assignmentRows.length === 1 ? "assignment" : "assignments"} needed
                <span className="text-amber-600 font-normal">· assign in Beds24</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${unallocatedPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {roomMoves.length > 0 && (() => {
              const forcedCount = roomMoves.filter((m) => m.forced).length;
              return (
                <button
                  onClick={() => setRoomMovesPanelOpen((o) => !o)}
                  // Red when any notice is a forced move: that means a real
                  // double-booking is still standing in Beds24, which is not a
                  // heads-up, it's an unfinished job.
                  className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                    forcedCount > 0
                      ? 'bg-red-50 border border-red-300 text-red-700 hover:bg-red-100'
                      : 'bg-sky-50 border border-sky-200 text-sky-800 hover:bg-sky-100'
                  }`}
                >
                  <svg
                    className={`w-3.5 h-3.5 shrink-0 ${forcedCount > 0 ? 'text-red-500' : 'text-sky-600'}`}
                    fill="none" stroke="currentColor" viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      d="M8 7h12m0 0l-4-4m4 4l-4 4m4 6H4m0 0l4 4m-4-4l4-4" />
                  </svg>
                  {roomMoves.length} room {roomMoves.length === 1 ? 'move' : 'moves'}
                  {forcedCount > 0 && (
                    <span className="ml-1 px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold uppercase tracking-wide">
                      {forcedCount} forced
                    </span>
                  )}
                  <span className={`font-normal ${forcedCount > 0 ? 'text-red-500' : 'text-sky-600'}`}>
                    · dismiss when handled
                  </span>
                  <svg
                    className={`w-3.5 h-3.5 transition-transform ${roomMovesPanelOpen ? 'rotate-180' : ''}`}
                    fill="none" stroke="currentColor" viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </button>
              );
            })()}
            {pendingStaySuggestions.length > 0 && (
              <button
                onClick={() => setStaySuggestionsPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-teal-50 border border-teal-200 text-teal-800 text-sm font-medium hover:bg-teal-100 transition-colors"
              >
                <span className="shrink-0">🔗</span>
                {pendingStaySuggestions.length} possible {pendingStaySuggestions.length === 1 ? "extension" : "extensions"}
                <span className="text-teal-600 font-normal">· link or dismiss</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${staySuggestionsPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {postStayChanges.length > 0 && (
              <button
                onClick={() => setPostStayPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-purple-50 border border-purple-200 text-purple-800 text-sm font-medium hover:bg-purple-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                {postStayChanges.length} past-stay {postStayChanges.length === 1 ? "change" : "changes"}
                <span className="text-purple-600 font-normal">· review</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${postStayPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {errandAlertRows.length > 0 && (
              <button
                onClick={() => setErrandPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-rose-50 border border-rose-300 text-rose-700 text-sm font-medium hover:bg-rose-100 transition-colors"
              >
                <span className="flex items-center justify-center w-4 h-4 rounded-full bg-rose-500 text-white text-[10px] font-bold shrink-0">!</span>
                {errandAlertRows.length} {errandAlertRows.length === 1 ? "errand" : "errands"}, no cleaner on site
                <span className="text-rose-500 font-normal">· decide</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${errandPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {upcomingEarlyCheckins.length > 0 && (
              <button
                onClick={() => setEarlyCheckinPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-teal-50 border border-teal-200 text-teal-700 text-sm font-medium hover:bg-teal-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <circle cx="12" cy="12" r="9" strokeWidth={2} />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 7v5l3 2" />
                </svg>
                {upcomingEarlyCheckins.length} early check-{upcomingEarlyCheckins.length === 1 ? "in" : "ins"}
                <span className="text-teal-500 font-normal">· next 7 days</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${earlyCheckinPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {upcomingLateCheckouts.length > 0 && (
              <button
                onClick={() => setLateCheckoutPanelOpen((o) => !o)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-orange-50 border border-orange-200 text-orange-700 text-sm font-medium hover:bg-orange-100 transition-colors"
              >
                <svg className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d="M6 3h12M6 21h12M8 3v3a4 4 0 008 0V3M8 21v-3a4 4 0 018-0v3" />
                </svg>
                {upcomingLateCheckouts.length} late checkout {upcomingLateCheckouts.length === 1 ? "request" : "requests"}
                <span className="text-orange-500 font-normal">· next 7 days</span>
                <svg
                  className={`w-3.5 h-3.5 transition-transform ${lateCheckoutPanelOpen ? "rotate-180" : ""}`}
                  fill="none" stroke="currentColor" viewBox="0 0 24 24"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            )}
            {(() => {
              const pendingMsgIds = new Set<number>([
                ...pendingDrafts.map((d) => d.beds24MessageId),
                ...pendingOthers.map((o) => o.beds24MessageId),
              ]);
              const pendingBookingIds = new Set<number>([
                ...pendingDrafts.map((d) => d.bookingId),
                ...pendingOthers.map((o) => o.bookingId),
              ]);
              const unprocessedUnread = unreadBookings.filter(
                (b) => !pendingBookingIds.has(b.bookingId),
              );
              const totalAttention =
                pendingDrafts.length + pendingOthers.length + unprocessedUnread.length;
              if (totalAttention === 0) return null;
              void pendingMsgIds;
              return (
                <button
                  onClick={() => setUnreadPanelOpen((o) => !o)}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-sm font-medium hover:bg-indigo-100 transition-colors"
                >
                  <span className="relative flex h-2 w-2 shrink-0">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-500 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-600" />
                  </span>
                  {totalAttention} unread {totalAttention === 1 ? "message" : "messages"}
                  {pendingDrafts.length > 0 && (
                    <span
                      className="ml-1 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-bold uppercase tracking-wide"
                      title={`${pendingDrafts.length} AI ${pendingDrafts.length === 1 ? "draft" : "drafts"} awaiting approval`}
                    >
                      {pendingDrafts.length} AI
                    </span>
                  )}
                  <svg
                    className={`w-3.5 h-3.5 transition-transform ${unreadPanelOpen ? "rotate-180" : ""}`}
                    fill="none" stroke="currentColor" viewBox="0 0 24 24"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </button>
              );
            })()}
            </div>
          </div>

          {/* Notifications panel — notes from colleagues addressed to me or to
              everyone. Marking read hides it for me only. */}
          {team && team.notifications.length > 0 && notificationsPanelOpen && (
            <div className="rounded-lg border border-blue-200 bg-blue-50/60 overflow-hidden">
              <div className="px-4 py-2 bg-blue-100/60 border-b border-blue-200 flex items-center gap-2">
                <span className="text-xs font-semibold text-blue-800 uppercase tracking-wide">Notifications</span>
                <span className="text-xs text-blue-600">click a message to read it in full</span>
                {team.notifications.length > 1 && (
                  <button
                    onClick={() => markNotificationsRead(team.notifications.map((n) => n.id))}
                    disabled={readingNotifications.size > 0}
                    className="ml-auto text-xs font-medium text-blue-700 hover:text-blue-900 disabled:opacity-50"
                  >
                    Mark all read
                  </button>
                )}
              </div>
              <ul className="divide-y divide-blue-100">
                {team.notifications.map((n) => {
                  const expanded = expandedNotifications.has(n.id);
                  const busy = readingNotifications.has(n.id);
                  return (
                    <li
                      key={n.id}
                      className="px-4 py-2.5 flex items-start gap-3 hover:bg-blue-100/50 cursor-pointer"
                      onClick={() =>
                        setExpandedNotifications((prev) => {
                          const next = new Set(prev);
                          if (next.has(n.id)) next.delete(n.id); else next.add(n.id);
                          return next;
                        })
                      }
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-blue-700">
                          <span className="font-semibold text-blue-900">
                            {authorLabel(n, team.users, team.me)}
                          </span>
                          <span>→ {addresseeLabel(n.recipient, team.users, team.me)}</span>
                          <span className="text-blue-500">
                            {new Date(n.createdAt).toLocaleString("en-GB", {
                              day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
                            })}
                          </span>
                        </div>
                        <p className={`mt-0.5 text-sm text-blue-950 whitespace-pre-wrap break-words ${expanded ? "" : "line-clamp-2"}`}>
                          {n.text}
                        </p>
                      </div>
                      <button
                        onClick={(e) => { e.stopPropagation(); markNotificationsRead([n.id]); }}
                        disabled={busy}
                        className="shrink-0 px-2.5 py-1 rounded-md border border-blue-200 bg-white text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                      >
                        {busy ? "Saving…" : "Mark read"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Corporate invoices past due with no payment recorded */}
          {overdueInvoices.length > 0 && invoiceChecksOpen && (
            <InvoicePaymentChecks
              rows={overdueInvoices}
              canChange={can(role, "corporate", "change")}
              onChanged={() => void fetchOverdueInvoices()}
            />
          )}

          {/* Closed-month revenue changes — accept / reject (revenue ledger) */}
          {ledgerChanges.length > 0 && ledgerPanelOpen && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
              <p className="mb-2 text-xs text-amber-900">
                These would change revenue in a month that is already closed. Accept books the difference into{" "}
                {pragueToday().slice(0, 7)}; Reject keeps the closed figure (reason required). Closed months themselves never change.
              </p>
              <RevenueChangesList
                changes={ledgerChanges}
                canDecide={can(role, "accounting", "change")}
                currentMonth={pragueToday().slice(0, 7)}
                onDecided={() => void fetchLedgerChanges()}
              />
            </div>
          )}

          {/* Unsent invoices panel — past stays the guest asked to be invoiced for */}
          {unsentInvoiceRows.length > 0 && unsentInvoicePanelOpen && (
            <UnsentInvoicesPanel
              rows={unsentInvoiceRows}
              onSelect={(r) => { setSelectedReservation(r); setUnsentInvoicePanelOpen(false); }}
            />
          )}

          {/* Errands nobody is on site for — expanded below pill row */}
          {errandAlertRows.length > 0 && errandPanelOpen && (
            <div className="rounded-lg border border-rose-300 bg-rose-50 overflow-hidden">
              <div className="px-4 py-2 bg-rose-100/60 border-b border-rose-300 text-[11px] text-rose-800">
                <span className="font-semibold uppercase tracking-wide text-rose-900 mr-2">Errands before arrival</span>
                Nobody has a cleaning on the arrival day, so no cleaner gets these. Assign a cleaning that day in the
                cleaning app (the errand goes to that cleaner), or handle it yourself and resolve the task.
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-rose-200">
                    {["Reservation", "Guest", "Room", "Arrival", "Errand"].map((h) => (
                      <th key={h} className="px-4 py-2 text-xs font-medium text-rose-700 uppercase tracking-wide text-left">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-rose-100">
                  {errandAlertRows.map(({ reservation, issue, date }) => (
                    <tr
                      key={`${reservation.reservationNumber}-${issue.id}`}
                      className="cursor-pointer hover:bg-rose-100"
                      onClick={() => { setSelectedReservation(reservation); setErrandPanelOpen(false); }}
                    >
                      <td className="px-4 py-2 font-mono text-xs text-rose-800 whitespace-nowrap">
                        {reservation.reservationNumber}
                      </td>
                      <td className="px-4 py-2 font-medium text-rose-900 whitespace-nowrap">
                        {reservation.firstName} {reservation.lastName}
                      </td>
                      <td className="px-4 py-2 text-rose-800 text-xs whitespace-nowrap">{reservation.room}</td>
                      <td className="px-4 py-2 text-rose-700 text-xs whitespace-nowrap">
                        {date}{date === errandsSnapshot?.today ? " (today)" : ""}
                      </td>
                      <td className="px-4 py-2 text-rose-800 max-w-md">
                        <div className="line-clamp-2">{issue.text}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Early check-ins panel — expanded below pill row, full width */}
          {upcomingEarlyCheckins.length > 0 && earlyCheckinPanelOpen && (
            <div className="rounded-lg border border-teal-200 bg-teal-50 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-teal-200">
                    {["Reservation", "Guest", "Arrival date", "Request"].map((h) => (
                      <th key={h} className="px-4 py-2 text-xs font-medium text-teal-700 uppercase tracking-wide text-left">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-teal-100">
                  {upcomingEarlyCheckins.map(({ reservation, issue, overdue }) => (
                    <tr
                      key={issue.id}
                      className={`cursor-pointer ${overdue ? "bg-teal-100/70 hover:bg-teal-200/60" : "hover:bg-teal-100"}`}
                      onClick={() => { setSelectedReservation(reservation); setEarlyCheckinPanelOpen(false); }}
                    >
                      <td className="px-4 py-2 font-mono text-xs text-teal-800 whitespace-nowrap">
                        {reservation.reservationNumber}
                      </td>
                      <td className="px-4 py-2 font-medium text-teal-900 whitespace-nowrap">
                        {reservation.firstName} {reservation.lastName}
                      </td>
                      <td className="px-4 py-2 text-teal-700 text-xs whitespace-nowrap">
                        {reservation.checkInDate || issue.actionableDate}
                      </td>
                      <td className="px-4 py-2 text-teal-700 max-w-md">
                        <div className="line-clamp-2">{issue.text}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Late checkouts panel — expanded below pill row, full width */}
          {upcomingLateCheckouts.length > 0 && lateCheckoutPanelOpen && (
            <div className="rounded-lg border border-orange-200 bg-orange-50 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-orange-200">
                    {["Reservation", "Guest", "Departure date", "Request"].map((h) => (
                      <th key={h} className="px-4 py-2 text-xs font-medium text-orange-700 uppercase tracking-wide text-left">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-orange-100">
                  {upcomingLateCheckouts.map(({ reservation, issue, overdue }) => (
                    <tr
                      key={issue.id}
                      className={`cursor-pointer ${overdue ? "bg-orange-100/70 hover:bg-orange-200/60" : "hover:bg-orange-100"}`}
                      onClick={() => { setSelectedReservation(reservation); setLateCheckoutPanelOpen(false); }}
                    >
                      <td className="px-4 py-2 font-mono text-xs text-orange-800 whitespace-nowrap">
                        {reservation.reservationNumber}
                      </td>
                      <td className="px-4 py-2 font-medium text-orange-900 whitespace-nowrap">
                        {reservation.firstName} {reservation.lastName}
                      </td>
                      <td className="px-4 py-2 text-orange-700 text-xs whitespace-nowrap">
                        {reservation.checkOutDate || issue.actionableDate}
                      </td>
                      <td className="px-4 py-2 text-orange-700 max-w-md">
                        <div className="line-clamp-2">{issue.text}</div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Past-stay changes panel — reservations whose Beds24 record was
              modified AFTER the guest checked out. Most common cause: a
              channel re-import overwrote an operator's manual change to
              dates/price. Operator reviews, either accepts (acknowledge)
              or re-applies the change in Beds24. */}
          {postStayChanges.length > 0 && postStayPanelOpen && (
            <div className="rounded-lg border border-purple-200 bg-purple-50 overflow-hidden">
              <div className="px-4 py-2 bg-purple-100/60 border-b border-purple-200 flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-purple-900">
                  Past-stay modifications
                </span>
                <span className="text-[11px] text-purple-700">
                  Beds24 reported a change after checkout · review then acknowledge
                </span>
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-purple-200">
                    {["Guest", "Room", "Checkout", "Modified at", "What changed", ""].map((h, i) => (
                      <th
                        key={i}
                        className="px-4 py-2 text-xs font-medium text-purple-700 uppercase tracking-wide text-left"
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-purple-200">
                  {postStayChanges.map((r) => {
                    const pending = ackingPostStayId === r.reservationNumber;
                    const diffs = computePostStayDiff(r);
                    return (
                      <tr
                        key={r.reservationNumber}
                        className="hover:bg-purple-100/60 cursor-pointer"
                        onClick={() => { setSelectedReservation(r); setPostStayPanelOpen(false); }}
                      >
                        <td className="px-4 py-2 font-medium text-purple-900 whitespace-nowrap">
                          {r.firstName} {r.lastName}
                        </td>
                        <td className="px-4 py-2 text-purple-800 whitespace-nowrap">{r.room}</td>
                        <td className="px-4 py-2 text-purple-700 text-xs whitespace-nowrap">{r.checkOutDate}</td>
                        <td className="px-4 py-2 text-purple-700 text-xs whitespace-nowrap">
                          {r.modifiedAt ? r.modifiedAt.slice(0, 16).replace('T', ' ') : '—'}
                        </td>
                        <td className="px-4 py-2 text-xs">
                          {/* Diff column behaviour:
                              - No snapshot yet → first-time detection. Show
                                "Set baseline" hint; acknowledging captures
                                the snapshot for future comparisons.
                              - Snapshot exists but no diff → Beds24 bumped
                                modifiedAt without changing tracked fields
                                (often happens on price-list re-sync that
                                touches internal flags only).
                              - Snapshot + diffs → enumerate them as
                                "Field: was → now" pairs. */}
                          {!r.postStaySnapshot ? (
                            <span className="italic text-purple-500">
                              No baseline yet — ack to set one for future changes
                            </span>
                          ) : diffs.length === 0 ? (
                            <span className="italic text-purple-500">
                              Touched but no tracked field changed
                            </span>
                          ) : (
                            <div className="flex flex-col gap-0.5 text-purple-900">
                              {diffs.map((d, i) => (
                                <span key={i} className="whitespace-nowrap">{d}</span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right whitespace-nowrap align-top">
                          <button
                            onClick={(e) => { e.stopPropagation(); acknowledgePostStayChange(r); }}
                            disabled={pending || ackingPostStayId !== null}
                            title="Mark as reviewed and snapshot current state — drops out of this list"
                            className="px-2.5 py-1 rounded-md border border-purple-300 bg-white text-purple-700 text-xs font-medium hover:bg-purple-100 disabled:opacity-40 transition-colors"
                          >
                            {pending ? 'Saving…' : 'Acknowledge'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Stay Restrictions panel — the three long-lived kinds behind the
              one small pill: check-in/out restrictions, blackouts still
              blocking future dates, and turnover clashes. */}
          {stayRestrictionCount > 0 && stayRestrictionsOpen && (
            <div className="space-y-2">
            {/* Check-in/out restrictions panel: the ones still ahead, each with an
                inline Remove that resets those days to "none" in Beds24. */}
            {activeRestrictions.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 overflow-hidden">
                <div className="px-4 py-2 bg-amber-100/60 border-b border-amber-200 flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                    Check-in/out restrictions
                  </span>
                  <span className="text-[11px] text-amber-700">
                    Nights stay on sale; only arrivals and/or departures on these days are blocked · {activeRestrictions.length} total
                  </span>
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-amber-200">
                      {["Rooms", "Blocks", "First day", "Last day", ""].map((h, i) => (
                        <th
                          key={i}
                          className="px-4 py-2 text-xs font-medium text-amber-700 uppercase tracking-wide text-left"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-amber-200">
                    {activeRestrictions.map((r) => {
                      const pending = removingRestrictionId === r.id;
                      return (
                        <tr key={r.id}>
                          <td className="px-4 py-2 font-medium text-amber-900 whitespace-nowrap">
                            {r.rooms.length > 1 ? `${r.unitLabel} (${r.rooms.join(", ")})` : r.rooms[0]}
                            {!r.effective && (
                              <span
                                className="ml-2 text-[11px] font-normal text-red-700"
                                title={`Set on this unit only in Beds24. Booking.com, Airbnb and the website sell the ${r.unitLabel} type, so it restricts nothing. Remove it and set it here instead.`}
                              >
                                ⚠ unit only, has no effect
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-2 text-amber-800 text-xs whitespace-nowrap">{RESTRICTION_LABEL[r.kind]}</td>
                          <td className="px-4 py-2 text-amber-700 text-xs whitespace-nowrap">{r.from}</td>
                          <td className="px-4 py-2 text-amber-700 text-xs whitespace-nowrap">{r.to}</td>
                          <td className="px-4 py-2 text-right whitespace-nowrap">
                            {role && canMutate(role, "transactions") && (
                              <div className="inline-flex items-center gap-1.5">
                                {/* A unit-only restriction does nothing, so it
                                    gets Remove only (see the warning beside it). */}
                                {r.effective && (
                                  <button
                                    onClick={() => {
                                      setEditingRestriction(r);
                                      setShowRestrictionModal(true);
                                      focusFloatingPanel("no-checkin-out");
                                    }}
                                    disabled={pending}
                                    className="px-2.5 py-1 rounded-md border border-amber-300 bg-white text-amber-800 text-xs font-medium hover:bg-amber-100 disabled:opacity-40 transition-colors"
                                  >
                                    Modify
                                  </button>
                                )}
                                <button
                                  onClick={() => removeRestriction(r)}
                                  disabled={pending || removingRestrictionId !== null}
                                  className="px-2.5 py-1 rounded-md bg-amber-500 text-white text-xs font-medium hover:bg-amber-600 disabled:opacity-40 transition-colors"
                                >
                                  {pending ? 'Removing…' : 'Remove'}
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Active blackouts panel — only PROSPECTIVE ones (still blocking
                future dates). Each row has an inline Remove button that calls
                the override-clear endpoint and refetches. Operator can also
                open the drawer (click row) to get the full blackout details. */}
            {activeBlackouts.length > 0 && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 overflow-hidden">
                <div className="px-4 py-2 bg-rose-100/60 border-b border-rose-200 flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-rose-900">
                    Active blackouts
                  </span>
                  <span className="text-[11px] text-rose-700">
                    Showing only blackouts still blocking future dates · {activeBlackouts.length} total
                  </span>
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-rose-200">
                      {["Room", "From", "To", "Nights", ""].map((h, i) => (
                        <th
                          key={i}
                          className="px-4 py-2 text-xs font-medium text-rose-700 uppercase tracking-wide text-left"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rose-200">
                    {activeBlackouts.map((b) => {
                      const pending = removingBlackoutId === b.reservationNumber;
                      return (
                        <tr
                          key={b.reservationNumber}
                          className="hover:bg-rose-100/70 cursor-pointer"
                          onClick={() => { setSelectedReservation(b); setStayRestrictionsOpen(false); }}
                        >
                          <td className="px-4 py-2 font-medium text-rose-900 whitespace-nowrap">{b.room}</td>
                          <td className="px-4 py-2 text-rose-700 text-xs whitespace-nowrap">{b.checkInDate}</td>
                          <td className="px-4 py-2 text-rose-700 text-xs whitespace-nowrap">{b.checkOutDate}</td>
                          <td className="px-4 py-2 text-rose-700 text-xs whitespace-nowrap">{b.numberOfNights}</td>
                          <td className="px-4 py-2 text-right whitespace-nowrap">
                            <button
                              // Stop the row click from also firing — operator
                              // wants to remove, not open the drawer.
                              onClick={(e) => { e.stopPropagation(); removeBlackout(b.reservationNumber); }}
                              disabled={pending || removingBlackoutId !== null}
                              className="px-2.5 py-1 rounded-md bg-rose-600 text-white text-xs font-medium hover:bg-rose-700 disabled:opacity-40 transition-colors"
                            >
                              {pending ? 'Removing…' : 'Remove'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Turnover clashes panel — late checkout vs early check-in, same room/day */}
            {turnoverClashes.length > 0 && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 overflow-hidden">
                <div className="px-4 py-2 bg-rose-100/60 border-b border-rose-200 flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-rose-900">
                    Turnover clashes
                  </span>
                  <span className="text-[11px] text-rose-700">
                    Same room, same day: a late checkout (until {LATE_CHECKOUT_TIME}) meets an early check-in (from {EARLY_CHECKIN_TIME}) — the cleaning window is ~1.5&nbsp;hours. Coordinate with cleaners, or use the suggested like-for-like move.
                  </span>
                </div>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-rose-200">
                      {["Room", "Turnover", `Leaving · late ${LATE_CHECKOUT_TIME}`, `Arriving · early ${EARLY_CHECKIN_TIME}`, "Suggestion"].map((h) => (
                        <th key={h} className="px-4 py-2 text-xs font-medium text-rose-700 uppercase tracking-wide text-left">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-rose-100">
                    {turnoverClashes.map((c) => (
                      <tr key={`${c.room}-${c.date}-${c.incoming.reservationNumber}`} className="hover:bg-rose-100">
                        <td className="px-4 py-2 font-medium text-rose-900 whitespace-nowrap">{c.room}</td>
                        <td className="px-4 py-2 text-rose-700 text-xs whitespace-nowrap">{c.date}</td>
                        <td className="px-4 py-2 whitespace-nowrap">
                          <button
                            onClick={() => { setSelectedReservation(c.outgoing); setStayRestrictionsOpen(false); }}
                            className="text-rose-800 hover:underline text-left"
                          >
                            {c.outgoing.firstName} {c.outgoing.lastName}{" "}
                            <span className="text-rose-400 font-mono text-[11px]">{c.outgoing.reservationNumber}</span>
                          </button>
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap">
                          <button
                            onClick={() => { setSelectedReservation(c.incoming); setStayRestrictionsOpen(false); }}
                            className="text-rose-800 hover:underline text-left"
                          >
                            {c.incoming.firstName} {c.incoming.lastName}{" "}
                            <span className="text-rose-400 font-mono text-[11px]">{c.incoming.reservationNumber}</span>
                          </button>
                        </td>
                        <td className="px-4 py-2 text-rose-700 text-xs">
                          {c.suggestion ? (
                            <>Move {c.suggestion.who === "incoming" ? "arriving" : "leaving"} guest → <span className="font-semibold text-rose-900">{c.suggestion.toRoom}</span> <span className="text-rose-400">(free)</span></>
                          ) : (
                            <span className="text-rose-400">no free like-for-like room</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            </div>
          )}

          {/* Unallocated VR panel — each booking shows the fewest-move plan to
              give it a physical unit within its room type. Operator approves +
              executes in-app, or opens the drawer to handle manually. */}
          {/* Room-move notices panel. Persisted server-side, so this is a
              hand-off list rather than a toast: a move has consequences the app
              can't carry out (door code, cleaner's sheet, and for a forced move
              the rest of the reshuffle), and the notice is the reminder that
              they're outstanding. Dismissing is the operator saying "handled". */}
          {pendingStaySuggestions.length > 0 && staySuggestionsPanelOpen && (
            <div className="rounded-lg border border-teal-200 bg-teal-50 overflow-hidden">
              <div className="px-4 py-2 bg-teal-100/60 border-b border-teal-200 flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-teal-900">
                  Possible extensions
                </span>
                <span className="text-[11px] text-teal-700">
                  Back-to-back bookings that look like one guest · linking removes the turnover cleaning between them (same apartment)
                </span>
              </div>
              <div className="divide-y divide-teal-200">
                {pendingStaySuggestions.map(({ earlier, later, signals }) => {
                  const key = `${earlier.reservationNumber}>${later.reservationNumber}`;
                  const busy = staySuggestionBusy === key;
                  const canDo = Boolean(role && canMutate(role, "transactions"));
                  const moves = earlier.room !== later.room;
                  return (
                    <div key={key} className="px-4 py-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-teal-900">
                          {earlier.firstName} {earlier.lastName}
                          {(later.firstName !== earlier.firstName || later.lastName !== earlier.lastName) && (
                            <span className="font-normal text-teal-700"> / {later.firstName} {later.lastName}</span>
                          )}
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-teal-100 text-teal-800 text-[10px] font-semibold uppercase tracking-wide">
                            same {signalsText(signals)}
                          </span>
                          {moves && (
                            <span className="ml-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold uppercase tracking-wide">
                              changes apartment
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-teal-700 mt-0.5">
                          <button onClick={() => { setSelectedReservation(earlier); setStaySuggestionsPanelOpen(false); }} className="font-mono underline hover:text-teal-900">
                            {earlier.reservationNumber}
                          </button>{" "}
                          {earlier.channel} · {earlier.room} · {formatDate(earlier.checkInDate)} → {formatDate(earlier.checkOutDate)}
                          <span className="mx-1.5">→</span>
                          <button onClick={() => { setSelectedReservation(later); setStaySuggestionsPanelOpen(false); }} className="font-mono underline hover:text-teal-900">
                            {later.reservationNumber}
                          </button>{" "}
                          {later.channel} · {later.room} · {formatDate(later.checkInDate)} → {formatDate(later.checkOutDate)}
                        </p>
                      </div>
                      {canDo && (
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            onClick={() => handleStaySuggestion(earlier, later, "reject")}
                            disabled={staySuggestionBusy !== null}
                            className="text-[11px] text-gray-500 hover:text-gray-700 underline disabled:opacity-50"
                          >
                            Not same guest
                          </button>
                          <button
                            onClick={() => handleStaySuggestion(earlier, later, "link")}
                            disabled={staySuggestionBusy !== null}
                            className="text-xs px-2.5 py-1 rounded border border-teal-300 bg-white text-teal-800 font-medium hover:bg-teal-100 disabled:opacity-50"
                          >
                            {busy ? "Linking…" : "Link as one stay"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {roomMoves.length > 0 && roomMovesPanelOpen && (
            <div className="rounded-lg border border-sky-300 bg-sky-50 overflow-hidden">
              <div className="px-4 py-2 bg-sky-100/60 border-b border-sky-300 flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-sky-900">
                  Rooms reassigned
                </span>
                <span className="text-[11px] text-sky-700">
                  Check door codes, the cleaning schedule and whether the guest needs telling
                </span>
                <button
                  onClick={() => dismissRoomMoves([], true)}
                  className="ml-auto text-[11px] text-sky-700 hover:text-sky-900 underline shrink-0"
                >
                  Dismiss all
                </button>
              </div>
              <div className="divide-y divide-sky-200">
                {roomMoves.map((m) => {
                  const busy = dismissingMoves.has(m.id);
                  const res = reservations.find((r) => r.reservationNumber === m.reservationNumber);
                  return (
                    <div
                      key={m.id}
                      className={`px-4 py-3 flex items-start justify-between gap-3 ${m.forced ? 'bg-red-50/60' : ''}`}
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-sky-900">
                          {m.guestName || m.reservationNumber}
                          <span className="mx-2 font-mono text-xs text-sky-700">
                            {m.fromRoom} → {m.toRoom}
                          </span>
                          {m.inHouse && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold uppercase tracking-wide">
                              in-house
                            </span>
                          )}
                          {m.source === 'resolver' && (
                            <span className="ml-1 px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 text-[10px] font-semibold uppercase tracking-wide">
                              reshuffle
                            </span>
                          )}
                          {m.effectiveFrom && (
                            <span className="ml-1 px-1.5 py-0.5 rounded bg-violet-100 text-violet-800 text-[10px] font-semibold uppercase tracking-wide">
                              mid-stay from {m.effectiveFrom}
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-sky-700 mt-0.5">
                          {m.checkInDate} → {m.checkOutDate} ·{' '}
                          <span className="font-mono">{m.reservationNumber}</span> · by {m.movedBy} ·{' '}
                          {new Date(m.movedAt).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' })}
                        </p>
                        {m.reason && <p className="text-[11px] text-sky-600 mt-0.5 italic">{m.reason}</p>}
                        {m.forced && (
                          <p className="mt-1.5 text-[11px] text-red-800 bg-red-50 border border-red-300 rounded px-2 py-1">
                            <span className="font-semibold">Forced onto an occupied unit.</span>{' '}
                            {m.toRoom} was still held by{' '}
                            {(m.conflicts ?? [])
                              .map((c) => `${c.reservationNumber} (${c.arrival}→${c.departure})`)
                              .join(', ') || 'another booking'}
                            . Finish the remaining moves before dismissing.
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {res && (
                          <button
                            onClick={() => { setSelectedReservation(res); setRoomMovesPanelOpen(false); }}
                            className="text-[11px] text-sky-700 hover:text-sky-900 underline"
                          >
                            Open
                          </button>
                        )}
                        <button
                          onClick={() => dismissRoomMoves([m.id])}
                          disabled={busy}
                          className="text-xs px-2.5 py-1 rounded border border-sky-300 bg-white text-sky-800 font-medium hover:bg-sky-100 disabled:opacity-50"
                        >
                          {busy ? 'Dismissing…' : 'Dismiss'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {assignmentRows.length > 0 && unallocatedPanelOpen && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 overflow-hidden">
              <div className="px-4 py-2 bg-amber-100/60 border-b border-amber-300 flex items-center gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                  Room assignment needed
                </span>
                <span className="text-[11px] text-amber-700">
                  Beds24 couldn&apos;t auto-allocate, or left a booking in a unit that&apos;s taken · review the suggested move, then approve — or open to handle manually
                </span>
              </div>
              <div className="divide-y divide-amber-200">
                {assignmentRows.map(({ r, kind, clashWith }) => {
                  const result = assignmentPlans[r.reservationNumber];
                  const busy = resolveBusy === r.reservationNumber;
                  const err = resolveError[r.reservationNumber];
                  const canDo = Boolean(role && canMutate(role, "transactions"));
                  // A multi-apartment booking's apartments that already have a unit.
                  const placedApartments = r.unallocatedLegs
                    ? (r.linkedRooms ?? []).filter((room) => !r.unallocatedLegs!.some((l) => l.room === room))
                    : [];
                  return (
                    <div key={r.reservationNumber} className="px-4 py-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-amber-900">
                            {r.firstName} {r.lastName}
                            <span className="ml-2 text-[11px] font-normal text-amber-700">{r.room}</span>
                          </p>
                          <p className="text-xs text-amber-700 mt-0.5">
                            {r.checkInDate} → {r.checkOutDate} · {r.numberOfNights}n · {r.channel} ·{" "}
                            <span className="font-mono">{r.reservationNumber}</span>
                          </p>
                          {/* Allocated, but its unit is taken on some of its nights — most
                              often a guest's OTA date change Beds24 left in the old unit. */}
                          {kind === "clash" && (
                            <p className="text-xs font-medium text-rose-700 mt-0.5">
                              ⚠ Double-booked in {r.room} with{" "}
                              {clashWith
                                .map((id) => {
                                  const o = reservations.find((x) => x.reservationNumber === id.split("#")[0]);
                                  return o ? `${o.firstName} ${o.lastName} (${o.checkInDate} → ${o.checkOutDate})` : id;
                                })
                                .join(", ")}
                              <span className="font-normal text-rose-600"> · e.g. dates changed on the OTA, Beds24 kept the old unit</span>
                            </p>
                          )}
                        </div>
                        <button
                          onClick={() => { setSelectedReservation(r); setUnallocatedPanelOpen(false); }}
                          className="text-[11px] text-amber-700 hover:text-amber-900 underline shrink-0"
                        >
                          Open
                        </button>
                      </div>

                      <div className="mt-2">
                        {!result || "error" in result ? (
                          <p className="text-xs text-amber-700 italic">
                            {result && "error" in result ? result.error : "—"}
                          </p>
                        ) : !result.plan.feasible ? (
                          <div className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded px-2.5 py-1.5">
                            {result.plan.reason ?? "Can't resolve within this room type — handle manually."}
                          </div>
                        ) : (
                          <div className="rounded-md bg-white border border-amber-200 px-3 py-2">
                            <p className="text-xs font-medium text-emerald-800">
                              {result.plan.placements
                                .map((p) => {
                                  // A guest with several apartments: name the one being placed,
                                  // or it reads as if the whole booking moves.
                                  const leg = r.unallocatedLegs?.find((l) => l.reservationNumber === p.reservationNumber);
                                  return leg ? `Assign their ${leg.room} apartment to ${p.room}` : `Assign to ${p.room}`;
                                })
                                .join(", ")}
                              {result.plan.placements.length === 0 && "Fix the double-booking — everyone keeps a unit of their own"}
                              {result.plan.moves.length === 0 && " — no other moves needed"}
                            </p>
                            {placedApartments.length > 0 && (
                              <p className="mt-0.5 text-[11px] text-amber-700">
                                {placedApartments.join(" + ")} {placedApartments.length === 1 ? "stays" : "stay"} as booked.
                              </p>
                            )}
                            {/* Only when no plan could keep a guest's back-to-back
                                bookings in one unit — they'd have to change rooms. */}
                            {result.plan.placements
                              .filter((p) => p.splitFrom)
                              .map((p) => (
                                <p key={`split-${p.reservationNumber}`} className="mt-1 text-[11px] font-medium text-rose-700">
                                  ⚠ {p.label ?? p.reservationNumber}&apos;s adjoining booking is in {p.splitFrom} — they
                                  would have to change rooms. No plan keeps them in one unit.
                                </p>
                              ))}
                            {result.plan.moves.length > 0 && (
                              <ul className="mt-1 space-y-0.5">
                                {result.plan.moves.map((m) => (
                                  <li key={m.reservationNumber} className="text-[11px] text-amber-800">
                                    ↪ Move <span className="font-medium">{m.label ?? m.reservationNumber}</span>{" "}
                                    {/* The nights being moved — a name alone hides WHICH booking
                                        of a guest is meant (e.g. an extension vs. the main stay). */}
                                    {m.checkIn && m.checkOut && (
                                      <span className="text-amber-700">
                                        ({m.checkIn} → {m.checkOut}){" "}
                                      </span>
                                    )}
                                    {m.from} → {m.to}
                                    {/* A guest holding several apartments only ever has ONE of
                                        them moved here; say so, or the name alone reads as if
                                        the whole booking is being relocated. */}
                                    {m.reservationNumber.includes("#") && (
                                      <span className="ml-1 text-amber-700">· just this one of their apartments</span>
                                    )}
                                    {m.needsGuestNotice && (
                                      <span className="ml-1 font-medium text-rose-700">
                                        · ⚠ arriving soon — inform guest of new room
                                      </span>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {result.plan.escalated && (
                              <p className="mt-1.5 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded px-2 py-1">
                                No move-free solution exists — this plan relocates a guest who was already sent
                                check-in info. Approving means you&apos;ll message them their new room / door code.
                              </p>
                            )}
                            <div className="mt-2 flex items-center gap-2">
                              <button
                                onClick={() => executeReallocation(r.reservationNumber)}
                                disabled={busy || !canDo}
                                className="text-xs px-3 py-1.5 rounded bg-amber-600 text-white font-medium hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                title={canDo ? "Apply this allocation in Beds24" : "Insufficient permissions"}
                              >
                                {busy
                                  ? "Applying…"
                                  : result.plan.moves.length === 0
                                    ? `Assign ${result.plan.placements[0]?.room ?? ""}`
                                    : `Approve & execute · ${result.plan.moves.length} move${result.plan.moves.length > 1 ? "s" : ""}`}
                              </button>
                              <span className="text-[10.5px] text-amber-600">within {result.group.typeLabel}</span>
                            </div>
                          </div>
                        )}
                        {err && <p className="mt-1 text-xs text-rose-700">{err}</p>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Pending-tasks panel — expanded below the pill row, full width.
              Container theme follows the pill: red when overdue items exist,
              amber when everything's upcoming. Individual rows are then
              further differentiated — overdue rows always render red
              regardless of overall theme, upcoming rows render amber. */}
          {pendingTaskCount > 0 && taskAlertOpen && (
            <div
              className={`rounded-lg border overflow-hidden ${
                overdueCount > 0
                  ? 'border-red-200 bg-red-50'
                  : 'border-amber-200 bg-amber-50'
              }`}
            >
              <table className="w-full text-sm">
                <thead>
                  <tr
                    className={`border-b ${overdueCount > 0 ? 'border-red-200' : 'border-amber-200'}`}
                  >
                    {["Guest", "Type", "Task / Issue", "Date"].map((h) => (
                      <th
                        key={h}
                        className={`px-4 py-2 text-xs font-medium uppercase tracking-wide text-left ${
                          overdueCount > 0 ? 'text-red-700' : 'text-amber-700'
                        }`}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody
                  className={`divide-y ${overdueCount > 0 ? 'divide-red-100' : 'divide-amber-100'}`}
                >
                  {pendingTaskRows.map((row) => {
                    if (row.kind === "general") return renderGeneralTaskRow(row.task, row.overdue);
                    const { reservation, issue, overdue } = row;
                    const cat = (issue.category ?? "problem") as IssueCategory;
                    const catLabels: Record<IssueCategory, string> = {
                      problem: "Problem",
                      repair: "Repair",
                      invoice: "Send Invoice",
                      cleaning: "Mid-stay Cleaning",
                      special: "Errand for the cleaner",
                      facility: "Room Task — facility",
                      earlyCheckin: "Early Check-in Request",
                      lateCheckout: "Late Checkout Request",
                    };
                    // Auto-sending invoices are filtered out above, so any
                    // invoice row still here is blocked on something.
                    const invoiceBlocker =
                      cat === "invoice" ? invoiceBlockerFor(reservation, issue, pragueToday()) : null;
                    const todayMs = new Date(new Date().toLocaleDateString("sv-SE") + "T00:00:00").getTime();
                    const dueMs = new Date(issue.actionableDate + "T00:00:00").getTime();
                    const daysLate = Math.round((todayMs - dueMs) / 86_400_000);
                    // Per-row classes: overdue rows render red regardless of
                    // overall panel theme so they stand out even in an
                    // otherwise-calm (amber) view; upcoming rows render amber.
                    const rowBg = overdue
                      ? 'bg-red-100/70 hover:bg-red-200/60'
                      : 'hover:bg-amber-100';
                    const textName = overdue ? 'text-red-900' : 'text-amber-900';
                    const textMuted = overdue ? 'text-red-600' : 'text-amber-700';
                    const textBody = overdue ? 'text-red-700' : 'text-amber-800';
                    return (
                      <tr
                        key={issue.id}
                        className={`cursor-pointer ${rowBg}`}
                        onClick={() => { setSelectedReservation(reservation); setTaskAlertOpen(false); }}
                      >
                        <td className={`px-4 py-2 font-medium whitespace-nowrap ${textName}`}>
                          {reservation.firstName} {reservation.lastName}
                        </td>
                        <td className={`px-4 py-2 text-xs whitespace-nowrap ${textMuted}`}>
                          {catLabels[cat]}
                          {issue.apartment && (
                            <> · {apartmentRoom(reservation, issue.apartment) ?? issue.apartment}</>
                          )}
                        </td>
                        <td className={`px-4 py-2 ${textBody}`}>{issue.text}</td>
                        <td className={`px-4 py-2 text-xs whitespace-nowrap ${textMuted}`}>
                          <div className="flex items-center gap-1.5">
                            <span>{issue.actionableDate}</span>
                            {/* Says why this one needs a human, since every
                                invoice that doesn't is filtered out. */}
                            {invoiceBlocker && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-gray-200 text-gray-700 text-[9px] font-semibold uppercase tracking-wide"
                                title="This invoice will not auto-send — open the reservation and send it from the Invoice section."
                              >
                                {INVOICE_BLOCKER_LABEL[invoiceBlocker]}
                              </span>
                            )}
                            {overdue && (
                              <span
                                className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[9px] font-bold uppercase tracking-wide"
                                title={`Was due ${daysLate} day${daysLate === 1 ? "" : "s"} ago`}
                              >
                                {daysLate === 0 ? "Overdue" : `${daysLate}d overdue`}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Unread-messages panel — restructured into two sections plus a
              legacy fallback for any unread booking not yet picked up by
              the auto-reply pipeline. */}
          {unreadPanelOpen && (pendingDrafts.length > 0 || pendingOthers.length > 0 || unreadBookings.length > 0) && (
            <div className="space-y-3">
              {/* ── Section A: AI drafts pending approval ── */}
              {pendingDrafts.length > 0 && (
                <div className="rounded-lg border border-violet-200 bg-violet-50/60 overflow-hidden">
                  <div className="px-4 py-2 bg-violet-100/60 border-b border-violet-200 flex items-center gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-violet-800">
                      AI response pending approval
                    </span>
                    <span className="text-[11px] text-violet-600">
                      {pendingDrafts.length} {pendingDrafts.length === 1 ? "draft" : "drafts"} — review, edit if needed, then send
                    </span>
                  </div>
                  <div className="divide-y divide-violet-100">
                    {pendingDrafts.map((d) => {
                      const matching = reservations.find((r) => r.reservationNumber === d.reservationNumber);
                      const guestName = matching
                        ? `${matching.firstName} ${matching.lastName}`.trim()
                        : d.reservationNumber;
                      const room = matching?.room ?? "—";
                      const editedText = draftEdits[d.beds24MessageId] ?? d.draftText;
                      const busy = draftBusy[d.beds24MessageId];
                      return (
                        <div key={d.beds24MessageId} className="px-4 py-3">
                          <div className="flex items-center justify-between gap-3 mb-2">
                            <div className="flex items-center gap-2 text-xs">
                              <span className="font-medium text-violet-900">{guestName}</span>
                              <span className="text-violet-600">·</span>
                              <span className="text-violet-700">{room}</span>
                              <span className="text-violet-600">·</span>
                              <span className="px-1.5 py-0.5 rounded bg-white ring-1 ring-violet-200 text-violet-700 font-medium uppercase tracking-wide text-[10px]">
                                {d.category}
                              </span>
                              {d.language && (
                                <>
                                  <span className="text-violet-600">·</span>
                                  <span className="text-violet-600 text-[11px]">{d.language}</span>
                                </>
                              )}
                            </div>
                            {matching && (
                              <button
                                onClick={() => { setSelectedReservation(matching); }}
                                className="text-[11px] text-violet-700 hover:text-violet-900 underline"
                              >
                                Open thread
                              </button>
                            )}
                          </div>
                          <div className="text-[13px] text-violet-900 mb-1 italic">
                            <span className="text-violet-600 not-italic font-medium mr-1">Guest:</span>
                            {d.guestMessageText}
                          </div>
                          <PanelCzech entry={panelTx[`${d.beds24MessageId}:guest`]} tone="violet" />
                          <textarea
                            value={editedText}
                            onChange={(e) =>
                              setDraftEdits((prev) => ({ ...prev, [d.beds24MessageId]: e.target.value }))
                            }
                            rows={Math.min(8, Math.max(3, editedText.split('\n').length + 1))}
                            className="w-full text-sm bg-white border border-violet-200 rounded p-2 text-violet-900 focus:outline-none focus:ring-2 focus:ring-violet-300"
                            disabled={Boolean(busy)}
                          />
                          <PanelCzech
                            entry={panelTx[`${d.beds24MessageId}:draft`]}
                            tone="violet"
                            onRefresh={() => translatePanel(`${d.beds24MessageId}:draft`, editedText)}
                          />
                          {d.draftLanguage === 'cs' && d.targetLanguage && d.targetLanguage.toLowerCase() !== 'cs' && (
                            <div className="mt-1">
                              <span className="text-[11px] text-violet-500">You edit in Czech; sent in {langLabel(d.targetLanguage)}. </span>
                              <button
                                type="button"
                                onClick={() => previewTranslation(d.beds24MessageId, editedText, d.targetLanguage as string)}
                                disabled={!editedText.trim() || previewTx[d.beds24MessageId] === 'loading'}
                                className="text-[11px] text-violet-600 hover:text-violet-800 underline disabled:opacity-50 disabled:no-underline"
                              >
                                👁 Show translation
                              </button>
                              {previewTx[d.beds24MessageId] === 'loading' && (
                                <span className="text-[11px] italic text-violet-400 ml-2">Překládám…</span>
                              )}
                              {previewTx[d.beds24MessageId] === 'error' && (
                                <span className="text-[11px] italic text-violet-400 ml-2">Překlad se nepodařil</span>
                              )}
                              {(() => {
                                const p = previewTx[d.beds24MessageId];
                                if (!p || typeof p !== 'object') return null;
                                const stale = p.czech !== editedText;
                                return (
                                  <div className="text-[12px] mt-1 rounded px-2 py-1 ring-1 bg-violet-100/50 text-violet-800 ring-violet-200">
                                    <div className="text-[10px] uppercase tracking-wide text-violet-500 mb-0.5">
                                      Will be sent — {langLabel(d.targetLanguage as string)}
                                      {stale ? ' · edited since; click Show translation again' : ''}
                                    </div>
                                    <div className="whitespace-pre-wrap">{p.translated}</div>
                                  </div>
                                );
                              })()}
                            </div>
                          )}
                          <div className="mt-2 flex items-center gap-2 justify-end">
                            <button
                              onClick={() => dismissDraft(d.beds24MessageId)}
                              disabled={Boolean(busy) || !role || !canMutate(role, "transactions")}
                              className="text-xs px-3 py-1.5 rounded bg-white border border-slate-300 text-slate-700 font-medium hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              {busy === 'dismissing' ? 'Dismissing…' : 'Dismiss'}
                            </button>
                            <button
                              onClick={() => {
                                const p = previewTx[d.beds24MessageId];
                                const sendChecked =
                                  d.draftLanguage === 'cs' &&
                                  !!d.targetLanguage &&
                                  d.targetLanguage.toLowerCase() !== 'cs' &&
                                  !!p &&
                                  typeof p === 'object' &&
                                  p.czech === editedText;
                                if (sendChecked) {
                                  approveDraft(d.beds24MessageId, (p as { translated: string }).translated, true, editedText);
                                } else {
                                  approveDraft(d.beds24MessageId, editedText, false, editedText);
                                }
                              }}
                              disabled={Boolean(busy) || !editedText.trim() || !role || !canMutate(role, "transactions")}
                              className="text-xs px-3 py-1.5 rounded bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-50"
                            >
                              {busy === 'sending'
                                ? 'Sending…'
                                : editedText.trim() === d.draftText.trim()
                                  ? 'Approve & send'
                                  : 'Send edited reply'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ── Section B: Unread `other` messages — operator handles ── */}
              {pendingOthers.length > 0 && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 overflow-hidden">
                  <div className="px-4 py-2 bg-indigo-100/60 border-b border-indigo-200 flex items-center gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-indigo-800">
                      Unread messages
                    </span>
                    <span className="text-[11px] text-indigo-600">
                      {pendingOthers.length} {pendingOthers.length === 1 ? "message" : "messages"} for the operator to handle
                    </span>
                  </div>
                  <div className="divide-y divide-indigo-100">
                    {pendingOthers.map((o) => {
                      const matching = reservations.find((r) => r.reservationNumber === o.reservationNumber);
                      const guestName = matching
                        ? `${matching.firstName} ${matching.lastName}`.trim()
                        : o.reservationNumber;
                      const room = matching?.room ?? "—";
                      const hasDraft = Boolean(o.draftText);
                      const editedText = draftEdits[o.beds24MessageId] ?? o.draftText;
                      const busy = draftBusy[o.beds24MessageId];
                      return (
                        <div key={o.beds24MessageId} className="px-4 py-3">
                          <div className="flex items-center justify-between gap-3 mb-2">
                            <div className="flex items-center gap-2 text-xs">
                              <span className="font-medium text-indigo-900">{guestName}</span>
                              <span className="text-indigo-600">·</span>
                              <span className="text-indigo-700">{room}</span>
                              {o.language && (
                                <>
                                  <span className="text-indigo-600">·</span>
                                  <span className="text-indigo-600 text-[11px]">{o.language}</span>
                                </>
                              )}
                            </div>
                            {matching && (
                              <button
                                onClick={() => { setSelectedReservation(matching); }}
                                className="text-[11px] text-indigo-700 hover:text-indigo-900 underline"
                              >
                                Open thread
                              </button>
                            )}
                          </div>
                          <div className="text-[13px] text-indigo-900 mb-1 italic">
                            <span className="text-indigo-600 not-italic font-medium mr-1">Guest:</span>
                            {o.guestMessageText}
                          </div>
                          <PanelCzech entry={panelTx[`${o.beds24MessageId}:guest`]} tone="indigo" />
                          {hasDraft ? (
                            <>
                              <div className="text-[10px] text-indigo-600 uppercase tracking-wide mb-1">
                                Suggested starting point (AI)
                              </div>
                              <textarea
                                value={editedText}
                                onChange={(e) =>
                                  setDraftEdits((prev) => ({ ...prev, [o.beds24MessageId]: e.target.value }))
                                }
                                rows={Math.min(8, Math.max(3, editedText.split('\n').length + 1))}
                                className="w-full text-sm bg-white border border-indigo-200 rounded p-2 text-indigo-900 focus:outline-none focus:ring-2 focus:ring-indigo-300"
                                disabled={Boolean(busy)}
                              />
                              <PanelCzech
                                entry={panelTx[`${o.beds24MessageId}:draft`]}
                                tone="indigo"
                                onRefresh={() => translatePanel(`${o.beds24MessageId}:draft`, editedText)}
                              />
                            </>
                          ) : (
                            <textarea
                              value={draftEdits[o.beds24MessageId] ?? ''}
                              onChange={(e) =>
                                setDraftEdits((prev) => ({ ...prev, [o.beds24MessageId]: e.target.value }))
                              }
                              placeholder="Type a reply…"
                              rows={3}
                              className="w-full text-sm bg-white border border-indigo-200 rounded p-2 text-indigo-900 focus:outline-none focus:ring-2 focus:ring-indigo-300"
                              disabled={Boolean(busy)}
                            />
                          )}
                          <div className="mt-2 flex items-center gap-2 justify-end">
                            <button
                              onClick={() => dismissDraft(o.beds24MessageId)}
                              disabled={Boolean(busy) || !role || !canMutate(role, "transactions")}
                              className="text-xs px-3 py-1.5 rounded bg-white border border-slate-300 text-slate-700 font-medium hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              {busy === 'dismissing' ? 'Dismissing…' : 'Dismiss'}
                            </button>
                            <button
                              onClick={() => {
                                const text = draftEdits[o.beds24MessageId] ?? o.draftText ?? '';
                                approveDraft(o.beds24MessageId, text);
                              }}
                              disabled={
                                Boolean(busy) ||
                                !(draftEdits[o.beds24MessageId] ?? o.draftText ?? '').trim() ||
                                !role ||
                                !canMutate(role, "transactions")
                              }
                              className="text-xs px-3 py-1.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                            >
                              {busy === 'sending' ? 'Sending…' : 'Send reply'}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ── Fallback: unread bookings the auto-reply pipeline hasn't picked up yet ── */}
              {(() => {
                const pendingBookingIds = new Set<number>([
                  ...pendingDrafts.map((d) => d.bookingId),
                  ...pendingOthers.map((o) => o.bookingId),
                ]);
                const unprocessed = unreadBookings.filter((b) => !pendingBookingIds.has(b.bookingId));
                if (unprocessed.length === 0) return null;
                return (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
                    <div className="px-4 py-2 bg-slate-100 border-b border-slate-200 flex items-center gap-2">
                      <span className="text-xs font-semibold uppercase tracking-wide text-slate-700">
                        Unprocessed unread
                      </span>
                      <span className="text-[11px] text-slate-500">
                        not yet picked up by the auto-reply pipeline
                      </span>
                    </div>
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-slate-200">
                          {["Guest", "Room", "Last message", "Activity"].map((h) => (
                            <th key={h} className="px-4 py-2 text-xs font-medium text-slate-600 uppercase tracking-wide text-left">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {unprocessed.map((u) => {
                          const matchingReservation = reservations.find(
                            (r) => r.reservationNumber === `BH-${u.bookingId}`,
                          );
                          const guestName = matchingReservation
                            ? `${matchingReservation.firstName} ${matchingReservation.lastName}`.trim()
                            : `BH-${u.bookingId}`;
                          const room = matchingReservation?.room ?? "—";
                          const arrivedMs = new Date(u.latestMessageTime).getTime();
                          const ageMin = Math.max(0, Math.round((Date.now() - arrivedMs) / 60_000));
                          const ageLabel =
                            ageMin < 1 ? "just now"
                            : ageMin < 60 ? `${ageMin} min ago`
                            : ageMin < 24 * 60 ? `${Math.round(ageMin / 60)}h ago`
                            : `${Math.round(ageMin / 60 / 24)}d ago`;
                          return (
                            <tr
                              key={u.bookingId}
                              className="cursor-pointer hover:bg-slate-100"
                              onClick={() => {
                                if (matchingReservation) {
                                  setSelectedReservation(matchingReservation);
                                  setUnreadPanelOpen(false);
                                }
                              }}
                            >
                              <td className="px-4 py-2 font-medium text-slate-800 whitespace-nowrap">{guestName}</td>
                              <td className="px-4 py-2 text-slate-600 text-xs whitespace-nowrap">{room}</td>
                              <td className="px-4 py-2 text-slate-700 max-w-md">
                                <div className="line-clamp-2">{u.latestMessage}</div>
                                {u.unreadCount > 1 && (
                                  <div className="text-[11px] text-slate-500 mt-0.5">
                                    +{u.unreadCount - 1} more unread
                                  </div>
                                )}
                              </td>
                              <td className="px-4 py-2 text-slate-500 text-xs whitespace-nowrap">{ageLabel}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Scheduled payment links that need the operator (not sent / unpaid after reminder / failed) */}
      {scheduledLinkAlerts.length > 0 && (
        <div className="mb-3">
          <ScheduledLinkAlertsPill
            links={scheduledLinkAlerts}
            open={scheduledAlertOpen}
            onToggle={() => setScheduledAlertOpen((o) => !o)}
          />
          {scheduledAlertOpen && (
            <div className="mt-2 rounded-lg border border-rose-200 bg-white divide-y divide-rose-50 overflow-hidden">
              {scheduledLinkAlerts.map((l) => (
                <ScheduledLinkRow
                  key={l.id}
                  link={l}
                  onChanged={() => fetchReservations()}
                  onOpenReservation={(rn) => {
                    const r = reservations.find((x) => x.reservationNumber === rn);
                    if (r) { setSelectedReservation(r); setScheduledAlertOpen(false); }
                  }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Unpaid additional payments pill */}
      {unpaidAdditionalPayments.length > 0 && (
        <div className="mb-3">
          <button
            onClick={() => setPaymentAlertOpen((o) => !o)}
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700 text-sm font-medium hover:bg-amber-100 transition-colors"
          >
            <svg className="w-3.5 h-3.5 shrink-0 animate-pulse" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            {unpaidAdditionalPayments.length} unpaid additional {unpaidAdditionalPayments.length === 1 ? "payment" : "payments"}
            <svg
              className={`w-3.5 h-3.5 transition-transform ${paymentAlertOpen ? "rotate-180" : ""}`}
              fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {paymentAlertOpen && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-amber-200">
                    {["Guest", "Reservation", "Description", "Amount", "Sent"].map((h) => (
                      <th key={h} className="px-4 py-2 text-xs font-medium text-amber-700 uppercase tracking-wide text-left">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-amber-100">
                  {unpaidAdditionalPayments.map(({ reservation, payment }) => (
                    <tr
                      key={payment.id}
                      className="hover:bg-amber-100 cursor-pointer"
                      onClick={() => { setSelectedReservation(reservation); setPaymentAlertOpen(false); }}
                    >
                      <td className="px-4 py-2 font-medium text-amber-900 whitespace-nowrap">
                        {reservation.firstName} {reservation.lastName}
                      </td>
                      <td className="px-4 py-2 text-amber-700 text-xs whitespace-nowrap">{payment.reservationNumber}</td>
                      <td className="px-4 py-2 text-amber-700">{payment.description}</td>
                      <td className="px-4 py-2 text-amber-900 font-medium whitespace-nowrap">
                        {payment.amountCzk.toLocaleString("cs-CZ")} Kč
                      </td>
                      <td className="px-4 py-2 text-amber-600 text-xs whitespace-nowrap">
                        {payment.createdAt.slice(0, 10)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Search + Filters */}
      <div className="space-y-3 mb-5">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search by reservation #, guest name, email, or phone..."
          className="w-full border border-gray-200 rounded-lg px-4 py-2.5 text-sm text-gray-800 placeholder-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white shadow-sm"
        />
        <FilterPanel filters={filters} onChange={setFilters} />
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-12 rounded-lg bg-gray-100 animate-pulse" />
          ))}
        </div>
      ) : (
        <PayLaterStatusContext.Provider value={payLaterStatuses}>
          <ReservationTable
            reservations={filtered}
            allReservations={reservations}
            unreadBookingIds={unreadBookingIds}
            onRowClick={setSelectedReservation}
          />
        </PayLaterStatusContext.Provider>
      )}

      {/* Drawer */}
      <ReservationDrawer
        reservation={selectedReservation}
        allReservations={reservations}
        unreadBookingIds={unreadBookingIds}
        onClose={() => setSelectedReservation(null)}
        onUpdate={handleUpdate}
        // Also the drawer's post-room-move refresh, so a new move notice shows
        // in the alert bar without waiting for the poll.
        onPaymentCreated={() => { fetchReservations(); fetchRoomMoves(); }}
        saveStatus={saveStatus}
        onStayLink={(earlier, later, action) => handleStayLink(earlier, later, action)}
        onOpenReservation={setSelectedReservation}
        onOpenForm={openReservationForm}
        errands={errandsSnapshot}
      />

      {reservationForms.map((f) => (
        <ReservationForm
          key={reservationFormId(f.kind, f.reservationNumber)}
          kind={f.kind}
          reservation={reservations.find((r) => r.reservationNumber === f.reservationNumber) ?? f.snapshot}
          linkedStay={stayChainByRes.get(f.reservationNumber)?.members}
          onClose={() => closeReservationForm(f.kind, f.reservationNumber)}
          onChanged={() => { fetchReservations(); fetchRoomMoves(); }}
        />
      ))}

      {/* Create booking modal */}
      {showCreateModal && (
        <CreateBookingModal
          reservations={reservations}
          onClose={() => setShowCreateModal(false)}
          onCreated={() => {
            setShowCreateModal(false);
            fetchReservations({ fullSync: true });
          }}
        />
      )}

      {/* Blackout modal — close a room for a date range without a reservation */}
      {showBlackoutModal && (
        <BlackoutModal
          onClose={() => setShowBlackoutModal(false)}
          onCreated={() => {
            setShowBlackoutModal(false);
            fetchReservations();
          }}
        />
      )}

      {/* No check-in/out modal: restrict arrivals/departures without closing
          nights, or modify one from the Stay Restrictions panel. Keyed so
          switching between restrictions starts from that one's values. */}
      {showRestrictionModal && (
        <StayRestrictionModal
          key={editingRestriction?.id ?? "new"}
          editing={editingRestriction}
          onClose={() => { setShowRestrictionModal(false); setEditingRestriction(null); }}
          onCreated={() => {
            setShowRestrictionModal(false);
            setEditingRestriction(null);
            fetchRestrictions();
          }}
        />
      )}

      {/* Manual payment link modal */}
      {showPaymentModal && (
        <PaymentLinkModal
          reservations={reservations.map((r) => ({
            reservationNumber: r.reservationNumber,
            guestName: [r.firstName, r.lastName].filter(Boolean).join(' '),
            email: r.additionalEmail || r.invoiceData?.billingEmail || undefined,
            phone: r.phone,
            checkIn: r.checkInDate,
            checkOut: r.checkOutDate,
          }))}
          onPaymentCreated={fetchReservations}
          onClose={() => setShowPaymentModal(false)}
        />
      )}

      {/* Price check modal */}
      {showStayRequest && (
        <StayRequestModal reservations={reservations} onClose={() => setShowStayRequest(false)} />
      )}

      {showPriceCheck && (
        <PriceCheckModal onClose={() => setShowPriceCheck(false)} />
      )}

      {/* Mass guest messaging (broadcast) */}
      {showMassMessageModal && (
        <MassMessageModal
          reservations={reservations}
          onClose={() => setShowMassMessageModal(false)}
        />
      )}

      {/* Stand-alone translator for WhatsApp / email messages */}
      {showTranslate && <TranslateModal onClose={() => setShowTranslate(false)} />}

      {/* Pay later: mode switch + every scheduled card charge */}
      {showPayLater && (
        <PayLaterOverview
          onClose={() => setShowPayLater(false)}
          onOpen={(rn) => {
            const r = reservations.find((x) => x.reservationNumber === rn);
            if (r) setSelectedReservation(r);
          }}
        />
      )}

      {/* Operator-to-operator notification / general task */}
      {showNotificationForm && (
        <CreateNotificationModal
          users={team?.users ?? []}
          me={team?.me ?? ""}
          onClose={() => setShowNotificationForm(false)}
          onCreated={fetchTeam}
        />
      )}
      {showGeneralTaskForm && (
        <GeneralTaskModal
          users={team?.users ?? []}
          me={team?.me ?? ""}
          onClose={() => setShowGeneralTaskForm(false)}
          onCreated={fetchTeam}
        />
      )}

      {/* Create voucher modal */}
      {showVoucherModal && (
        <CreateVoucherModal
          reservations={reservations.map((r) => ({
            reservationNumber: r.reservationNumber,
            guestName: [r.firstName, r.lastName].filter(Boolean).join(' '),
            email: r.additionalEmail || r.invoiceData?.billingEmail || undefined,
            phone: r.phone,
            checkIn: r.checkInDate,
            checkOut: r.checkOutDate,
          }))}
          onVoucherCreated={fetchReservations}
          onClose={() => setShowVoucherModal(false)}
        />
      )}
    </div>
  );
}
