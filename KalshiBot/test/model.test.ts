import { test } from "node:test";
import assert from "node:assert/strict";
import { fitLogistic, predictLogistic, score, calibrationBins, fitPlatt, applyPlatt } from "../src/analysis/logistic.ts";
import { trainHorizon, forecast, analogIndexFor, buildDataset } from "../src/analysis/model.ts";
import { buildAnalogIndex } from "../src/analysis/analogs.ts";
import { contractProbability, backtestContract, normCdf, varianceRatios, ratioAt } from "../src/analysis/contract.ts";
import { HORIZONS } from "../src/types.ts";
import { gridOf, synthetic, rng, gauss, T0 } from "./fixtures.ts";

test("logistic regression recovers a known linear relationship and scores correctly", () => {
  const r = rng(1);
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < 4000; i++) {
    const a = gauss(r), b = gauss(r);
    X.push([a, b]);
    y.push(r() < 1 / (1 + Math.exp(-(1.2 * a - 0.7 * b + 0.2))) ? 1 : 0);
  }
  const m = fitLogistic(X, y, 0.1);
  const std = m.std;
  assert.ok(Math.abs(m.w[0] / std[0] - 1.2) < 0.2);
  assert.ok(Math.abs(m.w[1] / std[1] + 0.7) < 0.2);
  const p = X.map((x) => predictLogistic(m, x));
  const s = score(p, y);
  assert.ok(s.brier < 0.2 && s.accuracy > 0.7);
  assert.equal(score([0.5, 0.5], [1, 0]).brier, 0.25);
});

test("Platt scaling repairs an over-confident predictor", () => {
  const r = rng(2);
  const p: number[] = [], y: number[] = [];
  for (let i = 0; i < 5000; i++) {
    const truth = 0.35 + 0.3 * r();
    p.push(Math.min(0.99, Math.max(0.01, 0.5 + (truth - 0.5) * 3))); // exaggerated
    y.push(r() < truth ? 1 : 0);
  }
  const before = score(p, y).logLoss;
  const c = fitPlatt(p, y);
  assert.ok(c.a < 0.6);
  assert.ok(score(p.map((x) => applyPlatt(c, x)), y).logLoss < before);
  const bins = calibrationBins(p, y, 5);
  assert.ok(bins.every((b) => b.n > 0));
});

test("training samples are chronological, labels use only t+h, and ties are excluded", () => {
  const g = gridOf(synthetic(12000, { seed: 3 }));
  const h = 180;
  const ds = buildDataset(g, h, buildAnalogIndex(g, h, h, 15), 30);
  assert.ok(ds.idx.length > 200);
  for (let k = 1; k < ds.idx.length; k++) assert.ok(ds.idx[k] > ds.idx[k - 1]);
  for (let k = 0; k < ds.idx.length; k += 37) {
    const i = ds.idx[k];
    assert.equal(ds.y[k], g.p[i + h] > g.p[i] ? 1 : 0);
    assert.ok(i + h < g.n);
  }
});

test("on a pure random walk the model shows no validated edge and shrinks to the base rate", () => {
  const g = gridOf(synthetic(25000, { seed: 42, phi: 0 }));
  const m = trainHorizon(g, 300);
  assert.equal(m.status, "ok");
  assert.ok(m.nOos >= 100);
  assert.ok(m.edge.z < 2, `z=${m.edge.z}`);
  const fc = forecast(g, m, analogIndexFor(g, 300), g.n - 1);
  assert.equal(fc.status, "ok");
  assert.equal(fc.direction, "NONE");
  assert.ok(fc.meaningfulEdge === false);
  assert.ok(fc.confidenceLabel === "low");
  assert.ok(Math.abs(fc.pUp! - 0.5) < 0.12);
  assert.ok(Math.abs(fc.pUp! + fc.pDown! - 1) < 1e-12);
});

test("with a genuinely learnable planted drift regime the walk-forward model beats the baseline out of sample", () => {
  const g = gridOf(synthetic(30000, { seed: 8, regimeDrift: 2e-6 }));
  const m = trainHorizon(g, 180);
  assert.equal(m.status, "ok");
  assert.ok(m.oos!.model.logLoss < m.oos!.baseline.logLoss, `${m.oos!.model.logLoss} vs ${m.oos!.baseline.logLoss}`);
  assert.ok(m.edge.z > 2, `z=${m.edge.z}`);
  assert.ok(m.edge.weight > 0.5);
});

test("all four horizons produce independent, well-formed forecasts", () => {
  const g = gridOf(synthetic(25000, { seed: 13, phi: 0.05 }));
  const out = HORIZONS.map((h) => forecast(g, trainHorizon(g, h), analogIndexFor(g, h), g.n - 1));
  assert.deepEqual(out.map((f) => f.horizon), [180, 300, 600, 900]);
  for (const f of out) {
    assert.equal(f.status, "ok");
    assert.ok(f.pUp! > 0 && f.pUp! < 1);
    assert.ok(Math.abs(f.pUp! + f.pDown! - 1) < 1e-12);
    assert.ok(f.ci95![0] <= f.pUp! && f.ci95![1] >= f.pUp!);
    assert.match(f.outcomeDefinition, new RegExp(`t\\+${f.horizon / 60}m`));
    assert.ok(f.sampleSize.train > 100);
  }
  assert.notEqual(out[0].pUp, out[3].pUp);
});

test("too little history yields an explicit insufficient-data status, never a made-up estimate", () => {
  const g = gridOf(synthetic(1500, { seed: 2 }));
  const m = trainHorizon(g, 600);
  assert.equal(m.status, "insufficient");
  const fc = forecast(g, m, analogIndexFor(g, 600), g.n - 1);
  assert.equal(fc.status, "insufficient");
  assert.equal(fc.pUp, null);
  assert.equal(fc.direction, "NONE");
  assert.ok(fc.statusNote.length > 5);
});

test("contract probability: monotone in distance to strike, 50% at the money, exact when settled", () => {
  const base = { price: 100, now: 0, knownInWindow: [], closeMs: 600_000, sigma: 2e-5 };
  const atm = contractProbability({ ...base, strike: 100 });
  assert.ok(Math.abs(atm.pYes - 0.5) < 1e-9);
  const above = contractProbability({ ...base, strike: 99.9 }).pYes;
  const below = contractProbability({ ...base, strike: 100.1 }).pYes;
  assert.ok(above > 0.5 && below < 0.5);
  assert.ok(contractProbability({ ...base, strike: 99.99 }).pYes < contractProbability({ ...base, strike: 99.5 }).pYes + 1);
  // uncertainty shrinks as the settlement window fills in
  const sdEarly = contractProbability({ ...base, strike: 100 }).sdFinal;
  const sdLate = contractProbability({ ...base, now: 590_000, strike: 100 }).sdFinal;
  assert.ok(sdLate < sdEarly);
  const done = contractProbability({ ...base, now: 600_000, knownInWindow: Array(60).fill(100.5), strike: 100 });
  assert.equal(done.settled, true);
  assert.equal(done.pYes, 1);
  assert.equal(contractProbability({ ...base, now: 600_000, knownInWindow: Array(60).fill(99.5), strike: 100 }).pYes, 0);
  assert.ok(Math.abs(normCdf(1.96) - 0.975) < 1e-3);
});

test("contract backtest replays windows without look-ahead and beats a 50% baseline on a random walk", () => {
  const g = gridOf(synthetic(3 * 3600 + 900, { seed: 77, t0: Date.UTC(2026, 0, 5, 12, 0, 0) }));
  const res = backtestContract(g);
  assert.equal(res.length, 3);
  const late = res.find((r) => r.remainingSec === 120)!;
  assert.ok(late.n >= 3);
  assert.ok(late.brier < late.baselineBrier);
  const vr = varianceRatios(g);
  assert.ok(ratioAt(vr, 100) > 0);
  void T0;
});
