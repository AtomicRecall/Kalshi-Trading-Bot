import { type Grid, forwardIndex, realizedVol } from "./prep.ts";
import { findAnalogs, type AnalogIndex } from "./analogs.ts";

export interface ProjectionPoint {
  /** Seconds after the anchor. */
  s: number;
  med: number;
  lo: number;
  hi: number;
  /** Extreme-volatility edges: the 5th / 95th percentile of the look-alike paths, never narrower than the normal-tail equivalent of the quartile band, and widened when the last minute is more volatile than the last five. */
  xlo: number;
  xhi: number;
}

export interface Projection {
  issuedAt: number; // ms, anchor time (timestamp of the newest observation)
  price0: number;
  horizon: number; // seconds projected
  analogHorizon: number;
  n: number; // analog windows used
  similarity: number;
  step: number;
  pts: ProjectionPoint[];
  /** How much wilder the last minute is than the last five (1 = normal); the extreme edges are widened by it. */
  stress?: number;
  insufficient: boolean;
  note: string;
}

function wquantile(vals: number[], w: number[], q: number): number {
  const idx = vals.map((_, i) => i).sort((a, b) => vals[a] - vals[b]);
  const tot = w.reduce((a, b) => a + b, 0);
  let acc = 0;
  for (const i of idx) {
    acc += w[i];
    if (acc >= q * tot) return vals[i];
  }
  return vals[idx[idx.length - 1]];
}

/**
 * Projected path = similarity-weighted quantiles of what the price did after the closest historical look-alikes
 * of the current trajectory, each rescaled by (current vol / vol then). Median = "typical" continuation,
 * lo/hi = 25th/75th percentile. Uses only history whose full forward path was already known at the anchor.
 */
export function project(g: Grid, idx: AnalogIndex, i: number, horizon: number, step = 5): Projection {
  const base: Projection = { issuedAt: g.t[i], price0: g.p[i], horizon, analogHorizon: idx.horizon, n: 0, similarity: 0, step, pts: [], insufficient: true, note: "" };
  const an = findAnalogs(g, idx, i, 40);
  if (an.insufficient) return { ...base, note: an.note };
  const H = Math.min(horizon, idx.horizon);
  const sigNow = realizedVol(g, i, 300);
  const ends: { e: number; w: number; scale: number }[] = [];
  const tIndex = new Map<number, number>();
  // matches carry their end timestamp; recover the grid index by binary search
  for (const m of an.matches) {
    let lo = 0, hi = g.n - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (g.t[mid] <= m.t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans < 0 || forwardIndex(g, ans, H) < 0) continue;
    const sigThen = realizedVol(g, ans, 300);
    if (!(sigThen > 0)) continue;
    ends.push({ e: ans, w: m.weight, scale: Math.max(0.3, Math.min(3, sigNow / sigThen)) });
    tIndex.set(ans, ans);
  }
  if (ends.length < 8) return { ...base, note: `only ${ends.length} usable analog paths` };
  // when the market is suddenly wilder than usual, the extreme edges open up further (1 = normal, up to 2)
  const vShort = realizedVol(g, i, 60);
  const stress = sigNow > 0 && vShort > 0 ? Math.max(1, Math.min(2, vShort / sigNow)) : 1;
  const pts: ProjectionPoint[] = [];
  for (let s = 0; s <= H; s += step) {
    const rets: number[] = [];
    const ws: number[] = [];
    for (const m of ends) {
      const k = forwardIndex(g, m.e, s);
      if (k < 0 && s > 0) continue;
      rets.push(s === 0 ? 0 : (g.lp[k] - g.lp[m.e]) * m.scale);
      ws.push(m.w);
    }
    if (rets.length < 8) break;
    const p0 = g.p[i];
    const med = p0 * Math.exp(wquantile(rets, ws, 0.5));
    const lo = p0 * Math.exp(wquantile(rets, ws, 0.25));
    const hi = p0 * Math.exp(wquantile(rets, ws, 0.75));
    const NORMAL_TAIL = 2.44; // z(5%/95%) / z(25%/75%)
    const xlo = Math.min(p0 * Math.exp(wquantile(rets, ws, 0.05)), med - NORMAL_TAIL * (med - lo) * stress, lo);
    const xhi = Math.max(p0 * Math.exp(wquantile(rets, ws, 0.95)), med + NORMAL_TAIL * (hi - med) * stress, hi);
    pts.push({ s, med, lo, hi, xlo, xhi });
  }
  return { ...base, n: ends.length, similarity: an.similarity, pts, stress, insufficient: pts.length < 2, note: `${ends.length} look-alike windows from ${an.candidates.toLocaleString()} candidates` };
}
