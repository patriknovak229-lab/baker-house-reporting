'use client';
/**
 * Price-cut markers — so a night cut through PriceLabs is visibly cut wherever
 * it shows up on the Radar (search position, booster, high-demand dates).
 *
 * `usePriceCuts()` loads the app's cuts in force (GET
 * /api/pricing/adjustments/active, a Postgres read) and reloads whenever a cut
 * is applied, verified or removed anywhere on the page (the
 * `bh:price-adjusted` window event).
 */
import { useCallback, useEffect, useState } from 'react';
import { czk } from '@/components/analytics/kit';
import { cutLabel, type ActiveCut, type ActiveCutsResponse } from '@/utils/priceCut';

/** Fired after a cut is applied, confirmed in Beds24, or removed. */
export const PRICE_ADJUSTED_EVENT = 'bh:price-adjusted';

export const cutKey = (unitId: string, date: string) => `${unitId}|${date}`;

/** unit|date → the cut in force on that night. */
export function usePriceCuts(): Map<string, ActiveCut> {
  const [cuts, setCuts] = useState<Map<string, ActiveCut>>(new Map());
  const load = useCallback(() => {
    fetch('/api/pricing/adjustments/active')
      .then((res) => (res.ok ? (res.json() as Promise<ActiveCutsResponse>) : { cuts: [] }))
      .then((body) => setCuts(new Map(body.cuts.map((c) => [cutKey(c.unitId, c.date), c]))))
      .catch(() => {
        /* markers are a convenience — the page works without them */
      });
  }, []);
  useEffect(() => {
    load();
    window.addEventListener(PRICE_ADJUSTED_EVENT, load);
    return () => window.removeEventListener(PRICE_ADJUSTED_EVENT, load);
  }, [load]);
  return cuts;
}

const STATUS_TEXT: Record<string, string> = {
  saved: 'saved in PriceLabs — applies at the nightly sync',
  repriced: 'repriced in PriceLabs — not pushed yet',
  pushed: 'sent to Beds24 — not confirmed yet',
  verified: 'live in Beds24 ✓',
};

export function cutTooltip(c: ActiveCut, unitLabel?: string): string {
  const when = new Date(c.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const prices = c.before !== null && c.after !== null ? ` (${czk(c.before)} → ${czk(c.after)} per night)` : '';
  return `${unitLabel ? `${unitLabel}: ` : ''}price cut ${cutLabel(c)}${prices} in PriceLabs${c.createdBy ? ` by ${c.createdBy.split('@')[0]}` : ''}, ${when} · ${STATUS_TEXT[c.status] ?? c.status}`;
}

/**
 * The marker. `compact` = just "▼15 %" (inside a chip); otherwise the new
 * nightly price too ("▼15 % · 5 746 Kč").
 */
export function CutBadge({ cut, unitLabel, compact = false }: { cut: ActiveCut; unitLabel?: string; compact?: boolean }) {
  const pending = cut.status !== 'verified';
  const label = cut.mode === 'fixed' ? `▼ fixed` : `▼${Math.abs(cut.value ?? 0)} %`;
  return (
    <span
      title={cutTooltip(cut, unitLabel)}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold ${pending ? 'bg-rose-100 text-rose-800 ring-1 ring-rose-300' : 'bg-rose-600 text-white'}`}
    >
      {label}
      {!compact && cut.after !== null && <span className="font-normal opacity-90">· {czk(cut.after)}</span>}
    </span>
  );
}
