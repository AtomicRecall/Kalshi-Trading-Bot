import { type Grid, validBack, forwardIndex, realizedVol } from "./prep.ts";

export const PATH_POINTS = 30;
const SHORTLIST = 60;
const BAND = 4;

export interface AnalogIndex {
  windowSec: number;
  horizon: number;
  stride: number;
  ends: Int32Array; // grid index of each candidate window's last observation
  paths: Float32Array; // ends.length * PATH_POINTS volatility-normalised paths
  up: Int8Array; // 1 = finished above the start of the horizon, 0 = below/equal
  fwdZ: Float32Array; // forward log return in units of sigma*sqrt(horizon)
}

export interface AnalogMatch {
  t: number;
  distance: number;
  weight: number;
  up: boolean;
  fwdReturnPct: number;
}

export interface AnalogResult {
  windowSec: number;
  horizon: number;
  /** Candidate windows that were comparable (past-only, outcome already known). */
  candidates: number;
  n: number;
  up: number;
  down: number;
  meanDistance: number;
  /** Similarity in [0,1] (1 = identical shape). Descriptive only, NOT a probability. */
  similarity: number;
  /** Similarity-weighted, shrunk-to-50% frequency of "up" among matches. Empirical, not calibrated. */
  pUp: number;
  insufficient: boolean;
  note: string;
  matches: AnalogMatch[];
}

/** Volatility-normalised, start-anchored path of the `windowSec` seconds ending at e. */
export function normalisedPath(g: Grid, e: number, windowSec: number, out: Float32Array | number[], off = 0): boolean {
  if (!validBack(g, e, windowSec)) return false;
  const sig = realizedVol(g, e, 300);
  if (!(sig > 1e-9)) return false;
  const base = g.lp[e - windowSec];
  const scale = sig * Math.sqrt(windowSec);
  for (let m = 0; m < PATH_POINTS; m++) {
    const k = e - windowSec + Math.round((m * windowSec) / (PATH_POINTS - 1));
    out[off + m] = (g.lp[k] - base) / scale;
  }
  return true;
}

export function buildAnalogIndex(g: Grid, windowSec: number, horizon: number, stride: number, maxEnd = g.n - 1): AnalogIndex {
  const ends: number[] = [];
  const buf: number[] = new Array(PATH_POINTS);
  const paths: number[] = [];
  const up: number[] = [];
  const fwd: number[] = [];
  const first = windowSec;
  for (let e = first; e <= maxEnd; e += stride) {
    const f = forwardIndex(g, e, horizon);
    if (f < 0 || f > maxEnd) continue;
    if (!normalisedPath(g, e, windowSec, buf)) continue;
    ends.push(e);
    for (let m = 0; m < PATH_POINTS; m++) paths.push(buf[m]);
    up.push(g.p[f] > g.p[e] ? 1 : 0);
    const sig = realizedVol(g, e, 300);
    fwd.push((g.lp[f] - g.lp[e]) / (sig * Math.sqrt(horizon)));
  }
  return { windowSec, horizon, stride, ends: Int32Array.from(ends), paths: Float32Array.from(paths), up: Int8Array.from(up), fwdZ: Float32Array.from(fwd) };
}

function dtw(a: ArrayLike<number>, ao: number, b: Float32Array, bo: number): number {
  const M = PATH_POINTS;
  const INF = 1e18;
  let prev = new Float64Array(M).fill(INF);
  let cur = new Float64Array(M).fill(INF);
  for (let i = 0; i < M; i++) {
    cur.fill(INF);
    const lo = Math.max(0, i - BAND);
    const hi = Math.min(M - 1, i + BAND);
    for (let j = lo; j <= hi; j++) {
      const d = (a[ao + i] - b[bo + j]) ** 2;
      let best = i === 0 && j === 0 ? 0 : INF;
      if (i > 0 && prev[j] < best) best = prev[j];
      if (j > 0 && cur[j - 1] < best) best = cur[j - 1];
      if (i > 0 && j > 0 && prev[j - 1] < best) best = prev[j - 1];
      cur[j] = best + d;
    }
    [prev, cur] = [cur, prev];
  }
  return Math.sqrt(prev[M - 1] / M);
}

/**
 * Best historical analogs for the window ending at grid index i. Only candidates whose outcome was already
 * observable at i (candidate end + horizon <= i) are used, so no future information leaks into the match.
 * Ranking: Euclidean shortlist, then banded DTW re-rank, then greedy de-overlap.
 */
export function findAnalogs(g: Grid, idx: AnalogIndex, i: number, k = 25): AnalogResult {
  const base: AnalogResult = { windowSec: idx.windowSec, horizon: idx.horizon, candidates: 0, n: 0, up: 0, down: 0, meanDistance: NaN, similarity: 0, pUp: 0.5, insufficient: true, note: "", matches: [] };
  const q = new Float32Array(PATH_POINTS);
  if (!normalisedPath(g, i, idx.windowSec, q)) return { ...base, note: "current window not contiguous" };
  const limit = i - idx.horizon;
  const short: { c: number; d: number }[] = [];
  let worst = Infinity;
  let cands = 0;
  const M = PATH_POINTS;
  for (let c = 0; c < idx.ends.length; c++) {
    if (idx.ends[c] > limit) break;
    cands++;
    let s = 0;
    const o = c * M;
    const cut = worst * worst * M;
    for (let m = 0; m < M && s <= cut; m++) {
      const d = q[m] - idx.paths[o + m];
      s += d * d;
    }
    const d = Math.sqrt(s / M);
    if (short.length < SHORTLIST) {
      short.push({ c, d });
      if (short.length === SHORTLIST) {
        short.sort((a, b) => a.d - b.d);
        worst = short[SHORTLIST - 1].d;
      }
    } else if (d < worst) {
      short[SHORTLIST - 1] = { c, d };
      short.sort((a, b) => a.d - b.d);
      worst = short[SHORTLIST - 1].d;
    }
  }
  base.candidates = cands;
  if (cands < 60) return { ...base, note: `only ${cands} comparable historical windows (need >= 60)` };
  for (const s of short) s.d = dtw(q, 0, idx.paths, s.c * M);
  short.sort((a, b) => a.d - b.d);
  const chosen: { c: number; d: number }[] = [];
  const minSep = Math.max(30, Math.floor(idx.windowSec / 2));
  for (const s of short) {
    if (chosen.every((x) => Math.abs(idx.ends[x.c] - idx.ends[s.c]) >= minSep)) chosen.push(s);
    if (chosen.length >= k) break;
  }
  if (chosen.length < 8) return { ...base, note: `only ${chosen.length} distinct analog windows` };
  const dists = chosen.map((c) => c.d).sort((a, b) => a - b);
  const d0 = Math.max(dists[Math.floor(dists.length / 2)], 1e-6);
  const sigNow = realizedVol(g, i, 300);
  let wu = 0;
  let wt = 0;
  let ups = 0;
  const matches: AnalogMatch[] = chosen.map((s) => {
    const w = Math.exp(-((s.d / d0) ** 2) / 2);
    const isUp = idx.up[s.c] === 1;
    wt += w;
    if (isUp) {
      wu += w;
      ups++;
    }
    return { t: g.t[idx.ends[s.c]], distance: s.d, weight: w, up: isUp, fwdReturnPct: idx.fwdZ[s.c] * sigNow * Math.sqrt(idx.horizon) * 100 };
  });
  const prior = 4;
  const meanD = dists.reduce((a, b) => a + b, 0) / dists.length;
  return {
    ...base,
    n: chosen.length,
    up: ups,
    down: chosen.length - ups,
    meanDistance: meanD,
    similarity: 1 / (1 + meanD),
    pUp: (wu + prior * 0.5) / (wt + prior),
    insufficient: false,
    note: `${chosen.length} nearest of ${cands} past windows`,
    matches,
  };
}
