'use client';
/**
 * Shared look of the VAT tab: formatters, table classes, the section card and
 * the colour language.
 *
 * Colours mean the same thing everywhere on the page:
 *   rose    = VAT we owe (output VAT, the amount payable)
 *   emerald = VAT we claim back (deductions, an excess-deduction refund)
 *   sky     = identified person (§ 6h) · indigo = VAT payer · violet = the transition month
 */
import type { ReactNode } from 'react';
import { formatHal } from '@/utils/vat/money';
import type { FilingState, VatRegime } from '@/utils/vat/regime';

export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
export const monthShort = (m: string) => MONTHS[Number(m.slice(5)) - 1].slice(0, 3);
/** 'YYYY-MM' → '11/2026', the way the tax office writes periods. */
export const periodLabel = (m: string) => `${m.slice(5)}/${m.slice(0, 4)}`;

/** Haléře → "1 234,56 Kč". */
export const kc = (h: number) => `${formatHal(h)} Kč`;
/** Whole crowns → "1 234" (empty for null). */
export const kcWhole = (n: number | null) => (n === null ? '' : formatHal(n * 100, { decimals: 0 }));
/** 'YYYY-MM-DD' → '18. 12. 2026' (readable; the XML keeps the strict EPO format). */
export const czDate = (iso: string) => {
  const [y, m, d] = iso.split('-');
  return `${Number(d)}. ${Number(m)}. ${y}`;
};

/*
 * Cell classes carry NO text colour: Tailwind orders same-property utilities
 * in its stylesheet, so a colour baked in here would silently beat (or lose
 * to) the tone added at the call site. Tables set the default via `tbl`.
 */
export const tbl = 'w-full text-gray-800';
export const th = 'px-2 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-gray-400 whitespace-nowrap';
export const td = 'px-2 py-1.5 text-sm align-top';
export const tdNum = 'px-2 py-1.5 text-sm text-right tabular-nums whitespace-nowrap align-top';

export const REGIME_META: Record<VatRegime, { label: string; short: string; pill: string; bar: string; dot: string }> = {
  none: { label: 'Not registered', short: '—', pill: 'bg-gray-100 text-gray-600', bar: 'bg-gray-200', dot: 'bg-gray-300' },
  identified: { label: 'Identified person', short: 'IO', pill: 'bg-sky-100 text-sky-800', bar: 'bg-sky-400', dot: 'bg-sky-500' },
  transition: { label: 'Transition IO → payer', short: 'IO → P', pill: 'bg-violet-100 text-violet-800', bar: 'bg-linear-to-r from-sky-400 to-indigo-500', dot: 'bg-violet-500' },
  payer: { label: 'VAT payer', short: 'Payer', pill: 'bg-indigo-100 text-indigo-800', bar: 'bg-indigo-500', dot: 'bg-indigo-500' },
};

export const STATE_META: Record<FilingState, { label: string; icon: string; badge: string; chip: string; text: string }> = {
  closed: { label: 'Closed', icon: '✓', badge: 'bg-emerald-500 text-white', chip: 'bg-emerald-50 border-emerald-200 text-emerald-800', text: 'text-emerald-700' },
  unpaid: { label: 'Filed · not paid', icon: '!', badge: 'bg-amber-400 text-white', chip: 'bg-amber-50 border-amber-200 text-amber-800', text: 'text-amber-700' },
  kh_missing: { label: 'Control statement missing', icon: '!', badge: 'bg-amber-400 text-white', chip: 'bg-amber-50 border-amber-200 text-amber-800', text: 'text-amber-700' },
  overdue: { label: 'Overdue', icon: '!', badge: 'bg-red-500 text-white', chip: 'bg-red-50 border-red-200 text-red-700', text: 'text-red-700' },
  open: { label: 'Open', icon: '○', badge: 'bg-gray-200 text-gray-500', chip: 'bg-gray-50 border-gray-200 text-gray-400', text: 'text-gray-500' },
  in_progress: { label: 'Month running', icon: '…', badge: 'bg-white border border-dashed border-gray-300 text-gray-400', chip: 'bg-white border-dashed border-gray-300 text-gray-400', text: 'text-gray-400' },
  upcoming: { label: 'Not started', icon: '·', badge: 'bg-white border border-gray-200 text-gray-300', chip: 'bg-white border-gray-100 text-gray-300', text: 'text-gray-400' },
  none: { label: 'Nothing due', icon: '–', badge: 'bg-gray-100 text-gray-300', chip: 'bg-white border-gray-100 text-gray-300', text: 'text-gray-400' },
};

/** "in 10 days" / "today" / "3 days ago". */
export function relDays(days: number): string {
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  return days > 0 ? `in ${days} days` : `${-days} day${days === -1 ? '' : 's'} ago`;
}

/** "Due 28. 12. 2026 · in 10 days" — neutral once the month is closed, else red when past / amber in the last 5 days. */
export function DueText({ deadline, daysLeft, closed }: { deadline: string; daysLeft: number; closed: boolean }) {
  if (closed) return <span className="text-xs text-gray-400">Was due {czDate(deadline)}</span>;
  return <span className={`text-xs ${deadlineTone(daysLeft)}`}>Due {czDate(deadline)} · {relDays(daysLeft)}</span>;
}

/** Text colour for a deadline: red when past, amber in the last 5 days. */
export function deadlineTone(days: number): string {
  return days < 0 ? 'text-red-600 font-semibold' : days <= 5 ? 'text-amber-700 font-medium' : 'text-gray-500';
}

export function Pill({ className, children, title }: { className: string; children: ReactNode; title?: string }) {
  return <span title={title} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${className}`}>{children}</span>;
}

/** A numbered page section; `id` is the anchor the sticky navigation jumps to. */
export function SectionCard({ id, step, title, subtitle, badge, right, children, bodyClassName = 'p-5' }: {
  id: string; step: number; title: ReactNode; subtitle?: ReactNode; badge?: ReactNode; right?: ReactNode;
  children: ReactNode; bodyClassName?: string;
}) {
  return (
    <section id={id} className="scroll-mt-32 bg-white rounded-xl border border-gray-200 shadow-xs">
      <header className="flex flex-wrap items-start justify-between gap-3 px-5 py-4 border-b border-gray-100">
        <div className="flex items-start gap-3 min-w-0">
          <StepBadge step={step} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[15px] font-semibold text-gray-900">{title}</h3>
              {badge}
            </div>
            {subtitle && <div className="text-xs text-gray-500 mt-0.5">{subtitle}</div>}
          </div>
        </div>
        {right && <div className="flex items-center gap-2 flex-wrap">{right}</div>}
      </header>
      <div className={bodyClassName}>{children}</div>
    </section>
  );
}

export function StepBadge({ step }: { step: number }) {
  return <span className="mt-0.5 w-6 h-6 rounded-full bg-indigo-600 text-white text-xs font-bold flex items-center justify-center shrink-0">{step}</span>;
}

export const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors';
export const btnGhost = `${btn} border-gray-200 bg-white text-gray-700 hover:border-indigo-300 hover:text-indigo-700`;
export const btnPrimary = `${btn} border-indigo-600 bg-indigo-600 text-white hover:bg-indigo-700`;
