/**
 * The shared 15-minute clock. Every Kalshi 15-minute crypto market opens and closes on the same wall-clock quarter hours (:00, :15, :30, :45), so one
 * counter serves every asset. A market is tradable only while it IS the current window's market: right after a window ends, an asset's old market is
 * still loaded for a moment before the new one is picked up, and that old market must not be bought (its prices are of a contract that has closed).
 */
export const WINDOW_MS = 900_000;
/** How far a market's close time may be from the clock's boundary and still be "this window's market". */
export const BOUNDARY_TOLERANCE_MS = 3_000;

/** End of the window that contains `now` (the next quarter hour). */
export const windowEnd = (now: number) => Math.floor(now / WINDOW_MS) * WINDOW_MS + WINDOW_MS;
export const windowStart = (now: number) => windowEnd(now) - WINDOW_MS;
export const secondsLeft = (now: number) => (windowEnd(now) - now) / 1000;

/** Why this market must not be traded right now, or null when it is the current window's market. */
export function windowGate(now: number, closeMs: number): string | null {
  if (!Number.isFinite(closeMs)) return "this market has no close time yet";
  const end = windowEnd(now);
  if (Math.abs(closeMs - end) <= BOUNDARY_TOLERANCE_MS) return null;
  if (closeMs < end) return `this is the previous window's market (it closed ${Math.max(0, Math.round((now - closeMs) / 1000))}s ago): waiting for the new market to open (${Math.max(0, Math.round((end - now) / 1000))}s to this window's close)`;
  return "this market belongs to a later window: not open yet";
}
