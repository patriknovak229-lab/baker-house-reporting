'use client';
/**
 * Booking.com search position — where we rank and what the field charges, per
 * stay worth checking in the next 14 days (see data-access/pricing/searchChecks.ts
 * for which stays). Captures come from the operator's browser: open the row's
 * Booking.com link, click the "BH search check" bookmark, then "Save to
 * Baker House". The Mac runner cannot do this — Booking.com bot-challenges
 * automated browsers on the search page.
 *
 * A row we price above most of the field gets a "Cut price…" button that opens
 * the PriceLabs cut dialog prefilled with that stay's nights and open units.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Card, Empty, czk, pct } from '@/components/analytics/kit';
import { PARITY_UNITS } from '@/data/parityConfig';
import PriceCutDialog, { type PriceCutPrefill } from '@/components/pricing/PriceCutDialog';
import { CutBadge, cutKey, usePriceCuts } from '@/components/pricing/priceCuts';
import { searchBookmarkletHref } from '@/utils/searchBookmarklet';
import {
  ABOVE_MEDIAN_SHARE,
  OVERPRICED_SHARE,
  type SearchPositionResponse,
  type SearchStayRow,
  type SearchVerdict,
} from '@/utils/searchPosition';

const VERDICT: Record<SearchVerdict, { label: string; chip: string }> = {
  competitive: { label: 'Competitive', chip: 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300' },
  'above-median': { label: 'Above median', chip: 'bg-amber-100 text-amber-800 ring-1 ring-amber-300' },
  overpriced: { label: 'Overpriced', chip: 'bg-rose-100 text-rose-800 ring-1 ring-rose-300' },
  'not-listed': { label: 'Not listed', chip: 'bg-gray-100 text-gray-600 ring-1 ring-gray-200' },
};

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function fmtDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function fmtAge(iso: string): string {
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min ago`;
  if (h < 36) return `${Math.round(h)} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

const unitLabel = (id: string) => PARITY_UNITS.find((u) => u.id === id)?.label ?? id;

function Bookmarklet() {
  const ref = useRef<HTMLAnchorElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    // React refuses javascript: URLs in href props; set the attribute directly.
    ref.current?.setAttribute('href', searchBookmarkletHref(window.location.origin));
  }, []);
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900">
      <a
        ref={ref}
        onClick={(e) => e.preventDefault()}
        className="cursor-grab rounded-md bg-indigo-700 px-2.5 py-1 font-semibold text-white shadow-sm"
        title="Drag me to your bookmarks bar"
      >
        BH search check
      </a>
      <span>
        Drag this to the bookmarks bar once. Then: <strong>Search on Booking.com</strong> on a row → click the bookmark
        on the results page (it loads every result, ~30–60 s) → <strong>Save to Baker House</strong>.
      </span>
      <button
        type="button"
        onClick={async () => {
          await navigator.clipboard.writeText(searchBookmarkletHref(window.location.origin));
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}
        className="ml-auto rounded border border-indigo-300 bg-white px-2 py-0.5 text-indigo-800 hover:bg-indigo-100"
        title="Copy the bookmark URL — to create the bookmark by hand (e.g. in another browser)"
      >
        {copied ? 'Copied' : 'Copy bookmark URL'}
      </button>
    </div>
  );
}

function cutPrefill(row: SearchStayRow): PriceCutPrefill {
  const s = row.latest?.summary;
  const position =
    s && s.ourPrice !== null
      ? `#${s.ourRank} of ${s.fieldSize}, ${s.shareCheaper === null ? '—' : pct(s.shareCheaper)} of ${s.basis === 'apartments' ? 'apartments' : 'properties'} cheaper (median ${s.median === null ? '—' : czk(s.median)}, ours ${czk(s.ourPrice)})`
      : 'no capture yet';
  return {
    unitIds: row.openUnits,
    dates: Array.from({ length: row.nights }, (_, i) => addDays(row.checkIn, i)),
    context: `Booking.com search ${fmtDate(row.checkIn)} → ${fmtDate(row.checkOut)} · ${row.adults} adults: ${position}.`,
  };
}

export default function SearchPosition() {
  const [data, setData] = useState<SearchPositionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyOver, setOnlyOver] = useState(false);
  const [dialog, setDialog] = useState<PriceCutPrefill | null>(null);
  const cuts = usePriceCuts();

  const load = useCallback(() => {
    fetch('/api/pricing/search')
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
        setData(json as SearchPositionResponse);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  useEffect(() => {
    load();
    // A capture saved in another tab shows up when the operator comes back.
    const onFocus = () => document.visibilityState === 'visible' && load();
    document.addEventListener('visibilitychange', onFocus);
    return () => document.removeEventListener('visibilitychange', onFocus);
  }, [load]);

  const rows = useMemo(
    () =>
      (data?.rows ?? []).filter(
        (r) => !onlyOver || r.latest?.summary.verdict === 'overpriced' || r.latest?.summary.verdict === 'above-median',
      ),
    [data, onlyOver],
  );
  const captured = (data?.rows ?? []).filter((r) => r.latest).length;

  const title = 'Booking.com search position — next 14 days';
  const subtitle = (
    <>
      Where Baker House ranks in a logged-out Brno search and how our price sits in the field (apartments and studios
      when there are at least 15 of them, otherwise every property). Overpriced = at least {pct(OVERPRICED_SHARE)} of
      the field is cheaper; above median from {pct(ABOVE_MEDIAN_SHARE)}. Stays listed are the ones we can still sell:
      2 nights for the studios, 2–3 nights for the 2BRs (4 adults), and single gap nights within a week — never
      arriving on a no-check-in day or leaving on a no-check-out day. Prices are stay totals as the search shows them
      (non-refundable where offered).
    </>
  );

  return (
    <Card title={title} subtitle={subtitle}>
      <Bookmarklet />
      {error && <p className="text-sm text-red-700">Could not load: {error}</p>}
      {!data && !error && <Empty message="Loading…" />}
      {data && (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3 text-xs">
            <div className="inline-flex rounded-lg border border-gray-200 bg-white p-0.5 font-medium">
              {([false, true] as const).map((only) => (
                <button
                  key={String(only)}
                  type="button"
                  onClick={() => setOnlyOver(only)}
                  className={`px-3 py-1.5 rounded-md transition-colors ${onlyOver === only ? 'bg-gray-800 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
                >
                  {only ? 'Above median only' : `All stays (${data.rows.length})`}
                </button>
              ))}
            </div>
            <span className="text-gray-400">
              {captured} of {data.rows.length} checked · open units from the PriceLabs snapshot, minus no-check-in /
              no-check-out days
            </span>
            {!data.restrictionsRead && (
              <span className="text-amber-700" title="Beds24 restrictions could not be read">
                stay restrictions not applied
              </span>
            )}
            <button type="button" onClick={load} className="ml-auto text-gray-500 hover:text-gray-800">
              Reload
            </button>
          </div>

          {rows.length === 0 ? (
            <Empty message={onlyOver ? 'No checked stay is above the median.' : 'Nothing open to sell in the next 14 days.'} />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-gray-200">
              <table className="min-w-full text-sm">
                <thead className="bg-gray-50 border-b border-gray-200 text-xs text-gray-500 uppercase">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Stay</th>
                    <th className="px-3 py-2 text-left font-medium">Open</th>
                    <th className="px-3 py-2 text-right font-medium" title="Position in Booking's default sort (Our top picks)">Rank</th>
                    <th className="px-3 py-2 text-right font-medium">Our price</th>
                    <th className="px-3 py-2 text-right font-medium">Field median</th>
                    <th className="px-3 py-2 text-center font-medium">Position</th>
                    <th className="px-3 py-2 text-left font-medium">Checked</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {rows.map((r) => {
                    const s = r.latest?.summary ?? null;
                    const prev = r.previous?.summary ?? null;
                    const verdict = s ? VERDICT[s.verdict] : null;
                    const rankDelta = s?.ourRank != null && prev?.ourRank != null ? prev.ourRank - s.ourRank : null;
                    const over = s?.verdict === 'overpriced' || s?.verdict === 'above-median';
                    // Cuts in force on this stay's nights, for the units that can sell it.
                    const stayCuts = r.openUnits.flatMap((unitId) =>
                      Array.from({ length: r.nights }, (_, i) => cuts.get(cutKey(unitId, addDays(r.checkIn, i)))).filter(
                        (c): c is NonNullable<typeof c> => !!c,
                      ),
                    );
                    const lastCutAt = stayCuts.reduce((m, c) => (c.createdAt > m ? c.createdAt : m), '');
                    const capturedBeforeCut = !!r.latest && !!lastCutAt && r.latest.capturedAt < lastCutAt;
                    return (
                      <tr key={`${r.checkIn}|${r.nights}|${r.adults}`} className={s?.verdict === 'overpriced' ? 'bg-rose-50/40' : ''}>
                        <td className="px-3 py-2 whitespace-nowrap text-gray-800">
                          {fmtDate(r.checkIn)}
                          <span className="ml-1.5 text-xs text-gray-500">
                            {r.nights} n · {r.adults} ad
                          </span>
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-600">
                          {r.openUnits.length === 0 ? (
                            <span className="text-gray-400" title="Booked, below min stay, or a no-check-in / no-check-out day">
                              not sellable
                            </span>
                          ) : (
                            r.openUnits.map(unitLabel).join(', ')
                          )}
                          {stayCuts.length > 0 && (
                            <span className="mt-1 flex flex-wrap gap-1">
                              {stayCuts.map((c) => (
                                <span key={cutKey(c.unitId, c.date)} className="inline-flex items-center gap-1">
                                  <CutBadge cut={c} unitLabel={unitLabel(c.unitId)} />
                                  <span className="text-[10px] text-gray-500">{fmtDate(c.date).replace(/^\w+ /, '')}</span>
                                </span>
                              ))}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">
                          {s?.ourRank ? (
                            <>
                              #{s.ourRank}
                              <span className="text-xs text-gray-400"> / {s.fieldSize}</span>
                              {rankDelta !== null && rankDelta !== 0 && (
                                <span className={`ml-1 text-[11px] ${rankDelta > 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                                  {rankDelta > 0 ? '▲' : '▼'}
                                  {Math.abs(rankDelta)}
                                </span>
                              )}
                              {s.ourFeatured && <span className="ml-1 text-[10px] text-indigo-700" title="Our card showed the Featured (boosted) badge">F</span>}
                            </>
                          ) : (
                            <span className="text-gray-300">—</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap" title={s?.ourUnit ?? undefined}>
                          {s?.ourPrice ? czk(s.ourPrice) : <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-600" title={s ? `p25 ${s.p25 ?? '—'} · p75 ${s.p75 ?? '—'} (${s.basis})` : undefined}>
                          {s?.median ? czk(s.median) : <span className="text-gray-300">—</span>}
                        </td>
                        <td className="px-3 py-2 text-center">
                          {verdict && s ? (
                            <span className={`inline-block whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-semibold ${verdict.chip}`}>
                              {s.shareCheaper !== null && s.verdict !== 'not-listed' ? `${pct(s.shareCheaper)} cheaper` : verdict.label}
                            </span>
                          ) : (
                            <span className="text-xs text-gray-300">not checked</span>
                          )}
                          {s?.partial && <span className="block text-[10px] text-amber-700">partial read</span>}
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-500 whitespace-nowrap">
                          {r.latest ? fmtAge(r.latest.capturedAt) : '—'}
                          {capturedBeforeCut && (
                            <span className="block text-[10px] font-medium text-amber-700" title="This search was captured before the price cut — search again to see the new position">
                              before the cut — search again
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <a href={r.bookingUrl} target="_blank" rel="noopener noreferrer" className="text-xs text-blue-700 hover:underline">
                            Search on Booking.com ↗
                          </a>
                          {r.openUnits.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setDialog(cutPrefill(r))}
                              className={`ml-3 rounded px-2 py-0.5 text-xs font-medium ${over ? 'bg-rose-600 text-white hover:bg-rose-700' : 'text-rose-700 hover:underline'}`}
                            >
                              Cut price…
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {dialog && (
        <PriceCutDialog
          prefill={dialog}
          onClose={() => {
            setDialog(null);
            load();
          }}
        />
      )}
    </Card>
  );
}
