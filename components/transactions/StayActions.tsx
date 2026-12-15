"use client";

/**
 * Building blocks for the drawer's stay-impacting actions (Cancellation
 * section) and for anything else that needs a second, explained click:
 *
 *   ConfirmPrompt    — the "here is what happens — OK?" step. Every action that
 *                      changes a booking or removes something the cleaner sees
 *                      goes through one, tinted like the control that opened it.
 *   StayActionButton — the four big buttons: Guest / Host cancellation (red),
 *                      Non-arrival / Shortened stay (amber). Same size and shape;
 *                      an action that doesn't apply stays visible but disabled,
 *                      with the reason on hover, so the row never jumps around.
 *   HostCancellation — we cancel the booking (app/api/bookings/host-cancel).
 *
 * Which action applies when: utils/stayActions.ts.
 */

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Reservation } from "@/types/reservation";
import { formatDate } from "@/utils/formatters";
import { isDirectChannel } from "@/utils/guestCancellation";
import { reservationApartments } from "@/utils/reservationApartments";

export type PromptTone = "red" | "amber" | "teal" | "orange" | "blue" | "purple";

// Full class strings — Tailwind only ships classes it can see written out.
const PROMPT_TONE: Record<
  PromptTone,
  { frame: string; band: string; title: string; sub: string; icon: string; dot: string; ok: string; callout: string }
> = {
  red: {
    frame: "border-red-200",
    band: "bg-red-50 border-red-100",
    title: "text-red-900",
    sub: "text-red-800/80",
    icon: "bg-red-600",
    dot: "bg-red-400",
    ok: "bg-red-600 hover:bg-red-700",
    callout: "border-red-200 bg-red-50 text-red-800",
  },
  amber: {
    frame: "border-amber-200",
    band: "bg-amber-50 border-amber-100",
    title: "text-amber-900",
    sub: "text-amber-800/80",
    icon: "bg-amber-500",
    dot: "bg-amber-400",
    ok: "bg-amber-600 hover:bg-amber-700",
    callout: "border-amber-200 bg-amber-50 text-amber-900",
  },
  teal: {
    frame: "border-teal-200",
    band: "bg-teal-50 border-teal-100",
    title: "text-teal-900",
    sub: "text-teal-800/80",
    icon: "bg-teal-500",
    dot: "bg-teal-400",
    ok: "bg-teal-600 hover:bg-teal-700",
    callout: "border-teal-200 bg-teal-50 text-teal-900",
  },
  orange: {
    frame: "border-orange-200",
    band: "bg-orange-50 border-orange-100",
    title: "text-orange-900",
    sub: "text-orange-800/80",
    icon: "bg-orange-500",
    dot: "bg-orange-400",
    ok: "bg-orange-600 hover:bg-orange-700",
    callout: "border-orange-200 bg-orange-50 text-orange-900",
  },
  blue: {
    frame: "border-blue-200",
    band: "bg-blue-50 border-blue-100",
    title: "text-blue-900",
    sub: "text-blue-800/80",
    icon: "bg-blue-500",
    dot: "bg-blue-400",
    ok: "bg-blue-600 hover:bg-blue-700",
    callout: "border-blue-200 bg-blue-50 text-blue-900",
  },
  purple: {
    frame: "border-purple-200",
    band: "bg-purple-50 border-purple-100",
    title: "text-purple-900",
    sub: "text-purple-800/80",
    icon: "bg-purple-600",
    dot: "bg-purple-400",
    ok: "bg-purple-600 hover:bg-purple-700",
    callout: "border-purple-200 bg-purple-50 text-purple-900",
  },
};

/** 16px line icons for the four actions (and their prompts). */
export const STAY_ACTION_ICON = {
  guestCancel: (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" d="M13 7a4 4 0 11-8 0 4 4 0 018 0zM9 14a6 6 0 00-6 6v1h12v-1a6 6 0 00-6-6zM16 9l5 5m0-5l-5 5" />
    </svg>
  ),
  hostCancel: (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v4m-6 7h-1a1 1 0 01-1-1v-4a1 1 0 011-1h2M15 17l5 5m0-5l-5 5" />
    </svg>
  ),
  nonArrival: (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
    </svg>
  ),
  shorten: (
    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3M3 11h18M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2zM9 16h6" />
    </svg>
  ),
} as const;

/**
 * The second click. Says in plain bullets what will happen, holds any input the
 * action needs, and only then offers OK. Rendered into <body> so it is centred
 * on the screen and never clipped by the drawer's scroll container.
 */
export function ConfirmPrompt({
  tone,
  icon,
  title,
  subtitle,
  happens,
  warning,
  children,
  error,
  okLabel,
  busyLabel,
  busy = false,
  okDisabled = false,
  okHint,
  cancelLabel = "Back",
  onOk,
  onCancel,
}: {
  tone: PromptTone;
  icon?: React.ReactNode;
  title: string;
  subtitle?: React.ReactNode;
  /** "What happens" — one short line per consequence. */
  happens?: React.ReactNode[];
  /** The one thing that could still go wrong, in a tinted box. */
  warning?: React.ReactNode;
  children?: React.ReactNode;
  error?: string | null;
  okLabel: string;
  busyLabel?: string;
  busy?: boolean;
  okDisabled?: boolean;
  /** Why OK is still disabled. */
  okHint?: string | null;
  cancelLabel?: string;
  onOk: () => void;
  onCancel: () => void;
}) {
  const t = PROMPT_TONE[tone];
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) onCancel();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4"
      onClick={busy ? undefined : onCancel}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`flex w-full max-w-md max-h-[90vh] flex-col overflow-hidden rounded-xl border-2 bg-white shadow-2xl ${t.frame}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={`flex items-start gap-3 border-b px-5 py-3.5 ${t.band}`}>
          {icon && (
            <span className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white ${t.icon}`}>
              {icon}
            </span>
          )}
          <div className="min-w-0">
            <h3 className={`text-base font-semibold ${t.title}`}>{title}</h3>
            {subtitle && <p className={`mt-0.5 text-xs ${t.sub}`}>{subtitle}</p>}
          </div>
        </div>

        <div className="overflow-y-auto px-5 py-4">
          {happens && happens.length > 0 && (
            <>
              <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400">What happens</p>
              <ul className="space-y-1.5">
                {happens.map((line, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm text-gray-700">
                    <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${t.dot}`} />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {warning && (
            <p className={`mt-3 rounded-md border px-2.5 py-2 text-xs leading-relaxed ${t.callout}`}>{warning}</p>
          )}
          {children && <div className={happens?.length || warning ? "mt-4" : ""}>{children}</div>}
          {error && <p className="mt-3 rounded-md bg-red-50 px-2.5 py-1.5 text-xs text-red-700">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-gray-100 bg-gray-50 px-5 py-3">
          {okHint && !busy && <span className="mr-auto text-[11px] text-gray-400">{okHint}</span>}
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onOk}
            disabled={busy || okDisabled}
            className={`rounded-lg px-4 py-1.5 text-sm font-semibold text-white shadow-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${t.ok}`}
          >
            {busy ? busyLabel ?? "Working…" : okLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const ACTION_TONE = {
  red: {
    btn: "border-red-200 bg-red-50/60 text-red-800 hover:border-red-300 hover:bg-red-50",
    icon: "bg-red-600",
  },
  amber: {
    btn: "border-amber-200 bg-amber-50/60 text-amber-900 hover:border-amber-300 hover:bg-amber-50",
    icon: "bg-amber-500",
  },
} as const;

/** One of the four stay actions. Disabled ones stay in place, reason on hover. */
export function StayActionButton({
  tone,
  icon,
  label,
  sub,
  hint,
  disabledReason,
  onClick,
}: {
  tone: keyof typeof ACTION_TONE;
  icon: React.ReactNode;
  label: string;
  sub: string;
  /** Hover text when the action is available. */
  hint: string;
  disabledReason: string | null;
  onClick: () => void;
}) {
  const off = disabledReason != null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={off}
      title={off ? disabledReason : hint}
      className={`flex w-full items-center gap-2.5 rounded-lg border-2 px-3 py-2.5 text-left transition-colors disabled:cursor-not-allowed ${
        off ? "border-gray-200 bg-gray-50 text-gray-400" : ACTION_TONE[tone].btn
      }`}
    >
      <span
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white ${
          off ? "bg-gray-300" : ACTION_TONE[tone].icon
        }`}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold leading-tight">{label}</span>
        <span className="block truncate text-[11px] leading-tight opacity-75">{sub}</span>
      </span>
    </button>
  );
}

/** "BH-… · Name · K.103, 13/01 → 15/01" — who and what a prompt is about. */
export function stayLine(r: Reservation): string {
  return `${r.reservationNumber} · ${r.firstName} ${r.lastName} · ${r.room}, ${formatDate(r.checkInDate)} → ${formatDate(r.checkOutDate)}`;
}

/**
 * Host cancellation: we cancel the booking, the same as doing it by hand in
 * Beds24. No refund, no email, no channel lock — the prompt says so, and says
 * when the channel still has to be told.
 */
export function HostCancellation({
  reservation: r,
  disabledReason,
  onCancelled,
}: {
  reservation: Reservation;
  disabledReason: string | null;
  /** The booking is cancelled in Beds24 — patch the drawer's copy; `summary` is shown to the operator. */
  onCancelled: (summary: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apartments = reservationApartments(r);
  const multi = apartments.length > 1;
  const channelBooking = !isDirectChannel(r.channel);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/bookings/host-cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reservationNumber: r.reservationNumber,
          ...(multi ? { apartments: apartments.map((a) => a.reservationNumber) } : {}),
          reason: reason.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? `Failed (${res.status})`);
      const n = Array.isArray(json.cancelledIds) ? json.cancelledIds.length : 1;
      setOpen(false);
      onCancelled(
        `Cancelled by host in Beds24${n > 1 ? ` (${n} rooms)` : ""} — nights back on sale.` +
          (channelBooking ? ` Cancel it on ${r.channel} too.` : ""),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <StayActionButton
        tone="red"
        icon={STAY_ACTION_ICON.hostCancel}
        label="Host cancellation"
        sub="We cancel the booking"
        hint="We cancel this booking — same as setting it to Cancelled in Beds24"
        disabledReason={disabledReason}
        onClick={() => {
          setReason("");
          setError(null);
          setOpen(true);
        }}
      />
      {open && (
        <ConfirmPrompt
          tone="red"
          icon={STAY_ACTION_ICON.hostCancel}
          title="Host cancellation"
          subtitle={stayLine(r)}
          happens={[
            multi
              ? `All ${apartments.length} apartments (${apartments.map((a) => a.room).join(", ")}) are cancelled in Beds24, marked “cancelled by host”.`
              : "The booking is cancelled in Beds24, marked “cancelled by host”.",
            "The nights go back on sale straight away.",
            "Nothing is refunded and this app sends the guest nothing — sort out both with them yourself.",
            "It can't be undone here — to bring it back, set the status back in Beds24.",
          ]}
          warning={
            channelBooking ? (
              <>
                <b>{r.channel} is not told.</b> Beds24 doesn&apos;t pass a cancellation made here back to{" "}
                {r.channel} — cancel it there as well, or the guest still holds the booking.
              </>
            ) : undefined
          }
          error={error}
          okLabel="OK — cancel booking"
          busyLabel="Cancelling…"
          busy={busy}
          onOk={submit}
          onCancel={() => setOpen(false)}
        >
          <label className="block text-[11px] font-medium text-gray-500">
            Why (optional — saved on the booking in Beds24)
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={200}
              placeholder="e.g. overbooked · not paid · apartment out of order"
              className="mt-1 block w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm text-gray-800 placeholder-gray-300 focus:outline-none focus:ring-2 focus:ring-red-300"
            />
          </label>
        </ConfirmPrompt>
      )}
    </>
  );
}
