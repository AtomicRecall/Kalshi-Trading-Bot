import { type Grid, validBack, realizedVol } from "./prep.ts";

export type PatternStatus = "confirmed" | "developing" | "invalidated";

export interface SupportPoint {
  t: number;
  v: number;
  label: string;
}

export interface Pattern {
  /** Stable key for historical-outcome lookup, e.g. "Uptrend". */
  name: string;
  /** +1 bullish, -1 bearish, 0 neutral/non-directional. */
  direction: -1 | 0 | 1;
  /** 0..1 how strongly the geometry/statistics match. Not a probability. */
  strength: number;
  status: PatternStatus;
  from: number;
  to: number;
  support: SupportPoint[];
  detail: string;
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

interface Swing {
  k: number; // index into the downsampled array
  p: number; // log price
  hi: boolean;
}

/** Zig-zag swing extraction: a reversal of at least `thr` (log units) confirms the previous extreme. */
function swings(y: number[], thr: number): Swing[] {
  const out: Swing[] = [];
  if (y.length < 3) return out;
  let dir = 0;
  let extK = 0;
  let extP = y[0];
  for (let k = 1; k < y.length; k++) {
    const p = y[k];
    if (dir >= 0 && p > extP) {
      extP = p;
      extK = k;
      if (dir === 0) dir = 1;
    } else if (dir <= 0 && p < extP) {
      extP = p;
      extK = k;
      if (dir === 0) dir = -1;
    }
    if (dir === 1 && extP - p >= thr) {
      out.push({ k: extK, p: extP, hi: true });
      dir = -1;
      extP = p;
      extK = k;
    } else if (dir === -1 && p - extP >= thr) {
      out.push({ k: extK, p: extP, hi: false });
      dir = 1;
      extP = p;
      extK = k;
    }
  }
  return out;
}

function olsT(y: number[], from: number, to: number): { slope: number; t: number; r2: number } {
  const n = to - from + 1;
  if (n < 4) return { slope: 0, t: 0, r2: 0 };
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (let k = 0; k < n; k++) {
    const yy = y[from + k];
    sx += k; sy += yy; sxx += k * k; sxy += k * yy; syy += yy * yy;
  }
  const dx = n * sxx - sx * sx;
  const slope = (n * sxy - sx * sy) / dx;
  const sst = syy - (sy * sy) / n;
  const ssr = slope * (sxy - (sx * sy) / n);
  const sse = Math.max(0, sst - ssr);
  const se = Math.sqrt(sse / (n - 2) / (sxx - (sx * sx) / n));
  return { slope, t: se > 0 ? slope / se : 0, r2: sst > 0 ? ssr / sst : 0 };
}

/**
 * Detect interpretable patterns on the `winSec` seconds ending at index i. Pure function of past data.
 * Returns [] when the window is not fully contiguous.
 */
export function detectPatterns(g: Grid, i: number, winSec: number): Pattern[] {
  if (!validBack(g, i, winSec)) return [];
  const step = Math.max(1, Math.round(winSec / 90));
  const idx: number[] = [];
  for (let k = i - winSec; k <= i; k += step) idx.push(k);
  if (idx[idx.length - 1] !== i) idx.push(i);
  const y = idx.map((k) => g.lp[k]);
  const T = idx.map((k) => g.t[k]);
  const P = idx.map((k) => g.p[k]);
  const n = y.length;
  const sig1 = realizedVol(g, i, Math.min(900, Math.max(winSec, 300))); // per-second
  if (!(sig1 > 1e-9)) return [];
  const sigStep = sig1 * Math.sqrt(step);
  const thr = Math.max(2.2 * sigStep * 2, 1e-5);
  const out: Pattern[] = [];
  const pt = (k: number, label: string): SupportPoint => ({ t: T[k], v: P[k], label });
  const first = 0;
  const last = n - 1;
  const third = Math.floor(n / 3);

  // ---- Trend (OLS t-stat and fit quality) ----
  const tr = olsT(y, first, last);
  const net = (y[last] - y[first]) / (sig1 * Math.sqrt(winSec));
  if (Math.abs(tr.t) > 3 && tr.r2 > 0.35) {
    const up = tr.slope > 0;
    const strength = clamp01(tr.r2 * clamp01((Math.abs(tr.t) - 2) / 10) * 1.6);
    out.push({
      name: up ? "Uptrend" : "Downtrend",
      direction: up ? 1 : -1,
      strength,
      status: Math.abs(tr.t) > 6 && tr.r2 > 0.6 ? "confirmed" : "developing",
      from: T[first],
      to: T[last],
      support: [pt(first, "window start"), pt(last, "now")],
      detail: `slope t=${tr.t.toFixed(1)}, R²=${tr.r2.toFixed(2)}, net move ${net.toFixed(1)}σ`,
    });
  }

  // ---- Swing structure ----
  const sw = swings(y, thr);
  const highs = sw.filter((s) => s.hi);
  const lows = sw.filter((s) => !s.hi);
  if (highs.length >= 2 && lows.length >= 2) {
    const h2 = highs.slice(-2);
    const l2 = lows.slice(-2);
    const hh = h2[1].p > h2[0].p;
    const hl = l2[1].p > l2[0].p;
    const lh = h2[1].p < h2[0].p;
    const ll = l2[1].p < l2[0].p;
    const pts = [pt(h2[0].k, "high 1"), pt(h2[1].k, "high 2"), pt(l2[0].k, "low 1"), pt(l2[1].k, "low 2")];
    const span = Math.abs(h2[1].p - h2[0].p) + Math.abs(l2[1].p - l2[0].p);
    const strength = clamp01(span / (thr * 4));
    if (hh && hl) {
      out.push({ name: "Higher highs & higher lows", direction: 1, strength: clamp01(0.4 + strength * 0.6), status: "confirmed", from: T[Math.min(h2[0].k, l2[0].k)], to: T[last], support: pts, detail: "last two swing highs and lows are both rising" });
    } else if (lh && ll) {
      out.push({ name: "Lower highs & lower lows", direction: -1, strength: clamp01(0.4 + strength * 0.6), status: "confirmed", from: T[Math.min(h2[0].k, l2[0].k)], to: T[last], support: pts, detail: "last two swing highs and lows are both falling" });
    }
  }

  // ---- Range / support-resistance / breakout over the window excluding the last third ----
  if (n > 12) {
    const refEnd = n - 1 - Math.max(2, third);
    let rHi = -Infinity, rLo = Infinity, kHi = 0, kLo = 0;
    for (let k = first; k <= refEnd; k++) {
      if (y[k] > rHi) { rHi = y[k]; kHi = k; }
      if (y[k] < rLo) { rLo = y[k]; kLo = k; }
    }
    const range = rHi - rLo;
    const noise = sigStep * Math.sqrt(refEnd - first + 1);
    const cur = y[last];
    const recentMax = Math.max(...y.slice(refEnd + 1));
    const recentMin = Math.min(...y.slice(refEnd + 1));
    const tol = Math.max(0.25 * range, sigStep * 2);

    // Consolidation: low efficiency ratio and a range no larger than diffusion would give.
    let path = 0;
    for (let k = 1; k < n; k++) path += Math.abs(y[k] - y[k - 1]);
    const er = path > 0 ? Math.abs(y[last] - y[first]) / path : 0;
    const wholeRange = Math.max(...y) - Math.min(...y);
    if (er < 0.12 && wholeRange < 3.2 * sig1 * Math.sqrt(winSec)) {
      out.push({
        name: "Consolidation / sideways range",
        direction: 0,
        strength: clamp01((0.12 - er) / 0.12 * 0.7 + 0.3 * clamp01(1 - wholeRange / (3.2 * sig1 * Math.sqrt(winSec)))),
        status: "confirmed",
        from: T[first],
        to: T[last],
        support: [pt(kHi, "range high"), pt(kLo, "range low")],
        detail: `efficiency ratio ${er.toFixed(2)}, range ${(wholeRange * 1e4).toFixed(1)}bp`,
      });
    }

    if (range > noise * 0.8) {
      const upBreak = recentMax - rHi;
      const dnBreak = rLo - recentMin;
      if (upBreak > 0.3 * sigStep * Math.sqrt(3) && cur > rHi) {
        out.push({ name: "Breakout (up)", direction: 1, strength: clamp01(upBreak / (sigStep * 6) + 0.25), status: cur - rHi > 0.5 * sigStep ? "confirmed" : "developing", from: T[kHi], to: T[last], support: [pt(kHi, "prior range high"), pt(last, "now")], detail: `${(upBreak * 1e4).toFixed(1)}bp above prior range high` });
      } else if (upBreak > 0.3 * sigStep * Math.sqrt(3) && cur <= rHi) {
        out.push({ name: "Failed breakout (up)", direction: -1, strength: clamp01(upBreak / (sigStep * 5) + 0.2), status: "confirmed", from: T[kHi], to: T[last], support: [pt(kHi, "prior range high"), pt(last, "back inside")], detail: "pushed above the prior range high then fell back inside" });
      }
      if (dnBreak > 0.3 * sigStep * Math.sqrt(3) && cur < rLo) {
        out.push({ name: "Breakout (down)", direction: -1, strength: clamp01(dnBreak / (sigStep * 6) + 0.25), status: rLo - cur > 0.5 * sigStep ? "confirmed" : "developing", from: T[kLo], to: T[last], support: [pt(kLo, "prior range low"), pt(last, "now")], detail: `${(dnBreak * 1e4).toFixed(1)}bp below prior range low` });
      } else if (dnBreak > 0.3 * sigStep * Math.sqrt(3) && cur >= rLo) {
        out.push({ name: "Failed breakout (down)", direction: 1, strength: clamp01(dnBreak / (sigStep * 5) + 0.2), status: "confirmed", from: T[kLo], to: T[last], support: [pt(kLo, "prior range low"), pt(last, "back inside")], detail: "pushed below the prior range low then recovered" });
      }
      // Support/resistance interaction: price near a prior extreme that was already touched twice.
      const touchesHi = highs.filter((s) => rHi - s.p < tol * 0.4).length;
      const touchesLo = lows.filter((s) => s.p - rLo < tol * 0.4).length;
      if (touchesHi >= 2 && rHi - cur < tol * 0.5 && cur <= rHi + 1e-12) {
        out.push({ name: "Testing resistance", direction: -1, strength: clamp01(0.25 + 0.15 * touchesHi), status: "developing", from: T[kHi], to: T[last], support: highs.filter((s) => rHi - s.p < tol * 0.4).map((s) => pt(s.k, "touch")), detail: `${touchesHi} prior touches near the range high` });
      }
      if (touchesLo >= 2 && cur - rLo < tol * 0.5 && cur >= rLo - 1e-12) {
        out.push({ name: "Testing support", direction: 1, strength: clamp01(0.25 + 0.15 * touchesLo), status: "developing", from: T[kLo], to: T[last], support: lows.filter((s) => s.p - rLo < tol * 0.4).map((s) => pt(s.k, "touch")), detail: `${touchesLo} prior touches near the range low` });
      }
    }
  }

  // ---- Double top / bottom ----
  if (sw.length >= 3) {
    const [a, b, c] = sw.slice(-3);
    const tolEq = thr * 0.6;
    if (a.hi && !b.hi && c.hi && Math.abs(a.p - c.p) < tolEq && a.p - b.p > thr) {
      const broken = y[last] < b.p;
      out.push({ name: "Double top", direction: -1, strength: clamp01(0.4 + (1 - Math.abs(a.p - c.p) / tolEq) * 0.3 + (broken ? 0.3 : 0)), status: broken ? "confirmed" : y[last] > a.p + tolEq ? "invalidated" : "developing", from: T[a.k], to: T[last], support: [pt(a.k, "top 1"), pt(b.k, "trough"), pt(c.k, "top 2")], detail: broken ? "price broke below the trough" : "two similar highs, neckline not yet broken" });
    }
    if (!a.hi && b.hi && !c.hi && Math.abs(a.p - c.p) < tolEq && b.p - a.p > thr) {
      const broken = y[last] > b.p;
      out.push({ name: "Double bottom", direction: 1, strength: clamp01(0.4 + (1 - Math.abs(a.p - c.p) / tolEq) * 0.3 + (broken ? 0.3 : 0)), status: broken ? "confirmed" : y[last] < a.p - tolEq ? "invalidated" : "developing", from: T[a.k], to: T[last], support: [pt(a.k, "bottom 1"), pt(b.k, "peak"), pt(c.k, "bottom 2")], detail: broken ? "price broke above the peak" : "two similar lows, neckline not yet broken" });
    }
  }

  // ---- Momentum acceleration / deceleration / reversal ----
  if (n > 9) {
    const a = Math.floor(n / 3);
    const r1 = y[last] - y[last - a]; // most recent third
    const r2 = y[last - a] - y[last - 2 * a]; // previous third
    const sd = sigStep * Math.sqrt(a);
    if (Math.abs(r1) > 0.8 * sd && Math.sign(r1) === Math.sign(r2) && Math.abs(r1) > 1.4 * Math.abs(r2)) {
      out.push({ name: "Momentum acceleration", direction: r1 > 0 ? 1 : -1, strength: clamp01((Math.abs(r1) / Math.max(Math.abs(r2), 1e-12) - 1.4) / 3 + 0.3), status: "developing", from: T[last - 2 * a], to: T[last], support: [pt(last - 2 * a, "start"), pt(last - a, "mid"), pt(last, "now")], detail: `latest third moved ${(r1 / sd).toFixed(1)}σ vs ${(r2 / sd).toFixed(1)}σ before` });
    } else if (Math.abs(r2) > 1.2 * sd && Math.sign(r1) === Math.sign(r2) && Math.abs(r1) < 0.4 * Math.abs(r2)) {
      out.push({ name: "Momentum deceleration", direction: r2 > 0 ? -1 : 1, strength: clamp01(0.2 + 0.4 * (1 - Math.abs(r1) / Math.abs(r2))), status: "developing", from: T[last - 2 * a], to: T[last], support: [pt(last - 2 * a, "start"), pt(last - a, "mid"), pt(last, "now")], detail: "trend still in the same direction but losing speed" });
    }
    const prior = olsT(y, first, last - a);
    const recent = olsT(y, last - a, last);
    if (Math.abs(prior.t) > 2.5 && Math.abs(recent.t) > 1.5 && Math.sign(prior.slope) !== Math.sign(recent.slope)) {
      const dirR = recent.slope > 0 ? 1 : -1;
      out.push({ name: dirR > 0 ? "Bullish reversal" : "Bearish reversal", direction: dirR, strength: clamp01(Math.min(Math.abs(prior.t), 8) / 16 + Math.min(Math.abs(recent.t), 6) / 12), status: Math.abs(recent.t) > 3 ? "confirmed" : "developing", from: T[first], to: T[last], support: [pt(first, "prior leg start"), pt(last - a, "turning point"), pt(last, "now")], detail: `prior leg t=${prior.t.toFixed(1)}, latest leg t=${recent.t.toFixed(1)}` });
    }
  }

  // ---- Volatility regime ----
  const sShort = realizedVol(g, i, Math.max(30, Math.round(winSec / 4)));
  const sLong = realizedVol(g, i, 900);
  if (sShort > 0 && sLong > 0) {
    const ratio = sShort / sLong;
    if (ratio > 1.6) out.push({ name: "Volatility expansion", direction: 0, strength: clamp01((ratio - 1.6) / 1.5 + 0.3), status: "confirmed", from: T[last - Math.floor(n / 4)], to: T[last], support: [], detail: `short-term vol is ${ratio.toFixed(1)}x the 15-minute level` });
    else if (ratio < 0.6) out.push({ name: "Volatility contraction", direction: 0, strength: clamp01((0.6 - ratio) / 0.4 + 0.3), status: "confirmed", from: T[last - Math.floor(n / 4)], to: T[last], support: [], detail: `short-term vol is ${ratio.toFixed(2)}x the 15-minute level` });
  }

  // ---- Short-term mean reversion (stretch from the window mean) ----
  {
    let m = 0;
    for (let k = 0; k < n; k++) m += y[k];
    m /= n;
    const zz = (y[last] - m) / (sig1 * Math.sqrt(winSec / 2));
    if (Math.abs(zz) > 1.4) {
      out.push({ name: zz > 0 ? "Stretched above window mean" : "Stretched below window mean", direction: zz > 0 ? -1 : 1, strength: clamp01((Math.abs(zz) - 1.4) / 2 + 0.2), status: "developing", from: T[first], to: T[last], support: [pt(last, "now")], detail: `${zz.toFixed(1)}σ from the window mean (mean-reversion candidate)` });
    }
  }
  return out;
}

/** Net directional pattern score and agreement used as model inputs. */
export function patternSummary(ps: Pattern[]): { score: number; agreement: number } {
  let score = 0;
  let wsum = 0;
  let pos = 0;
  let neg = 0;
  for (const p of ps) {
    if (p.direction === 0 || p.status === "invalidated") continue;
    const w = p.strength * (p.status === "confirmed" ? 1 : 0.5);
    score += p.direction * w;
    wsum += w;
    if (p.direction > 0) pos++;
    else neg++;
  }
  const tot = pos + neg;
  const agreement = tot ? Math.max(pos, neg) / tot : 0;
  return { score: wsum > 0 ? score / Math.max(1, wsum) : 0, agreement };
}
