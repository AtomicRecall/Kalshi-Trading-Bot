import { type Grid, validBack, realizedVol } from "./prep.ts";

export const LOOKBACK = 900; // seconds of history every feature vector needs

export const CORE_FEATURES = [
  "ret30z",
  "ret60z",
  "ret120z",
  "ret300z",
  "ret600z",
  "trendT300",
  "rangePos300",
  "rangePos900",
  "volRatio",
  "meanRevZ",
  "accelZ",
] as const;

const clip = (x: number, c = 5) => (x > c ? c : x < -c ? -c : x);

/**
 * Past-only features at index i (uses data at or before i). Returns null when fewer than LOOKBACK
 * contiguous seconds precede i or volatility is degenerate. Returns are scaled by the 5-minute
 * realized volatility so features are comparable across calm and violent regimes.
 */
export function coreFeatures(g: Grid, i: number): number[] | null {
  if (!validBack(g, i, LOOKBACK)) return null;
  const sig = realizedVol(g, i, 300);
  if (!(sig > 1e-9)) return null;
  const z = (k: number) => clip((g.lp[i] - g.lp[i - k]) / (sig * Math.sqrt(k)));
  // OLS trend over last 300s: t-statistic of the slope.
  const N = 300;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let k = 0; k <= N; k++) {
    const x = k;
    const y = g.lp[i - N + k];
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const m = N + 1;
  const denom = m * sxx - sx * sx;
  const slope = (m * sxy - sx * sy) / denom;
  const icpt = (sy - slope * sx) / m;
  let sse = 0;
  for (let k = 0; k <= N; k++) {
    const e = g.lp[i - N + k] - (icpt + slope * k);
    sse += e * e;
  }
  const se = Math.sqrt(sse / (m - 2) / (sxx - (sx * sx) / m));
  const trendT = se > 0 ? clip(slope / se, 8) / 2 : 0;

  const pos = (w: number) => {
    let lo = Infinity, hi = -Infinity;
    for (let k = i - w; k <= i; k++) {
      if (g.lp[k] < lo) lo = g.lp[k];
      if (g.lp[k] > hi) hi = g.lp[k];
    }
    return hi > lo ? (g.lp[i] - lo) / (hi - lo) - 0.5 : 0;
  };
  const sigLong = realizedVol(g, i, 900);
  const sigShort = realizedVol(g, i, 60);
  const volRatio = sigLong > 0 && sigShort > 0 ? Math.log(sigShort / sigLong) : 0;
  let ma = 0;
  for (let k = i - 300; k <= i; k++) ma += g.lp[k];
  ma /= 301;
  const meanRevZ = clip((g.lp[i] - ma) / (sig * Math.sqrt(150)));
  const accel = clip(((g.lp[i] - g.lp[i - 60]) - (g.lp[i - 60] - g.lp[i - 120])) / (sig * Math.sqrt(60) * Math.SQRT2));
  return [z(30), z(60), z(120), z(300), z(600), trendT, pos(300), pos(900), clip(volRatio, 3), meanRevZ, accel];
}
