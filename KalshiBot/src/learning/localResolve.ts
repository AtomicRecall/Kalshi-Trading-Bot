import type { Obs } from "../types.ts";

/**
 * Settling a 15-minute window ourselves. Kalshi's rule: YES if the average of the 60 seconds before CLOSE is at least the average
 * of the 60 seconds before OPEN. The chart feed carries one price per second, so both averages can be computed locally. The feed is
 * not byte-identical to Kalshi's official index (it can differ by tens of dollars), so a result very close to the line is flagged
 * as "too close" and left for Kalshi's own number; Kalshi's result always overrides ours when it arrives.
 */
export interface LocalResolution {
  result: "yes" | "no";
  /** Average of the feed over the 60 seconds before close and before open. */
  finalAvg: number;
  openAvg: number;
  /** final - open, on the feed's own scale (positive favours YES). */
  margin: number;
  /** Same final average against Kalshi's published target (can disagree by the feed-vs-official gap). */
  marginVsOfficial: number | null;
  /** True when the margin is clear and both ways of measuring it agree. */
  confident: boolean;
  /** Why it is or is not confident, in words. */
  note: string;
  observations: { open: number; close: number };
}

export type Slicer = (fromMs: number, toMs: number) => Obs[];

const avg = (xs: Obs[]) => xs.reduce((a, o) => a + o.v, 0) / xs.length;

export function resolveLocally(slice: Slicer, openMs: number, closeMs: number, strikeOfficial: number | null, tolPct = 0.0002): LocalResolution | null {
  const open = slice(openMs - 59_000, openMs);
  const close = slice(closeMs - 59_000, closeMs);
  if (open.length < 50 || close.length < 50) return null;
  const openAvg = avg(open);
  const finalAvg = avg(close);
  const margin = finalAvg - openAvg;
  const marginVsOfficial = strikeOfficial !== null ? finalAvg - strikeOfficial : null;
  const result = margin >= 0 ? "yes" : "no";
  const tol = tolPct * finalAvg;
  const agrees = marginVsOfficial === null || Math.sign(marginVsOfficial) === Math.sign(margin) || marginVsOfficial === 0;
  const clear = Math.abs(margin) > tol;
  const confident = clear && agrees;
  const note = confident
    ? `the last-minute average (${finalAvg.toFixed(finalAvg < 10 ? 4 : 2)}) finished ${Math.abs(margin).toFixed(finalAvg < 10 ? 4 : 2)} ${margin >= 0 ? "above" : "below"} the opening-minute average, a clear margin`
    : !clear
      ? `only ${Math.abs(margin).toFixed(finalAvg < 10 ? 4 : 2)} from the line, inside our measuring error: waiting for Kalshi's own number`
      : `the chart feed says ${result.toUpperCase()} but measured against Kalshi's published target it says the opposite (the feed and the official index differ): waiting for Kalshi's own number`;
  return { result, finalAvg, openAvg, margin, marginVsOfficial, confident, note, observations: { open: open.length, close: close.length } };
}

/** Where an OPEN window stands right now, from the leaned side's point of view (positive = ahead). */
export function standing(price: number, strike: number, side: "YES" | "NO"): { ahead: boolean; margin: number } {
  const m = side === "YES" ? price - strike : strike - price;
  return { ahead: m >= 0, margin: m };
}
