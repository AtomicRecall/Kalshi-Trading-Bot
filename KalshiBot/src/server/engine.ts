import type { TrainerPool } from "./pool.ts";
import { Collector } from "../data/collector.ts";
import { buildGrid, realizedVol, type Grid } from "../analysis/prep.ts";
import { forecast, analogIndexFor, type TrainedModel, type HorizonForecast } from "../analysis/model.ts";
import type { AnalogIndex } from "../analysis/analogs.ts";
import { contractProbability, blendedSigma, ratioAt, type VarianceRatios, type ContractBacktest, type ContractEstimate } from "../analysis/contract.ts";
import { impliedProbability } from "../kalshi/client.ts";
import { project, type Projection } from "../analysis/projection.ts";
import { assessEdge, pickSide, assessLiquidity, askLadder, type EdgeAssessment, type Liquidity } from "../kalshi/liquidity.ts";
import { HORIZONS, type ImpliedProb, type Level, type MarketOdds } from "../types.ts";

export interface EngineConfig {
  retrainMs: number;
  forecastMinIntervalMs: number;
  minTrainSeconds: number;
  /** Order size (contracts) used to judge whether a trade is actually fillable. */
  tradeSize: number;
  maxSlippage: number;
}

export interface MarketComparison {
  available: boolean;
  reason: string;
  ticker?: string;
  strike?: number | null;
  closeTime?: string;
  secondsToClose?: number;
  yesBid?: number | null;
  yesAsk?: number | null;
  noBid?: number | null;
  noAsk?: number | null;
  implied?: ImpliedProb;
  modelPYes?: number;
  diffPp?: number | null;
  edgeYesAsk?: number | null;
  edgeNoAsk?: number | null;
  note?: string;
}

export interface ContractPanel {
  market: MarketOdds | null;
  implied: ImpliedProb;
  model: (ContractEstimate & { sigmaPerSec: number; varianceRatio: number }) | null;
  diffPp: number | null;
  edgeYesAsk: number | null;
  edgeNoAsk: number | null;
  /** Strike on the chart feed's own scale (avg of the 60s before open), used by the model when available. */
  strikeGraph: number | null;
  strikeOfficial: number | null;
  distanceToStrike: number | null;
  distanceToStrikePct: number | null;
  settlementRule: string;
  note: string;
  liquidity: { YES: Liquidity; NO: Liquidity } | null;
  ladders: { YES: Level[]; NO: Level[] } | null;
  bookAgeMs: number | null;
}

export interface Signal {
  /** null = no answer (too close to call, settled, or not enough data). */
  lean: "UP" | "DOWN" | null;
  side: "YES" | "NO" | null;
  p: number;
  headline: string;
  detail: string[];
  secondsToClose: number;
  /** Model vs the executable ask of the side it leans to. `clear` only when the gap is big and the lean is decisive. */
  edge: EdgeAssessment | null;
  edgeNote: string;
  /** The model's P(YES) before the learned calibration was applied (p is the calibrated one). */
  pRaw?: number;
  /** Distance of the price from the target in model standard deviations, positive = on the side the call leans to. */
  favSigma?: number | null;
  /** How many of the four horizon models agree with the call. */
  agree?: number;
  sd?: number;
  price0?: number;
  strikeGap?: number | null;
  /** The market's own P(YES) (mid of a tight bid/ask), when the market is tight enough to be informative. */
  mid?: number | null;
}

export interface HorizonSignal {
  horizon: number;
  /** null = no answer (not enough data, or too close to call). */
  lean: "UP" | "DOWN" | null;
  p: number;
  /** True only when this horizon's model has a statistically supported out-of-sample edge. */
  validated: boolean;
  note: string;
}

export interface ScoreRecord {
  issuedAt: number;
  price0: number;
  horizon: number;
  medEnd: number;
  actualEnd?: number;
}

export interface PatternRefresh {
  /** The window that just ended, and when its close was noticed. */
  closedTicker: string;
  at: number;
  /** Observations stored at that moment (the closed window's full price path is part of them). */
  obsAtClose: number;
  status: "queued" | "training" | "done";
  doneAt: number | null;
  trainMs: number | null;
  /** How many more observations the pattern models were trained on than before this window ended. */
  added: number | null;
  /** Count of closed windows that have refreshed the pattern memory since the server started. */
  count: number;
}

/** Retrain when there are no models, the schedule says so, or a window has just closed and its path is not yet in the models. */
export function shouldTrain(o: { hasModels: boolean; now: number; lastStart: number; retrainMs: number; force: boolean }): boolean {
  if (!o.hasModels) return true;
  if (o.force) return true;
  return o.now - o.lastStart >= o.retrainMs;
}

/** Wraps training (worker thread), live forecasting and market/contract comparison. */
export class Engine {
  collector: Collector;
  cfg: EngineConfig;
  models: TrainedModel[] = [];
  analogIdx: Map<number, AnalogIndex> = new Map();
  analogBuiltFor = 0;
  analogBuiltAt = 0;
  vr: VarianceRatios | undefined;
  contractBacktest: ContractBacktest[] = [];
  training = false;
  /** Set when a 15-minute window has just closed: retrain right away instead of waiting for the schedule. */
  forceTrain = false;
  refresh: PatternRefresh | null = null;
  private lastWindow: string | null = null;
  private refreshCount = 0;
  private trainedOnObs = 0;
  lastTrainStartedAt = 0;
  lastTrainMs = 0;
  trainError: string | null = null;
  lastForecastAt = 0;
  lastForecastCompute = 0;
  forecasts: HorizonForecast[] = [];
  contract: ContractPanel | null = null;
  comparisons: Record<number, MarketComparison> = {};
  signal: Signal | null = null;
  /** Learned correction of P(YES), installed by the runtime once there is evidence. */
  calibrate: ((p: number, mid?: number | null) => number) | null = null;
  horizonSignals: HorizonSignal[] = [];
  projection: Projection | null = null;
  /** Projection frozen 60-120 s ago, for comparing against what actually happened. */
  ghost: Projection | null = null;
  private frozen: Projection | null = null;
  projWindow: string | null = null;
  scoreLog: ScoreRecord[] = [];
  private pool: TrainerPool;
  private grid: Grid | null = null;
  private gridN = -1;

  constructor(collector: Collector, cfg: EngineConfig, pool: TrainerPool) {
    this.collector = collector;
    this.cfg = cfg;
    this.pool = pool;
  }

  close(): void {}

  private currentGrid(): Grid | null {
    const s = this.collector.series;
    if (s.length < 1000) return null;
    if (this.grid && this.gridN === s.length) return this.grid;
    this.grid = buildGrid(s.t, s.v);
    this.gridN = s.length;
    return this.grid;
  }

  /**
   * Called whenever the open market is seen. When it changes, the previous 15-minute window has closed: take a fresh snapshot of
   * everything so far (including that window's whole price path) and retrain the pattern models and look-alike index on it now.
   */
  noteMarket(ticker: string, now = Date.now()): void {
    if (this.lastWindow && ticker !== this.lastWindow) {
      this.forceTrain = true;
      this.refresh = { closedTicker: this.lastWindow, at: now, obsAtClose: this.collector.series.length, status: "queued", doneAt: null, trainMs: null, added: null, count: this.refreshCount };
    }
    this.lastWindow = ticker;
  }

  maybeTrain(now = Date.now()): void {
    if (this.training) return;
    const s = this.collector.series;
    if (s.length < 1800) return;
    const span = ((s.lastT ?? 0) - (s.firstT ?? 0)) / 1000;
    if (span < this.cfg.minTrainSeconds) return;
    if (!shouldTrain({ hasModels: this.models.length > 0, now, lastStart: this.lastTrainStartedAt, retrainMs: this.cfg.retrainMs, force: this.forceTrain })) return;
    this.training = true;
    this.lastTrainStartedAt = now;
    if (this.forceTrain && this.refresh) this.refresh.status = "training";
    this.forceTrain = false;
    const obsNow = s.length;
    const t = Float64Array.from(s.t);
    const v = Float64Array.from(s.v);
    this.pool.run(t, v).then(
      (m) => this.onWorker(m, obsNow),
      (e) => {
        this.training = false;
        this.trainError = String(e);
      }
    );
  }

  private onWorker(m: any, obsNow = 0): void {
    this.training = false;
    if (!m.ok) {
      this.trainError = m.error;
      return;
    }
    if (this.refresh && this.refresh.status === "training") {
      this.refreshCount++;
      this.refresh = { ...this.refresh, status: "done", doneAt: Date.now(), trainMs: m.ms ?? null, added: this.trainedOnObs ? obsNow - this.trainedOnObs : null, count: this.refreshCount };
    }
    this.trainedOnObs = obsNow;
    this.trainError = null;
    this.models = m.models;
    this.contractBacktest = m.contractBacktest;
    this.vr = m.vr;
    this.lastTrainMs = m.ms;
    this.analogBuiltFor = 0; // force analog index rebuild on next forecast
    this.recompute(true);
  }

  /** Recompute forecasts and contract comparison. Throttled; cheap relative to training. */
  recompute(force = false, now = Date.now()): void {
    if (!force && now - this.lastForecastCompute < this.cfg.forecastMinIntervalMs) return;
    this.lastForecastCompute = now;
    const g = this.currentGrid();
    // Contract model needs only the tail of the series, so it works before models are trained.
    const s = this.collector.series;
    const i = s.length - 1;
    if (g && i >= 0) {
      if (this.models.length) {
        if (this.analogBuiltFor !== this.models[0].trainedAt || now - this.analogBuiltAt > 120_000) {
          for (const m of this.models) this.analogIdx.set(m.horizon, analogIndexFor(g, m.horizon));
          this.analogBuiltFor = this.models[0].trainedAt;
          this.analogBuiltAt = now;
        }
        this.forecasts = this.models.map((m) => forecast(g, m, this.analogIdx.get(m.horizon)!, i));
        this.horizonSignals = this.forecasts.map((f) => horizonSignal(f));
        this.lastForecastAt = now;
      }
      this.contract = this.buildContract(g, i, now);
      this.comparisons = this.buildComparisons(now);
      this.signal = this.buildSignal();
      this.maybeProject(g, i, now);
    }
  }

  private buildContract(g: Grid, i: number, now: number): ContractPanel {
    const m = this.collector.market;
    const implied = impliedProbability(m);
    const settlementRule = m?.rulesPrimary ?? "";
    if (!m || m.strike === null) {
      return { liquidity: null, ladders: null, bookAgeMs: null, market: m, implied, strikeGraph: null, strikeOfficial: m?.strike ?? null, model: null, diffPp: null, edgeYesAsk: null, edgeNoAsk: null, distanceToStrike: null, distanceToStrikePct: null, settlementRule, note: "No open Kalshi market loaded; contract comparison unavailable." };
    }
    const closeMs = Date.parse(m.closeTime);
    const openMs = Date.parse(m.openTime);
    // The chart feed differs from Kalshi's official settlement numbers by tens of dollars, so measure the strike on the feed itself.
    const openVals: number[] = [];
    for (let k = g.n - 1; k >= 0 && g.t[k] > openMs - 60_000; k--) if (g.t[k] <= openMs) openVals.push(g.p[k]);
    const strikeGraph = openVals.length >= 55 ? openVals.reduce((a, b) => a + b, 0) / openVals.length : null;
    const strike = strikeGraph ?? m.strike;
    const sigma = blendedSigma(g, i);
    const known: number[] = [];
    for (let k = i; k >= 0 && g.t[k] > closeMs - 60_000; k--) if (g.t[k] <= closeMs) known.push(g.p[k]);
    const tauTot = Math.max(0, (closeMs - g.t[i]) / 1000);
    const vrScale = ratioAt(this.vr, Math.max(30, tauTot));
    const est = contractProbability({ price: g.p[i], now: g.t[i], knownInWindow: known, closeMs, strike, sigma: sigma * Math.sqrt(vrScale) });
    const p = est.pYes;
    const diff = implied.p === null ? null : (p - implied.p) * 100;
    const eYes = m.yesAsk !== null ? p - m.yesAsk : null;
    const eNo = m.noAsk !== null ? 1 - p - m.noAsk : null;
    const book = this.collector.bookFor(m.ticker, 30_000, now);
    return {
      liquidity: { YES: assessLiquidity(book, "YES", this.cfg.tradeSize, this.cfg.maxSlippage), NO: assessLiquidity(book, "NO", this.cfg.tradeSize, this.cfg.maxSlippage) },
      ladders: book ? { YES: askLadder(book, "YES").slice(0, 5), NO: askLadder(book, "NO").slice(0, 5) } : null,
      bookAgeMs: book ? now - book.fetchedAt : null,
      market: m,
      implied,
      model: { ...est, sigmaPerSec: sigma, varianceRatio: vrScale },
      diffPp: diff,
      edgeYesAsk: eYes,
      edgeNoAsk: eNo,
      strikeGraph,
      strikeOfficial: m.strike,
      distanceToStrike: g.p[i] - strike,
      distanceToStrikePct: ((g.p[i] - strike) / strike) * 100,
      settlementRule,
      note: "Contract outcome is relative to the fixed strike (60s average before open, measured on the chart feed when available); it is not the same event as the horizon UP/DOWN outcome.",
    };
  }

  /**
   * Raw YES/NO answer for the contract. Contract model (price vs target, time left, volatility) as the base, plus small
   * tilts from (a) the nearest validated horizon model and (b) the look-alike pattern history. No edge/price gating:
   * it simply says which side the evidence leans to, or gives no answer when it is too close to call.
   */
  private buildSignal(): Signal | null {
    const c = this.contract;
    if (!c?.market || !c.model) return null;
    const mod = c.model;
    const lg = (p: number) => Math.log(Math.min(0.999, Math.max(0.001, p)) / (1 - Math.min(0.999, Math.max(0.001, p))));
    const detail: string[] = [`contract model: P(YES) ${(mod.pYes * 100).toFixed(1)}% (chart is ${c.distanceToStrike! >= 0 ? "+" : ""}${c.distanceToStrike!.toFixed(2)} vs target, ${fmtDur(mod.secondsToClose)} left)`];
    if (mod.settled) return { lean: null, side: null, p: mod.pYes, headline: "WINDOW CLOSED", detail, secondsToClose: 0, edge: null, edgeNote: "window closed" };
    let z = lg(mod.pYes);
    const nearest = this.forecasts.filter((f) => f.status === "ok" && f.pUp !== null).sort((a, b) => Math.abs(a.horizon - mod.secondsToClose) - Math.abs(b.horizon - mod.secondsToClose))[0];
    if (nearest) {
      const w = nearest.edge.z >= 2 ? 0.5 : 0.15;
      const tilt = w * lg(nearest.pUp!);
      z += tilt;
      detail.push(`${nearest.horizon / 60}m pattern model ${(nearest.pUp! * 100).toFixed(1)}% UP (${nearest.edge.z >= 2 ? "validated" : "not validated, small weight"}): ${tilt >= 0 ? "+" : ""}${tilt.toFixed(2)} logit`);
      if (!nearest.analog.insufficient) {
        const at = 0.25 * lg(nearest.analog.pUp);
        z += at;
        detail.push(`look-alike history: ${nearest.analog.up}/${nearest.analog.n} similar paths went UP: ${at >= 0 ? "+" : ""}${at.toFixed(2)} logit`);
      }
    } else detail.push("pattern models not trained yet: answer is from price vs target only");
    const pRaw = 1 / (1 + Math.exp(-z));
    // A tight, liquid market's mid price is informative: the learned calibration decides how much weight it deserves next to the model.
    const mid = c.implied.method === "mid" && (c.implied.spread ?? 1) <= 0.1 ? c.implied.p : null;
    const p = this.calibrate ? this.calibrate(pRaw, mid) : pRaw;
    if (this.calibrate && Math.abs(p - pRaw) > 0.005) detail.push(`learned from past results: ${(pRaw * 100).toFixed(1)}% raw becomes ${(p * 100).toFixed(1)}%`);
    const strikeUsed = c.strikeGraph ?? c.market.strike ?? 0;
    const common = { pRaw, mid, sd: mod.sdFinal, price0: strikeUsed + (c.distanceToStrike ?? 0), strikeGap: c.strikeGraph != null && c.strikeOfficial != null ? c.strikeGraph - c.strikeOfficial : null };
    // Judge BOTH sides by expected profit after the fee, not just the side the probability leans to: in a tight market near 50/50
    // the profitable side is whichever one the book is pricing too low, even when the lean is slight.
    const pick = pickSide(p, this.collector.bookFor(c.market.ticker), this.cfg.tradeSize, mod.secondsToClose, this.cfg.maxSlippage);
    if (!pick.profitable && Math.abs(p - 0.5) < 0.03) return { lean: null, side: null, p, headline: "NO ANSWER: too close to call and nothing profitable after fees", detail, secondsToClose: mod.secondsToClose, edge: null, edgeNote: "no side has a profit expected after the fee", ...common, favSigma: null, agree: 0 };
    const side = pick.side;
    const lean = side === "YES" ? "UP" : "DOWN";
    const edge = pick.edge;
    if (pick.flipped) detail.push(`the model leans ${p >= 0.5 ? "UP" : "DOWN"} only slightly (${(p * 100).toFixed(1)}%), but the book prices ${side} cheaply enough to profit after the fee`);
    detail.push(`liquidity: ${edge.liquidity.note}`);
    const favSigma = mod.sdFinal > 0 ? ((lean === "UP" ? 1 : -1) * (c.distanceToStrike ?? 0)) / mod.sdFinal : null;
    const agree = this.horizonSignals.filter((h) => h.lean === lean).length;
    return { lean, side, p, headline: lean === "UP" ? "UP / YES" : "DOWN / NO", detail, secondsToClose: mod.secondsToClose, edge, edgeNote: edge.note, ...common, favSigma, agree };
  }

  /**
   * The projection is recomputed from the newest data on every cycle, so it moves as the real line moves.
   * Every 60 s the current one is frozen as a "ghost" (shown grey, 60-120 s old) so you can watch the real line
   * play out against an earlier projection; those frozen projections are also what the track record scores.
   */
  private maybeProject(g: Grid, i: number, now: number): void {
    if (!this.models.length) return;
    const remaining = this.contract?.model?.secondsToClose ?? 300;
    const H = Math.max(180, Math.min(900, Math.round(remaining / 5) * 5));
    const ah = [180, 300, 600, 900].find((h) => h >= H) ?? 900;
    const idx = this.analogIdx.get(ah);
    if (!idx) return;
    const ticker = this.collector.market?.ticker ?? null;
    if (this.projWindow !== ticker) {
      this.ghost = null;
      this.frozen = null;
      this.projWindow = ticker;
    }
    const next = project(g, idx, i, H);
    this.projection = next;
    if (next.insufficient) return;
    if (!this.frozen || next.issuedAt - this.frozen.issuedAt >= 60_000) {
      this.ghost = this.frozen;
      this.frozen = next;
      this.scoreLog.push({ issuedAt: next.issuedAt, price0: next.price0, horizon: next.horizon, medEnd: next.pts[next.pts.length - 1].med });
      if (this.scoreLog.length > 400) this.scoreLog.shift();
    }
  }

  /** Score finished projections against what actually happened (end price vs projected median end). */
  scorecard() {
    const g = this.currentGrid();
    if (g) {
      for (const r of this.scoreLog) {
        if (r.actualEnd !== undefined) continue;
        const target = r.issuedAt + r.horizon * 1000;
        if (g.t[g.n - 1] < target) continue;
        let lo = 0, hi = g.n - 1, ans = -1;
        while (lo <= hi) {
          const m = (lo + hi) >> 1;
          if (g.t[m] <= target) { ans = m; lo = m + 1; } else hi = m - 1;
        }
        if (ans >= 0 && Math.abs(g.t[ans] - target) <= 3000) r.actualEnd = g.p[ans];
      }
    }
    const done = this.scoreLog.filter((r) => r.actualEnd !== undefined);
    let hit = 0, nonflat = 0, better = 0, mae = 0, maeFlat = 0;
    for (const r of done) {
      const dp = r.medEnd - r.price0, da = r.actualEnd! - r.price0;
      if (Math.sign(da) !== 0) { nonflat++; if (Math.sign(dp) === Math.sign(da)) hit++; }
      const e1 = Math.abs(r.medEnd - r.actualEnd!), e0 = Math.abs(r.price0 - r.actualEnd!);
      mae += e1; maeFlat += e0; if (e1 < e0) better++;
    }
    return { n: done.length, directionHit: nonflat ? hit / nonflat : null, beatFlat: done.length ? better / done.length : null, mae: done.length ? mae / done.length : null, maeFlat: done.length ? maeFlat / done.length : null };
  }

  /** Horizon <-> contract alignment: only when the contract settles about one horizon from now. */
  private buildComparisons(now: number): Record<number, MarketComparison> {
    const out: Record<number, MarketComparison> = {};
    const c = this.contract;
    for (const h of HORIZONS) {
      if (!c?.market || !c.model) {
        out[h] = { available: false, reason: "No open Kalshi contract loaded." };
        continue;
      }
      const sec = c.model.secondsToClose;
      if (Math.abs(sec - h) <= 30) {
        out[h] = {
          available: true,
          reason: "",
          ticker: c.market.ticker,
          strike: c.market.strike,
          closeTime: c.market.closeTime,
          secondsToClose: sec,
          yesBid: c.market.yesBid,
          yesAsk: c.market.yesAsk,
          noBid: c.market.noBid,
          noAsk: c.market.noAsk,
          implied: c.implied,
          modelPYes: c.model.pYes,
          diffPp: c.diffPp,
          edgeYesAsk: c.edgeYesAsk,
          edgeNoAsk: c.edgeNoAsk,
          note: "Contract settles ~one horizon from now; compared against the contract-specific model (strike-relative), not the generic UP/DOWN estimate.",
        };
      } else {
        out[h] = {
          available: false,
          reason: `No Kalshi contract matches the ${h / 60}-minute from-now UP/DOWN outcome. The open contract (${c.market.ticker}) settles in ${fmtDur(sec)} against a fixed strike; see the Kalshi Contract panel for its aligned comparison.`,
        };
      }
    }
    return out;
  }

  diagnostics(now = Date.now()) {
    const s = this.collector.series;
    const g = this.currentGrid();
    return {
      dataSource: `${this.collector.client.apiBase}/v1/live_data/events/{event} (public JSON feed behind the Kalshi chart) + /trade-api/v2/markets`,
      pollMs: this.collector.cfg.pollMs,
      marketPollMs: this.collector.cfg.marketPollMs,
      stored: s.length,
      firstT: s.firstT,
      lastT: s.lastT,
      gaps: s.gaps(2500).slice(-20),
      gapCount: s.gaps(2500).length,
      stats: this.collector.stats,
      errors: this.collector.errors.slice(-15),
      connectionHistory: this.collector.events.slice(-30),
      model: {
        version: this.models[0]?.version ?? null,
        trainedAt: this.models[0]?.trainedAt ?? null,
        training: this.training,
        lastTrainMs: this.lastTrainMs,
        windowRefresh: this.refresh,
        lastForecastAt: this.lastForecastAt,
        error: this.trainError,
        retrainMs: this.cfg.retrainMs,
        perHorizon: this.models.map((m) => ({
          horizon: m.horizon,
          status: m.status,
          note: m.statusNote,
          samples: m.nSamples,
          independent: m.nEff,
          oos: m.nOos,
          baseRate: m.baseRate,
          edge: m.edge,
          validation: m.oos,
        })),
      },
      contractBacktest: this.contractBacktest,
      varianceRatios: this.vr ?? null,
      sigmaPerSec: g && g.n ? realizedVol(g, g.n - 1, 300) : null,
    };
  }
}

export function fmtDur(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

/**
 * Raw call for one prediction horizon: the horizon model's calibrated probability with the sample's drift
 * (base rate) removed so a downward-drifting history does not bias every call to DOWN, plus a half-weight
 * look-alike tilt. Flagged "validated" only when that model has a supported out-of-sample edge.
 */
export function horizonSignal(f: HorizonForecast): HorizonSignal {
  const lg = (p: number) => Math.log(Math.min(0.999, Math.max(0.001, p)) / (1 - Math.min(0.999, Math.max(0.001, p))));
  if (f.status !== "ok" || f.calibratedPUp === null) return { horizon: f.horizon, lean: null, p: 0.5, validated: false, note: f.statusNote || "not enough data" };
  let z = lg(f.calibratedPUp) - lg(f.baseRate);
  const parts = [`model ${(f.calibratedPUp * 100).toFixed(1)}% UP vs usual ${(f.baseRate * 100).toFixed(1)}%`];
  if (!f.analog.insufficient) {
    z += 0.5 * lg(f.analog.pUp);
    parts.push(`${f.analog.up}/${f.analog.n} look-alikes went UP`);
  }
  const p = 1 / (1 + Math.exp(-z));
  const validated = f.edge.z >= 2;
  parts.push(validated ? "model edge validated" : "model edge not validated");
  return { horizon: f.horizon, lean: Math.abs(p - 0.5) < 0.03 ? null : p > 0.5 ? "UP" : "DOWN", p, validated, note: parts.join(" · ") };
}
