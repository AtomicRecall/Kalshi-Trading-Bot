import { test } from "node:test";
import assert from "node:assert/strict";
import { detectPatterns, patternSummary } from "../src/analysis/patterns.ts";
import { buildAnalogIndex, findAnalogs } from "../src/analysis/analogs.ts";
import { coreFeatures } from "../src/analysis/features.ts";
import { buildGrid } from "../src/analysis/prep.ts";
import { gridOf, shape, synthetic, T0, rng, gauss } from "./fixtures.ts";

const names = (ps: { name: string }[]) => ps.map((p) => p.name);

test("steady climb is an uptrend with higher highs/lows and no bearish structure", () => {
  const g = gridOf(shape([[0, 1000], [1200, 1000], [1500, 1060]], 5, 0.4).concat([]));
  const ps = detectPatterns(g, g.n - 1, 300);
  assert.ok(names(ps).includes("Uptrend"), names(ps).join(","));
  const up = ps.find((p) => p.name === "Uptrend")!;
  assert.equal(up.direction, 1);
  assert.ok(up.strength > 0.4);
  assert.ok(up.support.length >= 2);
  assert.ok(!names(ps).includes("Downtrend"));
});

test("steady fall is a downtrend", () => {
  const g = gridOf(shape([[0, 1000], [1200, 1000], [1500, 940]], 6, 0.4));
  const ps = detectPatterns(g, g.n - 1, 300);
  assert.ok(names(ps).includes("Downtrend"));
  assert.ok(patternSummary(ps).score < 0);
});

test("sideways noise is flagged as consolidation, not a trend", () => {
  const r = rng(9);
  const knots: [number, number][] = [];
  const obs = Array.from({ length: 1500 }, (_, i) => ({ t: T0 + i * 1000, v: 1000 + 0.15 * gauss(r) + 0.4 * Math.sin(i / 20) }));
  const g = gridOf(obs);
  const ps = detectPatterns(g, g.n - 1, 300);
  assert.ok(names(ps).includes("Consolidation / sideways range"), names(ps).join(","));
  assert.ok(!names(ps).includes("Uptrend") && !names(ps).includes("Downtrend"));
  void knots;
});

test("double top: two equal highs then a break of the trough is bearish and confirmed", () => {
  const g = gridOf(shape([[0, 1000], [1000, 1000], [1060, 1030], [1120, 1012], [1180, 1030], [1240, 1000], [1260, 996]], 2, 0.05));
  const ps = detectPatterns(g, g.n - 1, 300);
  const dt = ps.find((p) => p.name === "Double top");
  assert.ok(dt, names(ps).join(","));
  assert.equal(dt!.direction, -1);
  assert.equal(dt!.status, "confirmed");
  assert.equal(dt!.support.length, 3);
});

test("breakout above a range is up; failing back inside is reported as failed breakout (bearish)", () => {
  const base: [number, number][] = [[0, 1000], [900, 1000], [1000, 1003], [1100, 997], [1200, 1003], [1260, 997]];
  const brk = gridOf(shape([...base, [1300, 1012], [1320, 1016]], 4, 0.05));
  assert.ok(names(detectPatterns(brk, brk.n - 1, 420)).some((n) => n.startsWith("Breakout (up)")));
  const fail = gridOf(shape([...base, [1285, 1010], [1320, 1001]], 4, 0.05));
  const ps = detectPatterns(fail, fail.n - 1, 420);
  const f = ps.find((p) => p.name === "Failed breakout (up)");
  assert.ok(f, names(ps).join(","));
  assert.equal(f!.direction, -1);
});

test("volatility expansion is detected and is non-directional", () => {
  const r = rng(4);
  let p = 1000;
  const obs = Array.from({ length: 1500 }, (_, i) => {
    p *= Math.exp((i > 1380 ? 8e-4 : 5e-5) * gauss(r));
    return { t: T0 + i * 1000, v: p };
  });
  const g = gridOf(obs);
  const ve = detectPatterns(g, g.n - 1, 300).find((x) => x.name === "Volatility expansion");
  assert.ok(ve);
  assert.equal(ve!.direction, 0);
});

test("windows containing a data gap yield no patterns instead of spurious ones", () => {
  const obs = shape([[0, 1000], [1500, 1100]]).filter((o) => o.t < T0 + 1300_000 || o.t > T0 + 1400_000);
  const g = gridOf(obs);
  assert.deepEqual(detectPatterns(g, g.n - 1, 300), []);
});

test("analog matching recovers a planted repeated trajectory and reports its real outcomes", () => {
  // A noisy walk with the same distinctive 5-minute "ramp then dip" shape planted 40 times, each followed by a rise.
  const r = rng(11);
  const seg: number[] = [];
  const out: { t: number; v: number }[] = [];
  let p = 1000;
  let i = 0;
  const push = (ret: number) => {
    p *= Math.exp(ret);
    out.push({ t: T0 + i++ * 1000, v: p });
  };
  const shapeRet = (k: number) => (k < 200 ? 6e-5 : k < 300 ? -9e-5 : 0); // ramp up then dip over 300s
  for (let rep = 0; rep < 45; rep++) {
    for (let k = 0; k < 600; k++) push(2e-5 * gauss(r)); // noise segment
    for (let k = 0; k < 300; k++) push(shapeRet(k) + 8e-6 * gauss(r)); // the planted shape
    for (let k = 0; k < 300; k++) push(1.5e-5 + 8e-6 * gauss(r)); // consistent rise afterwards
  }
  void seg;
  const g = gridOf(out);
  const idx = buildAnalogIndex(g, 300, 300, 10);
  // Query at the end of the 44th shape instance (past-only candidates remain plentiful).
  const q = 600 + 43 * 1200 + 300 + 600 - 600; // index right at the end of a planted shape
  const iq = 43 * 1200 + 600 + 300 - 1;
  const res = findAnalogs(g, idx, iq);
  assert.equal(res.insufficient, false, res.note);
  assert.ok(res.n >= 8);
  assert.ok(res.up / res.n > 0.8, `up ${res.up}/${res.n}`);
  assert.ok(res.similarity > 0.3);
  void q;
});

test("analogs never use candidates whose outcome was not yet observable (no look-ahead)", () => {
  const g = gridOf(synthetic(6000, { seed: 21 }));
  const idx = buildAnalogIndex(g, 300, 300, 10);
  const i = 3000;
  const res = findAnalogs(g, idx, i);
  for (const m of res.matches) assert.ok(m.t + 300_000 <= g.t[i] + 1, "candidate window + horizon must end before the query time");
});

test("analogs say 'insufficient' rather than inventing matches when history is short", () => {
  const g = gridOf(synthetic(900, { seed: 5 }));
  const idx = buildAnalogIndex(g, 300, 300, 10);
  const res = findAnalogs(g, idx, g.n - 1);
  assert.equal(res.insufficient, true);
  assert.equal(res.matches.length, 0);
  assert.match(res.note, /comparable|distinct|contiguous/);
});

test("features are past-only: altering future data does not change features at time i", () => {
  const obs = synthetic(3000, { seed: 8 });
  const g1 = gridOf(obs);
  const mutated = obs.map((o, k) => (k > 2000 ? { ...o, v: o.v * (1 + 0.05 * Math.sin(k)) } : o));
  const g2 = gridOf(mutated);
  assert.deepEqual(coreFeatures(g1, 2000), coreFeatures(g2, 2000));
  assert.notDeepEqual(coreFeatures(g1, 2500), coreFeatures(g2, 2500));
  void buildGrid;
});
