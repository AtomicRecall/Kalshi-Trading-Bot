import { type Grid, forwardIndex, realizedVol } from "./prep.ts";
import { coreFeatures, CORE_FEATURES, LOOKBACK } from "./features.ts";
import { detectPatterns, patternSummary, type Pattern } from "./patterns.ts";
import { buildAnalogIndex, findAnalogs, type AnalogIndex, type AnalogResult } from "./analogs.ts";
import { fitLogistic, predictLogistic, score, calibrationBins, fitPlatt, applyPlatt, logit, type LogisticModel, type Scores, type CalBin } from "./logistic.ts";

export const FEATURE_NAMES = [...CORE_FEATURES, "patternScore", "patternAgreement", "analogLogit"];

export interface PatternHistory {
  /** Occurrences sampled (overlapping), subsequent up-outcomes, and a rough independent-sample count. */
  n: number;
  up: number;
  nEff: number;
}

export interface TrainedModel {
  version: string;
  horizon: number;
  trainedAt: number;
  featureNames: string[];
  logistic: LogisticModel | null;
  platt: { a: number; b: number } | null;
  baseRate: number;
  nSamples: number;
  nEff: number;
  nOos: number;
  strideSec: number;
  spanSec: number;
  eUpZ: number;
  eDownZ: number;
  oos: { model: Scores; baseline: Scores; calibration: CalBin[]; calibrated: Scores | null } | null;
  edge: { meanLogLossGain: number; z: number; weight: number; note: string };
  patternHistory: Record<string, PatternHistory>;
  status: "ok" | "insufficient";
  statusNote: string;
}

export const MODEL_VERSION = "logit-patterns-analogs-1.0";
const FOLDS = 4;
/** Ridge strength scales with sample count: neighbouring samples overlap heavily, so the effective sample is far smaller than n. */
const ridge = (n: number) => Math.max(50, 0.5 * n);

interface Dataset {
  idx: number[];
  t: number[];
  X: number[][];
  y: Int8Array;
  fz: number[]; // forward return in sigma*sqrt(h) units
  patterns: string[][];
}

function adaptiveStrides(g: Grid, h: number): { sample: number; cand: number } {
  const span = Math.max(1, g.n);
  const sample = Math.max(15, Math.ceil(span / 3500));
  const cand = Math.max(10, Math.ceil(span / 7000));
  return { sample, cand };
}

/** Build leakage-free samples: features use data <= i, labels use data at i+h, analogs use candidates ending <= i-h. */
export function buildDataset(g: Grid, h: number, analog: AnalogIndex, sampleStride: number): Dataset {
  const ds: Dataset = { idx: [], t: [], X: [], y: new Int8Array(0), fz: [], patterns: [] };
  const ys: number[] = [];
  for (let i = LOOKBACK; i < g.n; i += sampleStride) {
    const f = forwardIndex(g, i, h);
    if (f < 0) continue;
    const core = coreFeatures(g, i);
    if (!core) continue;
    if (g.p[f] === g.p[i]) continue; // ties carry no direction
    const pats = detectPatterns(g, i, h);
    const sum = patternSummary(pats);
    const an = findAnalogs(g, analog, i);
    ds.idx.push(i);
    ds.t.push(g.t[i]);
    ds.X.push([...core, sum.score, sum.agreement, an.insufficient ? 0 : logit(an.pUp)]);
    ys.push(g.p[f] > g.p[i] ? 1 : 0);
    ds.fz.push((g.lp[f] - g.lp[i]) / (realizedVol(g, i, 300) * Math.sqrt(h)));
    ds.patterns.push(pats.filter((p) => p.status !== "invalidated").map((p) => p.name));
  }
  ds.y = Int8Array.from(ys);
  return ds;
}

const mean = (a: ArrayLike<number>) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i];
  return a.length ? s / a.length : 0;
};

export function trainHorizon(g: Grid, h: number, now = Date.now()): TrainedModel {
  const { sample, cand } = adaptiveStrides(g, h);
  const analog = buildAnalogIndex(g, h, h, cand);
  const ds = buildDataset(g, h, analog, sample);
  const n = ds.X.length;
  const spanSec = g.n > 1 ? (g.t[g.n - 1] - g.t[0]) / 1000 : 0;
  const nEff = Math.round((n * sample) / h);
  const base: TrainedModel = {
    version: MODEL_VERSION,
    horizon: h,
    trainedAt: now,
    featureNames: FEATURE_NAMES,
    logistic: null,
    platt: null,
    baseRate: 0.5,
    nSamples: n,
    nEff,
    nOos: 0,
    strideSec: sample,
    spanSec,
    eUpZ: 0,
    eDownZ: 0,
    oos: null,
    edge: { meanLogLossGain: 0, z: 0, weight: 0, note: "not validated" },
    patternHistory: {},
    status: "insufficient",
    statusNote: "",
  };
  if (n < 150) return { ...base, statusNote: `only ${n} usable training samples (need >= 150); collect more history` };

  // Historical outcomes after each detected pattern (descriptive, sampled every `sample` seconds).
  const ph: Record<string, PatternHistory> = {};
  for (let k = 0; k < n; k++) {
    for (const name of ds.patterns[k]) {
      const e = (ph[name] ??= { n: 0, up: 0, nEff: 0 });
      e.n++;
      e.up += ds.y[k];
    }
  }
  for (const e of Object.values(ph)) e.nEff = Math.max(1, Math.round((e.n * sample) / h));

  // Chronological walk-forward: expanding train window, embargo of h seconds, FOLDS test blocks.
  const first = Math.floor(n * 0.4);
  const block = Math.floor((n - first) / FOLDS);
  const embargo = Math.ceil(h / sample);
  const oosP: number[] = [];
  const oosY: number[] = [];
  const oosB: number[] = [];
  for (let f = 0; f < FOLDS; f++) {
    const a = first + f * block;
    const b = f === FOLDS - 1 ? n : a + block;
    const trEnd = a - embargo;
    if (trEnd < 80) continue;
    const Xtr = ds.X.slice(0, trEnd);
    const ytr = ds.y.subarray(0, trEnd);
    const br = mean(ytr);
    const m = fitLogistic(Xtr, ytr, ridge(Xtr.length));
    for (let k = a; k < b; k++) {
      oosP.push(predictLogistic(m, ds.X[k]));
      oosY.push(ds.y[k]);
      oosB.push(br);
    }
  }
  const nOos = oosP.length;
  let oos: TrainedModel["oos"] = null;
  let edge = { meanLogLossGain: 0, z: 0, weight: 0, note: "validation sample too small" };
  let platt: TrainedModel["platt"] = null;
  if (nOos >= 100) {
    const sm = score(oosP, oosY);
    const sb = score(oosB, oosY);
    const gain: number[] = [];
    for (let k = 0; k < nOos; k++) {
      const pm = Math.min(1 - 1e-9, Math.max(1e-9, oosP[k]));
      const pb = Math.min(1 - 1e-9, Math.max(1e-9, oosB[k]));
      const lm = -(oosY[k] ? Math.log(pm) : Math.log(1 - pm));
      const lb = -(oosY[k] ? Math.log(pb) : Math.log(1 - pb));
      gain.push(lb - lm);
    }
    const mg = mean(gain);
    let v = 0;
    for (const x of gain) v += (x - mg) ** 2;
    const sd = Math.sqrt(v / Math.max(1, nOos - 1));
    // Overlapping horizons make neighbouring samples dependent: shrink the effective sample size.
    const dep = Math.max(1, Math.ceil(h / sample));
    const se = sd / Math.sqrt(Math.max(1, nOos / dep));
    const z = se > 0 ? mg / se : 0;
    let cal: Scores | null = null;
    if (nOos >= 200) {
      platt = fitPlatt(oosP, oosY);
      cal = score(oosP.map((p) => applyPlatt(platt!, p)), oosY);
    }
    oos = { model: sm, baseline: sb, calibration: calibrationBins(oosP, oosY), calibrated: cal };
    const w = Math.max(0, Math.min(1, z / 2.5));
    edge = {
      meanLogLossGain: mg,
      z,
      weight: nOos < 150 ? 0 : w,
      note: z >= 2 ? "out-of-sample edge over the base-rate baseline is statistically supported" : z > 0 ? "small out-of-sample edge over baseline, not statistically reliable" : "no out-of-sample edge over the base-rate baseline; estimates shrink to the base rate",
    };
  }

  const fullModel = fitLogistic(ds.X, ds.y, ridge(n));
  let su = 0, cu = 0, sd2 = 0, cd = 0;
  for (let k = 0; k < n; k++) {
    if (ds.y[k]) { su += Math.abs(ds.fz[k]); cu++; } else { sd2 += -Math.abs(ds.fz[k]); cd++; }
  }
  return {
    ...base,
    logistic: fullModel,
    platt,
    baseRate: mean(ds.y),
    nOos,
    oos,
    edge,
    eUpZ: cu ? su / cu : 0,
    eDownZ: cd ? sd2 / cd : 0,
    patternHistory: ph,
    status: nOos >= 100 ? "ok" : "insufficient",
    statusNote: nOos >= 100 ? "" : `only ${nOos} out-of-sample predictions available (need >= 100)`,
  };
}

export interface HorizonForecast {
  horizon: number;
  status: "ok" | "insufficient";
  statusNote: string;
  pUp: number | null;
  pDown: number | null;
  rawModelPUp: number | null;
  calibratedPUp: number | null;
  baseRate: number;
  shrinkWeight: number;
  ci95: [number, number] | null;
  expectedChangePct: number | null;
  direction: "UP" | "DOWN" | "NONE";
  meaningfulEdge: boolean;
  confidence: number;
  confidenceLabel: "low" | "moderate" | "high";
  patterns: (Pattern & { history: PatternHistory | null })[];
  analog: AnalogResult;
  explanation: string[];
  features: Record<string, number>;
  sampleSize: { train: number; trainEff: number; oos: number };
  validation: TrainedModel["oos"];
  edge: TrainedModel["edge"];
  outcomeDefinition: string;
  modelVersion: string;
  trainedAt: number;
}

export const outcomeDefinition = (h: number) => `UP = chart price at t+${h / 60}m is above chart price at t (DOWN = at or below)`;

export function forecast(g: Grid, model: TrainedModel, analogIdx: AnalogIndex, i: number): HorizonForecast {
  const h = model.horizon;
  const pats = detectPatterns(g, i, h).sort((a, b) => b.strength - a.strength);
  const an = findAnalogs(g, analogIdx, i);
  const core = coreFeatures(g, i);
  const mk = (over: Partial<HorizonForecast>): HorizonForecast => ({
    horizon: h,
    status: "insufficient",
    statusNote: "",
    pUp: null,
    pDown: null,
    rawModelPUp: null,
    calibratedPUp: null,
    baseRate: model.baseRate,
    shrinkWeight: 0,
    ci95: null,
    expectedChangePct: null,
    direction: "NONE",
    meaningfulEdge: false,
    confidence: 0,
    confidenceLabel: "low",
    patterns: pats.map((p) => ({ ...p, history: model.patternHistory[p.name] ?? null })),
    analog: an,
    explanation: [],
    features: {},
    sampleSize: { train: model.nSamples, trainEff: model.nEff, oos: model.nOos },
    validation: model.oos,
    edge: model.edge,
    outcomeDefinition: outcomeDefinition(h),
    modelVersion: model.version,
    trainedAt: model.trainedAt,
    ...over,
  });
  if (!core) return mk({ statusNote: "less than 15 minutes of contiguous recent data" });
  if (model.status !== "ok" || !model.logistic) return mk({ statusNote: model.statusNote || "model not trained yet" });

  const sum = patternSummary(pats);
  const x = [...core, sum.score, sum.agreement, an.insufficient ? 0 : logit(an.pUp)];
  const raw = predictLogistic(model.logistic, x);
  const cal = model.platt ? applyPlatt(model.platt, raw) : raw;
  const w = model.edge.weight;
  const anchor = Math.min(0.55, Math.max(0.45, model.baseRate));
  const p = anchor + w * (cal - anchor);
  const neff = Math.max(30, model.nEff);
  const se = Math.sqrt((p * (1 - p)) / neff);
  const sig = realizedVol(g, i, 300);
  const eChg = (p * model.eUpZ + (1 - p) * model.eDownZ) * sig * Math.sqrt(h) * 100;
  const supported = model.edge.z >= 2; // a directional call needs a statistically supported out-of-sample edge
  const meaningful = supported && Math.abs(p - 0.5) >= 0.03;
  let conf = 0.6 * Math.max(0, Math.min(1, model.edge.z / 3.5)) + 0.2 * Math.min(1, model.nOos / 1500) + (an.insufficient ? 0 : 0.1) + 0.1 * sum.agreement;
  if (!supported) conf = Math.min(conf, 0.39); // unvalidated edge can never read as moderate/high confidence
  conf = Math.max(0, Math.min(1, conf));
  const feat: Record<string, number> = {};
  FEATURE_NAMES.forEach((n, k) => (feat[n] = x[k]));

  // Explanation from the largest standardised contributions of the fitted logistic model.
  const L = model.logistic;
  const contrib = x.map((v, k) => ({ name: FEATURE_NAMES[k], c: (L.w[k] * (v - L.mean[k])) / L.std[k] }));
  contrib.sort((a, b) => Math.abs(b.c) - Math.abs(a.c));
  const expl: string[] = [];
  for (const c of contrib.slice(0, 3)) {
    if (Math.abs(c.c) < 0.03) continue;
    expl.push(`${describeFeature(c.name, feat[c.name])} pushes ${c.c > 0 ? "UP" : "DOWN"} (${c.c > 0 ? "+" : ""}${c.c.toFixed(2)} logit)`);
  }
  if (!an.insufficient) expl.push(`${an.up}/${an.n} nearest historical analogs finished UP (similarity ${(an.similarity * 100).toFixed(0)}%, similarity is not a probability)`);
  else expl.push(`analogs: ${an.note}`);
  if (!supported) expl.push(`validation: ${model.edge.note}`);
  return mk({
    status: "ok",
    pUp: p,
    pDown: 1 - p,
    rawModelPUp: raw,
    calibratedPUp: cal,
    shrinkWeight: w,
    ci95: [Math.max(0, p - 1.96 * se), Math.min(1, p + 1.96 * se)],
    expectedChangePct: eChg,
    direction: meaningful ? (p > 0.5 ? "UP" : "DOWN") : "NONE",
    meaningfulEdge: meaningful,
    confidence: conf,
    confidenceLabel: conf >= 0.75 ? "high" : conf >= 0.4 ? "moderate" : "low",
    features: feat,
    explanation: expl,
  });
}

function describeFeature(name: string, v: number): string {
  const s = v.toFixed(2);
  const map: Record<string, string> = {
    ret30z: `30s return (${s}σ)`,
    ret60z: `1m return (${s}σ)`,
    ret120z: `2m return (${s}σ)`,
    ret300z: `5m return (${s}σ)`,
    ret600z: `10m return (${s}σ)`,
    trendT300: `5m trend strength (${s})`,
    rangePos300: `position in 5m range (${s})`,
    rangePos900: `position in 15m range (${s})`,
    volRatio: `volatility regime (log ratio ${s})`,
    meanRevZ: `stretch from 5m mean (${s}σ)`,
    accelZ: `momentum acceleration (${s}σ)`,
    patternScore: `net pattern score (${s})`,
    patternAgreement: `pattern agreement (${s})`,
    analogLogit: `historical analog outcomes (logit ${s})`,
  };
  return map[name] ?? name;
}

export { buildAnalogIndex };
export function analogIndexFor(g: Grid, h: number): AnalogIndex {
  return buildAnalogIndex(g, h, h, adaptiveStrides(g, h).cand);
}
