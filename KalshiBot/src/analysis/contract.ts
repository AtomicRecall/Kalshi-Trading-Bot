import { type Grid, realizedVol } from "./prep.ts";

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf). */
export function normCdf(x: number): number {
  const s = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + s * y);
}

export interface ContractModelInput {
  /** Latest BRTI level and its timestamp (ms). */
  price: number;
  now: number;
  /** Observations (t ms, v) inside the 60s settlement window that are already known. */
  knownInWindow: number[];
  closeMs: number;
  strike: number;
  /** Per-second return volatility (log). */
  sigma: number;
}

export interface ContractEstimate {
  pYes: number;
  meanFinal: number;
  sdFinal: number;
  secondsToClose: number;
  knownSeconds: number;
  settled: boolean;
  method: string;
}

/**
 * P(YES) for "simple average of the 60 seconds of BRTI before close >= strike" under a driftless
 * random walk with per-second vol sigma. Handles the partially-observed settlement window exactly
 * (known seconds are fixed, unknown ones are Brownian increments from the latest price).
 */
export function contractProbability(inp: ContractModelInput): ContractEstimate {
  const winStart = inp.closeMs - 60_000;
  const known = inp.knownInWindow.length;
  const u = 60 - known; // unknown settlement-window observations
  const tau0 = Math.max(0, (winStart - inp.now) / 1000);
  const ksum = inp.knownInWindow.reduce((a, b) => a + b, 0);
  const S = inp.price;
  const mean = (ksum + u * S) / 60;
  // Var(sum of u future points) = sigma^2 * S^2 * (u^2 * tau0 + u(u+1)(2u+1)/6); /3600 for the average.
  const varU = u > 0 ? (u * u * tau0 + (u * (u + 1) * (2 * u + 1)) / 6) / 3600 : 0;
  const sd = inp.sigma * S * Math.sqrt(varU);
  const settled = u <= 0;
  const pYes = settled ? (mean >= inp.strike ? 1 : 0) : sd > 0 ? 1 - normCdf((inp.strike - mean) / sd) : mean >= inp.strike ? 1 : 0;
  return {
    pYes,
    meanFinal: mean,
    sdFinal: sd,
    secondsToClose: Math.max(0, (inp.closeMs - inp.now) / 1000),
    knownSeconds: known,
    settled,
    method: "driftless Brownian motion on BRTI, realized vol blend (5m/15m), exact handling of the partially observed 60s settlement average",
  };
}

export type VarianceRatios = { tau: number; ratio: number }[];

/**
 * Variance ratio VR(tau) = Var(tau-second return) / (tau * Var(1s return)). BRTI's 1-second series is smoothed
 * (positively autocorrelated), so multi-minute variance exceeds sqrt-time scaling of the 1s vol; this measures it.
 */
export function varianceRatios(g: Grid, upTo = g.n, taus = [30, 60, 120, 300, 600, 900]): VarianceRatios {
  let s1 = 0, c1 = 0;
  for (let i = 1; i < upTo; i++) {
    if (g.runStart[i] === g.runStart[i - 1] || i - 1 >= g.runStart[i]) {
      if (g.t[i] - g.t[i - 1] <= 3000) { s1 += (g.lp[i] - g.lp[i - 1]) ** 2; c1++; }
    }
  }
  const v1 = c1 ? s1 / c1 : 0;
  return taus.map((tau) => {
    let s = 0, c = 0;
    for (let i = tau; i < upTo; i += 15) {
      if (g.runStart[i] <= i - tau && Math.abs(g.t[i] - g.t[i - tau] - tau * 1000) <= 2500) { s += (g.lp[i] - g.lp[i - tau]) ** 2; c++; }
    }
    return { tau, ratio: c > 20 && v1 > 0 ? s / c / (tau * v1) : 1 };
  });
}

export function ratioAt(vr: VarianceRatios | undefined, tau: number): number {
  if (!vr || !vr.length) return 1;
  if (tau <= vr[0].tau) return vr[0].ratio;
  for (let k = 1; k < vr.length; k++) {
    if (tau <= vr[k].tau) {
      const a = vr[k - 1], b = vr[k];
      return a.ratio + ((b.ratio - a.ratio) * (tau - a.tau)) / (b.tau - a.tau);
    }
  }
  return vr[vr.length - 1].ratio;
}

export function blendedSigma(g: Grid, i: number): number {
  const s300 = realizedVol(g, i, 300);
  const s900 = realizedVol(g, i, 900);
  if (s300 <= 0 && s900 <= 0) return 0;
  if (s900 <= 0) return s300;
  if (s300 <= 0) return s900;
  return Math.sqrt(0.4 * s300 * s300 + 0.6 * s900 * s900);
}

export interface ContractBacktest {
  remainingSec: number;
  n: number;
  brier: number;
  logLoss: number;
  baselineBrier: number;
  accuracy: number;
  note: string;
}

/**
 * Replays the contract model over historical 15-minute windows (UTC :00/:15/:30/:45 boundaries) using only
 * data available at the evaluation time, and scores it against the realised settlement (avg of the last 60s
 * vs avg of the 60s before open). Kalshi odds history is not available, so this validates the model alone.
 */
export function backtestContract(g: Grid, remainings = [600, 300, 120]): ContractBacktest[] {
  // Variance ratios are fitted on the first 40% only; scoring starts after that point (no look-ahead).
  const split = Math.floor(g.n * 0.4);
  const vr = varianceRatios(g, split);
  const Q = 900_000;
  const out: ContractBacktest[] = [];
  const avgBefore = (endIdx: number): number | null => {
    if (endIdx < 59 || g.runStart[endIdx] > endIdx - 59 || Math.abs(g.t[endIdx] - g.t[endIdx - 59] - 59000) > 2500) return null;
    let s = 0;
    for (let k = endIdx - 59; k <= endIdx; k++) s += g.p[k];
    return s / 60;
  };
  const idxAt = (t: number) => {
    let lo = 0, hi = g.n - 1, ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (g.t[m] <= t) { ans = m; lo = m + 1; } else hi = m - 1;
    }
    return ans;
  };
  for (const rem of remainings) {
    let n = 0, b = 0, ll = 0, bb = 0, acc = 0;
    const startT = Math.ceil(g.t[split] / Q) * Q;
    for (let open = startT; open + Q <= g.t[g.n - 1]; open += Q) {
      const close = open + Q;
      const iOpen = idxAt(open);
      const iClose = idxAt(close);
      const iNow = idxAt(close - rem * 1000);
      if (iOpen < 60 || iClose < 0 || iNow < 900) continue;
      if (Math.abs(g.t[iClose] - close) > 2500 || Math.abs(g.t[iOpen] - open) > 2500 || Math.abs(g.t[iNow] - (close - rem * 1000)) > 2500) continue;
      const strike = avgBefore(iOpen);
      const final = avgBefore(iClose);
      if (strike === null || final === null) continue;
      if (g.runStart[iClose] > iOpen) continue;
      const sigma = blendedSigma(g, iNow) * Math.sqrt(ratioAt(vr, rem + 20));
      if (!(sigma > 0)) continue;
      const known: number[] = [];
      for (let k = iNow; k >= 0 && g.t[k] > close - 60_000; k--) known.push(g.p[k]);
      const est = contractProbability({ price: g.p[iNow], now: g.t[iNow], knownInWindow: known, closeMs: close, strike, sigma });
      const y = final >= strike ? 1 : 0;
      const p = Math.min(1 - 1e-6, Math.max(1e-6, est.pYes));
      b += (p - y) ** 2;
      ll += -(y ? Math.log(p) : Math.log(1 - p));
      bb += (0.5 - y) ** 2;
      acc += (p > 0.5) === (y === 1) ? 1 : 0;
      n++;
    }
    out.push({ remainingSec: rem, n, brier: n ? b / n : NaN, logLoss: n ? ll / n : NaN, baselineBrier: n ? bb / n : NaN, accuracy: n ? acc / n : NaN, note: n < 30 ? "small sample" : "" });
  }
  return out;
}
