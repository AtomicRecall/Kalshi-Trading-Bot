// SYNTHETIC TEST FIXTURES. Never imported by application code; never mixed into the live dashboard.
import type { Obs } from "../src/types.ts";
import { buildGrid } from "../src/analysis/prep.ts";

export const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function gauss(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

/** 1-second synthetic series. regimeDrift adds a hidden slow +/- drift. phi>0 adds return autocorrelation (momentum), phi<0 mean reversion. */
export function synthetic(n: number, opts: { seed?: number; phi?: number; vol?: number; start?: number; t0?: number; regimeDrift?: number; regimeFlip?: number } = {}): Obs[] {
  const r = rng(opts.seed ?? 1);
  const vol = opts.vol ?? 2e-5;
  const phi = opts.phi ?? 0;
  let p = opts.start ?? 80000;
  let prev = 0;
  let regime = 1;
  const out: Obs[] = [];
  for (let i = 0; i < n; i++) {
    if (opts.regimeDrift && r() < (opts.regimeFlip ?? 1 / 900)) regime = -regime; // hidden persistent drift regime (planted, learnable)
    const ret = phi * prev + (opts.regimeDrift ?? 0) * regime + vol * gauss(r);
    prev = ret;
    p *= Math.exp(ret);
    out.push({ t: (opts.t0 ?? T0) + i * 1000, v: p });
  }
  return out;
}

export const gridOf = (obs: Obs[]) =>
  buildGrid(
    obs.map((o) => o.t),
    obs.map((o) => o.v),
  );

/** Piecewise-linear path through (seconds, price) knots with tiny noise, 1s sampling. */
export function shape(knots: [number, number][], seed = 3, noise = 0.3): Obs[] {
  const r = rng(seed);
  const out: Obs[] = [];
  for (let k = 1; k < knots.length; k++) {
    const [s0, p0] = knots[k - 1];
    const [s1, p1] = knots[k];
    for (let s = s0; s < s1; s++) out.push({ t: T0 + s * 1000, v: p0 + ((p1 - p0) * (s - s0)) / (s1 - s0) + noise * gauss(r) });
  }
  const [sl, pl] = knots[knots.length - 1];
  out.push({ t: T0 + sl * 1000, v: pl });
  return out;
}

/** Build a Kalshi-style live_data payload (hourly 1s timeseries) for mock fetch. */
export function liveDataPayload(obs: Obs[], opts: { event?: string; historical?: boolean } = {}) {
  return {
    live_data: {
      default_range: "15min",
      is_historical: opts.historical ?? false,
      range_options: ["5min", "15min", "1h"],
      type: "crypto",
      details: {
        coin: "BTC",
        event_ticker: opts.event ?? "KXBTC15M-TEST",
        maturity_ts_ms: (obs.at(-1)?.t ?? 0) + 60_000,
        candlesticks: { "1M": [] },
        timeseries: obs.map((o) => ({ t: o.t, v: o.v })),
      },
    },
  };
}
