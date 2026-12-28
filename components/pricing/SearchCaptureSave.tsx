'use client';
/**
 * Saves the capture carried in the URL fragment (see utils/searchBookmarklet.ts)
 * and shows what was stored. The fragment is cleared after a successful save so
 * a reload cannot store it twice (the server also dedupes on capture time).
 */
import { useEffect, useState } from 'react';
import { czk, pct } from '@/components/analytics/kit';
import type { SearchCaptureView } from '@/utils/searchPosition';

type State =
  | { kind: 'saving' }
  | { kind: 'empty' }
  | { kind: 'error'; message: string }
  | { kind: 'saved'; capture: SearchCaptureView | null; duplicate: boolean; stay: string };

function fmtDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

export default function SearchCaptureSave() {
  const [state, setState] = useState<State>({ kind: 'saving' });

  useEffect(() => {
    // The fragment is read in a promise chain so every state update lands
    // asynchronously (no cascading render from the effect body).
    let cancelled = false;
    Promise.resolve()
      .then(async (): Promise<State> => {
        const raw = window.location.hash.slice(1);
        if (!raw) return { kind: 'empty' };
        let body: { checkIn?: string; checkOut?: string; adults?: number };
        try {
          body = JSON.parse(decodeURIComponent(raw));
        } catch {
          return { kind: 'error', message: 'The capture in the link is damaged — run the bookmark again.' };
        }
        const stay = `${body.checkIn ? fmtDate(body.checkIn) : '?'} → ${body.checkOut ? fmtDate(body.checkOut) : '?'} · ${body.adults ?? '?'} adults`;
        const res = await fetch('/api/pricing/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) return { kind: 'error', message: json?.error ?? `HTTP ${res.status}` };
        window.history.replaceState(null, '', window.location.pathname);
        return { kind: 'saved', capture: json.capture ?? null, duplicate: json.duplicate === true, stay };
      })
      .catch((err: unknown): State => ({ kind: 'error', message: err instanceof Error ? err.message : String(err) }))
      .then((next) => !cancelled && setState(next));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
      <h1 className="text-lg font-semibold text-gray-900">Booking.com search check</h1>
      {state.kind === 'saving' && <p className="mt-3 text-sm text-gray-500">Saving the search…</p>}
      {state.kind === 'empty' && (
        <p className="mt-3 text-sm text-gray-600">
          Nothing to save. Open a Booking.com search, click the <strong>Baker House search check</strong> bookmark,
          then <strong>Save to Baker House</strong> in the box it shows.
        </p>
      )}
      {state.kind === 'error' && <p className="mt-3 text-sm text-red-700">Not saved: {state.message}</p>}
      {state.kind === 'saved' && (
        <div className="mt-3 space-y-2 text-sm text-gray-700">
          <p className="font-medium text-emerald-700">
            {state.duplicate ? 'Already saved' : 'Saved'} — {state.stay}
          </p>
          {state.capture && (
            <ul className="space-y-1">
              <li>
                Field: {state.capture.summary.fieldSize} priced properties
                {state.capture.fieldReported ? ` (Booking says ${state.capture.fieldReported})` : ''}
                {state.capture.summary.partial && <span className="text-amber-700"> — partial read</span>}
              </li>
              {state.capture.summary.ourPrice === null ? (
                <li className="text-red-700">Baker House was not in the results.</li>
              ) : (
                <>
                  <li>
                    Baker House <strong>#{state.capture.summary.ourRank}</strong> at{' '}
                    <strong>{czk(state.capture.summary.ourPrice)}</strong>
                    {state.capture.summary.ourUnit ? ` (${state.capture.summary.ourUnit})` : ''}
                  </li>
                  <li>
                    {state.capture.summary.shareCheaper === null ? '—' : pct(state.capture.summary.shareCheaper)} of{' '}
                    {state.capture.summary.basis === 'apartments' ? 'apartments' : 'all properties'} are cheaper · median{' '}
                    {state.capture.summary.median === null ? '—' : czk(state.capture.summary.median)}
                  </li>
                </>
              )}
            </ul>
          )}
          <p className="pt-2 text-gray-500">
            It shows on Pricing → Radar → Booking.com search position. You can close this tab.
          </p>
        </div>
      )}
    </div>
  );
}
