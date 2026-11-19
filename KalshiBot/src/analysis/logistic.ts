/** Small dependency-free L2-regularised logistic regression (Newton / IRLS) and scoring helpers. */

export interface LogisticModel {
  mean: number[];
  std: number[];
  w: number[];
  bias: number;
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-35, Math.min(35, z))));
export const logit = (p: number) => Math.log(Math.min(1 - 1e-6, Math.max(1e-6, p)) / (1 - Math.min(1 - 1e-6, Math.max(1e-6, p))));
export { sigmoid };
/** Winsorise standardised features so a single extreme out-of-sample value cannot dominate the logit. */
const wz = (z: number) => (z > 3 ? 3 : z < -3 ? -3 : z);

function solve(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / (M[r][r] || 1e-12);
  }
  return x;
}

export function fitLogistic(X: number[][], y: ArrayLike<number>, l2 = 5, iters = 25): LogisticModel {
  const n = X.length;
  const d = n ? X[0].length : 0;
  const mean = new Array(d).fill(0);
  const std = new Array(d).fill(1);
  for (let j = 0; j < d; j++) {
    let m = 0;
    for (let i = 0; i < n; i++) m += X[i][j];
    m /= n || 1;
    let s = 0;
    for (let i = 0; i < n; i++) s += (X[i][j] - m) ** 2;
    mean[j] = m;
    std[j] = Math.sqrt(s / Math.max(1, n - 1)) || 1;
  }
  const Z = X.map((r) => r.map((v, j) => wz((v - mean[j]) / std[j])));
  // theta = [bias, w...]
  let th = new Array(d + 1).fill(0);
  for (let it = 0; it < iters; it++) {
    const g = new Array(d + 1).fill(0);
    const H: number[][] = Array.from({ length: d + 1 }, () => new Array(d + 1).fill(0));
    for (let i = 0; i < n; i++) {
      let z = th[0];
      for (let j = 0; j < d; j++) z += th[j + 1] * Z[i][j];
      const p = sigmoid(z);
      const r = p - y[i];
      const wgt = Math.max(p * (1 - p), 1e-6);
      g[0] += r;
      for (let j = 0; j < d; j++) {
        g[j + 1] += r * Z[i][j];
        for (let k = j; k < d; k++) H[j + 1][k + 1] += wgt * Z[i][j] * Z[i][k];
        H[0][j + 1] += wgt * Z[i][j];
      }
      H[0][0] += wgt;
    }
    for (let j = 0; j <= d; j++) for (let k = 0; k < j; k++) H[j][k] = H[k][j];
    for (let j = 1; j <= d; j++) {
      g[j] += l2 * th[j];
      H[j][j] += l2;
    }
    const step = solve(H, g);
    let mx = 0;
    for (let j = 0; j <= d; j++) {
      th[j] -= step[j];
      mx = Math.max(mx, Math.abs(step[j]));
    }
    if (mx < 1e-6) break;
  }
  return { mean, std, w: th.slice(1), bias: th[0] };
}

export function predictLogistic(m: LogisticModel, x: number[]): number {
  let z = m.bias;
  for (let j = 0; j < m.w.length; j++) z += m.w[j] * wz((x[j] - m.mean[j]) / m.std[j]);
  return sigmoid(z);
}

export interface Scores {
  n: number;
  brier: number;
  logLoss: number;
  accuracy: number;
}

export function score(p: ArrayLike<number>, y: ArrayLike<number>): Scores {
  const n = p.length;
  let b = 0, l = 0, a = 0;
  for (let i = 0; i < n; i++) {
    const pi = Math.min(1 - 1e-9, Math.max(1e-9, p[i]));
    b += (pi - y[i]) ** 2;
    l += -(y[i] * Math.log(pi) + (1 - y[i]) * Math.log(1 - pi));
    a += (pi > 0.5) === (y[i] === 1) ? 1 : 0;
  }
  return { n, brier: n ? b / n : NaN, logLoss: n ? l / n : NaN, accuracy: n ? a / n : NaN };
}

export interface CalBin {
  lo: number;
  hi: number;
  n: number;
  meanPred: number;
  freqUp: number;
}

export function calibrationBins(p: ArrayLike<number>, y: ArrayLike<number>, bins = 10): CalBin[] {
  const out: CalBin[] = Array.from({ length: bins }, (_, k) => ({ lo: k / bins, hi: (k + 1) / bins, n: 0, meanPred: 0, freqUp: 0 }));
  for (let i = 0; i < p.length; i++) {
    const k = Math.min(bins - 1, Math.floor(p[i] * bins));
    out[k].n++;
    out[k].meanPred += p[i];
    out[k].freqUp += y[i];
  }
  for (const b of out) {
    if (b.n) {
      b.meanPred /= b.n;
      b.freqUp /= b.n;
    }
  }
  return out.filter((b) => b.n > 0);
}

/** Platt scaling: p' = sigmoid(a * logit(p) + b), fitted on out-of-sample predictions. */
export function fitPlatt(p: ArrayLike<number>, y: ArrayLike<number>): { a: number; b: number } {
  const X: number[][] = [];
  for (let i = 0; i < p.length; i++) X.push([logit(p[i])]);
  // Reuse the logistic fitter on a single standardised feature, then un-standardise.
  const m = fitLogistic(X, y, 1, 30);
  const a = m.w[0] / m.std[0];
  const b = m.bias - (m.w[0] * m.mean[0]) / m.std[0];
  return { a, b };
}

export const applyPlatt = (c: { a: number; b: number }, p: number) => sigmoid(c.a * logit(p) + c.b);
