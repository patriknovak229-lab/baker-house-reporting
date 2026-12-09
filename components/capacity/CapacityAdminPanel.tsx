'use client';

/**
 * Operator bar on /capacity: the shared client link (copy / replace) and a
 * manual refresh. Everything below it on the page is exactly what clients see.
 */
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

export default function CapacityAdminPanel({
  url,
  builtAtLabel,
  refreshError,
  canChange,
}: {
  url: string;
  builtAtLabel: string | null;
  refreshError: string | null;
  canChange: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<'refresh' | 'rotate' | null>(null);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<string | null>(refreshError ? `Last refresh failed: ${refreshError}` : null);

  const run = async (action: 'refresh' | 'rotate') => {
    if (action === 'rotate' && !window.confirm('Create a new link? The current link stops working immediately for everyone who has it.')) return;
    setBusy(action);
    setMessage(null);
    try {
      const res = await fetch('/api/capacity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setMessage(json.error ?? `Failed (${res.status})`);
      else setMessage(action === 'rotate' ? 'New link created. Send it to the clients who should keep access.' : 'Refreshed.');
      router.refresh();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Request failed');
    } finally {
      setBusy(null);
    }
  };

  const copy = async () => {
    await navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="bg-indigo-50 border-b border-indigo-100">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 space-y-2">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div>
            <p className="text-sm font-semibold text-indigo-900">Client capacity link</p>
            <p className="text-xs text-indigo-700/80">
              One link for every agency · no prices, no guest data · refreshes itself when opened after 6 h or on a new day
              {builtAtLabel ? ` · data from ${builtAtLabel}` : ''}
            </p>
          </div>
          <Link href="/" className="text-xs text-indigo-700 hover:text-indigo-900 underline">
            Back to dashboard
          </Link>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <input
            readOnly
            value={url}
            onFocus={(e) => e.target.select()}
            className="flex-1 min-w-64 rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-sm text-gray-800 font-mono"
          />
          <button
            type="button"
            onClick={() => void copy()}
            className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium"
          >
            {copied ? 'Copied' : 'Copy link'}
          </button>
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-1.5 rounded-md bg-white border border-indigo-200 text-indigo-700 text-sm font-medium hover:bg-indigo-50"
          >
            Open
          </a>
          {canChange && (
            <>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void run('refresh')}
                className="px-3 py-1.5 rounded-md bg-white border border-indigo-200 text-indigo-700 text-sm font-medium hover:bg-indigo-50 disabled:opacity-50"
              >
                {busy === 'refresh' ? 'Refreshing…' : 'Refresh now'}
              </button>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void run('rotate')}
                className="px-3 py-1.5 rounded-md bg-white border border-red-200 text-red-700 text-sm font-medium hover:bg-red-50 disabled:opacity-50"
              >
                {busy === 'rotate' ? 'Creating…' : 'New link'}
              </button>
            </>
          )}
        </div>
        {message && <p className="text-xs text-indigo-900">{message}</p>}
      </div>
    </div>
  );
}
