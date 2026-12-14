'use client';
import { useState, useMemo, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Reservation, Channel, PaymentStatus, IssueCategory } from "@/types/reservation";
import type { AdditionalPayment } from "@/types/additionalPayment";
import Badge, { GoogleWordmark } from "@/components/shared/Badge";
import { formatDate, formatCurrency } from "@/utils/formatters";
import { getEffectiveFlags } from "@/utils/flagUtils";
import { computeStayStatus } from "@/utils/stayStatus";
import { countryCodeToFlag } from "@/utils/nationalityUtils";
import { roomChipClasses } from "@/utils/roomVisuals";
import { stayChainIndex, type StayChain } from "@/utils/stayChains";
import { StayLinkBadge } from "./StayLinks";
import { usePayLaterBadge } from "./payLaterStatus";
import { isFullyRefunded } from "@/utils/reservationRevenue";
import { effectiveRateType, rateChipClasses, RATE_TYPE_SHORT } from "@/utils/rateType";
import {
  freeCancelDaysLeft,
  cancellationTone,
  cancellationChipClasses,
  cancellationShortLabel,
  cancellationSummary,
} from "@/utils/cancellationPolicy";
import { pragueToday } from "@/utils/periodUtils";
import { autoRatePerks, effectiveRatePerks, hasAnyPerk, EARLY_CHECKIN_TIME, LATE_CHECKOUT_TIME } from "@/utils/ratePerks";
import { ratingSmiley, effectiveRating, formatRating } from "@/utils/rating";
import { shouldBlinkGuestNote, isGuestNoteDismissed } from "@/utils/guestNote";

type SortField =
  | keyof Pick<
      Reservation,
      | "reservationNumber"
      | "firstName"
      | "channel"
      | "room"
      | "checkInDate"
      | "checkOutDate"
      | "reservationDate"
      | "numberOfNights"
      | "price"
      | "paymentStatus"
      | "rateType"
    >
  | "stayStatus"
  | "freeCancel";

const STAY_STATUS_PRIORITY: Record<string, number> = {
  "checking-in": 0,
  "in-house": 1,
  "checking-out-today": 2,
  "arriving-tomorrow": 3,
  "checking-out-tomorrow": 4,
  "arriving-in-x-days": 5,
};

function stayStatusPriority(res: Reservation, allReservations: Reservation[]): number {
  const statuses = computeStayStatus(res, allReservations);
  if (statuses.length === 0) return 99;
  return Math.min(...statuses.map((s) => STAY_STATUS_PRIORITY[s] ?? 99));
}

interface ReservationTableProps {
  reservations: Reservation[];
  allReservations: Reservation[];
  unreadBookingIds: Set<number>;
  onRowClick: (reservation: Reservation) => void;
}

const PAGE_SIZE = 10;

function channelBadgeVariant(channel: Channel) {
  if (channel === "Booking.com")  return "booking-com";   // BCom brand blue
  if (channel === "Airbnb")       return "airbnb";        // Airbnb Rausch red
  if (channel === "Google")       return "google";        // white chip, Google wordmark colours
  if (channel === "Direct-Phone") return "green";         // green
  if (channel === "Direct-Web")   return "green-light";   // mint/light green
  if (channel === "Corporate")    return "green-dark";    // dark green
  return "gray";                                          // legacy "Direct" — neutral
}

function channelBadgeLabel(channel: Channel): ReactNode {
  if (channel === "Google") return <GoogleWordmark />;
  if (channel === "Corporate") return "🏢 Corporate";
  return channel;
}

function paymentBadgeVariant(status: PaymentStatus) {
  if (status === "Unpaid") return "red";
  if (status === "Partially Paid") return "amber";
  if (status === "Paid") return "green";
  return "gray";
}

/**
 * A cancelled booking's price: muted (it isn't revenue), with the fee the guest
 * still pays under it when one is recorded. Beds24 zeroes most cancelled
 * channel bookings — the tooltip says where the shown value came from.
 */
function PriceCell({ res, align }: { res: Reservation; align: "start" | "end" }) {
  if (!res.isCancelled || res.nonArrival) return <>{formatCurrency(res.price)}</>;
  const fee = res.cancellationFee?.amountCzk ?? 0;
  const rec = res.priceRecovery;
  const title = rec
    ? `Cancelled. Beds24 now shows ${formatCurrency(rec.beds24PriceCzk)}; this is ${
        rec.source === "snapshot"
          ? "the price before the cancellation, as last synced"
          : rec.approximate
            ? "estimated from Beds24's rate text (shortened on a long stay)"
            : "read back from Beds24's rate text"
      }.`
    : "Cancelled";
  return (
    <span
      className={`inline-flex flex-col leading-tight ${align === "end" ? "items-end" : "items-start"}`}
      title={`${title}${fee > 0 ? ` Fee retained: ${formatCurrency(fee)} (counted in revenue).` : " Not counted in revenue."}`}
    >
      <span className="text-gray-400 font-normal">
        {rec?.approximate ? "≈ " : ""}
        {formatCurrency(res.price)}
      </span>
      {fee > 0 && <span className="text-[11px] text-amber-700 font-medium">fee {formatCurrency(fee)}</span>}
    </span>
  );
}

/** Status badge for a cancelled booking — non-arrival, or cancelled (+ fee retained). */
function CancelledStatusBadges({ res }: { res: Reservation }) {
  if (res.nonArrival) return <Badge variant="purple" size="xs">🚨 Non-arrival</Badge>;
  if (!res.isCancelled) return null;
  return (
    <>
      <Badge variant="red" size="xs">🚫 Cancelled</Badge>
      {(res.cancellationFee?.amountCzk ?? 0) > 0 && (
        <span title="The guest still pays a cancellation fee — counted in revenue">
          <Badge variant="amber" size="xs">💰 Fee retained</Badge>
        </span>
      )}
    </>
  );
}

/** The refund flag's text: "Fully refunded" once the whole price went back, otherwise the amount. */
function refundChipLabel(res: Reservation): string {
  return isFullyRefunded(res)
    ? "Fully refunded"
    : `Refunded ${Math.round(res.platformRefund?.amountCzk ?? 0).toLocaleString("cs-CZ")} Kč`;
}

/** The payment badge — "Pay later" / "Pay failed" instead of "Unpaid" for a pay-later booking. */
function PaymentBadge({ res }: { res: Reservation }) {
  const effective = res.paymentStatusOverride ?? res.paymentStatus;
  const payLater = usePayLaterBadge(res.reservationNumber, effective);
  // The guest got everything back: "Paid" would mislead. A manual override still wins.
  if (!res.paymentStatusOverride && isFullyRefunded(res)) {
    return (
      <span title={`Fully refunded: ${refundChipLabel(res)}`}>
        <Badge variant="coral" size="xs">Refunded</Badge>
      </span>
    );
  }
  if (payLater) {
    return (
      <span title={payLater.title}>
        <Badge variant={payLater.variant} size="xs">{payLater.label}</Badge>
      </span>
    );
  }
  return <Badge variant={paymentBadgeVariant(effective)} size="xs">{effective}</Badge>;
}

type SortDir = "asc" | "desc";

function SortIcon({
  field,
  sortField,
  sortDir,
}: {
  field: string;
  sortField: string;
  sortDir: SortDir;
}) {
  if (field !== sortField) {
    return (
      <svg
        className="w-3.5 h-3.5 text-gray-300 ml-1 inline"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M7 16V4m0 0L3 8m4-4l4 4M17 8v12m0 0l4-4m-4 4l-4-4"
        />
      </svg>
    );
  }
  return sortDir === "asc" ? (
    <svg
      className="w-3.5 h-3.5 text-indigo-600 ml-1 inline"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
    </svg>
  ) : (
    <svg
      className="w-3.5 h-3.5 text-indigo-600 ml-1 inline"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </svg>
  );
}

// ── Issue category config (icons + colours for table badges) ─────────────────
const CAT_CFG: Record<IssueCategory, { bg: string; icon: React.ReactNode }> = {
  problem: {
    bg: "bg-red-500",
    icon: <span className="font-bold text-[10px] leading-none">!</span>,
  },
  repair: {
    bg: "bg-amber-700",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="3" strokeWidth={2.5} />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
          d="M12 3v3m0 12v3m9-9h-3M6 12H3" />
      </svg>
    ),
  },
  invoice: {
    bg: "bg-amber-500",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
          d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
      </svg>
    ),
  },
  cleaning: {
    bg: "bg-blue-500",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
          d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
      </svg>
    ),
  },
  special: {
    bg: "bg-purple-500",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
          d="M12 8v13m0-13V6a2 2 0 112 2h-2zm0 0V5.5A2.5 2.5 0 109.5 8H12zm-7 4h14M5 12a2 2 0 110-4h14a2 2 0 110 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7" />
      </svg>
    ),
  },
  facility: {
    bg: "bg-slate-500",
    icon: <span className="font-bold text-[10px] leading-none">!</span>,
  },
  // Distinct from "problem" — these are guest-driven REQUESTS, not host
  // problems. Teal = early arrival (going UP into the apartment sooner),
  // orange = late departure (staying past the deadline).
  earlyCheckin: {
    bg: "bg-teal-500",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        {/* Clock face with an up-arrow indicating "earlier" */}
        <circle cx="12" cy="12" r="9" strokeWidth={2.5} />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 7v5l3 2" />
      </svg>
    ),
  },
  lateCheckout: {
    bg: "bg-orange-500",
    icon: (
      <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        {/* Hourglass — visually distinct from the early-checkin clock */}
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
          d="M6 3h12M6 21h12M8 3v3a4 4 0 008 0V3M8 21v-3a4 4 0 018-0v3" />
      </svg>
    ),
  },
};

// Human-readable header rendered as the first tooltip line so the
// operator always sees what the badge stands for, even when an Issue has
// no free-text note (e.g. an early-checkin request added by category alone).
const CATEGORY_TOOLTIP_LABEL: Record<IssueCategory, string> = {
  problem: "Issue",
  repair: "Repair",
  invoice: "Invoice task",
  cleaning: "Mid-stay cleaning",
  special: "Errand for the cleaner",
  facility: "Room task — facility",
  earlyCheckin: "Early check-in request",
  lateCheckout: "Late checkout request",
};

// Renders a coloured badge with a CSS-hover tooltip showing the category
// label and any optional free-text notes below.
function IssueBadge({ category, texts }: { category: IssueCategory; texts: string[] }) {
  const { bg, icon } = CAT_CFG[category];
  const label = CATEGORY_TOOLTIP_LABEL[category];
  const notes = texts.map((t) => t?.trim()).filter((t): t is string => !!t);
  return (
    <span className="relative group/badge inline-flex">
      <span
        className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-white animate-pulse ${bg}`}
      >
        {icon}
      </span>
      {/* Tooltip */}
      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover/badge:flex flex-col gap-0.5 z-30 min-w-[160px] max-w-[240px]">
        <span className="bg-gray-900 text-white text-[11px] rounded px-2.5 py-1.5 shadow-lg whitespace-normal">
          <span className="block font-semibold">{label}</span>
          {notes.map((t, i) => (
            <span key={i} className="block text-gray-200 mt-1">{t}</span>
          ))}
        </span>
        <span className="self-center border-4 border-transparent border-t-gray-900 w-0 h-0" />
      </span>
    </span>
  );
}

/**
 * Saved-note badge. Notes aren't alerts, so unlike IssueBadge this one doesn't
 * pulse and uses a neutral slate chip rather than one of the issue colours —
 * but it borrows the same hover tooltip so the operator can read the note
 * without opening the drawer.
 */
function NoteBadge({ text }: { text: string }) {
  return (
    <span className="relative group/note inline-flex">
      <span className="inline-flex items-center justify-center w-5 h-5 rounded-full text-white bg-slate-700">
        <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
            d="M9 12h6m-6 4h4m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      </span>
      {/* Tooltip */}
      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover/note:flex flex-col gap-0.5 z-30 min-w-[160px] max-w-[280px]">
        <span className="bg-gray-900 text-white text-[11px] rounded px-2.5 py-1.5 shadow-lg whitespace-pre-wrap break-words text-left">
          <span className="block font-semibold">Note</span>
          <span className="block text-gray-200 mt-1">{text}</span>
        </span>
        <span className="self-center border-4 border-transparent border-t-gray-900 w-0 h-0" />
      </span>
    </span>
  );
}

/**
 * What the guest typed on the web booking form (Reservation.guestNote).
 * Deliberately louder than NoteBadge: it's a request someone has to act on
 * (a cot, parking, an early arrival). Hover shows the note; a click pins it
 * open so it can be read on touch screens and selected to copy. The click
 * doesn't reach the row, so it never opens the drawer.
 *
 * The note renders in a portal with fixed positioning: the desktop table sits
 * in an overflow-x-auto box that would clip a normal absolute tooltip, and the
 * Status column is the right-most one.
 */
const GUEST_NOTE_WIDTH = 300;

function GuestNoteBadge({ res }: { res: Reservation }) {
  const [hover, setHover] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean; width: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const open = hover || pinned;

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(GUEST_NOTE_WIDTH, window.innerWidth - 16);
      const left = Math.min(Math.max(8, r.left + r.width / 2 - width / 2), window.innerWidth - width - 8);
      const above = r.top > window.innerHeight / 2; // open towards the roomier side
      setPos({ left, top: above ? r.top - 6 : r.bottom + 6, above, width });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (!pinned) return;
    const close = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!btnRef.current?.contains(t) && !popRef.current?.contains(t)) setPinned(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [pinned]);

  const text = res.guestNote?.trim();
  // Marked handled in the drawer → the tag goes away entirely.
  if (!text || isGuestNoteDismissed(res)) return null;
  const blink = shouldBlinkGuestNote(res, pragueToday());

  return (
    <span className="relative inline-flex">
      <button
        ref={btnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setPinned((p) => !p);
        }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        aria-expanded={pinned}
        aria-label="Guest note from the web booking"
        className={`relative inline-flex items-center gap-1 rounded-full bg-rose-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm hover:bg-rose-700 ${
          blink ? "motion-safe:animate-pulse" : ""
        }`}
      >
        {blink && (
          <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75 motion-safe:animate-ping" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-300" />
          </span>
        )}
        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
            d="M8 10h8M8 14h5m-7 6l-3 1 1-3.5A8.5 8.5 0 1112 20.5a8.6 8.6 0 01-4-1z" />
        </svg>
        Guest note
      </button>
      {open && pos &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label="Guest note"
            // Portals still bubble React events to the row — keep clicks here.
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              left: pos.left,
              top: pos.top,
              width: pos.width,
              transform: pos.above ? "translateY(-100%)" : undefined,
            }}
            className={`z-[60] rounded-md bg-gray-900 px-3 py-2 text-left text-[12px] leading-snug text-white shadow-xl ring-1 ring-black/10 whitespace-pre-wrap break-words ${
              pinned ? "select-text cursor-text" : "pointer-events-none"
            }`}
          >
            <span className="flex items-center justify-between gap-2 font-semibold text-rose-300">
              Guest note · web booking
              {pinned && (
                <button
                  type="button"
                  onClick={() => setPinned(false)}
                  aria-label="Close guest note"
                  className="text-gray-400 hover:text-white"
                >
                  ✕
                </button>
              )}
            </span>
            <span className="mt-1 block text-gray-100">{text}</span>
          </div>,
          document.body,
        )}
    </span>
  );
}

/**
 * "+1" after the lead guest's name when the booking records other guests (the
 * `[ADDITIONAL GUESTS: …]` line the New Booking modal writes into Beds24).
 * Hover lists them — same tooltip pattern as the note badge.
 */
function AdditionalGuestsChip({ names }: { names?: string[] }) {
  if (!names || names.length === 0) return null;
  return (
    <span className="relative group/guests inline-flex ml-1 align-middle">
      <span className="inline-flex items-center rounded-full bg-gray-100 px-1.5 text-[10px] font-semibold text-gray-600">
        +{names.length}
      </span>
      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover/guests:flex flex-col gap-0.5 z-30 min-w-[140px] max-w-[280px]">
        <span className="bg-gray-900 text-white text-[11px] rounded px-2.5 py-1.5 shadow-lg whitespace-pre-wrap break-words text-left">
          <span className="block font-semibold">Also on this booking</span>
          <span className="block text-gray-200 mt-1">{names.join('\n')}</span>
        </span>
        <span className="self-center border-4 border-transparent border-t-gray-900 w-0 h-0" />
      </span>
    </span>
  );
}

/**
 * Copy-to-clipboard affordance for the reservation number, so the operator can
 * lift it straight from the overview instead of opening the drawer. Stops the
 * click bubbling to the row (which would open the drawer) and flips to a tick
 * briefly — confirmation without a toast.
 */
function CopyResNumber({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(value).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          },
          () => {},
        );
      }}
      title={copied ? "Copied" : `Copy ${value}`}
      aria-label={`Copy reservation number ${value}`}
      className={`shrink-0 p-0.5 rounded transition-colors ${
        copied ? "text-emerald-600" : "text-gray-300 hover:text-indigo-600 hover:bg-indigo-50"
      }`}
    >
      {copied ? (
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
      )}
    </button>
  );
}

/**
 * Compact rate-perk tags (early check-in / late checkout / special treatment)
 * derived from the reservation's effective rate + operator overrides. Read-only
 * here — the operator toggles them in the drawer's Perks section.
 */
function PerkBadges({ res }: { res: Reservation }) {
  const perks = effectiveRatePerks(autoRatePerks(effectiveRateType(res), res.reservationDate, res.channel, res.paidExtras), res.perkOverrides);
  if (!hasAnyPerk(perks)) return null;
  const chip = "inline-flex items-center justify-center h-5 min-w-5 px-1 rounded-full text-white text-[10px] font-bold";
  return (
    <span className="inline-flex items-center gap-0.5">
      {perks.earlyCheckIn && (
        <span className={`${chip} bg-teal-500`} title={`Early check-in — from ${EARLY_CHECKIN_TIME}`}>↑</span>
      )}
      {perks.lateCheckout && (
        <span className={`${chip} bg-orange-500`} title={`Late checkout — until ${LATE_CHECKOUT_TIME}`}>↓</span>
      )}
      {perks.specialTreatment && (
        <span className={`${chip} bg-purple-500`} title={`Special treatment — ${perks.specialTreatment}`}>🍷</span>
      )}
    </span>
  );
}

/**
 * "Free cancel" chip — how many days the guest still has to cancel free of
 * charge. Days rather than a date, per operator preference: the actionable
 * question is "how long until this revenue is locked in", and a countdown
 * answers it without mental date arithmetic. The exact deadline, the penalty
 * and the channel's own wording live in the drawer.
 */
function FreeCancelChip({ res, today }: { res: Reservation; today: string }) {
  const policy = res.cancellationPolicy;
  const daysLeft = freeCancelDaysLeft(policy, today);
  const tone = cancellationTone(policy, daysLeft, { stayFinished: res.checkOutDate < today });
  if (tone === "unknown") {
    return <span className="text-gray-300" title="No cancellation policy available for this booking.">—</span>;
  }
  return (
    <span className={cancellationChipClasses(tone)} title={cancellationSummary(policy, daysLeft, tone)}>
      {cancellationShortLabel(tone, daysLeft)}
    </span>
  );
}

/**
 * Sort key for the Free-cancel column: fewest days left first, so whatever is
 * about to lock in floats to the top. Non-refundable sorts as "already locked"
 * and bookings without policy data sort last, never interleaved with real
 * countdowns.
 */
function freeCancelSortKey(res: Reservation, today: string): number {
  const policy = res.cancellationPolicy;
  if (!policy || policy.kind === "unknown") return Number.MAX_SAFE_INTEGER;
  if (policy.kind === "non-refundable") return -Infinity;
  return freeCancelDaysLeft(policy, today) ?? Number.MAX_SAFE_INTEGER;
}

// Renders a dollar-sign badge with hover tooltip for additional payments.
// Blinks amber when any are unpaid, otherwise muted green when all paid.
function AdditionalPaymentBadge({ payments }: { payments: AdditionalPayment[] }) {
  if (payments.length === 0) return null;
  const hasUnpaid = payments.some((p) => p.status === "unpaid");
  const bg = hasUnpaid ? "bg-amber-500" : "bg-emerald-500";
  const pulse = hasUnpaid ? "animate-pulse" : "";

  return (
    <span className="relative group/apbadge inline-flex">
      <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-white ${bg} ${pulse}`}>
        <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5}
            d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </span>
      {/* Tooltip */}
      <span className="pointer-events-none absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover/apbadge:flex flex-col gap-0.5 z-30 min-w-[180px] max-w-[260px]">
        <span className="bg-gray-900 text-white text-[11px] rounded px-2.5 py-1.5 shadow-lg whitespace-normal">
          {payments.map((p) => (
            <span key={p.id} className="block">
              {p.status === "unpaid" ? "⏳" : "✓"} {p.description} — {p.amountCzk.toLocaleString("cs-CZ")} Kč
            </span>
          ))}
        </span>
        <span className="self-center border-4 border-transparent border-t-gray-900 w-0 h-0" />
      </span>
    </span>
  );
}

// ── Mobile card ───────────────────────────────────────────────────────────────
function ReservationCard({
  res,
  allReservations,
  unreadBookingIds,
  onClick,
  stayChain,
}: {
  res: Reservation;
  allReservations: Reservation[];
  unreadBookingIds: Set<number>;
  onClick: () => void;
  stayChain?: StayChain<Reservation>;
}) {
  // Blackouts use a stripped-down card — no guest, no payment, no flags
  if (res.isBlackout) {
    return (
      <div
        onClick={onClick}
        className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 cursor-pointer hover:bg-gray-100 transition-colors"
      >
        <div className="flex items-center gap-2 mb-1.5">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-semibold uppercase tracking-wide">
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 105.636 5.636m12.728 12.728L5.636 5.636" />
            </svg>
            Blackout
          </span>
          <span className={roomChipClasses(res.room)}>{res.room}</span>
          <span className="ml-auto flex items-center gap-0.5">
            <span className="font-mono text-[11px] text-gray-400">{res.reservationNumber}</span>
            <CopyResNumber value={res.reservationNumber} />
          </span>
        </div>
        <div className="text-xs text-gray-600 mb-1">
          {formatDate(res.checkInDate)} → {formatDate(res.checkOutDate)} ·{' '}
          <span className="text-gray-400">{res.numberOfNights}n</span>
        </div>
        {res.blackoutReason && (
          <div className="text-xs text-gray-700 italic">{res.blackoutReason}</div>
        )}
        {res.blackoutCreatedBy && (
          <div className="text-[11px] text-gray-400 mt-0.5">by {res.blackoutCreatedBy}</div>
        )}
      </div>
    );
  }

  const effectiveFlags = getEffectiveFlags(res, allReservations);
  const stayStatuses = computeStayStatus(res, allReservations);
  const nationalityFlag = countryCodeToFlag(res.nationality);
  const emoji = ratingSmiley(res);
  const rating = effectiveRating(res);
  const beds24Id = parseInt(res.reservationNumber.slice(3));
  const hasUnread = unreadBookingIds.has(beds24Id);
  const isNew =
    res.bookingTimestamp &&
    Date.now() - new Date(res.bookingTimestamp).getTime() < 24 * 60 * 60 * 1000;
  const hasUnresolvedIssues = (res.issues ?? []).some((i) => !i.resolved);

  return (
    <div
      onClick={onClick}
      className="rounded-lg border border-gray-200 bg-white px-4 py-3 cursor-pointer hover:bg-indigo-50 hover:border-indigo-200 transition-colors active:bg-indigo-100"
    >
      {/* Row 1: Guest name + indicators */}
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-base leading-none">{nationalityFlag}</span>
          <span className={`font-semibold truncate ${res.isCancelled ? 'line-through text-gray-400' : 'text-gray-900'}`}>
            {res.firstName} {res.lastName}
          </span>
          <AdditionalGuestsChip names={res.additionalGuests} />
          {emoji && (
            <span
              className="flex items-center gap-0.5 shrink-0"
              title={rating ? `${rating.channel ?? rating.source} review` : res.ratingStatus}
            >
              <span className="text-base leading-none">{emoji}</span>
              {rating && (
                <span className="text-xs font-medium text-gray-500 tabular-nums">
                  {formatRating(rating)}
                </span>
              )}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isNew && (
            <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500 text-white animate-pulse">
              New
            </span>
          )}
          <AdditionalPaymentBadge payments={res.additionalPayments ?? []} />
          {([] as IssueCategory[])
            .concat(...(Object.keys(CAT_CFG) as IssueCategory[]).map((cat) =>
              (res.issues ?? []).filter((i) => !i.resolved && (i.category ?? "problem") === cat).length > 0
                ? [cat] : []
            ))
            .map((cat) => (
              <IssueBadge
                key={cat}
                category={cat}
                texts={(res.issues ?? [])
                  .filter((i) => !i.resolved && (i.category ?? "problem") === cat)
                  .map((i) => i.text)}
              />
            ))}
          <GuestNoteBadge res={res} />
          {res.notes?.trim() && <NoteBadge text={res.notes.trim()} />}
          {hasUnread && (
            <span
              className="relative inline-flex items-center justify-center w-5 h-5 rounded-full bg-indigo-600 text-white"
              title="Unread message"
            >
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                  d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                />
              </svg>
              <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-500" />
              </span>
            </span>
          )}
        </div>
      </div>

      {/* Row 2: Room · channel · res# */}
      <div className="flex items-center gap-2 mb-1.5 flex-wrap">
        <span className={roomChipClasses(res.room)}>{res.room}</span>
        {res.isUnallocatedVR && (
          <span title="Beds24 couldn't allocate a physical room — assign manually in Beds24">
            <Badge variant="amber-filled" size="xs">
              ⚠ Room unassigned
            </Badge>
          </span>
        )}
        <Badge variant={channelBadgeVariant(res.channel)} size="xs">{channelBadgeLabel(res.channel)}</Badge>
        <StayLinkBadge chain={stayChain} />
        <span className="ml-auto flex items-center gap-0.5">
          <span className={`font-mono text-[11px] text-gray-400 ${res.isCancelled ? 'line-through' : ''}`}>{res.reservationNumber}</span>
          <CopyResNumber value={res.reservationNumber} />
        </span>
      </div>

      {/* Row 3: Dates */}
      <div className="flex items-center gap-1.5 text-sm text-gray-600 mb-2">
        <span>{formatDate(res.checkInDate)}</span>
        <span className="text-gray-400">→</span>
        <span>{formatDate(res.checkOutDate)}</span>
        <span className="text-gray-400">·</span>
        <span className="text-gray-500">{res.numberOfNights}n</span>
      </div>

      {/* Row 4: Price · payment · rate */}
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-gray-900 text-sm"><PriceCell res={res} align="start" /></span>
        <div className="flex items-center gap-1">
          <PaymentBadge res={res} />
          {res.paymentStatusOverride && !res.paymentStatusOverrideAuto && (
            <span className="text-[10px] text-amber-500">M</span>
          )}
        </div>
        {(() => {
          const rt = effectiveRateType(res);
          return rt ? <span className={rateChipClasses(rt)}>{RATE_TYPE_SHORT[rt]}</span> : null;
        })()}
        {res.cancellationPolicy && <FreeCancelChip res={res} today={pragueToday()} />}
        <PerkBadges res={res} />
      </div>

      {/* Row 5: Stay status + flags (only if present) */}
      {(stayStatuses.length > 0 ||
        effectiveFlags.length > 0 ||
        res.isCancelled ||
        (res.platformRefund?.amountCzk ?? 0) > 0) && (
        <div className="flex flex-wrap gap-1 mt-2">
          <CancelledStatusBadges res={res} />
          {res.platformRefund && res.platformRefund.amountCzk > 0 && (
            <Badge variant="amber" size="xs">
              ↩︎ {refundChipLabel(res)}
            </Badge>
          )}
          {stayStatuses.map((status) => {
            if (status === "checking-in") return (
              <Badge key={status} variant="amber-filled" size="xs">Checking in</Badge>
            );
            if (status === "arriving-tomorrow") return (
              <Badge key={status} variant="amber" size="xs">Arriving Tomorrow</Badge>
            );
            if (status === "arriving-in-x-days") {
              const today = new Date().toISOString().slice(0, 10);
              const days = Math.round(
                (new Date(res.checkInDate).getTime() - new Date(today).getTime()) / 86_400_000
              );
              return <Badge key={status} variant="gray" size="xs">In {days} days</Badge>;
            }
            if (status === "in-house") return (
              <Badge key={status} variant="green-filled" size="xs">🏠 {res.room}</Badge>
            );
            if (status === "checking-out-today") return (
              <Badge key={status} variant="orange" size="xs">🚪 Today</Badge>
            );
            if (status === "checking-out-tomorrow") return (
              <Badge key={status} variant="orange-light" size="xs">🚪 Tomorrow</Badge>
            );
            return null;
          })}
          {effectiveFlags.map((f) => (
            <Badge
              key={f}
              variant={
                f === "VIP Customer" ? "purple"
                  : f === "Repeat Customer" ? "indigo"
                  : f === "High Value Customer" ? "gold"
                  : "red"
              }
              size="xs"
            >
              {f === "VIP Customer" ? "👑 VIP"
                : f === "Repeat Customer" ? "↩ Repeat"
                : f === "High Value Customer" ? "★ High Value"
                : "⚠ Problem"}
            </Badge>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Table ─────────────────────────────────────────────────────────────────────
export default function ReservationTable({
  reservations,
  allReservations,
  unreadBookingIds,
  onRowClick,
}: ReservationTableProps) {
  const [sortField, setSortField] = useState<SortField>("reservationDate");
  // Linked stays (utils/stayChains) need every booking, not just this page's.
  const stayIndex = useMemo(() => stayChainIndex(allReservations), [allReservations]);
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [page, setPage] = useState(1);

  function handleSort(field: SortField) {
    if (field === sortField) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
    setPage(1);
  }

  // One "today" for every countdown in the table, in the property's timezone —
  // so a row can't disagree with its neighbour across a midnight boundary.
  const today = pragueToday();

  const sorted = useMemo(() => {
    return [...reservations].sort((a, b) => {
      let cmp: number;
      if (sortField === "stayStatus") {
        cmp = stayStatusPriority(a, allReservations) - stayStatusPriority(b, allReservations);
      } else if (sortField === "freeCancel") {
        cmp = freeCancelSortKey(a, today) - freeCancelSortKey(b, today);
      } else if (sortField === "rateType") {
        // Sort by the effective rate (manual override wins); missing rates last.
        cmp = (effectiveRateType(a) ?? "~").localeCompare(effectiveRateType(b) ?? "~");
      } else {
        const av = a[sortField];
        const bv = b[sortField];
        cmp = String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [reservations, sortField, sortDir, allReservations, today]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const paginated = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const columns: { key: SortField; label: string; align?: "right" }[] = [
    { key: "reservationNumber", label: "Res. #" },
    { key: "firstName", label: "Guest" },
    { key: "channel", label: "Channel" },
    { key: "room", label: "Room" },
    { key: "reservationDate", label: "Booked" },
    { key: "checkInDate", label: "Check-in" },
    { key: "checkOutDate", label: "Check-out" },
    { key: "numberOfNights", label: "Nights", align: "right" },
    { key: "price", label: "Price", align: "right" },
    { key: "paymentStatus", label: "Payment" },
    { key: "rateType", label: "Rate" },
    { key: "freeCancel", label: "Free cancel" },
  ];

  return (
    <div>
      {/* ── Mobile: sort dropdown + cards ─────────────────────────────────── */}
      <div className="md:hidden">
        <div className="flex items-center gap-2 mb-3">
          <label className="text-xs text-gray-500 shrink-0">Sort by</label>
          <select
            value={`${sortField}:${sortDir}`}
            onChange={(e) => {
              const [f, d] = e.target.value.split(":") as [SortField, SortDir];
              setSortField(f);
              setSortDir(d);
              setPage(1);
            }}
            className="flex-1 border border-gray-200 rounded-md px-2.5 py-1.5 text-sm text-gray-700 bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
          >
            <option value="reservationDate:desc">Booked (newest first)</option>
            <option value="reservationDate:asc">Booked (oldest first)</option>
            <option value="checkInDate:asc">Check-in (soonest first)</option>
            <option value="checkInDate:desc">Check-in (latest first)</option>
            <option value="price:desc">Price (highest first)</option>
            <option value="price:asc">Price (lowest first)</option>
            <option value="stayStatus:asc">Status (most active first)</option>
            <option value="freeCancel:asc">Free cancellation (ending soonest)</option>
          </select>
        </div>
        {paginated.length === 0 ? (
          <p className="text-center text-gray-400 py-10 text-sm">
            No reservations match your filters.
          </p>
        ) : (
          <div className="space-y-2">
            {paginated.map((res) => (
              <ReservationCard
                key={res.reservationNumber}
                res={res}
                allReservations={allReservations}
                unreadBookingIds={unreadBookingIds}
                onClick={() => onRowClick(res)}
                stayChain={stayIndex.get(res.reservationNumber)}
              />
            ))}
          </div>
        )}
      </div>

      {/* ── Desktop: table ────────────────────────────────────────────────── */}
      {/* overflow-x-auto so the rightmost columns (Status / Flags) can be
          reached on narrower laptops instead of being clipped by the
          rounded border. Previously `overflow-hidden` chopped them mid-word. */}
      <div className="hidden md:block rounded-lg border border-gray-200 overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50">
            <tr>
              {columns.map((col) => (
                <th
                  key={col.key}
                  onClick={() => handleSort(col.key)}
                  className={`px-3 py-2.5 text-xs font-medium text-gray-500 uppercase tracking-wide cursor-pointer select-none whitespace-nowrap hover:bg-gray-100 transition-colors ${col.align === "right" ? "text-right" : "text-left"}`}
                >
                  {col.label}
                  <SortIcon field={col.key} sortField={sortField} sortDir={sortDir} />
                </th>
              ))}
              <th
                onClick={() => handleSort("stayStatus")}
                className="px-3 py-2.5 text-xs font-medium text-gray-500 uppercase tracking-wide cursor-pointer select-none whitespace-nowrap hover:bg-gray-100 transition-colors text-left"
              >
                Status
                <SortIcon field="stayStatus" sortField={sortField} sortDir={sortDir} />
              </th>
              <th className="px-3 py-2.5 text-xs font-medium text-gray-500 uppercase tracking-wide text-left">
                Flags
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-100">
            {paginated.length === 0 ? (
              <tr>
                <td colSpan={13} className="px-4 py-10 text-center text-gray-400 text-sm">
                  No reservations match your filters.
                </td>
              </tr>
            ) : (
              paginated.map((res) => {
                const effectiveFlags = getEffectiveFlags(res, allReservations);
                const stayStatuses = computeStayStatus(res, allReservations);
                const flag = countryCodeToFlag(res.nationality);
                const emoji = ratingSmiley(res);
                const rating = effectiveRating(res);

                const beds24Id = parseInt(res.reservationNumber.slice(3));
                const hasUnread = unreadBookingIds.has(beds24Id);

                if (res.isBlackout) {
                  return (
                    <tr
                      key={res.reservationNumber}
                      onClick={() => onRowClick(res)}
                      className="bg-gray-50 hover:bg-gray-100 cursor-pointer transition-colors text-gray-500 italic"
                    >
                      <td className="px-3 py-3 font-mono text-xs whitespace-nowrap">
                        <div className="flex items-center gap-0.5">
                          <span className="text-gray-400">{res.reservationNumber}</span>
                          <CopyResNumber value={res.reservationNumber} />
                        </div>
                      </td>
                      <td colSpan={2} className="px-3 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-semibold uppercase tracking-wide not-italic">
                            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 105.636 5.636m12.728 12.728L5.636 5.636" />
                            </svg>
                            Blackout
                          </span>
                          {res.blackoutReason && (
                            <span className="text-xs text-gray-600 truncate max-w-[200px]" title={res.blackoutReason}>
                              {res.blackoutReason}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className={roomChipClasses(res.room)}>{res.room}</span>
                      </td>
                      <td className="px-3 py-3 text-xs text-gray-400 whitespace-nowrap">
                        {res.blackoutCreatedBy ? `by ${res.blackoutCreatedBy}` : ''}
                      </td>
                      <td className="px-3 py-3 text-gray-500 whitespace-nowrap">
                        {formatDate(res.checkInDate)}
                      </td>
                      <td className="px-3 py-3 text-gray-500 whitespace-nowrap">
                        {formatDate(res.checkOutDate)}
                      </td>
                      <td className="px-3 py-3 text-gray-500 text-right whitespace-nowrap">
                        {res.numberOfNights}
                      </td>
                      <td colSpan={5} className="px-3 py-3 text-gray-300">
                        —
                      </td>
                    </tr>
                  );
                }

                return (
                  <tr
                    key={res.reservationNumber}
                    onClick={() => onRowClick(res)}
                    className="hover:bg-indigo-50 cursor-pointer transition-colors"
                  >
                    <td className="px-3 py-3 font-mono text-xs whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span className={`text-gray-500 ${res.isCancelled ? 'line-through text-gray-400' : ''}`}>{res.reservationNumber}</span>
                        <CopyResNumber value={res.reservationNumber} />
                        <StayLinkBadge chain={stayIndex.get(res.reservationNumber)} />
                        {res.bookingTimestamp &&
                          Date.now() - new Date(res.bookingTimestamp).getTime() < 24 * 60 * 60 * 1000 && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500 text-white animate-pulse">
                            New
                          </span>
                        )}
                        {hasUnread && (
                          <span
                            title="Unread message from guest"
                            className="relative inline-flex items-center justify-center w-5 h-5 rounded-full bg-indigo-600 text-white shrink-0"
                          >
                            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                                d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                              />
                            </svg>
                            <span className="absolute -top-0.5 -right-0.5 flex h-2 w-2">
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75" />
                              <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-500" />
                            </span>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-3 font-medium text-gray-900 whitespace-nowrap">
                      <span className="mr-1" title={res.nationality}>
                        {flag}
                      </span>
                      <span className={res.isCancelled ? 'line-through text-gray-400' : ''}>{res.firstName} {res.lastName}</span>
                      <AdditionalGuestsChip names={res.additionalGuests} />
                      {emoji && (
                        <span
                          className="ml-1.5 inline-flex items-center gap-0.5 align-middle"
                          title={rating ? `${rating.channel ?? rating.source} review` : res.ratingStatus}
                        >
                          <span className="text-base leading-none">{emoji}</span>
                          {rating && (
                            <span className="text-xs font-medium text-gray-500 tabular-nums">
                              {formatRating(rating)}
                            </span>
                          )}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <Badge variant={channelBadgeVariant(res.channel)} size="xs">
                        {channelBadgeLabel(res.channel)}
                      </Badge>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <span className={roomChipClasses(res.room)}>{res.room}</span>
                    </td>
                    <td className="px-3 py-3 text-gray-500 whitespace-nowrap text-xs">
                      {formatDate(res.reservationDate)}
                    </td>
                    <td className="px-3 py-3 text-gray-600 whitespace-nowrap">
                      {formatDate(res.checkInDate)}
                    </td>
                    <td className="px-3 py-3 text-gray-600 whitespace-nowrap">
                      {formatDate(res.checkOutDate)}
                    </td>
                    <td className="px-3 py-3 text-gray-600 text-right whitespace-nowrap">
                      {res.numberOfNights}
                    </td>
                    <td className="px-3 py-3 text-gray-900 font-medium text-right whitespace-nowrap">
                      <PriceCell res={res} align="end" />
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-1">
                        <PaymentBadge res={res} />
                        {res.paymentStatusOverride && !res.paymentStatusOverrideAuto && (
                          <span className="text-[10px] text-amber-500" title="Manually overridden">M</span>
                        )}
                      </div>
                    </td>
                    {/* Rate plan */}
                    <td className="px-3 py-3 whitespace-nowrap">
                      {(() => {
                        const rt = effectiveRateType(res);
                        return rt ? (
                          <span
                            className={rateChipClasses(rt)}
                            title={res.rateTypeOverride ? "Rate plan set manually" : "Rate plan from Beds24"}
                          >
                            {RATE_TYPE_SHORT[rt]}
                          </span>
                        ) : (
                          <span className="text-gray-300">—</span>
                        );
                      })()}
                      <div className="mt-1"><PerkBadges res={res} /></div>
                    </td>
                    {/* Free-cancellation countdown */}
                    <td className="px-3 py-3 whitespace-nowrap">
                      <FreeCancelChip res={res} today={today} />
                    </td>
                    {/* Stay Status */}
                    <td className="px-3 py-3 whitespace-nowrap">
                      <div className="flex flex-wrap gap-1 items-center">
                        <CancelledStatusBadges res={res} />
                        {res.isUnallocatedVR && (
                          <span title="Beds24 couldn't allocate a physical room — operator must assign manually in Beds24">
                            <Badge variant="amber-filled" size="xs">
                              ⚠ Room unassigned
                            </Badge>
                          </span>
                        )}
                        <AdditionalPaymentBadge payments={res.additionalPayments ?? []} />
                        {(Object.keys(CAT_CFG) as IssueCategory[]).map((cat) => {
                          const matching = (res.issues ?? []).filter(
                            (i) => !i.resolved && (i.category ?? "problem") === cat,
                          );
                          if (matching.length === 0) return null;
                          return (
                            <IssueBadge
                              key={cat}
                              category={cat}
                              texts={matching.map((i) => i.text)}
                            />
                          );
                        })}
                        <GuestNoteBadge res={res} />
                        {res.notes?.trim() && <NoteBadge text={res.notes.trim()} />}
                        {stayStatuses.map((status) => {
                          if (status === "checking-in") return (
                            <Badge key={status} variant="amber-filled" size="xs">Checking in</Badge>
                          );
                          if (status === "arriving-tomorrow") return (
                            <Badge key={status} variant="amber" size="xs">Arriving Tomorrow</Badge>
                          );
                          if (status === "arriving-in-x-days") {
                            const today = new Date().toISOString().slice(0, 10);
                            const days = Math.round(
                              (new Date(res.checkInDate).getTime() - new Date(today).getTime()) / 86_400_000
                            );
                            return (
                              <Badge key={status} variant="gray" size="xs">Arriving in {days} days</Badge>
                            );
                          }
                          if (status === "in-house") return (
                            <Badge key={status} variant="green-filled" size="xs">🏠 {res.room}</Badge>
                          );
                          if (status === "checking-out-today") return (
                            <Badge key={status} variant="orange" size="xs">🚪 Today</Badge>
                          );
                          if (status === "checking-out-tomorrow") return (
                            <Badge key={status} variant="orange-light" size="xs">🚪 Tomorrow</Badge>
                          );
                          return null;
                        })}
                      </div>
                    </td>

                    {/* Customer Flags */}
                    <td className="px-3 py-3 whitespace-nowrap">
                      <div className="flex flex-wrap gap-1">
                        {res.platformRefund && res.platformRefund.amountCzk > 0 && (
                          <Badge variant="amber" size="xs">
                            ↩︎ {refundChipLabel(res)}
                          </Badge>
                        )}
                        {effectiveFlags.map((flag) => (
                          <Badge
                            key={flag}
                            variant={
                              flag === "VIP Customer"
                                ? "purple"
                                : flag === "Repeat Customer"
                                  ? "indigo"
                                  : flag === "High Value Customer"
                                    ? "gold"
                                    : "red"
                            }
                            size="xs"
                          >
                            {flag === "VIP Customer"
                              ? "👑 VIP"
                              : flag === "Repeat Customer"
                                ? "↩ Repeat"
                                : flag === "High Value Customer"
                                  ? "★ HV"
                                  : "⚠ Problem"}
                          </Badge>
                        ))}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>{/* end hidden md:block + table wrapper */}

      {/* Pagination (shared by both layouts) */}
      <div className="flex items-center justify-between mt-3 text-sm text-gray-500">
        <span>
          {sorted.length === 0
            ? "0 results"
            : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, sorted.length)} of ${sorted.length}`}
        </span>
        <div className="flex items-center gap-1">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page === 1}
            className="px-2.5 py-1 rounded border border-gray-200 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs"
          >
            ← Prev
          </button>
          {Array.from({ length: totalPages }, (_, i) => i + 1).map((p) => (
            <button
              key={p}
              onClick={() => setPage(p)}
              className={`w-8 h-7 rounded border text-xs ${
                p === page
                  ? "bg-indigo-600 text-white border-indigo-600"
                  : "border-gray-200 hover:bg-gray-50"
              }`}
            >
              {p}
            </button>
          ))}
          <button
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page === totalPages}
            className="px-2.5 py-1 rounded border border-gray-200 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed text-xs"
          >
            Next →
          </button>
        </div>
      </div>
    </div>
  );
}
