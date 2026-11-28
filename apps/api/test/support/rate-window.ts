/**
 * OQ-185 (A1, coordinator 2026-11-28): the limiters count in fixed windows of the wall clock (`Date.now()`), so a burst that
 * crosses a window boundary is counted in two windows and is answered up to twice the limit. A rate-limit test calls this just
 * before its burst: when less than `needMs` of the current window remain it waits until just after the next boundary, so the
 * whole burst falls in one window. The limits and the 429 assertions are unchanged.
 */
export async function freshRateWindow(windowSeconds = 60, needMs = 30_000): Promise<void> {
  const windowMs = windowSeconds * 1000;
  const left = windowMs - (Date.now() % windowMs);
  if (left < needMs) await new Promise((resolve) => setTimeout(resolve, left + 50));
}
