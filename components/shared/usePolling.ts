'use client';
import { useEffect } from 'react';

/**
 * Calls `fn` every `intervalMs` — but only while the browser tab is visible.
 *
 * Why: every poll is a Vercel Function invocation (plus a middleware run), and
 * Active CPU is a hard monthly cap on Hobby. A Transactions tab left open in
 * the background all day used to keep polling four routes for nobody. Now a
 * hidden tab costs nothing, and the moment it becomes visible again it
 * refreshes straight away (if the last call is older than one interval), so
 * whoever looks at it still sees fresh data.
 *
 * `fn` must be stable (useCallback): a new `fn` restarts the poll, exactly like
 * the `[fn]` dependency of the hand-written setInterval effects this replaces.
 *
 * - `enabled: false` stops polling entirely (e.g. a thread that is closed).
 * - `immediate: false` skips the call on start — for pages that already load
 *   once in their own effect and only want the periodic refresh.
 */
export function usePolling(
  fn: () => unknown,
  intervalMs: number,
  { enabled = true, immediate = true }: { enabled?: boolean; immediate?: boolean } = {},
): void {
  useEffect(() => {
    if (!enabled) return;

    let timer: ReturnType<typeof setInterval> | null = null;
    // 0 ⇒ "never ran", so the first start() fires at once.
    let lastRun = immediate ? 0 : Date.now();

    const run = () => {
      lastRun = Date.now();
      void fn();
    };
    const start = () => {
      if (timer !== null) return;
      if (Date.now() - lastRun >= intervalMs) run();
      timer = setInterval(run, intervalMs);
    };
    const stop = () => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    const onVisibilityChange = () => (document.hidden ? stop() : start());

    if (!document.hidden) start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fn, intervalMs, enabled, immediate]);
}
