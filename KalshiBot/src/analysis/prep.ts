import type { PriceSeries } from "../data/series.ts";

/** Analysis view of the stored observations: contiguous "runs" are the only places windows may live. */
export interface Grid {
  n: number;
  t: Float64Array; // ms
  p: Float64Array; // price
  lp: Float64Array; // log price
  runStart: Int32Array; // index where the contiguous run containing i begins
}

export const RUN_BREAK_MS = 3000;

export function buildGrid(t: ArrayLike<number>, v: ArrayLike<number>): Grid {
  const n = t.length;
  const g: Grid = { n, t: new Float64Array(n), p: new Float64Array(n), lp: new Float64Array(n), runStart: new Int32Array(n) };
  let rs = 0;
  for (let i = 0; i < n; i++) {
    g.t[i] = t[i];
    g.p[i] = v[i];
    g.lp[i] = Math.log(v[i]);
    if (i > 0 && t[i] - t[i - 1] > RUN_BREAK_MS) rs = i;
    g.runStart[i] = rs;
  }
  return g;
}

export function gridFromSeries(s: PriceSeries): Grid {
  return buildGrid(s.t, s.v);
}

/** True when observations i-back..i are in one run and span ~back seconds (tolerates the odd missing second). */
export function validBack(g: Grid, i: number, backSec: number): boolean {
  const j = i - backSec;
  if (j < 0 || j < g.runStart[i]) return false;
  return Math.abs(g.t[i] - g.t[j] - backSec * 1000) <= 2500;
}

/** Index ~fwdSec seconds after i inside the same run, or -1 when the outcome is not (yet) observable. */
export function forwardIndex(g: Grid, i: number, fwdSec: number): number {
  const j = i + fwdSec;
  if (j >= g.n) return -1;
  if (g.runStart[j] !== g.runStart[i]) return -1;
  if (Math.abs(g.t[j] - g.t[i] - fwdSec * 1000) > 2500) return -1;
  return j;
}

export function stdev(a: ArrayLike<number>, from: number, to: number): number {
  const n = to - from;
  if (n < 2) return 0;
  let m = 0;
  for (let i = from; i < to; i++) m += a[i];
  m /= n;
  let s = 0;
  for (let i = from; i < to; i++) s += (a[i] - m) ** 2;
  return Math.sqrt(s / (n - 1));
}

/** Per-second log-return volatility over the last `win` seconds ending at i. */
export function realizedVol(g: Grid, i: number, win: number): number {
  const from = Math.max(g.runStart[i], i - win);
  const n = i - from;
  if (n < 5) return 0;
  let s = 0;
  let c = 0;
  for (let k = from + 1; k <= i; k++) {
    const dt = (g.t[k] - g.t[k - 1]) / 1000;
    if (dt <= 0) continue;
    const r = g.lp[k] - g.lp[k - 1];
    s += (r * r) / dt; // variance per second
    c++;
  }
  return c ? Math.sqrt(s / c) : 0;
}
