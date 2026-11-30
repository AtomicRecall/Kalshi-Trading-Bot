import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { Engine } from "../server/engine.ts";
import type { Collector } from "../data/collector.ts";
import { askLadder, assessEdge, fillCost, type Side } from "../kalshi/liquidity.ts";
import { allocate, buildBuy, evaluateCandidate, gambleCandidate, GAMBLE, confidenceStake, SMALL_ACCOUNT_USD, DEFAULT_TRADE_CONFIG, RISK_PRESETS, SUPER_CONF, type BuyPlan, type Candidate, type Risk, type RiskPreset, type TradeConfig, roundQty, qtyStep } from "./strategy.ts";
import { TradeClient, TradeError, type AccountSnapshot, CRYPTO_SHARD } from "./tradeClient.ts";
import { orderFee } from "../kalshi/fees.ts";
import { settlementPrice, tradeProfit } from "../ledger/profit.ts";
import { SniperJournal, type SniperCheck } from "./sniperjournal.ts";
import { TakeProfit, PAPER_TP, SPICY_TP } from "./takeprofit.ts";
import { WarnGate, LATE_SECS, HIGH_PRICE, judge } from "./warngate.ts";
import { signAt, minuteMove, SHARP_SD, BROAD_MIN } from "../analysis/snapshots.ts";
import { windowGate } from "../windowclock.ts";
import { LookerBrain, SIGNS, LOOK_SECS, MIN_SECS, FAV_MIN, FAV_MAX, OPP_MAX, lookerFeatures, type SignId } from "./looker.ts";
import { Insights, STRUCTURAL, type Feats, type PeerView } from "../learning/insights.ts";
import { feePerContract, type EntryNote, type Learner, type PatternNote, type WindowInfo } from "../learning/learner.ts";
import type { LocalResolution } from "../learning/localResolve.ts";

export type TradeMode = "off" | "paper" | "live";

export interface LogEntry {
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: Side;
  tier: "confident" | "super" | "no-edge";
  requested: number;
  limitPrice: number;
  filled: number;
  avgPrice: number | null;
  feeUsd: number | null;
  orderId: string | null;
  status: "filled" | "partial" | "nofill" | "error" | "blocked";
  note: string;
  /** Set on a protected buy (the "Both" algorithm): sold if the bid falls to this before the window is about to settle. */
  stop?: { stopBid: number; closeMs: number; thesis?: { strike: number }; tp?: boolean; noStop?: boolean };
}

/** A sale that closes a trade early (a stop-loss), paper or real (the order log is the record: there is no settlement for it). */
export interface SellEntry {
  kind: "sell";
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: Side;
  contracts: number;
  /** Bid it sold at. */
  price: number;
  buyAt: number;
  feeUsd: number;
  reason: string;
  pnlUsd: number;
}

export interface AssetView {
  engine: Engine;
  collector: Collector;
}

/** What the model knew when it decided, kept so a loss can be explained afterwards. */
export interface TradeCtx {
  closeMs: number;
  winRaw: number;
  winCal: number;
  secs: number;
  favSigma: number | null;
  agree: number;
  price0: number;
  sd: number;
  strikeGap: number | null;
  /** Written at decision time so the trade can be explained and reviewed later. */
  patterns: PatternNote[];
  why: string[];
  context: string[];
}

export interface TraderDeps {
  learner?: Learner;
  /** Lessons to follow without teaching them (Default Gambler follows Default's): checked before a bet, never written to. */
  lessons?: Learner;
  /** A journal of this trader's own (Default Gambler): every buy is written here and reviewed once its window settles, like Default's; it is never read for lessons. */
  journal?: Learner;
  /** Open/close time and target of a window, if known. */
  windowInfo?: (ticker: string) => WindowInfo | undefined;
  /** Ask for a window's details to be looked up (account positions we did not open ourselves). */
  ensureWindow?: (ticker: string) => void;
  /** Kalshi's official result for a closed window if already known (looked up in the background when not). */
  officialResult?: (ticker: string) => "yes" | "no" | null;
  /** Settle a closed window from our own price feed. */
  localResolve?: (w: WindowInfo) => LocalResolution | null;
  /** Paper results so far (from the ledger): profit already made and money still riding on undecided windows. */
  /** Contracts assumed when judging prices (as the engine does). */
  tradeSize?: number;
  /** true while Machine Learning mode is on: paper only, the goal is lessons, not profit. */
  learning?: () => boolean;
  /** Paper trades before this time were set aside by a reset. */
  paperSince?: () => number;
  /** What a paper account starts with: $1,000, or your connected account's balance when you chose that. */
  paperStartUsd?: () => number;
  paperAccount?: () => { realizedUsd: number; atWorkUsd: number; open: number; pending: number };
  /** The same for real money (its trades since the last real-money P&L reset): real trading sizes from it exactly as paper does. */
  liveAccount?: () => { realizedUsd: number; atWorkUsd: number; open: number; pending: number };
  getAsset: (symbol: string) => AssetView | undefined;
  listAssets: () => string[];
  env: string;
  logPath: string;
  /** Where risk level and the other options are kept so they survive a restart. Trading mode is deliberately never saved: it always starts OFF. */
  settingsPath?: string;
  /** The "Both" algorithm: every paper buy is protected by a stop-loss (sold if the contract's bid collapses), otherwise held to settlement like PUT THE HOUSE DOWN. */
  /** Trade a market only while it is the current 15-minute window's market (shared clock), and count time from the wall clock. On in the server. */
  windowClock?: boolean;
  /** The Paper trader's take-profit for buys in the first 5 minutes of a window, learned from how each would have done at other targets. On in the server for the main trader. */
  takeProfit?: boolean;
  takeProfitPath?: string | null;
  /** Do not trade into a sudden move until the projection has caught up with it (fresh projection, price settled). On in the server. */
  dipGuard?: boolean;
  /** The "Sniper" algorithm: only the last 5 minutes, only contracts priced 88-99¢, only when the projected graph is aligned with the prediction. Paper, or real money when you start it that way (buy-only, same rules).
   *  "spicy" is Spicy Sniper: Sniper's brain, but 95% sure is enough for it and it bets 2.5x as much (SPICY_CONF, spicyLimits).
   */
  sniper?: "sniper" | "sniper2" | "spicy" | "looker";
  /** More ways to learn from its own bets (insights.ts): where they are kept, and the other traders it learns from (on in the server). */
  insightsPath?: string;
  insightsName?: string;
  peers?: () => { name: string; trader: Trader }[];
  /** Default's flow: after being switched on, do not buy what was already a buy at that moment; wait for a fresh setup (on in the server). */
  freshStart?: boolean;
  /** THE LOOKER's brain (with sniper: "looker"): its signs of a turn and their scorecards (looker.ts). */
  looker?: LookerBrain;
  /**
   * Default Gambler: Default exactly (its checks, lessons, warning-sign rule, take-profit, stop-loss, top-ups), except the buy: instead of only buying a
   * contract that is priced right, it bets big on its UP / DOWN call at whatever sellers ask, up to 98¢ (see gambleCandidate in strategy.ts).
   */
  gamble?: boolean;
  /** Where the Sniper journal (each Sniper trade, why, what happened, what to think next time) is kept. */
  sniperJournalPath?: string;
  /** How long a real order takes to reach Kalshi and come back (shared by every trader, measured on real orders). Paper buys wait this long and fill only against what is for sale when they "arrive". Unset (tests): paper fills at once. */
  orderLatency?: { typicalMs(): number; note(ms: number): void; readonly measured: number };
  /** Where this trader's warning-sign gate keeps its record (see warngate.ts). */
  warnGatePath?: string;
  now?: () => number;
}

export interface AccountView {
  source: "live" | "paper";
  balanceUsd: number | null;
  cashUsd: number;
  equityUsd: number;
  deployedUsd: number;
  positions: number;
  resting: number;
  ageMs: number;
  /** Profit/loss already banked (paper: settled paper trades). */
  realizedUsd?: number | null;
  /** What the paper account started with. */
  startUsd?: number;
  /** true = the total uses Kalshi's own value of the positions; false = positions counted at what they cost. */
  marked?: boolean;
  /** Real money: the cash on Kalshi's crypto shard, the only cash a crypto order can use (null when Kalshi does not say). */
  cryptoCashUsd?: number | null;
  /** Real money: the cash on each exchange shard. */
  shardCashUsd?: Record<number, number>;
}

export interface PlanRow {
  /** Where in its trader's decision tree (trees.ts) this market stopped: the step that said no, or "buy" when it got through them all. */
  step?: string;
  /** Amalgamation: what each trader it asked answered about this market, and how much that answer counted. */
  votes?: { name: string; good: boolean; why: string; trust: number }[];
  asset: string;
  ticker: string;
  /** will-buy: queued to be ordered; ordering: being sent now; at-target / blocked / no-call / waiting: nothing to buy, with the reason. */
  state: "will-buy" | "ordering" | "cooling" | "at-target" | "blocked" | "no-call" | "waiting";
  side?: Side;
  contracts?: number;
  limitPrice?: number;
  expectedAvg?: number;
  costUsd?: number;
  tier?: "confident" | "super" | "no-edge";
  winProb?: number;
  secondsToClose?: number;
  reason: string;
}

export const PAPER_EQUITY_USD = 1000;

/**
 * One decision of a trader about one market: what it decided (buy, or the step that stopped it and why), first seen at `at` and unchanged until
 * `until`. A new entry is written only when the decision changes (another step, state or side, or a reason that differs in more than its numbers),
 * so a market that keeps waiting for the same thing is one entry, not one a second.
 */
export interface Decision {
  id: number;
  at: number;
  until: number;
  mode: TradeMode;
  asset: string;
  ticker: string;
  step: string | null;
  state: PlanRow["state"];
  side: Side | null;
  reason: string;
  secondsToClose: number | null;
  winProb: number | null;
  contracts: number | null;
  limitPrice: number | null;
  votes: PlanRow["votes"] | null;
}
/** The most decisions kept per trader (in memory; the newest are kept). */
export const DECISIONS_MAX = 4000;

/** Spicy Sniper trusts itself to be right 95% of the time: where Sniper's brain asks the model for more (up to 99.5%), 95% is enough for it. */
export const SPICY_CONF = 0.95;
/** Spicy Sniper's limits at a risk level: 2.5x Sniper's stake in one market (at most half its account), and 25 points more of its account at work at once (at most 95%). */
export function spicyLimits(rp: RiskPreset) {
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  return { perMarket: r4(Math.min(0.5, Math.min(0.2, rp.perMarket * 1.5) * 2.5)), deployed: r4(Math.min(0.95, rp.deployed + 0.25)) };
}

/** What a Sniper buy carries to its execution and its journal. */
export interface SniperMeta {
  stopBid: number;
  strike: number;
  checks: SniperCheck[];
  why: string;
  favSigma: number | null;
  pSide: number;
  tightest: number | null;
  /** Also sell if the price crosses the line (Sniper); Sniper 2 uses its price stop only. */
  thesis?: boolean;
}

/** Where the stop-loss sits for a buy at this price: 35% of the price below it, but never closer than 6¢ or further than 30¢ (a one-cent wobble must not stop it out, and a stop 60¢ away protects nothing). */
/** A buy protected by a stop-loss, paper or real. A real one is sold (immediate-or-cancel) when the stop is hit; only the contracts this bot bought. */
export interface Guard {
  mode: "paper" | "live";
  ticker: string;
  asset: string;
  side: Side;
  contracts: number;
  entry: number;
  stopBid: number;
  closeMs: number;
  buyAt: number;
  thesis?: { strike: number };
  /** The waiting stage: when the stop was hit (the confirm time counts from here). */
  belowSince?: number;
  /** The chart check: since when it has been holding off the sale (the chart turning back), the bid it would have sold at then, and the latest read. */
  heldSince?: number;
  holdBid?: number;
  chart?: ChartRead;
  /** Also sell at the take-profit target (learned; Paper trader, first-5-minute buys). */
  tp?: boolean;
  /** Only a take-profit, no stop-loss (the stop-loss option is off). */
  noStop?: boolean;
  /** Real sales: an order is in flight / when to try again after an error / what has been sold so far. */
  selling?: boolean;
  retryAt?: number;
  sellFilled?: number;
  sellProceeds?: number;
}

/**
 * The chart check while a hit stop waits to sell. The chart's move over the last 5 seconds toward the position's side, in the coin's own one-minute
 * moves (the unit of the chart snapshots): +0.15 or more is a clear turn back (in the real stop-outs studied, 9 of 12 stopped during a turn that
 * strong would have won if held; a smaller turn was no better than average), -0.03 or less means it is still moving against the position.
 */
/** The feed's move over the last `secs` seconds in the coin's one-minute moves (positive = up), or null when the feed does not cover that stretch. */
export function chartMove(pts: { t: number; v: number }[], lastT: number, secs: number, unit: number | null): number | null {
  if (!unit || !(unit > 0) || pts.length < 3) return null;
  const from = lastT - secs * 1000;
  const first = pts.find((p) => p.t >= from);
  const last = pts[pts.length - 1];
  // the stretch has to be covered from its start to now: a gap at either end would measure a different stretch
  if (!first || first.t - from > 3000 || lastT - last.t > 3000) return null;
  return (last.v - first.v) / unit;
}

/** Copy with real money: the least time left in the market's window to still copy it, and the oldest order book it buys from without fetching a new one. */
export const COPY_MIN_SECS = 10;
export const COPY_BOOK_MAX_AGE_MS = 3000;
/** A buy (paper or real) is priced and filled from an order book at most this old; an older one is fetched again first. */
export const FRESH_BOOK_MS = 3000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const CHART_BACK = 0.15;
export const CHART_AGAINST = -0.03;
/** The longest the chart check holds off one stop, and how far under the stop the bid may go before it sells anyway. */
export const CHART_HOLD_MAX_SEC = 30;
export const CHART_FLOOR = 0.1;
/**
 * The trend stop (the `stopTrend` setting): instead of the contract's price it watches the coin's chart. It sells when the coin has moved the set number
 * of its one-minute moves against the position over the last 60 s and at least this much the same way in the last 15 s (the move is still going).
 */
export const TREND_STOP_SECS = 60;
export const TREND_STOP_STILL_SECS = 15;
export const TREND_STOP_STILL = 0.3;
export const TREND_STOP_MIN = 0.3;
export const TREND_STOP_MAX = 10;
export interface TrendRead {
  /** The coin's move toward the position's side (negative = against it) over the last 60 s and the last 15 s, in its one-minute moves. */
  move60: number;
  move15: number;
  against: boolean;
}
export interface ChartRead {
  move: number;
  verdict: "back" | "against" | "flat";
}

export function stopFor(entry: number): number {
  const w = Math.min(0.3, Math.max(0.06, 0.35 * entry));
  return Math.max(0.01, Math.round((entry - w) * 100) / 100);
}
const ACCOUNT_REFRESH_MS = 5_000;
const ACCOUNT_IDLE_REFRESH_MS = 15_000;
/** A price in cents, with tenths when they matter (Kalshi prices can move by a fraction of a cent): 93¢, 93.4¢. */
const centsFine = (x: number) => { const c = x * 100; return (Math.abs(c - Math.round(c)) < 0.05 ? String(Math.round(c)) : c.toFixed(1)) + "¢"; };
const dayKey = (t: number) => new Date(t).toDateString();

/**
 * Buy-only auto trader. Mode starts OFF on every launch. Stake sizes come from the account itself (fractional Kelly,
 * capped per market and in total), and it reads your positions and resting orders so it never fights them.
 * "paper" simulates fills against the real order book with a virtual $1,000; "live" sends immediate-or-cancel buys.
 */
export class Trader {
  mode: TradeMode = "off";
  /** Your saved options. The settings actually used are `cfg`, which Machine Learning mode / profit focus adjust (see below). */
  private base: TradeConfig = { ...DEFAULT_TRADE_CONFIG, assets: [] };

  /**
   * The settings in force. Normally the focus is steady profit: a buy needs positive expected profit after Kalshi's fee, however small, with
   * fractional-Kelly stakes (no chasing big or quick wins). In Machine Learning mode the focus is learning: small paper stakes that also buy leans
   * with no expected profit, so more outcomes (and lessons) are produced.
   */
  get cfg(): TradeConfig {
    // "only buy when profit is expected" is retired and always off; the same settings for paper and real money
    if (this.deps.learning?.()) return { ...this.base, requireEdge: false, risk: "cautious" };
    return { ...this.base, requireEdge: false };
  }

  set cfg(v: TradeConfig) {
    this.base = v;
  }

  /** Your saved options, without the mode's adjustments. */
  get savedCfg(): TradeConfig {
    return this.base;
  }
  client: TradeClient | null = null;
  snapshot: AccountSnapshot | null = null;
  accountError: string | null = null;
  log: LogEntry[] = [];
  lastDecision: Record<string, string> = {};
  plan: PlanRow[] = [];
  /** Every change of decision about every market, oldest first (see Decision). */
  decisions: Decision[] = [];
  private decisionSeq = 0;
  private lastDecisionKey = new Map<string, { key: string; d: Decision }>();
  /** A decision seen once but not yet twice in a row (see noteDecisions). */
  private pendingDecision = new Map<string, { key: string; since: number }>();
  private ledger = new Map<string, { side: Side; contracts: number; spentUsd: number }>(); // `${mode}:${ticker}`
  private cooldown = new Map<string, number>();
  /** Each coin's one-minute move (the chart check's unit), refreshed every minute. */
  private units = new Map<string, { at: number; unit: number | null }>();
  sells: SellEntry[] = [];
  /** Protected buys waiting for their stop or their settlement (stop-loss algorithm). */
  guards = new Map<string, Guard>();
  /** Windows where a stop-loss already sold out: not bought again. */
  private stoppedTickers = new Set<string>();
  /** The Sniper journal and its learned requirements. */
  snj: SniperJournal;
  /** Late, high-price buys right after a sharp or market-wide move: bought only while that setup has been paying (see warngate.ts). */
  gate: WarnGate;
  /** The take-profit and what it has learned: Paper's (first-5-minute buys), Spicy Sniper's (every buy, never above 99¢); null on the other traders. */
  tp: TakeProfit | null;
  private inflight = false;
  /** Default's flow, just switched on: the markets that were already a buy at that moment (not chased; see tick). */
  private armPending = false;
  /** More ways it learns from its own bets (not The Looker, which has its own scorecards). */
  insights: Insights | null = null;
  /** When each market (and side) became a buy without a break, for the learned wait before entering. */
  private buySince = new Map<string, number>();
  private heldBack = new Set<string>();
  private refreshing = false;
  private deps: TraderDeps;

  constructor(deps: TraderDeps) {
    this.deps = deps;
    const tpRules = deps.sniper === "spicy" ? SPICY_TP : !deps.sniper ? PAPER_TP : null;
    this.tp = deps.takeProfit && tpRules ? new TakeProfit(deps.takeProfitPath ?? null, () => this.now(), tpRules) : null;
    this.snj = new SniperJournal(deps.sniperJournalPath ?? null, () => this.now(), deps.sniper === "sniper2" ? "sniper2" : deps.sniper === "looker" ? "looker" : "sniper");
    if (deps.sniper === "spicy") this.snj.capP = SPICY_CONF;
    if (deps.insightsPath && deps.sniper !== "looker") {
      this.insights = new Insights(deps.insightsPath, deps.insightsName ?? "trader", () => this.now());
      this.insights.loosen = (step) => this.loosenCheck(step);
    }
    this.gate = new WarnGate(deps.warnGatePath ?? null, () => this.now());
    this.loadLog();
    this.loadSettings();
  }

  private loadSettings() {
    const p = this.deps.settingsPath;
    if (!p) return;
    const r = readJsonSafe<{ risk?: string; requireEdge?: boolean; partial?: boolean; autoShard?: boolean; ownBalanceUsd?: number | null; assets?: string[]; stopLoss?: boolean; stopCents?: number | null; thesisStop?: boolean; thesisSd?: number; stopHoldSec?: number; stopChart?: boolean; stopTrend?: boolean; stopTrendMoves?: number }>(p);
    if (!r) return;
    const v = r.value;
    if (typeof v.stopLoss === "boolean") this.base = { ...this.base, stopLoss: v.stopLoss };
    if (typeof v.stopChart === "boolean") this.base = { ...this.base, stopChart: v.stopChart };
    if (typeof v.stopTrend === "boolean") this.base = { ...this.base, stopTrend: v.stopTrend };
    if (typeof v.stopTrendMoves === "number" && v.stopTrendMoves >= TREND_STOP_MIN && v.stopTrendMoves <= TREND_STOP_MAX) this.base = { ...this.base, stopTrendMoves: v.stopTrendMoves };
    if (v.stopCents === null || (typeof v.stopCents === "number" && v.stopCents >= 1 && v.stopCents <= 95)) this.base = { ...this.base, stopCents: v.stopCents };
    if (typeof v.thesisStop === "boolean") this.base = { ...this.base, thesisStop: v.thesisStop };
    if (typeof v.thesisSd === "number" && v.thesisSd >= 0.05 && v.thesisSd <= 5) this.base = { ...this.base, thesisSd: v.thesisSd };
    if (typeof v.stopHoldSec === "number" && v.stopHoldSec >= 0 && v.stopHoldSec <= 60) this.base = { ...this.base, stopHoldSec: v.stopHoldSec };
    if (v.risk && v.risk in RISK_PRESETS) this.base = { ...this.base, risk: v.risk as Risk };
    if (typeof v.partial === "boolean") this.base = { ...this.base, partial: v.partial };
    if (typeof v.autoShard === "boolean") this.base = { ...this.base, autoShard: v.autoShard };
    if (v.ownBalanceUsd === null || (typeof v.ownBalanceUsd === "number" && v.ownBalanceUsd > 0)) this.base = { ...this.base, ownBalanceUsd: v.ownBalanceUsd ?? null };
    if (Array.isArray(v.assets)) this.base = { ...this.base, assets: v.assets.filter((x) => typeof x === "string") };
  }

  saveSettings() {
    const p = this.deps.settingsPath;
    if (!p) return;
    try {
      writeAtomic(p, JSON.stringify({ risk: this.base.risk, partial: this.base.partial, autoShard: this.base.autoShard, ownBalanceUsd: this.base.ownBalanceUsd ?? null, assets: this.base.assets, stopLoss: this.base.stopLoss, stopCents: this.base.stopCents, thesisStop: this.base.thesisStop, thesisSd: this.base.thesisSd, stopHoldSec: this.base.stopHoldSec, stopChart: this.base.stopChart, stopTrend: this.base.stopTrend, stopTrendMoves: this.base.stopTrendMoves }));
    } catch {}
  }

  /** After a paper reset the old plan rows are stale. */
  clearPaperPlan() {
    this.plan = [];
    this.lastDecision = {};
  }

  /** Stop-losses on or off (paper and real money: a real stop sells the contracts this bot bought). It applies at once, also to positions already open. */
  setStopLoss(b: boolean) {
    this.base = { ...this.base, stopLoss: b };
    this.saveSettings();
  }

  /** Manual stop-loss tuning. Every field is optional; stopCents null goes back to the automatic width. Open protected buys follow the new values at once. */
  setStopTuning(t: { stopCents?: number | null; thesisStop?: boolean; thesisSd?: number; stopHoldSec?: number; stopChart?: boolean; stopTrend?: boolean; stopTrendMoves?: number }) {
    const next = { ...this.base };
    if (t.stopTrend !== undefined) next.stopTrend = !!t.stopTrend;
    if (t.stopTrendMoves !== undefined) {
      if (!(Number.isFinite(t.stopTrendMoves) && t.stopTrendMoves >= TREND_STOP_MIN && t.stopTrendMoves <= TREND_STOP_MAX)) throw new Error(`the trend stop must be between ${TREND_STOP_MIN} and ${TREND_STOP_MAX} one-minute moves`);
      next.stopTrendMoves = Math.round(t.stopTrendMoves * 100) / 100;
    }
    if (t.stopChart !== undefined) next.stopChart = !!t.stopChart;
    if (t.stopCents !== undefined) {
      if (t.stopCents !== null && !(Number.isFinite(t.stopCents) && t.stopCents >= 1 && t.stopCents <= 95)) throw new Error("the stop distance must be between 1 and 95 cents below the price paid (or empty for automatic)");
      next.stopCents = t.stopCents === null ? null : Math.round(t.stopCents);
    }
    if (t.thesisStop !== undefined) next.thesisStop = !!t.thesisStop;
    if (t.thesisSd !== undefined) {
      if (!(Number.isFinite(t.thesisSd) && t.thesisSd >= 0.05 && t.thesisSd <= 5)) throw new Error("the line-crossing distance must be between 0.05 and 5 standard deviations");
      next.thesisSd = t.thesisSd;
    }
    if (t.stopHoldSec !== undefined) {
      if (!(Number.isFinite(t.stopHoldSec) && t.stopHoldSec >= 0 && t.stopHoldSec <= 60)) throw new Error("the confirm time must be between 0 and 60 seconds");
      next.stopHoldSec = Math.round(t.stopHoldSec);
    }
    this.base = next;
    this.saveSettings();
  }

  /** The stop price for a buy at `entry`: the manual distance when one is set, else the automatic one. */
  private stopAt(entry: number, auto: number) {
    const c = this.base.stopCents;
    if (c === null || c === undefined) {
      // the automatic width of a trader whose take-profit also learns its stop (Paper) follows what the replays learned: a multiple of its basic width
      const tp = this.tp && this.tp.rules.stopLearning ? this.tp : null;
      const m = tp && tp.params.stopAuto ? tp.params.stopMult : 1;
      return !tp || m === 1 ? auto : Math.max(0.01, Math.round((entry - tp.baseStopWidth(entry) * m) * 100) / 100);
    }
    return Math.max(0.01, Math.round((entry - c / 100) * 100) / 100);
  }

  /** Retired: "only buy when profit is expected" is always off now. Kept as a no-op for older callers. */
  setRequireEdge(_b: boolean) {}

  /** Real money: move cash to Kalshi's crypto shard by itself when an order is refused for lack of cash there (true), or never (false). */
  setAutoShard(b: boolean) {
    this.base = { ...this.base, autoShard: !!b };
    this.saveSettings();
  }

  /** Real money: give this trader its own balance (a dollar amount), or null to go back to sharing the account. Applies from its next order. */
  setOwnBalance(usd: number | null) {
    if (usd !== null && !(Number.isFinite(usd) && usd > 0 && usd <= 1_000_000)) throw new Error("the trader's own real balance must be a dollar amount above $0 (or empty to share the account)");
    this.base = { ...this.base, ownBalanceUsd: usd === null ? null : Math.round(usd * 100) / 100 };
    this.saveSettings();
  }

  /** Whole contracts only (false) or partial contracts too, down to 0.01 (true). Applies to paper and real money alike. */
  setPartial(b: boolean) {
    this.base = { ...this.base, partial: !!b };
    this.saveSettings();
  }

  private now() {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private loadLog() {
    if (!existsSync(this.deps.logPath)) return;
    for (const line of readFileSync(this.deps.logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LogEntry | SellEntry;
        if ((e as SellEntry).kind === "sell") {
          this.sells.push(e as SellEntry);
          continue;
        }
        this.log.push(e as LogEntry);
        this.applyToLedger(e as LogEntry);
      } catch {}
    }
    this.log = this.log.slice(-500);
    // stop-loss protected buys still open from before a restart are guarded again
    {
      const t = this.now();
      for (const s of this.sells) if (s.reason.startsWith("stop-loss") || s.reason.startsWith("take-profit")) this.stoppedTickers.add(s.ticker);
      // top-ups of one market share one guard (average price, all contracts), as they did before the restart
      const dist = new Map<string, number>();
      for (const e of this.log) {
        if (!e.stop || e.filled <= 0 || e.avgPrice === null) continue;
        const sold = this.sells.some((s) => s.ticker === e.ticker && (s.buyAt === e.at || s.at >= e.at));
        if (sold || e.stop.closeMs <= t) continue;
        const g = this.guards.get(e.ticker);
        if (g && g.mode !== e.mode) continue;
        const contracts = (g?.contracts ?? 0) + e.filled;
        const entry = g ? (g.entry * g.contracts + e.avgPrice * e.filled) / contracts : e.avgPrice;
        if (!e.stop.noStop) dist.set(e.ticker, e.avgPrice - e.stop.stopBid);
        const d = dist.get(e.ticker);
        this.guards.set(e.ticker, { mode: e.mode, ticker: e.ticker, asset: e.asset, side: e.side, contracts, entry, stopBid: d !== undefined ? Math.max(0.01, Math.round((entry - d) * 100) / 100) : e.stop.stopBid, closeMs: e.stop.closeMs, buyAt: g?.buyAt ?? e.at, thesis: e.stop.thesis ?? g?.thesis, tp: e.stop.tp || g?.tp, ...(e.stop.noStop && (!g || g.noStop) ? { noStop: true } : {}) });
      }
    }
  }

  private applyToLedger(e: LogEntry) {
    if (e.filled <= 0 || e.avgPrice === null) return;
    // a real copy of another trader's paper trade goes out through this trader's key, but it is not this trader's own buy: it does not count
    // toward what this trader already holds in that market
    if ((e.note ?? "").startsWith("COPY of a paper trade")) return;
    const k = `${e.mode}:${e.ticker}`;
    const h = this.ledger.get(k) ?? { side: e.side, contracts: 0, spentUsd: 0 };
    h.contracts += e.filled;
    h.spentUsd += e.filled * e.avgPrice + (e.feeUsd ?? 0) * e.filled;
    this.ledger.set(k, h);
  }

  private record(e: LogEntry) {
    this.log.push(e);
    if (this.log.length > 500) this.log.shift();
    this.applyToLedger(e);
    try {
      mkdirSync(dirname(this.deps.logPath), { recursive: true });
      appendFileSync(this.deps.logPath, JSON.stringify(e) + "\n");
    } catch {}
  }

  private recordSell(s: SellEntry) {
    this.sells.push(s);
    try {
      mkdirSync(dirname(this.deps.logPath), { recursive: true });
      appendFileSync(this.deps.logPath, JSON.stringify(s) + "\n");
    } catch {}
  }

  /** What each side of a market costs to buy now (ask) and could be sold for now (bid), from the order book. */
  /** What an open position is worth right now: the bid to sell into, and the profit or loss if it is sold now, if it wins, if it loses (all after fees). */
  private bidNow(p: { asset: string; ticker: string; side: Side; contracts: number; avgPrice: number }) {
    const book = this.deps.getAsset(p.asset)?.collector.bookFor(p.ticker);
    const q = book ? this.quotes(book) : null;
    const bid = q ? (p.side === "YES" ? q.bidYes : q.bidNo) : null;
    const buyFee = orderFee(p.contracts, p.avgPrice);
    const net = (end: number, sell: boolean) => tradeProfit({ contracts: p.contracts, buyPrice: p.avgPrice, endPrice: end, buyFee, sellFee: sell ? orderFee(p.contracts, end) : 0 }).netUsd;
    return { bid, ifSoldUsd: bid === null ? null : net(bid, true), ifWinUsd: net(1, false), ifLoseUsd: net(0, false) };
  }

  private quotes(book: NonNullable<ReturnType<Collector["bookFor"]>>) {
    const top = (l: { price: number }[]) => (l.length ? Math.max(...l.map((x) => x.price)) : null);
    const yb = top(book.yesBids);
    const nb = top(book.noBids);
    return { askYes: nb === null ? null : 1 - nb, askNo: yb === null ? null : 1 - yb, bidYes: yb, bidNo: nb };
  }

  /** How obvious the finish is, and how sure the model is, that SNIPER needs, which rise with the time left: the less time, the more confident it can be. */
  private sniperNeed(secs: number, prm: { minP: number; minFav: number }) {
    const timeFactor = Math.min(1.75, Math.max(0.6, 0.5 + secs / 240));
    return { timeFactor, minP: Math.min(0.995, Math.max(0.9, 0.93 + 0.06 * Math.min(1, secs / 300) + (prm.minP - 0.95))), mult: prm.minFav };
  }

  /** The distance (in the crypto's price) between each projection line and the line to beat, on the side's winning direction. */
  private lineMargins(rt: AssetView, sig: NonNullable<Engine["signal"]>, strike: number, secs: number, side: Side) {
    const pr = rt.engine.projection;
    if (!pr || pr.insufficient || !pr.pts.length) return null;
    const pts = pr.pts.filter((p) => p.s <= secs);
    const use = pts.length ? pts : pr.pts.slice(-1);
    const sgn = side === "YES" ? 1 : -1;
    const m1 = (f: (p: (typeof use)[number]) => number) => Math.min(...use.map((p) => sgn * (f(p) - strike)));
    const ghost = rt.engine.ghost;
    const gEnd = ghost && !ghost.insufficient && ghost.pts.length ? sgn * (ghost.pts[ghost.pts.length - 1].med - strike) : null;
    return { med: m1((p) => p.med), band: m1((p) => (side === "YES" ? p.lo : p.hi)), extreme: m1((p) => (side === "YES" ? p.xlo : p.xhi)), ghost: gEnd, now: sig.price0 != null ? sgn * (sig.price0 - strike) : null };
  }

  /**
   * SNIPER: the last minutes of a window are very obvious. It looks for contracts hovering at 87-98¢ and buys one only when EVERY projection line (typical
   * path, middle-half band, extreme-volatility edge, the earlier projection) and the price itself sit on the winning side of the line, so the finish cannot go
   * the other way. The less time is left, the surer it can be: the margin and the model confidence it needs shrink with the seconds left. 88-93¢ needs the
   * trend to be 100% obvious; 80-85¢ is bought only when it is extremely obvious and close to the end.
   *
   * SPICY SNIPER runs these same checks, but trusts itself to be right 95% of the time (it never asks the model for more than 95%) and bets 2.5x
   * Sniper's stake.
   */
  private trySniper(rows: PlanRow[], queue: { row: PlanRow; ticker: string; symbol: string; c: Extract<Candidate, { ok: true }>; book: NonNullable<ReturnType<Collector["bookFor"]>>; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx; sn?: SniperMeta }[], x: { rt: AssetView; sig: NonNullable<Engine["signal"]>; m: NonNullable<NonNullable<AssetView["engine"]["contract"]>["market"]>; book: NonNullable<ReturnType<Collector["bookFor"]>>; symbol: string; acct: AccountView; note0: { patterns: PatternNote[]; context: string[] }; pUse: number; planMode: "paper" | "live" }) {
    const { rt, sig, m, book, symbol, acct, note0, pUse } = x;
    const no = (step: string, reason: string, state: PlanRow["state"] = "no-call") => rows.push({ step, asset: symbol, ticker: m.ticker, state, reason, secondsToClose: sig.secondsToClose });
    const secs = sig.secondsToClose;
    const prm = this.snj.params;
    const spicy = this.deps.sniper === "spicy";
    if (secs > 300 || secs < 15) return no("time", secs > 300 ? `not in the last 5 minutes yet (${Math.round(secs)}s left)` : "too close to the close");
    const ms = this.marketState(m.ticker, x.planMode);
    if (ms.exposure > 0) return no("holding", "already holding this window", "at-target");
    const c = rt.engine.contract;
    const strike = c?.strikeGraph ?? m.strike;
    const sd = sig.sd;
    if (strike === null || strike === undefined || !sd || !(sd > 0)) return no("graph", "no projected graph to check against");
    // 1) which side do ALL the projection lines fit?
    const fits = (["YES", "NO"] as const).map((sd2) => ({ side: sd2 as Side, mg: this.lineMargins(rt, sig, strike, secs, sd2 as Side) })).filter((f) => f.mg && f.mg.med > 0 && f.mg.band > 0 && f.mg.extreme > 0 && (f.mg.ghost === null || f.mg.ghost > 0) && (f.mg.now === null || f.mg.now > 0));
    if (!rt.engine.projection || rt.engine.projection.insufficient) return no("graph", "no projected graph to check against");
    const predSide: Side = pUse >= 0.5 ? "YES" : "NO";
    if (!fits.length) return no("lines", "not obvious: the projection lines (typical, band, extreme) and the price do not all stay on one side of the line");
    const fit = fits.find((f) => f.side === predSide);
    if (!fit || !fit.mg) return no("agree", `the projection lines fit ${fits[0].side} but the prediction says ${predSide}: they disagree, no buy`);
    const side = predSide;
    const mg = fit.mg;
    const tightest = Math.min(mg.med, mg.band, mg.extreme, mg.now ?? Infinity, mg.ghost ?? Infinity);
    const obv = tightest / sd; // how obvious, in standard deviations of where the price can still end up
    // 2) the price it costs
    const q = this.quotes(book);
    const ask = side === "YES" ? q.askYes : q.askNo;
    if (ask === null) return no("price", `no ${side} price on offer`);
    if (ask >= 1 || ask < 0.8) return no("price", `${side} costs ${Math.round(ask * 100)}¢, outside the 80-99¢ range`);
    // 3) time-scaled confidence
    const need = this.sniperNeed(secs, prm);
    const tier = ask >= 0.94 ? { name: "hovering 94-99¢", mult: 1.0 } : ask >= 0.87 ? { name: "87-93¢ (must be 100% obvious)", mult: 1.4 } : { name: "80-86¢ (extremely obvious, near the end)", mult: 2.0 };
    const reqObv = tier.mult * need.timeFactor * need.mult;
    if (ask < 0.87 && secs > 150) return no("price", `${side} costs only ${Math.round(ask * 100)}¢: waiting until the last 2.5 minutes before sniping below 87¢ (${Math.round(secs - 150)}s more)`);
    if (obv < reqObv) return no("obvious", `${side} at ${Math.round(ask * 100)}¢ is ${obv.toFixed(2)} SD clear of the line, and with ${Math.round(secs)}s left it needs ${reqObv.toFixed(2)} for the ${tier.name} range: not obvious enough yet`);
    const pSide = side === "YES" ? pUse : 1 - pUse;
    // Spicy Sniper trusts itself to be right 95% of the time: it never asks the model for more than that
    const needP = spicy ? Math.min(need.minP, SPICY_CONF) : need.minP;
    const easier = spicy && need.minP - needP > 0.0005 ? ` (Sniper would need ${(need.minP * 100).toFixed(1)}%)` : "";
    if (pSide < needP) return no("sure", `only ${(pSide * 100).toFixed(1)}% sure: with ${Math.round(secs)}s left it needs ${(needP * 100).toFixed(1)}%${easier}`);
    const rp = RISK_PRESETS[this.cfg.risk];
    // Sniper puts 1.5x the risk level's per-market share into one market (at most 20%); Spicy Sniper 2.5x that, with more of its account at work at once
    const lim = spicy ? spicyLimits(rp) : { perMarket: Math.min(0.2, rp.perMarket * 1.5), deployed: rp.deployed };
    const room = Math.max(0, lim.deployed * acct.equityUsd - acct.deployedUsd);
    const spend = Math.min(acct.cashUsd, room, acct.equityUsd * lim.perMarket);
    const n = roundQty(spend / (ask + 0.01), this.cfg.partial);
    if (n < qtyStep(this.cfg.partial)) return no("cash", "not enough cash or room for a contract", "blocked");
    const fee = orderFee(n, ask) / n;
    if (1 - ask - fee <= 0) return no("profit", `${side} at ${Math.round(ask * 100)}¢ plus the ${(fee * 100).toFixed(1)}¢ fee leaves no profit even if it wins`);
    if (this.cfg.requireEdge && pSide - ask - fee <= 0) return no("profit", `${side} at ${Math.round(ask * 100)}¢ plus the fee is above the ${(pSide * 100).toFixed(1)}% chance: no expected profit (only buy when profit is expected is on)`);
    // 4) the stop-loss (paper): a price stop plus the thesis stop
    const width = Math.min(0.3, Math.max(0.08, 0.18 * prm.stopMult));
    const stopBid = this.stopAt(ask, Math.max(0.01, Math.round((ask - width) * 100) / 100));
    const closeMs = Date.parse(m.closeTime);
    const d2 = (v: number | null) => (v === null ? "n/a" : (v >= 0 ? "+" : "") + v.toFixed(2));
    const checks: SniperCheck[] = [
      { name: "time", ok: true, detail: `${Math.round(secs)}s left (time factor ${need.timeFactor.toFixed(2)}: less time, more confidence allowed)` },
      { name: `price band: ${tier.name}`, ok: true, detail: `${side} costs ${Math.round(ask * 100)}¢ (wins ${Math.round((1 - ask) * 100)}¢, risks ${Math.round(ask * 100)}¢)` },
      { name: "typical projected path on the winning side", ok: true, detail: `tightest point ${d2(mg.med)} from the line at ${strike.toFixed(2)}` },
      { name: "middle-half band on the winning side", ok: true, detail: `tightest ${d2(mg.band)}` },
      { name: "extreme-volatility edge on the winning side", ok: true, detail: `tightest ${d2(mg.extreme)}` },
      { name: "earlier projection agrees", ok: true, detail: mg.ghost === null ? "none to compare" : `ends ${d2(mg.ghost)} from the line` },
      { name: "price on the right side now", ok: true, detail: mg.now === null ? "n/a" : `${d2(mg.now)} from the line` },
      { name: "obviousness (tightest line ÷ model SD)", ok: true, detail: `${obv.toFixed(2)} SD vs ${reqObv.toFixed(2)} needed` },
      { name: spicy ? "model sure enough (95% is enough for Spicy Sniper)" : "model sure enough for the time left", ok: true, detail: `${(pSide * 100).toFixed(1)}% vs ${(needP * 100).toFixed(1)}% needed${easier}` },
      { name: "profit possible after the fee", ok: true, detail: `+${((1 - ask - fee) * 100).toFixed(1)}¢ a contract if it wins` },
    ];
    const stake = spicy ? ` Stake $${spend.toFixed(2)}, ${Math.round((spend / acct.equityUsd) * 100)}% of its account (up to ${Math.round(lim.perMarket * 100)}% in one market, 2.5x Sniper's).` : "";
    const reason = `${spicy ? "SPICY SNIPER" : "SNIPER"}: ${Math.round(secs)}s left, ${side} at ${Math.round(ask * 100)}¢ (${tier.name}). Every projection line stays on the ${side} side of the line at ${strike.toFixed(2)} (typical ${d2(mg.med)}, band ${d2(mg.band)}, extreme edge ${d2(mg.extreme)}), ${obv.toFixed(2)} SD clear (needs ${reqObv.toFixed(2)} at this time), model ${(pSide * 100).toFixed(1)}% sure${easier ? `, and 95% is enough for it${easier}` : ""}.${stake} ${this.cfg.stopLoss ? `${this.stopWords(stopBid, true)}, or sooner if the price crosses the line` : "No stop-loss (switched off): held to the end"}`;
    this.queueSniper(rows, queue, { symbol, m, book, ask, side, n, spend, pSide, pUse, secs, sig, note0, closeMs, reason, checks, stopBid, strike, tightest, fav: sig.favSigma ?? null });
  }

  // ---------------------------------------------------------------- more ways to learn from its own bets (insights.ts)

  /** What this trader thinks of a market right now, for another trader learning from it: would it buy that side, the other one, or refuse it (and where). */
  viewOf(asset: string, ticker: string, side: Side): Omit<PeerView, "peer"> {
    const held = this.heldSide(ticker);
    if (held) return { agree: held === side, opposite: held !== side, step: null, reason: `it holds ${held} here` };
    const r = this.plan.find((x) => x.asset === asset);
    if (!r || r.ticker !== ticker) return { agree: false, opposite: false, step: null, reason: "it is not looking at this market" };
    const buying = r.state === "will-buy" || r.state === "ordering" || r.state === "cooling";
    if (buying && r.side === side) return { agree: true, opposite: false, step: null, reason: "it would buy it too" };
    if (buying && r.side && r.side !== side) return { agree: false, opposite: true, step: r.step ?? null, reason: `it would buy ${r.side}` };
    return { agree: false, opposite: false, step: r.step ?? null, reason: r.reason };
  }
  /** The side this trader holds in a market (paper or real money), if any. */
  heldSide(ticker: string): Side | null {
    for (const m of ["paper", "live"]) {
      const h = this.ledger.get(`${m}:${ticker}`);
      if (h && h.contracts > 0) return h.side;
    }
    return null;
  }
  private peerViews(q: { symbol: string; ticker: string; row: PlanRow }): PeerView[] {
    const side = q.row.side;
    if (!side) return [];
    return (this.deps.peers?.() ?? []).filter((p) => p.trader !== this).map((p) => ({ peer: p.name, ...p.trader.viewOf(q.symbol, q.ticker, side) }));
  }
  private static nyHour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false });
  private featsOf(q: { c: { winProb: number }; ctx: TradeCtx; plan: { expectedAvg?: number; limitPrice: number } }): Feats {
    const h = Number(Trader.nyHour.format(new Date(this.now()))) % 24;
    return { p: q.c.winProb ?? q.ctx.winCal, price: q.plan.expectedAvg ?? q.plan.limitPrice, secs: q.ctx.secs, fav: q.ctx.favSigma, agree: this.deps.sniper ? null : q.ctx.agree, hour: Number.isFinite(h) ? h : 12 };
  }

  /**
   * Before buying: (6) a check borrowed from another trader that refuses this market, (2) its own model giving the bet less than the price needs,
   * (3) a new setup that has not held as long as waiting has paid in the past, or (5) the stake its record at this confidence calls for.
   */
  private applyInsights(queue: { row: PlanRow; ticker: string; symbol: string; c: Extract<Candidate, { ok: true }>; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx }[], acct: AccountView) {
    const I = this.insights!;
    const now = this.now();
    const key = (q: { ticker: string; row: PlanRow }) => q.ticker + ":" + q.row.side;
    const keys = new Set(queue.map(key));
    for (const k of [...this.buySince.keys()]) if (!keys.has(k)) this.buySince.delete(k);
    for (const k of keys) if (!this.buySince.has(k)) this.buySince.set(k, now);
    const units = [...I.borrowed];
    const peers = this.deps.peers?.() ?? [];
    const c2 = (x: number) => `${(x * 100).toFixed(1)}%`;
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i];
      const side = q.row.side;
      if (!side) continue;
      const price = q.plan.expectedAvg ?? q.plan.limitPrice;
      const feats = this.featsOf(q);
      const block = (step: string, reason: string, record: boolean) => {
        q.row.state = "blocked";
        q.row.step = step.startsWith("peer:") ? "peer" : step;
        q.row.reason = reason;
        if (record) I.addBlock({ at: now, asset: q.symbol, ticker: q.ticker, side, price, step, closeMs: q.ctx.closeMs, source: "live" });
        queue.splice(i, 1);
      };
      // 6: a check borrowed from another trader
      let hit: string | null = null;
      for (const u of units) {
        const [peer, step] = u.split(":");
        const pt = peers.find((p) => p.name === peer)?.trader;
        if (!pt || pt === this) continue;
        const v = pt.viewOf(q.symbol, q.ticker, side);
        const refuses = step === "any" ? !v.agree : step === "opposite" ? v.opposite : !v.agree && v.step === step;
        if (refuses) {
          hit = u;
          block("peer:" + u, `learned from ${I.peerName(peer)}: ${I.unitWords(u)} (on this trader's own bets that has been saving money). ${I.peerName(peer)}: ${v.reason.slice(0, 160)}`, true);
          break;
        }
      }
      if (hit) continue;
      // 2: its own model
      const mv = I.modelVeto(feats, price);
      if (mv) {
        block("model", `its own record model gives bets like this ${c2(mv.p)}, and at this price it needs ${c2(mv.need)}: skipped (learned from ${I.model.n} of its settled bets)`, true);
        continue;
      }
      // 3: wait for a new setup to hold, where waiting has paid
      const sliceOf = (a: string) => {
        const sr = this.deps.getAsset(a)?.collector.series;
        return sr ? (from: number, to: number) => sr.slice(from, to) : null;
      };
      const lf = lookerFeatures(sliceOf, this.deps.listAssets(), q.symbol, side, now, q.ctx.closeMs - 900_000);
      const bucket = Insights.bucketOf(lf?.favNow ?? null, lf?.own5m ?? null);
      const d = I.delayFor(bucket);
      const since = this.buySince.get(key(q)) ?? now;
      if (d > 0 && now - since < d * 1000) {
        q.row.state = "cooling";
        q.row.step = "confirm";
        q.row.reason = `waits for this setup to hold ${d} s before buying (${Math.ceil(d - (now - since) / 1000)} s more): on its past buys ${bucket === "sharp" ? "after a sharp move its way" : bucket === "close" ? "close to the line" : "clear of the line"}, waiting that long paid more`;
        queue.splice(i, 1);
        continue;
      }
      // 5: how much to bet, from its record at this confidence
      const sm = I.stakeMult(feats.p);
      if (sm.m !== 1) {
        const step0 = qtyStep(this.cfg.partial);
        const maxN = roundQty(Math.max(0, acct.cashUsd) / Math.max(0.01, q.plan.limitPrice + 0.01), this.cfg.partial);
        const n = Math.min(roundQty(q.plan.contracts * sm.m, this.cfg.partial), maxN);
        if (n >= step0 && Math.abs(n - q.plan.contracts) > 1e-9) {
          const note = ` · stake ×${sm.m} (learned: at ${Math.round(sm.lo * 100)}-${Math.min(100, Math.round(sm.hi * 100))}% sure its bets made ${(sm.mean * 100).toFixed(1)}¢ per dollar over ${sm.n})`;
          q.plan.contracts = n;
          q.plan.costUsd = n * price;
          q.row.contracts = n;
          q.row.costUsd = q.plan.costUsd;
          q.c.reason += note;
          q.row.reason += note;
        }
      }
    }
  }

  /** 1: every market one of its own checks refused (with a side), scored later as if it had been bought at the price then. */
  private noteRefusals(rows: PlanRow[]) {
    const I = this.insights!;
    for (const r of rows) {
      if (!r.side || !r.step || (r.state !== "blocked" && r.state !== "no-call")) continue;
      if (STRUCTURAL.has(r.step) || r.step === "peer" || r.step === "model" || r.step === "gate") continue;
      const rt = this.deps.getAsset(r.asset);
      const m = rt?.engine.contract?.market;
      if (!rt || !m || m.ticker !== r.ticker) continue;
      const book = rt.collector.bookFor(r.ticker);
      if (!book) continue;
      const q = this.quotes(book);
      const ask = r.side === "YES" ? q.askYes : q.askNo;
      if (ask === null || ask >= 0.995) continue;
      I.addBlock({ at: this.now(), asset: r.asset, ticker: r.ticker, side: r.side, price: ask, step: r.step, closeMs: Date.parse(m.closeTime), source: "live" });
    }
  }

  /** 1: loosen one of its own checks that keeps refusing winners, where it has a setting (the Snipers' required chance and distance). */
  private loosenCheck(step: string): string | null {
    const s = this.deps.sniper;
    const p = this.snj.params;
    const pc = (x: number) => `${(x * 100).toFixed(1)}%`;
    if ((s === "sniper" || s === "spicy") && step === "sure") {
      const to = Math.max(0.9, Math.round((p.minP - 0.005) * 1000) / 1000);
      if (to >= p.minP) return null;
      const was = p.minP;
      p.minP = to;
      this.snj.save();
      return `required chance ${pc(was)} → ${pc(to)}`;
    }
    if ((s === "sniper" || s === "spicy") && step === "obvious") {
      const to = Math.max(0.5, Math.round((p.minFav - 0.1) * 100) / 100);
      if (to >= p.minFav) return null;
      const was = p.minFav;
      p.minFav = to;
      this.snj.save();
      return `required distance from the line ${was} → ${to} SD`;
    }
    if (s === "sniper2" && step === "sure") {
      const to = Math.max(0.5, Math.round((p.minP - 0.02) * 100) / 100);
      if (to >= p.minP) return null;
      const was = p.minP;
      p.minP = to;
      this.snj.save();
      return `required chance ${pc(was)} → ${pc(to)}`;
    }
    return null;
  }

  /**
   * THE LOOKER: when one side looks safe (70-97¢) in the last 10 minutes but the coin has started to snap back toward the line, bet on the turn: buy
   * the cheap side, a small stake (1-3% of its account by risk level), held to the end. Each sign of a turn is bet on only while its scorecard says
   * betting the turn pays (looker.ts); every setup it sees is scored, bought or not, so it keeps learning while it only watches.
   */
  private tryLooker(rows: PlanRow[], queue: Parameters<Trader["trySniper"]>[1], x: Parameters<Trader["trySniper"]>[2]) {
    const { rt, sig, m, book, symbol, acct, note0, pUse } = x;
    const L = this.deps.looker;
    const no = (step: string, reason: string, state: PlanRow["state"] = "no-call") => rows.push({ step, asset: symbol, ticker: m.ticker, state, reason, secondsToClose: sig.secondsToClose });
    if (!L) return no("brain", "no scorecards");
    const secs = sig.secondsToClose;
    const c = (p: number) => `${Math.round(p * 100)}¢`;
    if (secs > LOOK_SECS || secs < MIN_SECS) return no("time", secs > LOOK_SECS ? `looks during the last ${LOOK_SECS / 60} minutes (${Math.round(secs)}s left)` : "too close to the close for an order to arrive");
    const ms = this.marketState(m.ticker, x.planMode);
    if (ms.exposure > 0) return no("holding", "already holding this window", "at-target");
    const q = this.quotes(book);
    if (q.askYes === null || q.askNo === null) return no("price", "no price on both sides");
    const fav: Side = q.askYes >= q.askNo ? "YES" : "NO";
    const favAsk = fav === "YES" ? q.askYes : q.askNo;
    const side: Side = fav === "YES" ? "NO" : "YES";
    const ask = side === "YES" ? q.askYes : q.askNo;
    if (favAsk < FAV_MIN) return no("favorite", `no side looks safe yet (${fav} at ${c(favAsk)}, it looks for ${c(FAV_MIN)}-${c(FAV_MAX)})`);
    if (favAsk > FAV_MAX) return no("favorite", `${fav} at ${c(favAsk)} is all but settled: nothing to bet on`);
    if (ask > OPP_MAX) return no("price", `the cheap side (${side}) costs ${c(ask)}, over ${c(OPP_MAX)}`);
    const sliceOf = (a: string) => {
      const sr = this.deps.getAsset(a)?.collector.series;
      return sr ? (from: number, to: number) => sr.slice(from, to) : null;
    };
    const openMs = Date.parse(m.openTime);
    const closeMs = Date.parse(m.closeTime);
    const f = lookerFeatures(sliceOf, this.deps.listAssets(), symbol, fav, this.now(), openMs);
    if (!f) return no("chart", "not enough chart history yet to measure a turn");
    const d1 = (v: number | null) => (v === null ? "?" : (v >= 0 ? "+" : "") + v.toFixed(1));
    const fired = SIGNS.filter((s) => s.test(f));
    if (!fired.length) return no("look", `${fav} looks safe at ${c(favAsk)} and nothing says it will turn (last 60 s ${d1(f.m60)}, last 30 s ${d1(f.m30)} one-minute moves its way)`);
    const open = fired.filter((s) => L.isOpen(s.id));
    L.note({ at: this.now(), asset: symbol, ticker: m.ticker, side: fav, opp: ask, closeMs, signs: fired.map((s) => s.id), bought: open.length > 0 && this.mode !== "off" });
    if (!open.length) return no("record", `a sign of a turn (${fired.map((s) => s.words(f)).join("; ")}), but betting the turn on it has not been paying lately: ${L.words(fired[0].id)}. Only watching.`, "blocked");
    const rp = RISK_PRESETS[this.cfg.risk];
    const share = this.cfg.risk === "cautious" ? 0.01 : this.cfg.risk === "aggressive" ? 0.03 : 0.02;
    const room = Math.max(0, rp.deployed * acct.equityUsd - acct.deployedUsd);
    const spend = Math.min(acct.cashUsd, room, acct.equityUsd * share);
    const n = roundQty(spend / (ask + 0.01), this.cfg.partial);
    if (n < qtyStep(this.cfg.partial)) return no("cash", "not enough cash or room for a contract", "blocked");
    const fee = orderFee(n, ask) / n;
    if (1 - ask - fee <= 0) return no("profit", `${side} at ${c(ask)} plus the fee leaves no profit even if the turn comes`);
    const ids = open.map((s) => s.id as SignId);
    const pSide = L.chance(ids);
    const checks: SniperCheck[] = [
      { name: "time", ok: true, detail: `${Math.round(secs)}s left` },
      { name: "looks safe", ok: true, detail: `${fav} costs ${c(favAsk)}: the other traders would buy it; the price is ${d1(f.favNow)} one-minute moves on its side of the line` },
      ...SIGNS.map((s) => ({ name: `sign: ${s.name}`, ok: s.test(f) && L.isOpen(s.id), detail: s.test(f) ? `${s.words(f)}; ${L.isOpen(s.id) ? "bet on" : "only watched"}: ${L.words(s.id)}` : `not seen (${L.isOpen(s.id) ? "bet on" : "only watched"}: ${L.words(s.id)})` })),
      { name: "the bet", ok: true, detail: `${side} at ${c(ask)}: wins ${c(1 - ask)} a contract if the turn comes, loses ${c(ask)} if not` },
      { name: "profit possible after the fee", ok: true, detail: `+${((1 - ask - fee) * 100).toFixed(1)}¢ a contract if the turn comes` },
    ];
    const reason = `THE LOOKER: ${fav} looks safe at ${c(favAsk)} with ${Math.round(secs)}s left, but ${open.map((s) => s.words(f)).join(", and ")}. Betting on the turn: ${side} at ${c(ask)} (wins ${c(1 - ask)}, risks ${c(ask)}). Scorecard: ${L.words(ids[0])}. Stake ${spend.toFixed(2)}, ${Math.round(share * 100)}% of its account, held to the end.`;
    this.queueSniper(rows, queue, { symbol, m, book, ask, side, n, spend, pSide, pUse, secs, sig, note0, closeMs, reason, checks, stopBid: 0.01, strike: m.strike ?? 0, tightest: 0, fav: sig.favSigma ?? null, noThesis: true });
  }

  /**
   * SNIPER 2: wait until a contract reaches 85¢, then look at how far the price is from the target and how much time is left. With under 2 minutes to go
   * and the model's chance for that side above its threshold (60% to start; the journal moves it between 50% and 90% from what the trades teach), buy and
   * put a stop-loss 20-30¢ below the price paid.
   */
  private trySniper2(rows: PlanRow[], queue: { row: PlanRow; ticker: string; symbol: string; c: Extract<Candidate, { ok: true }>; book: NonNullable<ReturnType<Collector["bookFor"]>>; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx; sn?: SniperMeta }[], x: { rt: AssetView; sig: NonNullable<Engine["signal"]>; m: NonNullable<NonNullable<AssetView["engine"]["contract"]>["market"]>; book: NonNullable<ReturnType<Collector["bookFor"]>>; symbol: string; acct: AccountView; note0: { patterns: PatternNote[]; context: string[] }; pUse: number; planMode: "paper" | "live" }) {
    const { rt, sig, m, book, symbol, acct, note0, pUse } = x;
    const no = (step: string, reason: string, state: PlanRow["state"] = "no-call") => rows.push({ step, asset: symbol, ticker: m.ticker, state, reason, secondsToClose: sig.secondsToClose });
    const secs = sig.secondsToClose;
    const prm = this.snj.params;
    if (secs >= 120 || secs < 10) return no("time", secs >= 120 ? `not under 2 minutes yet (${Math.round(secs)}s left)` : "too close to the close");
    const ms = this.marketState(m.ticker, x.planMode);
    if (ms.exposure > 0) return no("holding", "already holding this window", "at-target");
    const q = this.quotes(book);
    const side: Side | null = q.askYes !== null && q.askYes >= 0.85 ? "YES" : q.askNo !== null && q.askNo >= 0.85 ? "NO" : null;
    if (!side) return no("reach", `waiting for a contract to reach 85¢ (YES ${q.askYes === null ? "—" : Math.round(q.askYes * 100) + "¢"}, NO ${q.askNo === null ? "—" : Math.round(q.askNo * 100) + "¢"})`);
    const ask = (side === "YES" ? q.askYes : q.askNo) as number;
    if (ask >= 1) return no("reach", `${side} is at ${Math.round(ask * 100)}¢: nothing left to win`);
    const c = rt.engine.contract;
    const strike = c?.strikeGraph ?? m.strike;
    const sd = sig.sd;
    const px = sig.price0;
    if (strike === null || strike === undefined || px === null || px === undefined || !sd || !(sd > 0)) return no("line", "no price or target to measure from");
    const dist = ((side === "YES" ? 1 : -1) * (px - strike)) / sd;
    const pSide = side === "YES" ? pUse : 1 - pUse;
    if (dist <= 0) return no("line", `${side} is ${Math.round(ask * 100)}¢ but the price is on the wrong side of the line (${dist.toFixed(2)} SD): not buying`);
    if (pSide < prm.minP) return no("sure", `${side} at ${Math.round(ask * 100)}¢, ${dist.toFixed(2)} SD from the line, but only ${(pSide * 100).toFixed(0)}% sure (needs ${Math.round(prm.minP * 100)}%)`);
    const rp = RISK_PRESETS[this.cfg.risk];
    const room = Math.max(0, rp.deployed * acct.equityUsd - acct.deployedUsd);
    const spend = Math.min(acct.cashUsd, room, acct.equityUsd * Math.min(0.2, rp.perMarket * 1.5));
    const n = roundQty(spend / (ask + 0.01), this.cfg.partial);
    if (n < qtyStep(this.cfg.partial)) return no("cash", "not enough cash or room for a contract", "blocked");
    const fee = orderFee(n, ask) / n;
    if (1 - ask - fee <= 0) return no("profit", `${side} at ${Math.round(ask * 100)}¢ plus the fee leaves no profit even if it wins`);
    if (this.cfg.requireEdge && pSide - ask - fee <= 0) return no("profit", `${side} at ${Math.round(ask * 100)}¢ plus the fee is above the ${(pSide * 100).toFixed(1)}% chance: no expected profit (only buy when profit is expected is on)`);
    const width = Math.min(0.3, Math.max(0.2, 0.25 * prm.stopMult));
    const stopBid = this.stopAt(ask, Math.max(0.01, Math.round((ask - width) * 100) / 100));
    const closeMs = Date.parse(m.closeTime);
    const checks: SniperCheck[] = [
      { name: "a contract reached 85¢", ok: true, detail: `${side} costs ${Math.round(ask * 100)}¢ (wins ${Math.round((1 - ask) * 100)}¢, risks ${Math.round(ask * 100)}¢)` },
      { name: "under 2 minutes left", ok: true, detail: `${Math.round(secs)}s left` },
      { name: "price on the right side of the target", ok: true, detail: `${dist.toFixed(2)} SD from the line at ${strike.toFixed(2)}` },
      { name: `model chance above ${Math.round(prm.minP * 100)}%`, ok: true, detail: `${(pSide * 100).toFixed(1)}%` },
      { name: "profit possible after the fee", ok: true, detail: `+${((1 - ask - fee) * 100).toFixed(1)}¢ a contract if it wins` },
    ];
    const reason = `SNIPER 2: ${side} reached ${Math.round(ask * 100)}¢ with ${Math.round(secs)}s left, ${dist.toFixed(2)} SD from the line on the right side, model ${(pSide * 100).toFixed(1)}% sure (needs ${Math.round(prm.minP * 100)}%). ${this.cfg.stopLoss ? (this.base.stopTrend ? this.stopWords(stopBid, true) : `Stop-loss at ${Math.round(stopBid * 100)}¢ (${Math.round((ask - stopBid) * 100)}¢ below)`) : "No stop-loss (switched off): held to the end"}`;
    this.queueSniper(rows, queue, { symbol, m, book, ask, side, n, spend, pSide, pUse, secs, sig, note0, closeMs, reason, checks, stopBid, strike, tightest: dist * sd, fav: dist, noThesis: true });
  }

  /** The coin's one-minute move (the unit its chart moves are measured in), worked out once a minute. */
  private unitOf(asset: string, sr: { slice: (a: number, b?: number) => { t: number; v: number }[] }, t: number): number | null {
    let u = this.units.get(asset);
    if (!u || Math.abs(t - u.at) >= 60_000) {
      u = { at: t, unit: minuteMove((a, b) => sr.slice(a, b), t) };
      this.units.set(asset, u);
    }
    return u.unit;
  }

  /**
   * The order book a buy is priced and filled from, no older than FRESH_BOOK_MS: an older one is fetched again first. Paper and real money use the same
   * fresh book, so a paper buy is never filled at a price that was already gone (which a real order could not get either).
   */
  /** A paper order arriving at Kalshi: a brand-new order book (waiting briefly for one already on its way rather than using an older one). */
  private async arrivalBook(asset: string, ticker: string, book: NonNullable<ReturnType<Collector["bookFor"]>>) {
    const col = this.deps.getAsset(asset)?.collector as (Collector & { refreshBook?: () => Promise<boolean> }) | undefined;
    if (!col || !col.refreshBook) return book;
    const asked = Date.now();
    for (let i = 0; i < 5; i++) {
      if (await col.refreshBook().catch(() => false)) break;
      const nb = col.bookFor(ticker);
      if (nb && nb.fetchedAt >= asked) break;
      await sleep(60);
    }
    const b = col.bookFor(ticker);
    return b && b.fetchedAt >= book.fetchedAt ? b : book;
  }

  private async freshBook(asset: string, ticker: string, book: NonNullable<ReturnType<Collector["bookFor"]>>) {
    const col = this.deps.getAsset(asset)?.collector as (Collector & { refreshBook?: () => Promise<unknown> }) | undefined;
    if (!col || this.now() - book.fetchedAt <= FRESH_BOOK_MS) return book;
    await col.refreshBook?.().catch(() => false);
    const b = col.bookFor(ticker);
    return b && b.fetchedAt >= book.fetchedAt ? b : book;
  }

  /** Write down every market whose decision changed since the last plan; a decision that stays the same only moves its `until` on. */
  private noteDecisions(rows: PlanRow[]) {
    const now = this.now();
    for (const r of rows) {
      const k = r.asset;
      // what makes a decision different: its step, state, side and the words of its reason (not its numbers: seconds left, prices, percentages)
      const key = [this.mode, r.ticker, r.step ?? "", r.state === "ordering" || r.state === "cooling" ? "will-buy" : r.state, r.side ?? "", r.reason.replace(/[\d.,:¢$%]+/g, "#")].join("|");
      const prev = this.lastDecisionKey.get(k);
      if (prev && prev.key === key) {
        // the same decision: only its numbers moved, so it keeps its start and shows the newest figures
        prev.d.until = now;
        prev.d.secondsToClose = r.secondsToClose ?? null;
        prev.d.reason = r.reason;
        prev.d.winProb = r.winProb ?? null;
        if (r.votes) prev.d.votes = r.votes;
        this.pendingDecision.delete(k);
        continue;
      }
      // a new decision is written once it holds for two plans in a row (a buy at once), so a check that flickers for a single second is not a row
      const p = this.pendingDecision.get(k);
      if (r.step !== "buy" && (!p || p.key !== key)) {
        this.pendingDecision.set(k, { key, since: now });
        if (prev) prev.d.until = now;
        continue;
      }
      this.pendingDecision.delete(k);
      // it started when it was first seen
      const d: Decision = { id: ++this.decisionSeq, at: p && p.key === key ? p.since : now, until: now, mode: this.mode, asset: r.asset, ticker: r.ticker, step: r.step ?? null, state: r.state, side: r.side ?? null, reason: r.reason, secondsToClose: r.secondsToClose ?? null, winProb: r.winProb ?? null, contracts: r.contracts ?? null, limitPrice: r.limitPrice ?? null, votes: r.votes ?? null };
      this.decisions.push(d);
      this.lastDecisionKey.set(k, { key, d });
    }
    if (this.decisions.length > DECISIONS_MAX + 200) this.decisions.splice(0, this.decisions.length - DECISIONS_MAX);
  }

  /** The coin's chart move over the last `secs` seconds in its one-minute moves (positive = up), or null when the feed is stale or too short. */
  private coinMove(symbol: string, rt: AssetView, secs: number): number | null {
    const sr = rt.collector.series as { lastT: number | null; slice: (a: number, b?: number) => { t: number; v: number }[] } | undefined;
    const lastT = sr?.lastT ?? null;
    if (!sr || lastT === null || this.now() - lastT > 15_000) return null;
    return chartMove(sr.slice(lastT - secs * 1000, lastT), lastT, secs, this.unitOf(symbol, sr, lastT));
  }

  /** Queue a Sniper buy (shared by the Snipers). */
  private queueSniper(rows: PlanRow[], queue: { row: PlanRow; ticker: string; symbol: string; c: Extract<Candidate, { ok: true }>; book: NonNullable<ReturnType<Collector["bookFor"]>>; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx; sn?: SniperMeta }[], o: { symbol: string; m: { ticker: string }; book: NonNullable<ReturnType<Collector["bookFor"]>>; ask: number; side: Side; n: number; spend: number; pSide: number; pUse: number; secs: number; sig: NonNullable<Engine["signal"]>; note0: { patterns: PatternNote[]; context: string[] }; closeMs: number; reason: string; checks: SniperCheck[]; stopBid: number; strike: number; tightest: number | null; fav: number | null; noThesis?: boolean }) {
    const { symbol, m, book, ask, side, n, spend, pSide, pUse, secs, sig, note0, closeMs, reason, checks, stopBid, strike } = o;
    const plan = { action: "buy" as const, side, contracts: n, limitPrice: Math.min(0.99, Math.round((ask + 0.01) * 100) / 100), expectedAvg: ask, costUsd: n * ask } as Extract<BuyPlan, { action: "buy" }>;
    const tier = "super" as const;
    const cs = { ok: true, side, tier, hasEdge: false, price: ask, pEff: pUse, kelly: 0.001, targetUsd: spend, wantUsd: spend, winProb: pSide, reason } as Extract<Candidate, { ok: true }>;
    const row: PlanRow = { step: "buy", asset: symbol, ticker: m.ticker, state: "will-buy", side, contracts: n, limitPrice: plan.limitPrice, expectedAvg: ask, costUsd: plan.costUsd, tier, winProb: pSide, secondsToClose: secs, reason };
    rows.push(row);
    const ctx: TradeCtx = { closeMs, winRaw: pSide, winCal: pSide, secs, favSigma: o.fav, agree: sig.agree ?? 0, price0: sig.price0 ?? 0, sd: sig.sd ?? 0, strikeGap: sig.strikeGap ?? null, patterns: note0.patterns, why: [reason], context: note0.context };
    queue.push({ row, ticker: m.ticker, symbol, c: cs, book, plan, ctx, sn: { stopBid, strike, checks, why: reason, favSigma: o.fav, pSide, tightest: o.tightest, thesis: !o.noThesis } });
  }

  /**
   * The projection is built from the newest price, but it is recomputed every second or two, so right after a sudden move it still describes the price
   * from before it. A buy decided from that is the classic mistake: it sees a dip as free profit. So: (1) the projection must have been issued from the
   * newest observation, and (2) after a sudden move (a range of a full model standard deviation within 30 s) the price must settle (under a quarter of
   * one in the last 8 s) and a projection must have been issued AFTER the move's extreme before any buy.
   */
  private dipGuard(rt: AssetView, sig: NonNullable<Engine["signal"]>): string | null {
    const series = rt.collector.series as { lastT: number | null; slice: (a: number, b?: number) => { t: number; v: number }[] } | undefined;
    const pr = rt.engine.projection;
    const lastT = series?.lastT ?? null;
    if (!series || lastT === null) return null;
    if (pr && !pr.insufficient && typeof pr.issuedAt === "number" && lastT - pr.issuedAt > 3500) return `the projection is ${((lastT - pr.issuedAt) / 1000).toFixed(1)}s behind the price: waiting for the next projection`;
    const sd = sig.sd;
    if (!sd || !(sd > 0)) return null;
    const recent = series.slice(lastT - 30_000);
    if (recent.length < 3) return null;
    let hi = -Infinity;
    let lo = Infinity;
    let tHi = 0;
    let tLo = 0;
    for (const p of recent) {
      if (p.v > hi) { hi = p.v; tHi = p.t; }
      if (p.v < lo) { lo = p.v; tLo = p.t; }
    }
    if (hi - lo < sd) return null; // no sudden move
    const extremeT = Math.abs(hi - recent[recent.length - 1].v) > Math.abs(lo - recent[recent.length - 1].v) ? tHi : tLo;
    const last8 = recent.filter((p) => p.t >= lastT - 8000).map((p) => p.v);
    const settled = last8.length > 0 && Math.max(...last8) - Math.min(...last8) <= 0.25 * sd;
    const projected = !pr || pr.insufficient || (typeof pr.issuedAt === "number" && pr.issuedAt >= extremeT + 2000);
    if (!settled) return `the price just moved ${((hi - lo) / sd).toFixed(1)} model standard deviations in 30s and is still moving: waiting for it to settle`;
    if (!projected) return "the price just made a sudden move: waiting for the next projection to account for it";
    return null;
  }

  /** Sell protected buys (paper, and real money too) whose bid has fallen to the stop. With under 45 s left the position is simply held to settlement. */
  private manageGuards() {
    const now = this.now();
    for (const [ticker, g] of [...this.guards]) {
      if (now >= g.closeMs) {
        this.guards.delete(ticker);
        continue;
      }
      const left = g.closeMs - now;
      const rt = this.deps.getAsset(g.asset);
      const book = rt?.collector.bookFor(ticker);
      const q = book ? this.quotes(book) : null;
      const bid = q ? (g.side === "YES" ? q.bidYes : q.bidNo) : null;
      if (bid === null) continue;
      // real money: needs the connected key (also in Machine Learning mode: a stop only sells what the bot already bought) and waits while an order is in flight or after an error
      if (g.mode === "live" && (!this.client || g.selling || (g.retryAt ?? 0) > now)) continue;
      let why: string | null = null;
      let isTp = false;
      let isTrend = false;
      const stopBid = this.stopAt(g.entry, g.stopBid);
      // the stop-loss switch applies at once: while it is off, open positions are not sold by a stop either (a take-profit still sells)
      const stopsOn = this.base.stopLoss;
      // the trend stop replaces the price stop: it sells on the coin's chart moving against the position, whatever the contract costs right now
      const trendOn = this.base.stopTrend;
      if (stopsOn && trendOn && !g.noStop && left > 45_000) {
        const tr = this.trendRead(g, rt);
        if (tr?.against) {
          why = `stop-loss (trend): the coin moved ${Math.abs(tr.move60).toFixed(2)} one-minute moves against ${g.side} in ${TREND_STOP_SECS} s (${Math.abs(tr.move15).toFixed(2)} in the last ${TREND_STOP_STILL_SECS} s; it sells at ${this.base.stopTrendMoves}), sold at the bid of ${Math.round(bid * 100)}¢ (bought at ${Math.round(g.entry * 100)}¢)`;
          isTrend = true;
        }
      }
      if (stopsOn && !trendOn && !g.noStop && left > 45_000 && bid <= stopBid) why = `stop-loss: the bid fell to ${Math.round(bid * 100)}¢ (bought at ${Math.round(g.entry * 100)}¢, stop at ${Math.round(stopBid * 100)}¢)`;
      // Sniper's thesis stop: the whole reason for the buy was "the price stays on this side of the line", so if it has clearly crossed to the other side, get out
      if (!why && stopsOn && !g.noStop && g.thesis && this.base.thesisStop && left > 20_000) {
        const sig = rt?.engine.signal;
        const px = sig?.price0;
        const sd = sig?.sd;
        if (px !== undefined && px !== null && sd && sd > 0) {
          const wrong = g.side === "YES" ? px < g.thesis.strike : px > g.thesis.strike;
          if (wrong && Math.abs(px - g.thesis.strike) >= this.base.thesisSd * sd) why = `stop-loss (thesis broken): the price crossed to the wrong side of the line (${(Math.abs(px - g.thesis.strike) / sd).toFixed(1)} standard deviations), the bid is ${Math.round(bid * 100)}¢`;
        }
      }
      // the take-profit (Paper: bought in the first 5 minutes; Spicy Sniper: every buy): sell when the bid reaches the target, which follows what has been learned
      if (!why && g.tp && this.tp && this.tp.params.on && left > 20_000) {
        const target = this.tp.targetFor(g.entry);
        if (target !== null && bid >= target) {
          why = `take-profit: the bid reached ${Math.round(bid * 100)}¢ (bought at ${Math.round(g.entry * 100)}¢, target ${Math.round(target * 100)}¢)`;
          isTp = true;
        }
      }
      // the waiting stage: the stop is hit. It sells after the confirm time (a thin book can flash a low bid for a moment), and with the chart check on it
      // watches the chart meanwhile: while the chart clearly turns back toward the position's side it holds off the sale (at most 30 s, never once the bid
      // is 10¢ under the stop); while the chart keeps moving against it, it sells at once without waiting out the confirm time
      if (why && !isTp && !isTrend) {
        g.belowSince ??= now;
        const ch = this.base.stopChart ? this.chartRead(g, rt) : null;
        g.chart = ch ?? undefined;
        const heldSec = g.heldSince === undefined ? 0 : (now - g.heldSince) / 1000;
        const floorHit = bid <= stopBid - CHART_FLOOR + 1e-9;
        const read = ch ? ` (chart ${ch.move >= 0 ? "+" : ""}${ch.move.toFixed(2)} one-minute moves in 5 s)` : "";
        if (ch?.verdict === "back" && heldSec < CHART_HOLD_MAX_SEC && !floorHit) {
          if (g.heldSince === undefined) {
            g.heldSince = now;
            g.holdBid = bid;
            this.snj.heldOff(ticker, { at: now, bid, move: ch.move });
            this.tp?.heldOff(ticker, { at: now, bid, move: ch.move });
          }
          why = null;
        } else if (g.heldSince !== undefined) why += `; it held off ${Math.round(heldSec)}s while the chart turned back, ${heldSec >= CHART_HOLD_MAX_SEC ? "the most it holds off" : floorHit ? `until the bid was ${Math.round(CHART_FLOOR * 100)}¢ under the stop` : "until the turn faded"}${read}`;
        else if (ch?.verdict === "against") why += `; the chart is still moving against it${read}, so it sold without waiting`;
        else if (this.base.stopHoldSec > 0 && now - g.belowSince < this.base.stopHoldSec * 1000) why = null;
      } else if (!why || isTrend) {
        g.belowSince = undefined;
        g.heldSince = undefined;
        g.holdBid = undefined;
        g.chart = undefined;
      }
      if (!why) continue;
      if (g.mode === "live") {
        void this.sellLive(g, bid, why);
        continue;
      }
      const buyFee = orderFee(g.contracts, g.entry);
      const sellFee = orderFee(g.contracts, bid);
      const pr = tradeProfit({ contracts: g.contracts, buyPrice: g.entry, endPrice: bid, buyFee, sellFee });
      this.recordSell({ kind: "sell", at: now, mode: "paper", asset: g.asset, ticker, side: g.side, contracts: g.contracts, price: bid, buyAt: g.buyAt, feeUsd: sellFee, reason: why, pnlUsd: pr.netUsd });
      this.snj.sold(ticker, { at: now, price: bid, reason: why, sellFee });
      this.tp?.exited(ticker, isTp ? "take-profit" : "stop-loss", bid, now, isTrend);
      this.stoppedTickers.add(ticker);
      this.guards.delete(ticker);
    }
  }

  /** The trend stop's read: the coin's move toward the position's side over the last 60 s and 15 s, in its one-minute moves (null when the feed is stale or short). */
  private trendRead(g: Guard, rt: AssetView | undefined): TrendRead | null {
    const sr = rt?.collector.series as { lastT: number | null; slice: (a: number, b?: number) => { t: number; v: number }[] } | undefined;
    const t = sr?.lastT;
    if (!sr || t === null || t === undefined || this.now() - t > 15_000) return null;
    const unit = this.unitOf(g.asset, sr, t);
    const sgn = g.side === "YES" ? 1 : -1;
    const m60 = chartMove(sr.slice(t - TREND_STOP_SECS * 1000, t), t, TREND_STOP_SECS, unit);
    const m15 = chartMove(sr.slice(t - TREND_STOP_STILL_SECS * 1000, t), t, TREND_STOP_STILL_SECS, unit);
    if (m60 === null || m15 === null) return null;
    const move60 = sgn * m60;
    const move15 = sgn * m15;
    return { move60, move15, against: move60 <= -this.base.stopTrendMoves + 1e-9 && move15 <= -TREND_STOP_STILL + 1e-9 };
  }

  /** How a buy's stop-loss reads in its note: the price it sells at, or the trend rule when the trend stop is on. */
  private stopWords(stopBid: number, cap = false): string {
    const s = this.base.stopTrend ? `trend stop-loss (sells when the coin moves ${this.base.stopTrendMoves} one-minute moves against it in ${TREND_STOP_SECS} s)` : `stop-loss at ${Math.round(stopBid * 100)}¢`;
    return cap ? s[0].toUpperCase() + s.slice(1) : s;
  }

  /** The chart check: the chart's move over the last 5 seconds toward the position's side, in the coin's own one-minute moves (null when the feed is stale or short). */
  private chartRead(g: Guard, rt: AssetView | undefined): ChartRead | null {
    const sr = rt?.collector.series as { lastT: number | null; slice: (a: number, b?: number) => { t: number; v: number }[] } | undefined;
    const t = sr?.lastT;
    if (!sr || t === null || t === undefined || this.now() - t > 15_000) return null;
    const unit = this.unitOf(g.asset, sr, t);
    const pts = sr.slice(t - 5000, t);
    if (!unit || pts.length < 3 || pts[pts.length - 1].t - pts[0].t < 3000) return null;
    const move = ((g.side === "YES" ? 1 : -1) * (pts[pts.length - 1].v - pts[0].v)) / unit;
    return { move, verdict: move >= CHART_BACK ? "back" : move <= CHART_AGAINST ? "against" : "flat" };
  }

  /** Real stop-loss: sell the contracts this bot bought (never more than the account holds), immediate-or-cancel a few cents under the bid. */
  private async sellLive(g: Guard, bid: number, why: string) {
    const client = this.client;
    if (!client || g.selling) return;
    g.selling = true;
    const left = g.contracts - (g.sellFilled ?? 0);
    const floor = Math.max(0.01, Math.round((bid - 0.05) * 100) / 100);
    const base = { at: this.now(), mode: "live" as const, asset: g.asset, ticker: g.ticker, side: g.side, tier: "no-edge" as const, requested: left, limitPrice: floor };
    try {
      const net = await client.netYesPosition(g.ticker);
      const held = Math.floor((g.side === "YES" ? net : -net) * 100 + 1e-6) / 100; // partial contracts are held in hundredths
      const n = Math.round(Math.min(left, held) * 100) / 100;
      if (n < 0.01) {
        // nothing of it left on the account (sold elsewhere, or already settled): the guard is done
        this.guards.delete(g.ticker);
        return;
      }
      const r = await client.placeSell({ ticker: g.ticker, side: g.side, contracts: n, minPrice: floor, clientOrderId: randomUUID() });
      if (r.filled > 0) {
        g.sellFilled = (g.sellFilled ?? 0) + r.filled;
        g.sellProceeds = (g.sellProceeds ?? 0) + r.filled * (r.avgPrice ?? bid);
      }
      if ((g.sellFilled ?? 0) >= g.contracts - 1e-9) {
        const avg = (g.sellProceeds ?? 0) / (g.sellFilled ?? 1);
        const buyFee = orderFee(g.contracts, g.entry);
        const sellFee = orderFee(g.contracts, avg);
        const pr = tradeProfit({ contracts: g.contracts, buyPrice: g.entry, endPrice: avg, buyFee, sellFee });
        this.recordSell({ kind: "sell", at: this.now(), mode: "live", asset: g.asset, ticker: g.ticker, side: g.side, contracts: g.contracts, price: avg, buyAt: g.buyAt, feeUsd: sellFee, reason: why, pnlUsd: pr.netUsd });
        this.snj.sold(g.ticker, { at: this.now(), price: avg, reason: why, sellFee });
        this.tp?.exited(g.ticker, why.startsWith("take-profit") ? "take-profit" : "stop-loss", avg, this.now(), why.startsWith("stop-loss (trend)"));
        this.stoppedTickers.add(g.ticker);
        this.guards.delete(g.ticker);
      } else {
        g.retryAt = this.now() + 3000; // partly sold: try the rest soon
        this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: r.orderId, status: "nofill", note: `STOP-LOSS SELL: sold ${r.filled} of ${n}, trying the rest: ${why}`.slice(0, 300) });
      }
      void this.refreshAccount();
    } catch (e) {
      g.retryAt = this.now() + 5000;
      const msg = e instanceof TradeError ? `${e.message}: ${e.body}` : e instanceof Error ? e.message : String(e);
      this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "error", note: `STOP-LOSS SELL failed (retrying): ${msg}`.slice(0, 300) });
    } finally {
      g.selling = false;
    }
  }

  /** A guard for a real buy (top-ups of the same window share one: average price, total contracts). */
  private addLiveGuard(ticker: string, asset: string, side: Side, filled: number, avg: number, at: number, stop: NonNullable<LogEntry["stop"]>) {
    const g = this.guards.get(ticker);
    const same = g && g.mode === "live";
    const contracts = (same ? g.contracts : 0) + filled;
    const entry = same ? (g.entry * g.contracts + avg * filled) / contracts : avg;
    this.guards.set(ticker, { mode: "live", ticker, asset, side, contracts, entry, stopBid: this.stopAt(entry, stop.noStop && same && !g.noStop ? Math.max(0.01, entry - (g.entry - g.stopBid)) : stop.stopBid), closeMs: stop.closeMs, buyAt: same ? g.buyAt : at, thesis: stop.thesis ?? (same ? g.thesis : undefined), tp: stop.tp || (same ? g.tp : undefined), ...(stop.noStop && (!same || g.noStop) ? { noStop: true } : {}) });
  }

  /**
   * The warning-sign gate (see warngate.ts). A buy at 88¢+ with 3 minutes or less left, made right after a sharp move its way or while 3+ other coins made
   * the same move, goes ahead only while that setup has been paying for this trader. Otherwise it is skipped, and the market is left alone for the rest
   * of its window; either way the setup is watched and scored once the window's result is known, so the trader buys them again when they pay.
   */
  private gateVerdict(symbol: string, ticker: string, side: Side, price: number, secs: number, closeMs: number, mode: TradeMode): { block: string | null; note: string | null } {
    if (secs > LATE_SECS || price < HIGH_PRICE) return { block: null, note: null };
    const g = this.gate;
    const now = this.now();
    const before = g.skippedHere(ticker, side);
    const sliceOf = (a: string) => {
      const sr = this.deps.getAsset(a)?.collector.series;
      return sr ? (from: number, to: number) => sr.slice(from, to) : null;
    };
    const sg = before ? null : signAt(sliceOf, this.deps.listAssets(), symbol, side, now);
    if (!before && !sg?.sign) return { block: null, note: null };
    const j = judge(g.record);
    const rec = j.n && j.winRate !== null && j.needs !== null ? `the last ${j.n} such setups were right ${j.won} times (${Math.round(j.winRate * 100)}%), their prices need ${(j.needs * 100).toFixed(1)}%` : "no record of them yet";
    const what = sg ? [sg.own5m !== null && sg.own5m >= SHARP_SD ? `it moved ${sg.own5m.toFixed(1)} SD its way in the last 5 minutes` : "", sg.broad >= BROAD_MIN ? `${sg.broad} of ${sg.broadOf} other coins moved the same way` : ""].filter(Boolean).join(" and ") : "";
    if (sg && mode !== "off") g.note({ at: now, asset: symbol, ticker, side, price, closeMs, own5m: sg.own5m, broad: sg.broad, broadOf: sg.broadOf, bought: g.allows() });
    if (!before && g.allows()) return { block: null, note: `⚠ warning sign (${what}), buying anyway: lately this setup pays (${rec})` };
    return {
      block: before
        ? "⚠ warning sign earlier in this window: this market is left alone for the rest of it (still watched)"
        : !g.seeded
          ? `⚠ warning sign (${what}): skipped while the record of such setups is read from past trades`
          : `⚠ warning sign (${what}): skipped, lately this setup loses (${rec}). Still watched and scored as if bought: it buys them again once the record says they pay.`,
      note: null,
    };
  }

  /** The Snipers queue their buys directly: the same gate, applied to the queue. */
  private applyGate(queue: { row: PlanRow; ticker: string; symbol: string; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx }[], mode: TradeMode) {
    if (!this.deps.sniper || !queue.length) return;
    const keep: typeof queue = [];
    for (const q of queue) {
      const v = q.row.side ? this.gateVerdict(q.symbol, q.ticker, q.row.side, q.plan.expectedAvg, q.ctx.secs, q.ctx.closeMs, mode) : { block: null, note: null };
      if (v.block) {
        q.row.state = "blocked";
        q.row.step = "gate";
        q.row.reason = v.block;
        continue;
      }
      if (v.note) q.row.reason = `${q.row.reason} · ${v.note}`;
      keep.push(q);
    }
    queue.splice(0, queue.length, ...keep);
  }

  /** Watch the bid of every first-5-minute Paper buy until its window closes, so the result can say which take-profit would have done best. */
  private watchTp() {
    const tp = this.tp;
    if (!tp) return;
    const now = this.now();
    for (const e of tp.openTickers()) {
      if (now >= e.closeMs) continue;
      const book = this.deps.getAsset(e.asset)?.collector.bookFor(e.ticker);
      const q = book ? this.quotes(book) : null;
      const bid = q ? (e.side === "YES" ? q.bidYes : q.bidNo) : null;
      if (bid !== null) tp.sample(e.ticker, (e.closeMs - now) / 1000, bid);
    }
  }

  /** The same watching for Sniper and Sniper 2, so a stop-loss can be replayed at other distances once the window is over. */
  private watchSn() {
    if (!this.deps.sniper) return;
    const now = this.now();
    for (const e of this.snj.openTickers()) {
      if (now >= e.closeMs) continue;
      const book = this.deps.getAsset(e.asset)?.collector.bookFor(e.ticker);
      const q = book ? this.quotes(book) : null;
      const bid = q ? (e.side === "YES" ? q.bidYes : q.bidNo) : null;
      if (bid !== null) this.snj.sample(e.ticker, (e.closeMs - now) / 1000, bid);
    }
  }

  /** For the Positions tab: where an open protected buy will be stopped. */
  private guardInfo(ticker: string) {
    const g = this.guards.get(ticker);
    if (!g) return undefined;
    const book = this.deps.getAsset(g.asset)?.collector.bookFor(ticker);
    const q = book ? this.quotes(book) : null;
    const take = g.tp && this.tp ? this.tp.targetFor(g.entry) : null;
    const takeBid = take === null ? null : Math.round(take * 100) / 100;
    // the waiting stage of a hit stop: how long it has waited, whether the chart check is holding it off, and what the chart is doing
    const now = this.now();
    const wait = g.belowSince === undefined ? null : { sinceSec: (now - g.belowSince) / 1000, heldSec: g.heldSince === undefined ? null : (now - g.heldSince) / 1000, maxSec: CHART_HOLD_MAX_SEC, confirmSec: this.base.stopHoldSec, verdict: g.chart?.verdict ?? null, move: g.chart?.move ?? null };
    const trendOn = this.base.stopTrend && this.base.stopLoss && !g.noStop;
    const tr = trendOn ? this.trendRead(g, this.deps.getAsset(g.asset)) : null;
    return { stopBid: g.noStop || !this.base.stopLoss || trendOn ? null : this.stopAt(g.entry, g.stopBid), trend: trendOn ? { moves: this.base.stopTrendMoves, secs: TREND_STOP_SECS, move60: tr?.move60 ?? null, move15: tr?.move15 ?? null } : null, takeBid, bid: q ? (g.side === "YES" ? q.bidYes : q.bidNo) : null, entry: g.entry, chart: this.base.stopChart, wait };
  }

  spentToday(mode: "paper" | "live"): number {
    const today = dayKey(this.now());
    let s = 0;
    const since = this.deps.paperSince?.() ?? 0;
    for (const e of this.log) if (e.mode === mode && e.filled > 0 && e.avgPrice !== null && dayKey(e.at) === today && !(e.mode === "paper" && e.at < since)) s += e.filled * e.avgPrice + (e.feeUsd ?? 0) * e.filled;
    return s;
  }

  setClient(c: TradeClient | null) {
    this.client = c;
    this.snapshot = null;
    this.accountError = null;
    if (!c && this.mode === "live") this.mode = "off";
  }

  setRisk(r: Risk) {
    if (!(r in RISK_PRESETS)) throw new Error("risk must be cautious, balanced or aggressive");
    this.base = { ...this.base, risk: r };
    this.saveSettings();
  }

  setMode(m: TradeMode) {
    if (m === "live" && this.deps.learning?.()) throw new Error("Machine Learning mode is on: real-money trading is disabled until you turn it off");
    if (m === "live" && !this.client) throw new Error("connect an API key first");
    // switched on (or from paper to real money): the next plan notes what is already a buy, so it is not all bought at once
    if (m !== "off" && m !== this.mode) this.armPending = true;
    if (m === "off") {
      this.armPending = false;
      this.heldBack.clear();
    }
    this.mode = m;
    this.lastDecision = {};
  }

  /**
   * Move cash to Kalshi's crypto shard, the only cash crypto orders can use. It comes from the shard holding the most cash; nothing leaves your account.
   * Only ever called when you press the button (and confirm).
   */
  async moveToCryptoShard(amountUsd: number): Promise<{ movedUsd: number; fromShard: number; transferId: string | null }> {
    if (!this.client) throw new Error("connect your Kalshi API key first");
    await this.refreshAccount();
    const shards = this.snapshot?.shardCashUsd;
    if (!shards) throw new Error("Kalshi did not report the cash on each shard, so nothing was moved");
    const from = Object.entries(shards).map(([i, v]) => ({ i: Number(i), v })).filter((x) => x.i !== CRYPTO_SHARD).sort((a, b) => b.v - a.v)[0];
    if (!from || from.v < 0.01) throw new Error("there is no cash on another shard to move: all of it is already on the crypto shard");
    const amt = Math.floor(Math.min(amountUsd, from.v) * 100) / 100;
    if (!(amt >= 0.01)) throw new Error("the amount must be at least $0.01");
    const r = await this.client.moveCash(amt, from.i, CRYPTO_SHARD, randomUUID());
    // Kalshi processes the transfer shortly after: read the account again in a moment
    setTimeout(() => void this.refreshAccount(), 1500);
    return { movedUsd: amt, fromShard: from.i, transferId: r.transferId };
  }

  /** Pull cash, positions and resting orders from the account. Never throws. */
  async refreshAccount(): Promise<void> {
    if (!this.client || this.refreshing) return;
    this.refreshing = true;
    try {
      this.snapshot = await this.client.account(this.now());
      this.accountError = null;
    } catch (e) {
      this.accountError = e instanceof TradeError ? `${e.message} ${e.body}`.slice(0, 220) : e instanceof Error ? e.message : String(e);
    } finally {
      this.refreshing = false;
    }
  }

  private openTickers(): Set<string> {
    const s = new Set<string>();
    for (const sym of this.deps.listAssets()) {
      const t = this.deps.getAsset(sym)?.engine.contract?.market?.ticker;
      if (t) s.add(t);
    }
    return s;
  }

  /** The account as the sizing sees it. Live = from Kalshi; paper = a virtual $1,000 whose open windows count as deployed. */
  accountView(): AccountView | null {
    return this.accountViewFor(this.mode === "paper" ? "paper" : this.mode === "live" ? "live" : this.client ? "live" : "paper");
  }

  accountViewFor(which: "paper" | "live", sizing = false): AccountView | null {
    const now = this.now();
    if (which === "paper") {
      const pa = this.deps.paperAccount?.();
      if (pa) {
        // virtual $1,000 plus everything the paper trades have made or lost; undecided windows (running or awaiting payout) count as money at work
        const start = this.deps.paperStartUsd?.() ?? PAPER_EQUITY_USD;
        const equity = start + pa.realizedUsd;
        const cash = Math.max(0, equity - pa.atWorkUsd);
        return { source: "paper", balanceUsd: cash, cashUsd: cash, equityUsd: equity, deployedUsd: pa.atWorkUsd, positions: pa.open + pa.pending, resting: 0, ageMs: 0, realizedUsd: pa.realizedUsd, marked: false, startUsd: start };
      }
      let deployed = 0;
      const open = this.openTickers();
      for (const [k, h] of this.ledger) if (k.startsWith("paper:") && open.has(k.slice(6))) deployed += h.spentUsd;
      return { source: "paper", balanceUsd: PAPER_EQUITY_USD - deployed, cashUsd: PAPER_EQUITY_USD - deployed, equityUsd: PAPER_EQUITY_USD, deployedUsd: deployed, positions: 0, resting: 0, ageMs: 0 };
    }
    const s = this.snapshot;
    // real money sizes exactly like paper: the same starting amount plus what its real trades have made or lost, whatever the account's balance
    // (the real cash only caps an order the account cannot pay for; see execute)
    const la = this.deps.liveAccount?.();
    if (la && sizing) {
      // with its own balance it sizes from that amount instead (and so never has more than it at work); without one, from the paper starting amount
      const own = this.base.ownBalanceUsd;
      const start = own !== null && own !== undefined && own > 0 ? own : this.deps.paperStartUsd?.() ?? PAPER_EQUITY_USD;
      const equity = start + la.realizedUsd;
      const cash = Math.max(0, equity - la.atWorkUsd);
      return { source: "live", balanceUsd: s?.balanceUsd ?? null, cashUsd: cash, equityUsd: equity, deployedUsd: la.atWorkUsd, positions: la.open + la.pending, resting: s ? s.resting.length : 0, ageMs: s ? now - s.fetchedAt : 0, realizedUsd: la.realizedUsd, marked: false, startUsd: start };
    }
    if (!s || s.balanceUsd === null) return null;
    const exposure = s.positions.reduce((a, p) => a + p.exposureUsd, 0);
    const committed = s.resting.reduce((a, r) => a + r.committedUsd, 0);
    const marked = s.portfolioUsd !== undefined && s.portfolioUsd !== null;
    const held = marked ? (s.portfolioUsd as number) : exposure;
    return { source: "live", balanceUsd: s.balanceUsd, cashUsd: Math.max(0, s.balanceUsd - committed), equityUsd: s.balanceUsd + held, deployedUsd: held + committed, positions: s.positions.length, resting: s.resting.length, ageMs: now - s.fetchedAt, realizedUsd: null, marked, cryptoCashUsd: s.shardCashUsd ? (s.shardCashUsd[CRYPTO_SHARD] ?? 0) : null, ...(s.shardCashUsd ? { shardCashUsd: s.shardCashUsd } : {}) };
  }

  /** What the account already says about one market: money at work, and which side it leans (positions + your resting orders). */
  private marketState(ticker: string, mode: "paper" | "live") {
    const led = this.ledger.get(`${mode}:${ticker}`);
    const exposure = led?.spentUsd ?? 0;
    let side: Side | null = led?.side ?? null;
    let conflict: string | null = null;
    if (mode === "live" && this.snapshot) {
      const pos = this.snapshot.positions.find((p) => p.ticker === ticker);
      const rest = this.snapshot.resting.filter((r) => r.ticker === ticker);
      const bull = rest.some((r) => r.intent === "bullish");
      const bear = rest.some((r) => r.intent === "bearish");
      // money at work stays the trader's own buys, exactly as in paper (the account also holds other traders' and your own positions);
      // the account only decides which side is held, because Kalshi cannot hold both sides of one market
      if (pos) side = side ?? (pos.net > 0 ? "YES" : "NO");
      if (bull && bear) conflict = "your resting orders on this market point both ways; leaving it alone";
      else if (bull || bear) {
        const rs: Side = bull ? "YES" : "NO";
        if (side && side !== rs) conflict = `you hold ${side} but have resting orders for ${rs}; leaving it alone`;
        side = side ?? rs;
      }
    }
    return { exposure, side, conflict };
  }

  /** Called about once a second. Always computes the plan (a preview when OFF); only sends orders when armed. */
  async tick(): Promise<void> {
    if (this.mode === "live" && this.deps.learning?.()) this.mode = "off"; // Machine Learning mode never trades real money
    this.watchTp();
    this.watchSn();
    if (this.guards.size) this.manageGuards();
    this.tp?.tick(this.now(), (t) => this.deps.officialResult?.(t) ?? null);
    if (this.deps.sniper) this.snj.tick(this.now(), (t) => this.deps.officialResult?.(t) ?? null);
    this.deps.looker?.tick(this.now(), (t) => this.deps.officialResult?.(t) ?? null);
    this.insights?.tick(this.now(), (t) => this.deps.officialResult?.(t) ?? null);
    this.gate.tick(this.now(), (t) => this.deps.officialResult?.(t) ?? null);
    const mode = this.mode;
    // Keep the account fresh whenever a key is connected, so even the OFF preview reflects your real cash and orders.
    if (this.client && !this.refreshing) {
      const age = this.snapshot ? this.now() - this.snapshot.fetchedAt : Infinity;
      if (age > (mode === "live" ? ACCOUNT_REFRESH_MS : ACCOUNT_IDLE_REFRESH_MS)) void this.refreshAccount();
    }
    const planMode: "paper" | "live" = mode === "off" ? (this.client ? "live" : "paper") : mode;
    const rows: PlanRow[] = [];
    const queue: { row: PlanRow; ticker: string; symbol: string; c: Extract<Candidate, { ok: true }>; book: NonNullable<ReturnType<Collector["bookFor"]>>; plan: Extract<BuyPlan, { action: "buy" }>; ctx: TradeCtx; sn?: SniperMeta }[] = [];

    const acct = this.accountViewFor(planMode, true);
    if (!acct) {
      this.plan = [{ asset: "ALL", ticker: "", state: "waiting", reason: "account balance unknown; not buying" }];
      this.noteDecisions(this.plan);
      this.lastDecision = { all: this.plan[0].reason };
      return;
    }

    const symbols = this.cfg.assets.length ? this.cfg.assets : this.deps.listAssets();
    const cands: { symbol: string; ticker: string; c: Extract<Candidate, { ok: true }>; book: NonNullable<ReturnType<Collector["bookFor"]>>; secs: number; ctx: TradeCtx }[] = [];
    for (const symbol of symbols) {
      const rt = this.deps.getAsset(symbol);
      if (!rt) continue;
      const sig0 = rt.engine.signal;
      const m = rt.engine.contract?.market;
      if (!sig0 || !m) {
        rows.push({ step: "data", asset: symbol, ticker: m?.ticker ?? "", state: "waiting", reason: sig0?.headline ?? "waiting for data" });
        continue;
      }
      // The shared 15-minute clock: an old market still loaded just after the window rolls over is never traded, and time left comes from the wall clock.
      let sig = sig0;
      if (this.deps.windowClock) {
        const closeAt = Date.parse(m.closeTime);
        const gate = windowGate(this.now(), closeAt);
        if (gate) {
          rows.push({ step: "clock", asset: symbol, ticker: m.ticker, state: "waiting", reason: gate });
          continue;
        }
        sig = { ...sig0, secondsToClose: Math.min(sig0.secondsToClose, (closeAt - this.now()) / 1000) };
      }
      // A sudden move (a dip) is not "free profit": wait until the projection has caught up with it.
      if (this.deps.dipGuard) {
        const g = this.dipGuard(rt, sig);
        if (g) {
          rows.push({ step: "dip", asset: symbol, ticker: m.ticker, state: "waiting", reason: g, secondsToClose: sig.secondsToClose });
          continue;
        }
      }
      const book = rt.collector.bookFor(m.ticker);
      // The bot is not playing the market: it makes a prediction (the model's calibrated probability), and the market is only how it acts on it. So the side is
      // the PREDICTED side, never the other side just because its price looks cheap, and the bet only goes ahead if the prediction is already ahead of the price.
      const note0 = this.describe(rt, sig);
      const pUse = sig.p;
      let predNote: string | null = null;
      if (this.stoppedTickers.has(m.ticker)) {
        const tookProfit = this.sells.filter((s) => s.ticker === m.ticker).at(-1)?.reason.startsWith("take-profit");
        rows.push({ step: "done", asset: symbol, ticker: m.ticker, state: "at-target", reason: tookProfit ? "its take-profit already sold this window's position: not bought again" : "stopped out of this window by its stop-loss: not bought again", secondsToClose: sig.secondsToClose });
        continue;
      }
      if (this.deps.sniper) {
        if (book) (this.deps.sniper === "looker" ? this.tryLooker : this.deps.sniper === "sniper2" ? this.trySniper2 : this.trySniper).call(this, rows, queue, { rt, sig, m, book, symbol, acct, note0, pUse, planMode });
        else rows.push({ step: "book", asset: symbol, ticker: m.ticker, state: "waiting", reason: "no fresh order book", secondsToClose: sig.secondsToClose });
        continue;
      }
      if (Math.abs(pUse - 0.5) < 0.03) {
        rows.push({ step: "call", asset: symbol, ticker: m.ticker, state: "no-call", reason: "the prediction is too close to 50/50 to act on", secondsToClose: sig.secondsToClose });
        continue;
      }
      const predSide: Side = pUse >= 0.5 ? "YES" : "NO";
      const lean: "UP" | "DOWN" = predSide === "YES" ? "UP" : "DOWN";
      const edge = assessEdge(predSide === "YES" ? pUse : 1 - pUse, book, predSide, this.deps.tradeSize ?? 10, sig.secondsToClose, this.cfg.maxSlippage);
      predNote = `Carrying out the prediction ${predSide === "YES" ? "UP/YES" : "DOWN/NO"} at ${(Math.max(pUse, 1 - pUse) * 100).toFixed(0)}% (the market is only how it acts on it)`;
      // Before betting, look at where the crypto's price is right now: unless the call is super sure, do not buy a side the price is already on the wrong side of
      // (the typical mistake: wait for a dip that never comes, then buy a side that obviously is not going to win).
      const fav = sig.favSigma ?? null;
      const conf = Math.max(pUse, 1 - pUse);
      if (fav !== null && sig.side && conf < SUPER_CONF) {
        const favSide = edge.side === sig.side ? fav : -fav;
        if (favSide < -0.1) {
          rows.push({ step: "side", asset: symbol, ticker: m.ticker, state: "blocked", side: edge.side, reason: `the price is on the wrong side of the line right now (${Math.abs(favSide).toFixed(1)} standard deviations): not buying a reversal unless ${Math.round(SUPER_CONF * 100)}%+ sure (this is ${(conf * 100).toFixed(0)}%)`, secondsToClose: sig.secondsToClose });
          continue;
        }
      }
      const ms = this.marketState(m.ticker, planMode);
      const winProb = edge.side === "YES" ? pUse : 1 - pUse;
      // Default buys a contract only when it is priced right; Default Gambler bets big on the call itself, at whatever the price is under 99¢
      const c = (this.deps.gamble ? gambleCandidate : evaluateCandidate)({ cfg: this.cfg, lean, edge, winProb, secondsToClose: sig.secondsToClose, book, equityUsd: acct.equityUsd, marketExposureUsd: ms.exposure, heldSide: ms.side, conflict: ms.conflict });
      if (!c.ok) {
        const atTarget = /already at the target/.test(c.reason);
        rows.push({ step: "edge", asset: symbol, ticker: m.ticker, state: atTarget ? "at-target" : "blocked", side: edge.side, reason: c.reason, secondsToClose: sig.secondsToClose, winProb });
      } else if (book) {
        // Learned lessons: do not repeat a situation that has statistically lost money before.
        // (Default Gambler follows Default's lessons without teaching them: deps.lessons, read only)
        const lesson = (this.deps.learner ?? this.deps.lessons)?.check({ asset: symbol, tier: c.hasEdge ? "edge" : "no-edge", price: c.price, secs: sig.secondsToClose, favSigma: sig.favSigma ?? null, agree: sig.agree ?? 0 });
        if (lesson?.veto) {
          rows.push({ step: "lessons", asset: symbol, ticker: m.ticker, state: "blocked", side: c.side, reason: lesson.reasons[0], secondsToClose: sig.secondsToClose, winProb });
        } else {
          const raw = sig.pRaw ?? sig.p;
          const note = note0;
          const closeMs = Date.parse(m.closeTime);
          // The playbook: rules written after earlier mistakes. A rule can block this buy or shrink it.
          const consIn = { asset: symbol, side: c.side, tier: (c.hasEdge ? "edge" : "no-edge") as "edge" | "no-edge", price: c.price, secs: sig.secondsToClose, favSigma: sig.favSigma ?? null, agree: sig.agree ?? 0, patterns: note.patterns.map((p) => p.name), ticker: m.ticker, closeMs };
          const cons = this.deps.learner ? this.deps.learner.consult(consIn) : this.deps.lessons?.peek(consIn);
          if (cons?.skip) {
            rows.push({ step: "lessons", asset: symbol, ticker: m.ticker, state: "blocked", side: c.side, reason: `lesson ${cons.skip.id} applied: ${cons.skip.text} (learned because ${cons.skip.because})`, secondsToClose: sig.secondsToClose, winProb });
          } else {
            const gv = this.gateVerdict(symbol, m.ticker, c.side, c.price, sig.secondsToClose, closeMs, mode);
            if (gv.block) {
              rows.push({ step: "gate", asset: symbol, ticker: m.ticker, state: "blocked", side: c.side, reason: gv.block, secondsToClose: sig.secondsToClose, winProb });
              continue;
            }
            let cc = predNote ? { ...c, reason: `${c.reason.replace(/: model /, ": prediction record ")}. ${predNote}` } : c;
            const why = [cc.reason, ...note.why];
            if (gv.note) why.push(gv.note);
            if (cons && cons.factor < 1) {
              cc = { ...c, wantUsd: c.wantUsd * cons.factor };
              why.push(`Stake cut to ${Math.round(cons.factor * 100)}% by what it learned: ${cons.rules.map((r) => `${r.id}: ${r.text}`).join("; ")}`);
            }
            const ctx: TradeCtx = { closeMs, winRaw: c.side === "YES" ? raw : 1 - raw, winCal: winProb, secs: sig.secondsToClose, favSigma: sig.favSigma ?? null, agree: sig.agree ?? 0, price0: sig.price0 ?? 0, sd: sig.sd ?? 0, strikeGap: sig.strikeGap ?? null, patterns: note.patterns, why, context: note.context };
            cands.push({ symbol, ticker: m.ticker, c: cc, book, secs: sig.secondsToClose, ctx });
          }
        }
      }
    }

    const plans = cands.length ? allocate(cands.map((x) => ({ ...x.c, ref: x })), { cashUsd: acct.cashUsd, equityUsd: acct.equityUsd, deployedUsd: acct.deployedUsd, risk: this.cfg.risk }) : [];
    const planned = new Set<string>();
    for (const pl of plans) {
      const x = pl.cand.ref;
      planned.add(x.symbol);
      // Default Gambler: any price under 99¢ (no profit ceiling), a wider walk up the offers, and 3¢ of room for the price to move before the order lands
      const bp0 = this.deps.gamble ? buildBuy(x.c.side, x.c.winProb, pl.spendUsd, x.book, { ...this.cfg, maxNoEdgePrice: GAMBLE.maxPrice, maxSlippage: GAMBLE.maxSlippage }, false) : buildBuy(x.c.side, x.c.winProb, pl.spendUsd, x.book, this.cfg, x.c.hasEdge);
      const bp = this.deps.gamble && bp0.action === "buy" ? { ...bp0, limitPrice: Math.min(GAMBLE.maxPrice, Math.round((bp0.limitPrice + GAMBLE.slip) * 1000) / 1000) } : bp0;
      if (bp.action === "skip") {
        rows.push({ step: "size", asset: x.symbol, ticker: x.ticker, state: "blocked", side: x.c.side, reason: bp.reason, secondsToClose: x.secs, winProb: x.c.winProb });
        continue;
      }
      const row: PlanRow = { step: "buy", asset: x.symbol, ticker: x.ticker, state: "will-buy", side: x.c.side, contracts: bp.contracts, limitPrice: bp.limitPrice, expectedAvg: bp.expectedAvg, costUsd: bp.costUsd, tier: x.c.tier, winProb: x.c.winProb, secondsToClose: x.secs, reason: x.c.reason };
      rows.push(row);
      queue.push({ row, ticker: x.ticker, symbol: x.symbol, c: x.c, book: x.book, plan: bp, ctx: x.ctx });
    }
    for (const x of cands) if (!planned.has(x.symbol)) rows.push({ step: "cash", asset: x.symbol, ticker: x.ticker, state: "blocked", side: x.c.side, reason: "wants to buy but the account-wide limit or cash is used up", secondsToClose: x.secs, winProb: x.c.winProb });

    // Just switched on: what was already a buy at that moment is not chased. Otherwise every such market is bought within the first minute, partway
    // through its window at prices that already moved (it planned all along while off). It waits for a fresh setup there: the market stops being a
    // buy and becomes one again, or the next window (a new market). Default and Default Gambler only: the Snipers act on the last moments anyway.
    if (this.deps.freshStart && !this.deps.sniper && mode !== "off") {
      if (this.armPending) {
        this.armPending = false;
        this.heldBack = new Set(queue.map((q) => q.ticker));
      }
      if (this.heldBack.size) {
        const inQueue = new Set(queue.map((q) => q.ticker));
        for (const t of [...this.heldBack]) if (!inQueue.has(t)) this.heldBack.delete(t); // no longer a buy: the next time it is one is a fresh setup
        for (let i = queue.length - 1; i >= 0; i--) {
          const q = queue[i];
          if (!this.heldBack.has(q.ticker)) continue;
          q.row.state = "cooling";
          q.row.step = "fresh";
          q.row.reason = "it was already a buy when this trader was switched on: it waits for a fresh setup here (or the next window) instead of buying it partway through";
          queue.splice(i, 1);
        }
      }
    }
    if (this.insights && queue.length) this.applyInsights(queue, acct);
    this.applyGate(queue, mode);
    const order: Record<PlanRow["state"], number> = { ordering: 0, "will-buy": 0, cooling: 0, "at-target": 1, blocked: 2, "no-call": 3, waiting: 4 };
    rows.sort((a, b) => order[a.state] - order[b.state] || (b.costUsd ?? 0) - (a.costUsd ?? 0));
    this.plan = rows;
    if (this.insights) this.noteRefusals(rows);
    this.noteDecisions(rows);
    this.lastDecision = {};
    for (const r of rows) this.lastDecision[r.asset] = r.reason;

    if (mode === "off" || this.inflight || !queue.length) return;
    // The Snipers act at the last moment, so they wait for nothing: no cool-down, and every queued buy goes out in this tick (within the cash). The
    // Paper trader keeps a short 2 s pause per market and one order per tick.
    const fast = !!this.deps.sniper;
    let cash = acct.cashUsd;
    for (const q of queue) {
      const cdKey = `${mode}:${q.ticker}`;
      if (!fast && this.now() < (this.cooldown.get(cdKey) ?? 0)) {
        q.row.state = "cooling";
        q.row.reason = "just ordered here: 2 s pause before the next order";
        continue;
      }
      if (fast && (q.row.costUsd ?? 0) > cash + 1e-9) continue;
      if (!fast) this.cooldown.set(cdKey, this.now() + 2000);
      this.inflight = true;
      q.row.state = "ordering";
      // what the other traders think of this market right now, and the numbers it decided on: kept with the buy, scored when it settles
      const last0 = this.log[this.log.length - 1];
      const peersNow = this.insights ? this.peerViews(q) : [];
      const feats = this.insights ? this.featsOf(q) : null;
      try {
        await this.execute(mode, q.symbol, q.ticker, q.plan, q.c.tier, q.c.reason, q.book, q.ctx, q.sn);
      } finally {
        this.inflight = false;
      }
      const done = this.log[this.log.length - 1];
      if (this.insights && feats && done && done !== last0 && done.ticker === q.ticker && done.filled > 0 && done.avgPrice !== null) {
        this.insights.addBuy({ id: `${done.mode}:${done.ticker}:${done.at}`, at: done.at, mode: done.mode, asset: done.asset, ticker: done.ticker, side: done.side, price: done.avgPrice, contracts: done.filled, closeMs: q.ctx.closeMs, feats: { ...feats, price: done.avgPrice }, peers: peersNow, source: "live" });
      }
      if (!fast) return; // one order per tick keeps the Paper trader easy to follow; the rest go out on following ticks
      cash -= q.row.costUsd ?? 0;
    }
  }

  private async execute(mode: "paper" | "live", asset: string, ticker: string, d: { side: Side; contracts: number; limitPrice: number; expectedAvg?: number }, tier: LogEntry["tier"], reason: string, book: NonNullable<ReturnType<Collector["bookFor"]>>, ctx: TradeCtx, sn?: SniperMeta) {
    const base = { at: this.now(), mode, asset, ticker, side: d.side, tier, requested: d.contracts, limitPrice: d.limitPrice } as const;
    book = await this.freshBook(asset, ticker, book);
    if (mode === "paper") {
      // the same rule as a real order: if the price ran away from the plan, the buy is not made ("not chasing it")
      const ask0 = askLadder(book, d.side)[0]?.price;
      if (ask0 === undefined || ask0 > d.limitPrice + 1e-9) {
        this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "blocked", note: ask0 === undefined ? `nobody was selling ${d.side} any more when the order went out: not bought` : `price moved from about ${centsFine(d.expectedAvg ?? d.limitPrice)} to ${centsFine(ask0)} before the order went out (limit ${centsFine(d.limitPrice)}): not chasing it` });
        return;
      }
      // the same account check as a real order: never buy the side opposite to what this trader holds here (Kalshi cannot hold both sides of one market)
      const ownHeld = this.ledger.get(`paper:${ticker}`);
      const soldHere = ownHeld ? this.sells.filter((s) => s.mode === "paper" && s.ticker === ticker).reduce((a, s) => a + s.contracts, 0) : 0;
      if (ownHeld && ownHeld.side !== d.side && ownHeld.contracts - soldHere > 0.004) {
        this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "blocked", note: `account holds ${ownHeld.side} here; buying ${d.side} would reduce it (selling), so skipped` });
        return;
      }
      // Then the order travels as long as a real one does (the typical time of the recent real orders): halfway there it is matched against a
      // brand-new order book, what is for sale when a real order would reach Kalshi, and the answer comes back after the other half. So a paper buy
      // is as late as a real one, and buys nothing when the price moved away while it was on its way.
      const waitMs = this.deps.orderLatency ? this.deps.orderLatency.typicalMs() : 0;
      if (waitMs > 0) {
        const bookAgeS = Math.max(0, this.now() - book.fetchedAt) / 1000;
        const t0 = Date.now();
        await sleep(waitMs / 2);
        book = await this.arrivalBook(asset, ticker, book);
        const rest = waitMs - (Date.now() - t0);
        if (rest > 0) await sleep(rest);
        const how = this.deps.orderLatency!.measured ? `the typical time of your last ${this.deps.orderLatency!.measured} real orders` : "a typical real order's time, until real orders have been timed";
        reason = `${reason} (order took ${Math.round(Date.now() - t0)} ms, ${how}; price was ${bookAgeS.toFixed(1)} s old when it went out)`;
      }
      const lad = askLadder(book, d.side).filter((l) => l.price <= d.limitPrice + 1e-9);
      const f0 = fillCost(lad, d.contracts);
      const f = { ...f0, filled: Math.round(f0.filled * 100) / 100 }; // no floating-point dust in the contract count
      if (waitMs > 0 && f.filled <= 0) reason = `nothing was for sale at or under ${Math.round(d.limitPrice * 1000) / 10}¢ any more when the order arrived (the price moved while it was on its way, as happens to real orders): ${reason}`;
      // a stop-loss under every held buy, when the stop-loss option is on
      // a trader with a take-profit also sets one (Paper: buys in the first 5 minutes; Spicy Sniper: every buy, never above 99¢) and watches every buy to learn the best target
      const track = !!this.tp && f.filled > 0 && f.avgPrice !== null;
      const tpLevel = this.tp ? this.tp.levelCents() : 0;
      const tpAt = track ? this.tp!.targetFor(f.avgPrice!, ctx.secs) : null;
      const tpOn = tpAt !== null;
      const stopOn = this.cfg.stopLoss && f.filled > 0 && f.avgPrice !== null;
      // a top-up of a market that already has a guard always joins it (one guard: average price, ALL contracts), so the sale at the stop or target covers every contract
      const joinStop = !stopOn && !tpOn && f.filled > 0 && this.guards.get(ticker)?.mode === "paper";
      const stop = stopOn || tpOn ? { stopBid: stopOn ? this.stopAt(f.avgPrice!, sn ? sn.stopBid : stopFor(f.avgPrice!)) : 0, closeMs: ctx.closeMs, ...(sn && sn.thesis !== false ? { thesis: { strike: sn.strike } } : {}), ...(tpOn ? { tp: true } : {}), ...(stopOn ? {} : { noStop: true }) } : joinStop ? { stopBid: 0, closeMs: ctx.closeMs, noStop: true } : undefined;
      const label = [stopOn ? this.stopWords(stop!.stopBid) : "", tpOn ? `take-profit at ${Math.round(tpAt! * 100)}¢` : "", joinStop ? "added to the protected position already open here" : ""].filter(Boolean).join(", ");
      this.record({ ...base, filled: f.filled, avgPrice: f.avgPrice, feeUsd: null, orderId: "paper", status: f.fully ? "filled" : f.filled > 0 ? "partial" : "nofill", note: stop ? `PAPER (${label}): ${reason}` : `PAPER: ${reason}`, ...(stop ? { stop } : {}) });
      if (stop && f.avgPrice !== null) {
        const g = this.guards.get(ticker);
        // top-ups of the same window share one guard (average price, total contracts)
        const contracts = (g?.contracts ?? 0) + f.filled;
        const entry = g ? (g.entry * g.contracts + f.avgPrice * f.filled) / contracts : f.avgPrice;
        this.guards.set(ticker, { mode: "paper", ticker, asset, side: d.side, contracts, entry, stopBid: joinStop && g && !g.noStop ? this.stopAt(entry, Math.max(0.01, entry - (g.entry - g.stopBid))) : this.stopAt(entry, sn ? sn.stopBid : stopFor(entry)), closeMs: ctx.closeMs, buyAt: g?.buyAt ?? base.at, thesis: g?.thesis ?? (sn && sn.thesis !== false ? { strike: sn.strike } : undefined), tp: stop.tp || g?.tp, ...(stop.noStop && (!g || g.noStop) ? { noStop: true } : {}) });
      }
      if (track) this.tp!.open({ at: base.at, mode: "paper", asset, ticker, side: d.side, contracts: f.filled, entry: f.avgPrice!, secsLeft: ctx.secs, closeMs: ctx.closeMs, stopBid: stopOn && !this.base.stopTrend ? stop!.stopBid : null, levelCents: tpOn ? tpLevel : null, ...(stopOn && this.base.stopTrend ? { stopTrend: this.base.stopTrendMoves } : {}) });
      if (sn && f.filled > 0 && f.avgPrice !== null) this.snj.open({ at: base.at, mode: "paper", asset, ticker, side: d.side, contracts: f.filled, entry: f.avgPrice, secsLeft: ctx.secs, closeMs: ctx.closeMs, stopBid: stopOn && !this.base.stopTrend ? stop!.stopBid : null, ...(stopOn && this.base.stopTrend ? { stopTrend: this.base.stopTrendMoves } : {}), tpBid: tpAt, why: sn.why, checks: sn.checks, favSigma: sn.favSigma, pSide: sn.pSide, tightest: sn.tightest });
      this.learnFrom(base, f.filled, f.avgPrice, null, ctx, d);
      return;
    }
    const client = this.client;
    if (!client) return;
    try {
      // exactly the paper rule: the plan's own limit, and no buy when the price ran away from it or nobody is selling any more ("not chasing it")
      const limitPrice = d.limitPrice;
      const freshAsk = askLadder(book, d.side)[0]?.price;
      if (freshAsk === undefined || freshAsk > d.limitPrice + 1e-9) {
        this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "blocked", note: freshAsk === undefined ? `nobody was selling ${d.side} any more when the order went out: not bought` : `price moved from about ${centsFine(d.expectedAvg ?? d.limitPrice)} to ${centsFine(freshAsk)} before the order went out (limit ${centsFine(d.limitPrice)}): not chasing it` });
        return;
      }
      // Re-check against the account: never reduce an opposite-side position (that would be a sale). A fresh account read (under 6 s old) is trusted; an older one costs a call.
      const snap = this.snapshot;
      const held = snap && this.now() - snap.fetchedAt < 6000 ? snap.positions.find((p) => p.ticker === ticker) : undefined;
      const net = snap && this.now() - snap.fetchedAt < 6000 ? (held ? held.net : 0) : await client.netYesPosition(ticker);
      if ((d.side === "NO" && net > 0) || (d.side === "YES" && net < 0)) {
        this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "blocked", note: `account holds ${net > 0 ? "YES" : "NO"} here; buying ${d.side} would reduce it (selling), so skipped` });
        return;
      }
      // exactly the paper order goes out, whatever the balance. Only when Kalshi refuses it for lack of cash is it sent once more at the size the cash
      // covers, counted the way Kalshi counts it (every contract at the full limit price, plus the fee)
      // every real order is timed: how long it took is written on it, and paper orders wait the typical time
      const timing = { ms: -1, bookAgeS: Math.max(0, this.now() - book.fetchedAt) / 1000 };
      const send = async (k: number) => {
        const t0 = Date.now();
        try {
          return await client.placeBuy({ ticker, side: d.side, contracts: k, limitPrice, clientOrderId: randomUUID() });
        } finally {
          timing.ms = Date.now() - t0;
          this.deps.orderLatency?.note(timing.ms);
        }
      };
      let n = d.contracts;
      let r!: Awaited<ReturnType<typeof send>>; // set by the first send, the send after a move, or the cash-sized retry
      try {
        r = await send(n);
      } catch (e0) {
        let e: unknown = e0;
        const short = (x: unknown) => x instanceof TradeError && /insufficient[_ ]balance/i.test(`${x.message} ${x.body}`);
        if (!short(e)) throw e;
        // the setting is on: move the shortfall to the crypto shard (as the Kalshi app does by itself) and send the very same order again
        if (this.cfg.autoShard && client.ensureShardCash) {
          const need = n * limitPrice + orderFee(n, limitPrice) + 0.01;
          const mv = await client.ensureShardCash(need, CRYPTO_SHARD, randomUUID).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
          if ("movedUsd" in mv && mv.movedUsd > 0) {
            const moved = ` (moved ${mv.movedUsd.toFixed(2)} from Kalshi shard ${mv.fromShard} to the crypto shard first)`;
            try {
              r = await send(n);
              reason = reason + moved;
              e = null;
            } catch (e2) {
              if (!short(e2)) throw e2;
              e = e2;
              reason = reason + moved;
            }
          } else if ("error" in mv) reason = `${reason} (could not move cash to the crypto shard: ${mv.error})`;
        }
      if (e) {
        await this.refreshAccount();
        // only the cash on Kalshi's crypto shard counts for a crypto order (the total can sit on another shard)
        const view = this.accountViewFor("live");
        const cash = view?.cryptoCashUsd ?? view?.cashUsd ?? 0;
        const where = view && view.cryptoCashUsd != null && (view.balanceUsd ?? 0) - view.cryptoCashUsd >= 0.01 ? `; only ${view.cryptoCashUsd.toFixed(2)} of your ${(view.balanceUsd ?? 0).toFixed(2)} is on Kalshi's crypto shard, the only cash crypto orders can use: move it there with "Move cash to the crypto shard" in the Account panel, or switch on moving it automatically in Options` : "";
        const step = qtyStep(this.cfg.partial);
        let k = Math.min(n - step, roundQty(cash / (limitPrice * 1.02 + 0.0001), this.cfg.partial));
        while (k >= step && k * limitPrice + orderFee(k, limitPrice) > cash + 1e-9) k = roundQty(k - step, this.cfg.partial);
        if (k < step) {
          this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "error", note: `sent the paper order of ${n} at up to ${Math.round(limitPrice * 100)}¢; Kalshi refused it: insufficient balance (cash ${cash.toFixed(2)} does not cover even ${this.cfg.partial ? "0.01 of a" : "one"} contract${where})` });
          return;
        }
        reason = `${reason} (Kalshi refused the paper size of ${n}: insufficient balance; sent ${k}, what the cash ${cash.toFixed(2)} covers${where})`;
        n = k;
        r = await send(n);
      }
      }
      if (timing.ms >= 0) reason = `${reason} (order took ${timing.ms} ms; price was ${timing.bookAgeS.toFixed(1)} s old when it went out)`;
      // a real stop-loss under every held buy when the stop-loss option is on: it is sold if the stop is hit
      const track = !!this.tp && r.filled > 0 && r.avgPrice !== null;
      const tpLevel = this.tp ? this.tp.levelCents() : 0;
      const tpAt = track ? this.tp!.targetFor(r.avgPrice!, ctx.secs) : null;
      const tpOn = tpAt !== null;
      const stopOn = this.cfg.stopLoss && r.filled > 0 && r.avgPrice !== null;
      const joinStop = !stopOn && !tpOn && r.filled > 0 && this.guards.get(ticker)?.mode === "live";
      const stop = stopOn || tpOn ? { stopBid: stopOn ? this.stopAt(r.avgPrice!, sn ? sn.stopBid : stopFor(r.avgPrice!)) : 0, closeMs: ctx.closeMs, ...(sn && sn.thesis !== false ? { thesis: { strike: sn.strike } } : {}), ...(tpOn ? { tp: true } : {}), ...(stopOn ? {} : { noStop: true }) } : joinStop ? { stopBid: 0, closeMs: ctx.closeMs, noStop: true } : undefined;
      const label = [stopOn ? this.stopWords(stop!.stopBid) : "", tpOn ? `take-profit at ${Math.round(tpAt! * 100)}¢` : "", joinStop ? "added to the protected position already open here" : ""].filter(Boolean).join(", ");
      this.record({ ...base, requested: n, filled: r.filled, avgPrice: r.avgPrice, feeUsd: r.feePaid, orderId: r.orderId, status: r.filled >= n ? "filled" : r.filled > 0 ? "partial" : "nofill", note: stop ? `LIVE (${label}): ${reason}` : reason, ...(stop ? { stop } : {}) });
      if (track) this.tp!.open({ at: base.at, mode: "live", asset, ticker, side: d.side, contracts: r.filled, entry: r.avgPrice!, secsLeft: ctx.secs, closeMs: ctx.closeMs, stopBid: stopOn && !this.base.stopTrend ? stop!.stopBid : null, levelCents: tpOn ? tpLevel : null, ...(stopOn && this.base.stopTrend ? { stopTrend: this.base.stopTrendMoves } : {}) });
      if (stop && r.avgPrice !== null) this.addLiveGuard(ticker, asset, d.side, r.filled, r.avgPrice, base.at, stop);
      this.learnFrom(base, r.filled, r.avgPrice, r.feePaid, ctx, d);
      if (sn && r.filled > 0 && r.avgPrice !== null) this.snj.open({ at: base.at, mode: "live", asset, ticker, side: d.side, contracts: r.filled, entry: r.avgPrice, secsLeft: ctx.secs, closeMs: ctx.closeMs, stopBid: stopOn && !this.base.stopTrend ? stop!.stopBid : null, ...(stopOn && this.base.stopTrend ? { stopTrend: this.base.stopTrendMoves } : {}), tpBid: tpAt, why: sn.why, checks: sn.checks, favSigma: sn.favSigma, pSide: sn.pSide, tightest: sn.tightest });
      void this.refreshAccount();
    } catch (e) {
      const msg = e instanceof TradeError ? `${e.message}: ${e.body}` : e instanceof Error ? e.message : String(e);
      this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "error", note: msg.slice(0, 300) });
    }
  }

  /** Save what the model knew at the time so the result can teach it once the window settles. */
  /** Gather the evidence the decision rested on: the reasons from the signal and the patterns the charts showed. */
  private describe(rt: AssetView, sig: NonNullable<Engine["signal"]>): { patterns: PatternNote[]; why: string[]; context: string[] } {
    const patterns: PatternNote[] = [];
    const context: string[] = [];
    for (const f of rt.engine.forecasts ?? []) {
      for (const p of f.patterns.slice(0, 2)) patterns.push({ horizon: f.horizon / 60, name: p.name, dir: p.direction, strength: p.strength, status: p.status });
    }
    const hs = (rt.engine.horizonSignals ?? []).map((h) => `${h.horizon / 60}m: ${h.lean ?? "no answer"}${h.lean ? " " + Math.round(Math.max(h.p, 1 - h.p) * 100) + "%" : ""}${h.validated ? " (validated)" : ""}`);
    if (hs.length) context.push(`Short-horizon calls: ${hs.join(", ")}`);
    const near = (rt.engine.forecasts ?? []).slice().sort((a, b) => Math.abs(a.horizon - sig.secondsToClose) - Math.abs(b.horizon - sig.secondsToClose))[0];
    if (near && !near.analog.insufficient) context.push(`Look-alike history (${near.horizon / 60}m): ${near.analog.up} of ${near.analog.n} similar price paths went UP`);
    const pr = rt.engine.projection;
    if (pr && !pr.insufficient && pr.pts.length) {
      const end = pr.pts[pr.pts.length - 1];
      context.push(`Projected path: typical move ${(((end.med - pr.price0) / pr.price0) * 100).toFixed(3)}% over ${Math.round(pr.horizon / 60)} min`);
    }
    return { patterns: patterns.sort((a, b) => b.strength - a.strength).slice(0, 6), why: sig.detail.slice(0, 6), context };
  }

  private learnFrom(base: { at: number; mode: "paper" | "live"; asset: string; ticker: string; side: Side; tier: LogEntry["tier"] }, filled: number, avg: number | null, fee: number | null, ctx: TradeCtx, d: { contracts: number; limitPrice: number; expectedAvg?: number }) {
    const L = this.deps.learner ?? this.deps.journal; // Default learns from its buys; Default Gambler only journals them
    if (!L || filled <= 0 || avg === null) return;
    const cost = filled * avg;
    const entry: EntryNote = {
      did: `Bought ${filled} ${base.side} (${base.side === "YES" ? "UP" : "DOWN"}) on ${base.asset} at an average of ${Math.round(avg * 100)}¢ (limit ${Math.round(d.limitPrice * 100)}¢, planned ${d.contracts} contracts), about ${cost.toFixed(2)}, ${Math.round(ctx.secs)} seconds before the window closed${base.mode === "paper" ? " [paper]" : ""}.`,
      why: ctx.why,
      patterns: ctx.patterns,
      context: ctx.context,
    };
    L.recordTrade({ at: base.at, mode: base.mode, asset: base.asset, ticker: base.ticker, closeMs: ctx.closeMs, side: base.side, contracts: filled, avgPrice: avg, feeUsd: fee ?? feePerContract(avg, filled), tier: base.tier, winRaw: ctx.winRaw, winCal: ctx.winCal, secs: ctx.secs, favSigma: ctx.favSigma, agree: ctx.agree, price0: ctx.price0, sd: ctx.sd, strikeGap: ctx.strikeGap, requested: d.contracts, limitPrice: d.limitPrice, plannedAvg: d.expectedAvg ?? avg, entry });
  }

  /**
   * Every position, split by where it stands:
   *  - open: the 15-minute window is still running (the outcome is not decided, it can still go either way);
   *  - pending: the window has CLOSED but Kalshi has not paid out yet. We settle these ourselves from the same price feed
   *    ("our own reading"), and keep checking until Kalshi's official result confirms or corrects it;
   *  - settled: Kalshi has confirmed the result.
   */
  /**
   * "Copy with real money": one real buy of EXACTLY the contract of the paper trade (the same market and the same side). The number of contracts may be
   * cut to your cash and to what the order book offers, but it never buys another market or another coin: when that market can't be bought right now,
   * it says why and buys nothing.
   */
  async copyReal(o: { ticker: string; side: Side; contracts: number }, execute: boolean) {
    if (!this.client) throw new Error("connect your Kalshi API key first");
    if (this.deps.learning?.()) throw new Error("Machine Learning mode is on: real-money trading is disabled");
    const now = this.now();
    // the coin whose current market is this exact ticker
    const sym = this.deps.listAssets().find((a) => this.deps.getAsset(a)?.engine.contract?.market?.ticker === o.ticker);
    if (!sym) throw new Error(`that market (${o.ticker}) is no longer open: its window has ended, so it can't be copied. Nothing was bought.`);
    const rt = this.deps.getAsset(sym)!;
    const m = rt.engine.contract!.market!;
    const closeMs = Date.parse(m.closeTime);
    const secs = (closeMs - now) / 1000;
    if (windowGate(now, closeMs) !== null) throw new Error(`that market (${o.ticker}) is not this window's market any more, so it can't be copied. Nothing was bought.`);
    if (secs < COPY_MIN_SECS) throw new Error(`that market (${sym}, ${o.ticker}) closes in ${Math.max(0, Math.round(secs))}s: too late to copy (it needs ${COPY_MIN_SECS}s). Nothing was bought.`);
    // the newest prices: a book more than a few seconds old is fetched again first
    let book = rt.collector.bookFor(o.ticker);
    if (!book || now - book.fetchedAt > COPY_BOOK_MAX_AGE_MS) {
      await (rt.collector as { refreshBook?: () => Promise<unknown> }).refreshBook?.().catch(() => false);
      book = rt.collector.bookFor(o.ticker) ?? book;
    }
    const best = book ? askLadder(book, o.side)[0] : undefined;
    if (!book || !best) throw new Error(`nobody is selling ${o.side} on ${sym} (${o.ticker}) right now, so it can't be copied. Nothing was bought.`);
    if (best.price > 0.99) throw new Error(`${o.side} on ${sym} (${o.ticker}) costs ${Math.round(best.price * 100)}¢: nothing left to win. Nothing was bought.`);
    const pick = { asset: sym, ticker: o.ticker, book, ask: best.price, secs };
    const limit = Math.min(0.99, Math.round((pick.ask + 0.03) * 100) / 100);
    const lad = askLadder(pick.book, o.side).filter((l) => l.price <= limit + 1e-9);
    const offered = lad.reduce((a, l) => a + l.size, 0);
    await this.refreshAccount();
    const cash = this.accountViewFor("live")?.cashUsd ?? 0;
    const pt = this.cfg.partial;
    const step = qtyStep(pt);
    let n = roundQty(Math.min(Math.max(step, o.contracts), this.cfg.maxContractsPerOrder, offered), pt);
    const cost = (k: number) => {
      const f = fillCost(lad, k);
      return f.filled * (f.avgPrice ?? 0) + orderFee(f.filled, f.avgPrice ?? 0);
    };
    while (n >= step && cost(n) > cash) n = roundQty(n - step, pt);
    if (n < step) throw new Error(`not enough cash for even ${pt ? "0.01 of a" : "one"} contract (cash ${cash.toFixed(2)}, the cheapest is ${Math.round(pick.ask * 100)}¢ plus fee)`);
    const f = fillCost(lad, n);
    const plan = {
      kind: "exact" as const,
      reason: `the same contract: ${o.side} on ${pick.asset} (${pick.ticker})`,
      asset: pick.asset,
      ticker: pick.ticker,
      side: o.side,
      contracts: n,
      wanted: roundQty(o.contracts, pt),
      ask: pick.ask,
      limitPrice: limit,
      estAvgPrice: f.avgPrice ?? pick.ask,
      estCostUsd: f.filled * (f.avgPrice ?? 0),
      estFeeUsd: orderFee(f.filled, f.avgPrice ?? 0),
      secsLeft: Math.round(pick.secs),
      cashUsd: cash,
    };
    if (!execute) return plan;
    const base = { at: this.now(), mode: "live" as const, asset: pick.asset, ticker: pick.ticker, side: o.side, tier: "no-edge" as const, requested: n, limitPrice: limit };
    try {
      const net = await this.client.netYesPosition(pick.ticker);
      if ((o.side === "NO" && net > 0) || (o.side === "YES" && net < 0)) throw new Error(`your account holds ${net > 0 ? "YES" : "NO"} on ${pick.ticker}; buying ${o.side} would reduce it (selling), so nothing was bought`);
      const r = await this.client.placeBuy({ ticker: pick.ticker, side: o.side, contracts: n, limitPrice: limit, clientOrderId: randomUUID() });
      const status = r.filled >= n ? "filled" : r.filled > 0 ? "partial" : "nofill";
      const closeAt = this.now() + pick.secs * 1000;
      const stop = this.base.stopLoss && r.filled > 0 && r.avgPrice !== null ? { stopBid: this.stopAt(r.avgPrice, stopFor(r.avgPrice)), closeMs: closeAt } : r.filled > 0 && this.guards.get(pick.ticker)?.mode === "live" ? { stopBid: 0, closeMs: closeAt, noStop: true } : undefined;
      this.record({ ...base, filled: r.filled, avgPrice: r.avgPrice, feeUsd: r.feePaid, orderId: r.orderId, status, note: `COPY of a paper trade (${plan.kind}${stop && !stop.noStop ? `, ${this.stopWords(stop.stopBid)}` : stop ? ", joins the protected position already open here" : ""}): ${plan.reason}`, ...(stop ? { stop } : {}) });
      if (stop && r.avgPrice !== null) this.addLiveGuard(pick.ticker, pick.asset, o.side, r.filled, r.avgPrice, base.at, stop);
      void this.refreshAccount();
      return { ...plan, result: { filled: r.filled, avgPrice: r.avgPrice, status } };
    } catch (e) {
      const msg = e instanceof TradeError ? `${e.message}: ${e.body}` : e instanceof Error ? e.message : String(e);
      this.record({ ...base, filled: 0, avgPrice: null, feeUsd: null, orderId: null, status: "error", note: `COPY of a paper trade: ${msg}`.slice(0, 300) });
      throw new Error(msg);
    }
  }

  positions(now = this.now()) {
    type Pos = { asset: string; ticker: string; side: Side; contracts: number; avgPrice: number; costUsd: number; mode: "paper" | "live"; source: "bot" | "account"; buys?: { at: number; contracts: number; price: number }[]; sale?: SellEntry };
    const map = new Map<string, Pos>();
    const botLive = new Set<string>();
    const since = this.deps.paperSince?.() ?? 0;
    for (const e of this.log) {
      if (e.filled <= 0 || e.avgPrice === null) continue;
      if (e.mode === "paper" && e.at < since) continue;
      // one market can be bought, sold and bought again in a window: a buy belongs to the sale whose stretch (the first buy of its
      // guard up to the sale) contains it, as in the ledger; buys after the last sale are the position that is still open
      const sale = this.sells.find((x) => x.ticker === e.ticker && x.mode === e.mode && e.at >= x.buyAt && e.at <= x.at);
      const k = `${e.mode}:${e.ticker}:${sale ? sale.at : "open"}`;
      if (e.mode === "live") botLive.add(e.ticker);
      const h: Pos = map.get(k) ?? { asset: e.asset, ticker: e.ticker, side: e.side, contracts: 0, avgPrice: 0, costUsd: 0, mode: e.mode, source: "bot" as const, buys: [] as { at: number; contracts: number; price: number }[], ...(sale ? { sale } : {}) };
      h.buys!.push({ at: e.at, contracts: e.filled, price: e.avgPrice });
      h.costUsd += e.filled * e.avgPrice;
      h.contracts += e.filled;
      h.avgPrice = h.costUsd / h.contracts;
      map.set(k, h);
    }
    if (this.snapshot) {
      for (const p of this.snapshot.positions) {
        if (botLive.has(p.ticker)) continue;
        const asset = this.deps.listAssets().find((x) => this.deps.getAsset(x)?.engine.contract?.market?.ticker === p.ticker) ?? (p.ticker.match(/^KX([A-Z0-9]+?)15M-/)?.[1] ?? p.ticker);
        map.set(`live:${p.ticker}:account`, { asset, ticker: p.ticker, side: p.net > 0 ? "YES" : "NO", contracts: Math.abs(p.net), avgPrice: Math.abs(p.net) ? p.exposureUsd / Math.abs(p.net) : 0, costUsd: p.exposureUsd, mode: "live", source: "account" });
      }
    }
    const L = this.deps.learner;
    const out: any[] = [];
    for (const { sale, ...p } of map.values()) {
      // a trade that was sold early (a stop-loss, a take-profit, a sale before the close) is settled by its sale, not by the window
      if (sale) {
        if (now - sale.at < 3600_000) out.push({ ...p, phase: "settled", closeMs: sale.at, closedAgoSec: (now - sale.at) / 1000, result: null, won: sale.pnlUsd > 0, pnlUsd: sale.pnlUsd, official: true, corrected: false, sold: { price: sale.price, reason: sale.reason, stop: sale.reason.startsWith("stop-loss"), kind: sale.reason.startsWith("take-profit") ? "take-profit" : sale.reason.startsWith("stop-loss") ? "stop-loss" : "sold" } });
        continue;
      }
      const rt = this.deps.getAsset(p.asset);
      const cur = rt?.engine.contract?.market;
      const known = this.deps.windowInfo?.(p.ticker);
      const w: { openMs: number; closeMs: number; strikeOfficial: number | null } | undefined = known ?? (cur && cur.ticker === p.ticker ? { openMs: Date.parse(cur.openTime), closeMs: Date.parse(cur.closeTime), strikeOfficial: cur.strike } : undefined);
      if (!w) {
        this.deps.ensureWindow?.(p.ticker);
        out.push({ ...p, phase: "unknown", closeMs: null });
        continue;
      }
      const trades = (L?.trades ?? []).filter((t) => t.ticker === p.ticker && t.mode === p.mode);
      const fee = (c: number, a: number) => orderFee(c, a);
      if (w.closeMs > now) {
        // OPEN: the window is still running
        let standing: { ahead: boolean; margin: number; price: number; strike: number } | null = null;
        const c = rt?.engine.contract;
        if (cur && cur.ticker === p.ticker && c?.model && c.distanceToStrike !== null) {
          const m = p.side === "YES" ? c.distanceToStrike : -c.distanceToStrike;
          standing = { ahead: m >= 0, margin: m, price: (c.strikeGraph ?? cur.strike ?? 0) + c.distanceToStrike, strike: c.strikeGraph ?? cur.strike ?? 0 };
        }
        out.push({ ...p, bidNow: this.bidNow(p), phase: "open", closeMs: w.closeMs, secsLeft: Math.max(0, (w.closeMs - now) / 1000), standing, stop: this.guardInfo(p.ticker) });
        continue;
      }
      // Kalshi finalizes a window within seconds of its close: if its official result is known, the position is SETTLED,
      // whether or not the learning journal has this trade (older orders only exist in the order log).
      const official = this.deps.officialResult?.(p.ticker) ?? null;
      if (official) {
        const won = (p.side === "YES") === (official === "yes");
        const fees = fee(p.contracts, p.avgPrice);
        const pnl = tradeProfit({ contracts: p.contracts, buyPrice: p.avgPrice, endPrice: settlementPrice(p.side, official), buyFee: fees }).netUsd;
        if (now - w.closeMs < 3600_000) out.push({ ...p, phase: "settled", closeMs: w.closeMs, closedAgoSec: (now - w.closeMs) / 1000, result: official, won, pnlUsd: pnl, official: true, corrected: trades.some((t) => t.settled?.corrected) });
        continue;
      }
      const settled = trades.filter((t) => t.settled);
      const allSettled = trades.length > 0 && settled.length === trades.length;
      const confirmed = allSettled && settled.every((t) => t.settled!.confirmed);
      if (confirmed) {
        const pnl = settled.reduce((a, t) => a + t.settled!.pnlUsd, 0);
        if (now - w.closeMs < 3600_000) out.push({ ...p, phase: "settled", closeMs: w.closeMs, closedAgoSec: (now - w.closeMs) / 1000, result: settled[0].settled!.result, won: settled[0].settled!.won, pnlUsd: pnl, official: true, corrected: settled.some((t) => t.settled!.corrected) });
        continue;
      }
      // PENDING: closed, not yet confirmed by Kalshi. Settle it ourselves from the feed.
      let own: { result: "yes" | "no"; confident: boolean; note: string; finalAvg: number | null; openAvg: number | null; margin: number | null } | null = null;
      if (allSettled) {
        const t0 = settled[0].settled!;
        own = { result: t0.result, confident: true, note: t0.localNote ?? "settled from our own reading of the price feed", finalAvg: t0.finalFeed, openAvg: null, margin: null };
      } else if (this.deps.localResolve) {
        const loc = this.deps.localResolve({ asset: p.asset, ticker: p.ticker, openMs: w.openMs, closeMs: w.closeMs, strikeOfficial: w.strikeOfficial });
        if (loc) own = { result: loc.result, confident: loc.confident, note: loc.note, finalAvg: loc.finalAvg, openAvg: loc.openAvg, margin: loc.margin };
      }
      const won = own ? (p.side === "YES") === (own.result === "yes") : null;
      const estPnl = won === null || !own ? null : tradeProfit({ contracts: p.contracts, buyPrice: p.avgPrice, endPrice: settlementPrice(p.side, own.result), buyFee: fee(p.contracts, p.avgPrice) }).netUsd;
      out.push({ ...p, phase: "pending", closeMs: w.closeMs, closedAgoSec: (now - w.closeMs) / 1000, own, ownWon: won, estPnlUsd: estPnl, resolvedByUs: allSettled });
    }
    const order: Record<string, number> = { open: 0, pending: 1, settled: 2, unknown: 3 };
    return out.sort((a, b) => order[a.phase] - order[b.phase] || (a.closeMs ?? 0) - (b.closeMs ?? 0));
  }

  /** What has actually been bought in the currently open windows, from the order log plus (live) what the account shows. */
  holdings() {
    const open = this.openTickers();
    const out: { asset: string; ticker: string; side: Side; contracts: number; avgPrice: number; costUsd: number; mode: "paper" | "live"; source: "bot" | "account" }[] = [];
    const key = new Map<string, (typeof out)[number]>();
    for (const e of this.log) {
      if (e.filled <= 0 || e.avgPrice === null || !open.has(e.ticker)) continue;
      const k = `${e.mode}:${e.ticker}`;
      const h = key.get(k) ?? { asset: e.asset, ticker: e.ticker, side: e.side, contracts: 0, avgPrice: 0, costUsd: 0, mode: e.mode, source: "bot" as const };
      h.costUsd += e.filled * e.avgPrice;
      h.contracts += e.filled;
      h.avgPrice = h.costUsd / h.contracts;
      key.set(k, h);
    }
    out.push(...key.values());
    if (this.snapshot) {
      for (const p of this.snapshot.positions) {
        if (key.has(`live:${p.ticker}`)) continue;
        const asset = this.deps.listAssets().find((s) => this.deps.getAsset(s)?.engine.contract?.market?.ticker === p.ticker) ?? p.ticker;
        out.push({ asset, ticker: p.ticker, side: p.net > 0 ? "YES" : "NO", contracts: Math.abs(p.net), avgPrice: Math.abs(p.net) ? p.exposureUsd / Math.abs(p.net) : 0, costUsd: p.exposureUsd, mode: "live", source: "account" });
      }
    }
    return out;
  }

  summary() {
    const p = RISK_PRESETS[this.cfg.risk];
    return {
      mode: this.mode,
      env: this.deps.env,
      connected: !!this.client,
      keyHint: this.client ? this.client.keyId.slice(0, 4) + "…" + this.client.keyId.slice(-3) : null,
      orderApi: this.client?.orderApi ?? null,
      account: this.accountView(),
      // real money with its own balance: what is left of it (its amount plus what its real trades made or lost, minus what is at work)
      ownAccount: this.base.ownBalanceUsd ? this.accountViewFor("live", true) : null,
      accountError: this.accountError,
      risk: this.cfg.risk,
      riskPreset: p,
      cfg: this.cfg,
      savedCfg: this.base,
      learning: !!this.deps.learning?.(),
      stops: { on: !!this.base.stopLoss, guarded: this.guards.size, stoppedOut: this.sells.filter((s) => s.reason.startsWith("stop-loss")).length, tookProfit: this.sells.filter((s) => s.reason.startsWith("take-profit")).length },
      spentTodayUsd: { paper: this.spentToday("paper"), live: this.spentToday("live") },
      lastDecision: this.lastDecision,
      plan: this.plan,
      holdings: this.holdings(),
      positions: this.positions(),
      log: this.log.slice(-60).reverse(),
    };
  }
}
