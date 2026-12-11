'use client';
/** Small shared pieces for the Corporate tab — labels, badges, inputs. */
import type { ReactNode } from 'react';
import Badge from '@/components/shared/Badge';
import { SELLABLE_UNITS } from '@/utils/stayRequest';
import {
  AGREEMENT_STATUS_LABELS,
  STAY_STATUS_LABELS,
  roomShortLabel,
  type AgreementStatus,
  type StayPriceSource,
  type StayStatus,
} from '@/utils/corporateShared';
import { INVOICE_STATUS_LABELS, type CorporateInvoiceStatus } from '@/utils/corporateInvoice';
import { describeAlternatives, type Availability } from '@/utils/corporateAvailability';

export const inputCls =
  'w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:bg-gray-50 disabled:text-gray-400';

export const smallInputCls =
  'w-full rounded-md border border-gray-200 px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-300 disabled:bg-gray-50 disabled:text-gray-400';

export function Field({
  label,
  optional,
  hint,
  children,
}: {
  label: string;
  optional?: boolean;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <label className="block text-xs font-medium text-gray-600 mb-1">
        {label} {optional && <span className="text-gray-400 font-normal">(optional)</span>}
      </label>
      {children}
      {hint && <p className="mt-1 text-[11px] text-gray-400">{hint}</p>}
    </div>
  );
}

export function roomLabelFor(roomId: number): string {
  return SELLABLE_UNITS.find((u) => u.roomId === roomId)?.label ?? `room ${roomId}`;
}

export { roomShortLabel };

const STAY_VARIANT: Record<StayStatus, 'gray' | 'green' | 'red' | 'amber' | 'coral'> = {
  planned: 'gray',
  created: 'green',
  failed: 'red',
  skipped: 'amber',
  cancelled: 'coral',
};

export function StayStatusBadge({ status }: { status: StayStatus }) {
  return (
    <Badge variant={STAY_VARIANT[status]} size="xs">
      {STAY_STATUS_LABELS[status]}
    </Badge>
  );
}

const AGREEMENT_VARIANT: Record<AgreementStatus, 'gray' | 'green' | 'blue' | 'coral'> = {
  draft: 'gray',
  active: 'green',
  completed: 'blue',
  cancelled: 'coral',
};

export function AgreementStatusBadge({ status }: { status: AgreementStatus }) {
  return (
    <Badge variant={AGREEMENT_VARIANT[status]} size="xs">
      {AGREEMENT_STATUS_LABELS[status]}
    </Badge>
  );
}

const INVOICE_VARIANT: Record<CorporateInvoiceStatus, 'gray' | 'green' | 'blue' | 'coral' | 'indigo'> = {
  scheduled: 'gray',
  issued: 'indigo',
  sent: 'blue',
  paid: 'green',
  void: 'coral',
};

export function InvoiceStatusBadge({ status }: { status: CorporateInvoiceStatus }) {
  return (
    <Badge variant={INVOICE_VARIANT[status]} size="xs">
      {INVOICE_STATUS_LABELS[status]}
    </Badge>
  );
}

export const PRICE_SOURCE_LABEL: Record<StayPriceSource, string> = {
  flat: 'flat rate',
  offers: 'web price',
  'calendar-nominal': 'nominal (no live offer)',
  manual: 'typed in',
};

/** "First Last" → { first, last }; a single word is a first name. */
export function splitGuestName(full: string): { first: string | null; last: string | null } {
  const t = full.trim().replace(/\s+/g, ' ');
  if (!t) return { first: null, last: null };
  const idx = t.lastIndexOf(' ');
  if (idx === -1) return { first: t, last: null };
  return { first: t.slice(0, idx), last: t.slice(idx + 1) };
}

export function joinGuestName(first: string | null | undefined, last: string | null | undefined): string {
  return [first, last].filter(Boolean).join(' ');
}

/** Click-to-copy for a BH number. */
export function CopyText({ value, className = '' }: { value: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={() => navigator.clipboard?.writeText(value)}
      title="Copy"
      className={`font-mono text-[11px] text-indigo-700 hover:underline ${className}`}
    >
      {value}
    </button>
  );
}

/**
 * <option>s for a stay's room type: the agreement's own types first, then
 * every other sellable type — so a week the agreed types cannot host can go
 * wherever there is vacancy. Any sellable id is accepted by the API.
 */
export function RoomTypeOptions({ agreed }: { agreed: number[] }) {
  const others = SELLABLE_UNITS.map((u) => u.roomId).filter((id) => !agreed.includes(id));
  return (
    <>
      <optgroup label="Agreed types">
        {agreed.map((id) => (
          <option key={id} value={id}>
            {roomShortLabel(id)}
          </option>
        ))}
      </optgroup>
      {others.length > 0 && (
        <optgroup label="Other types">
          {others.map((id) => (
            <option key={id} value={id}>
              {roomShortLabel(id)}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

// ─── Availability chip (logic lives in utils/corporateAvailability.ts) ──────

export function AvailabilityChip({ a }: { a: Availability }) {
  switch (a.kind) {
    case 'free':
      return <span className="inline-flex rounded px-1.5 py-0.5 text-[11px] bg-green-100 text-green-800">Free · {a.unit}</span>;
    case 'shuffle':
      return (
        <div className="space-y-0.5">
          <span
            className="inline-flex rounded px-1.5 py-0.5 text-[11px] bg-amber-100 text-amber-800"
            title="Fits only if other not-yet-arrived guests are moved between units of the same type. Beds24 may leave this booking unassigned; the Transactions room panel resolves it."
          >
            Needs shuffle · {a.unit} ({a.moves} move{a.moves === 1 ? '' : 's'})
          </span>
          {a.alternatives.length > 0 && (
            <div className="text-[10px] text-green-700 max-w-[240px] whitespace-normal">
              Free without moves: {describeAlternatives(a.alternatives)}
            </div>
          )}
        </div>
      );
    case 'blocked': {
      const free = a.alternatives.filter((x) => x.moves === 0);
      const shuffled = a.alternatives.filter((x) => x.moves > 0);
      return (
        <div className="space-y-0.5">
          <span className="inline-flex rounded px-1.5 py-0.5 text-[11px] bg-red-100 text-red-700" title={a.note}>
            Blocked in agreed types
          </span>
          {free.length > 0 ? (
            <div className="text-[10px] text-green-700 max-w-[240px] whitespace-normal">Vacancy: {describeAlternatives(free)}</div>
          ) : shuffled.length > 0 ? (
            <div className="text-[10px] text-amber-700 max-w-[240px] whitespace-normal">
              Vacancy after a shuffle: {describeAlternatives(shuffled)}
            </div>
          ) : (
            <div className="text-[10px] text-red-600 max-w-[240px] whitespace-normal">No apartment is free for these dates</div>
          )}
        </div>
      );
    }
    case 'past':
      return <span className="inline-flex rounded px-1.5 py-0.5 text-[11px] bg-gray-100 text-gray-500">In the past</span>;
    default:
      return <span className="inline-flex rounded px-1.5 py-0.5 text-[11px] bg-gray-100 text-gray-500">—</span>;
  }
}
