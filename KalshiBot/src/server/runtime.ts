import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { KalshiClient } from "../kalshi/client.ts";
import { Collector } from "../data/collector.ts";
import { ObsLog } from "../data/persist.ts";
import { Engine } from "./engine.ts";
import type { TrainerPool } from "./pool.ts";
import { downsample } from "./api.ts";
import { selectAssets, seriesFor } from "../assets.ts";
import { Trader, SPICY_CONF, spicyLimits, type TraderDeps } from "../trading/trader.ts";
import { OrderLatency } from "../trading/latency.ts";
import { LookerBrain } from "../trading/looker.ts";
import type { BuyRec } from "../learning/insights.ts";
import { RISK_PRESETS } from "../trading/strategy.ts";
import { TREES } from "../trading/trees.ts";
import { createTradeHandler } from "./tradeRoutes.ts";
import { readJsonSafe, rotateBackup, writeAtomic } from "../persist/atomic.ts";
import { PaperResets } from "../persist/resets.ts";
import { Ledger } from "../ledger/ledger.ts";
import { Learner, CHECKPOINTS, type WindowInfo } from "../learning/learner.ts";

import { resolveLocally } from "../learning/localResolve.ts";
import { SnapshotStore, buildSnapshot, diskSlicer, snapId, type SnapInput, type Slicer, type Who } from "../analysis/snapshots.ts";
import type { LedgerEntry } from "../ledger/ledger.ts";

const env = (k: string, d: string) => process.env[k] ?? d;

export const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

interface Rt {
  symbol: string;
  name: string;
  collector: Collector;
  engine: Engine;
  clients: Set<ServerResponse>;
  ready: boolean;
}

export interface RuntimeOptions {
  envName: string;
  apiBase: string;
  dataDir: string;
  pool: TrainerPool;
}

const POLL_MS = Number(env("POLL_MS", "1000")); // asset being watched in a browser
const BG_POLL_MS = Number(env("BG_POLL_MS", "5000")); // every other asset
const MARKET_MS = Number(env("MARKET_POLL_MS", "3000"));
const BG_MARKET_MS = Number(env("BG_MARKET_POLL_MS", "15000"));
const TRADE_SIZE = Number(env("TRADE_SIZE", "10"));
// each trader's name and the Runtime field holding its ledger (the paper accounts the shared balance can add up)
/** Does this trader draw on the shared paper balance? (the balance is shared, and it was not kept out of it) */
const sharesPaper = (ps: { shared: boolean; solo?: string[] }, name: string) => !!ps.shared && !(ps.solo ?? []).includes(name);
const PAPER_LEDGERS: [string, string][] = [["paper", "ledger"], ["sniper", "sniperLedger"], ["sniper2", "sniper2Ledger"], ["spicy", "spicyLedger"], ["gambler", "gamblerLedger"], ["looker", "lookerLedger"]];
const MAX_SLIPPAGE = Number(env("MAX_SLIPPAGE", "0.05"));
const FAST_BOOK_MS = Number(env("FAST_BOOK_MS", "3000")); // order book of a market where prices must be fresh (a trader holds a position there)

/**
 * Everything that depends on WHICH Kalshi site is used (demo.kalshi.co vs kalshi.com): collectors, models, the trader (and its API key),
 * the perpetuals service and their saved data. The server swaps one Runtime for another when you flip the switch, so nothing can mix.
 */
export class Runtime {
  envName: string;
  apiBase: string;
  dataDir: string;
  rts = new Map<string, Rt>();
  trader: Trader;
  learner: Learner;
  defaultAsset: string;
  private backupTimer: NodeJS.Timeout | null = null;
  private ledgerTimer: NodeJS.Timeout | null = null;
  /** This environment's ledger (order log + Kalshi's results); also the source of the paper account's profit and loss. */
  ledger: Ledger;
  resets: PaperResets;
  /** How long real orders take (every trader's); paper buys wait as long. */
  orderLatency!: OrderLatency;
  private delayTimer: ReturnType<typeof setInterval> | null = null;
  // What paper accounts start with. usd: what the shared paper account starts with (and any trader without its own amount). shared: every trader's paper trades draw on ONE paper
  // account of that amount. per: each trader's own starting amount while not shared (by trader name: paper, sniper, sniper2, spicy, gambler, looker)
  // solo: the traders kept out of the shared balance (each keeps its own paper account, of its own amount) while it is on
  paperStart: { usd: number; shared: boolean; per: Record<string, number>; solo: string[] } = { usd: 1000, shared: false, per: {}, solo: [] };
  private paperStartFile: string;
  /** "Sniper": last minutes, contracts hovering at 87-98¢, every projection line agreeing. Paper or real money, own account. */
  sniper: Trader;
  sniperLedger: Ledger;
  /** "Sniper 2": waits for a contract to reach 85¢, then checks the distance from the target and the time left. Paper or real money, own account. */
  sniper2: Trader;
  sniper2Ledger: Ledger;
  /** "Spicy Sniper": Sniper's brain, but 95% sure is enough, 2.5x the stake, and a take-profit that banks its wins. Paper or real money, own account. */
  spicy: Trader;
  spicyLedger: Ledger;
  /** Default Gambler: Default exactly, except that it bets big on its UP / DOWN call at any price under 99¢ instead of only buying contracts priced right. */
  gambler: Trader;
  gamblerLedger: Ledger;
  /** Default Gambler's journal: every buy and, once its window settles, what happened and what to think about next time. */
  gamblerJournal: Learner;
  looker!: Trader;
  lookerLedger!: Ledger;
  lookerBrain!: LookerBrain;
  /** Machine Learning mode: paper only; the aim is lessons, not profit. */
  ml: boolean;
  private mlFile: string;
  private mlStarted = { trader: false };
  private handleTrade: ReturnType<typeof createTradeHandler>;
  private feeFetching = false;
  private hb: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Every coin has loaded its observations (the launcher opens the browser only then). */
  allReady = false;
  /** Whether a browser tab is open (set by the server): the feeds are only restarted for a tab that is still watching. */
  hasTab: () => boolean = () => true;
  /** Kalshi outage: since when no coin's feed has worked, when the feeds were last restarted, and how many times in this outage. */
  private outSince: number | null = null;
  private lastFeedRestart = 0;
  private feedRestarts = 0;
  private sockets = new Set<ServerResponse>();
  private results = new Map<string, { result: "yes" | "no" | null; last: number }>();
  private resultsInflight = 0;
  private lookups = new Map<string, number>();
  private lastResolve = 0;
  /** Chart snapshots of finished trades (JOURNAL: each trade's chart, and the most similar past trades side by side). */
  snaps: SnapshotStore;
  private lastSnap = 0;
  /** Finished buys older than the feed held in memory: their snapshots are taken from the saved feed files, once. */
  private diskQueue = new Map<string, SnapInput>();
  private diskTried = new Set<string>();
  private diskBusy = false;
  private snapChecked = false;

  constructor(o: RuntimeOptions) {
    this.envName = o.envName;
    this.apiBase = o.apiBase;
    this.dataDir = o.dataDir;
    // One-off migration of the original single-asset log (demo folder only).
    if (existsSync(join(o.dataDir, "obs.jsonl")) && !existsSync(join(o.dataDir, "obs-BTC.jsonl"))) renameSync(join(o.dataDir, "obs.jsonl"), join(o.dataDir, "obs-BTC.jsonl"));

    for (const a of selectAssets(process.env.ASSETS)) {
      const collector = new Collector(new KalshiClient({ apiBase: o.apiBase, series: seriesFor(a.symbol) }), {
        pollMs: BG_POLL_MS,
        marketPollMs: BG_MARKET_MS,
        staleAfterMs: Number(env("STALE_AFTER_MS", "20000")),
        backfillHours: Number(env("BACKFILL_HOURS", "48")),
        keepHours: Number(env("KEEP_HOURS", "72")),
        log: new ObsLog(join(o.dataDir, `obs-${a.symbol}.jsonl`)),
      });
      const engine = new Engine(collector, { retrainMs: Number(env("RETRAIN_MS", String(10 * 60_000))), forecastMinIntervalMs: 15_000, minTrainSeconds: 40 * 60, tradeSize: TRADE_SIZE, maxSlippage: MAX_SLIPPAGE }, o.pool);
      this.rts.set(a.symbol, { symbol: a.symbol, name: a.name, collector, engine, clients: new Set(), ready: false });
    }
    this.defaultAsset = [...this.rts.keys()][0];

    // Self-correction: learns from Kalshi's actual settlement of every window and from this bot's own trades.
    this.learner = new Learner({ path: join(o.dataDir, "learning.jsonl") });
    // Default Gambler's own journal: its buys and their reviews, in the same form as Default's (it is never used for lessons: the Gambler follows Default's)
    this.gamblerJournal = new Learner({ path: join(o.dataDir, "learning-gambler.jsonl") });
    for (const rt of this.rts.values()) rt.engine.calibrate = (p, mid) => this.learner.calibrate(rt.symbol, p, mid);

    this.resets = new PaperResets(o.dataDir);
    this.paperStartFile = join(o.dataDir, "paper-start.json");
    const ps = readJsonSafe<{ usd?: number; shared?: boolean; per?: Record<string, number>; solo?: unknown }>(this.paperStartFile)?.value;
    if (ps && Number(ps.usd) > 0) {
      const per: Record<string, number> = {};
      for (const [k, v] of Object.entries(ps.per ?? {})) if (Number(v) > 0) per[k] = Number(v);
      const solo = Array.isArray(ps.solo) ? ps.solo.filter((k): k is string => typeof k === "string" && PAPER_LEDGERS.some(([n]) => n === k)) : [];
      this.paperStart = { usd: Number(ps.usd), shared: !!ps.shared, per, solo };
    }
    this.mlFile = join(o.dataDir, "ml.json");
    this.ml = !!readJsonSafe<{ on?: boolean }>(this.mlFile)?.value.on;
    this.ledger = new Ledger(o.envName, o.dataDir, o.apiBase);
    this.snaps = new SnapshotStore(join(o.dataDir, "snapshots.jsonl"));
    this.ledger.paperSince = () => this.resets.house;
    this.ledger.liveSince = () => this.resets.live.house;

    // The traders. Real money buys (and stop-loss sells of what it bought); each starts OFF; the API key lives in memory only and belongs to THIS environment.
    // how long real orders take (every trader's): paper buys wait as long and fill against the prices of that moment
    this.orderLatency = new OrderLatency(join(o.dataDir, "order-latency.json"));
    const common = (): TraderDeps => ({ freshStart: true, orderLatency: this.orderLatency, learning: () => this.ml, paperStartUsd: () => this.paperStart.usd, tradeSize: TRADE_SIZE, windowClock: true, dipGuard: true, windowInfo: (t) => this.learner.windows.get(t), ensureWindow: (t) => this.ensureWindow(t), officialResult: (t) => this.officialResult(t), localResolve: (w) => this.localResolve(w), getAsset: (sym) => this.rts.get(sym), listAssets: () => [...this.rts.keys()], env: o.envName, logPath: "" });
    // PAPER trader (regular logic)
    this.trader = new Trader({ ...common(), paperStartUsd: () => this.startFor("paper"), insightsPath: join(o.dataDir, "insights-paper.json"), insightsName: "paper", takeProfit: true, takeProfitPath: join(o.dataDir, "takeprofit.json"), paperSince: () => this.resets.house, paperAccount: () => this.paperAcct(this.ledger), liveAccount: () => this.ledger.account("live"), learner: this.learner, logPath: join(o.dataDir, "trades.jsonl"), settingsPath: join(o.dataDir, "trader-settings.json"), warnGatePath: join(o.dataDir, "warngate-paper.json") });
    this.sniperLedger = new Ledger(o.envName, o.dataDir, o.apiBase, undefined, "trades-sniper.jsonl", "ledger-results-sniper.json");
    this.sniperLedger.paperSince = () => this.resets.sniper;
    this.sniperLedger.liveSince = () => this.resets.live.sniper;
    this.sniper = new Trader({ ...common(), paperStartUsd: () => this.startFor("sniper"), insightsPath: join(o.dataDir, "insights-sniper.json"), insightsName: "sniper", paperSince: () => this.resets.sniper, sniper: "sniper", paperAccount: () => this.paperAcct(this.sniperLedger), liveAccount: () => this.sniperLedger.account("live"), logPath: join(o.dataDir, "trades-sniper.jsonl"), settingsPath: join(o.dataDir, "sniper-settings.json"), sniperJournalPath: join(o.dataDir, "sniperjournal.json"), warnGatePath: join(o.dataDir, "warngate-sniper.json") });
    this.sniper2Ledger = new Ledger(o.envName, o.dataDir, o.apiBase, undefined, "trades-sniper2.jsonl", "ledger-results-sniper2.json");
    this.sniper2Ledger.paperSince = () => this.resets.sniper2;
    this.sniper2Ledger.liveSince = () => this.resets.live.sniper2;
    this.sniper2 = new Trader({ ...common(), paperStartUsd: () => this.startFor("sniper2"), insightsPath: join(o.dataDir, "insights-sniper2.json"), insightsName: "sniper2", paperSince: () => this.resets.sniper2, sniper: "sniper2", paperAccount: () => this.paperAcct(this.sniper2Ledger), liveAccount: () => this.sniper2Ledger.account("live"), logPath: join(o.dataDir, "trades-sniper2.jsonl"), settingsPath: join(o.dataDir, "sniper2-settings.json"), sniperJournalPath: join(o.dataDir, "sniper2journal.json"), warnGatePath: join(o.dataDir, "warngate-sniper2.json") });
    this.spicyLedger = new Ledger(o.envName, o.dataDir, o.apiBase, undefined, "trades-spicy.jsonl", "ledger-results-spicy.json");
    this.spicyLedger.paperSince = () => this.resets.spicy;
    this.spicyLedger.liveSince = () => this.resets.live.spicy;
    this.spicy = new Trader({ ...common(), paperStartUsd: () => this.startFor("spicy"), insightsPath: join(o.dataDir, "insights-spicy.json"), insightsName: "spicy", paperSince: () => this.resets.spicy, sniper: "spicy", takeProfit: true, takeProfitPath: join(o.dataDir, "takeprofit-spicy.json"), paperAccount: () => this.paperAcct(this.spicyLedger), liveAccount: () => this.spicyLedger.account("live"), logPath: join(o.dataDir, "trades-spicy.jsonl"), settingsPath: join(o.dataDir, "spicy-settings.json"), sniperJournalPath: join(o.dataDir, "spicyjournal.json"), warnGatePath: join(o.dataDir, "warngate-spicy.json") });
    // the same brain: until it has trades of its own, Spicy Sniper starts from what Sniper has learned (after that it learns from its own)
    if (!this.spicy.snj.entries.length && JSON.stringify(this.spicy.snj.params) !== JSON.stringify(this.sniper.snj.params)) {
      this.spicy.snj.params = { ...this.sniper.snj.params };
      this.spicy.snj.save();
    }
    this.gamblerLedger = new Ledger(o.envName, o.dataDir, o.apiBase, undefined, "trades-gambler.jsonl", "ledger-results-gambler.json");
    this.gamblerLedger.paperSince = () => this.resets.gambler;
    this.gamblerLedger.liveSince = () => this.resets.live.gambler;
    // Default exactly (its checks, take-profit and stop-loss), but it bets big on its UP / DOWN call at any price under 99¢; it follows Default's lessons (read only)
    this.gambler = new Trader({ ...common(), paperStartUsd: () => this.startFor("gambler"), insightsPath: join(o.dataDir, "insights-gambler.json"), insightsName: "gambler", gamble: true, journal: this.gamblerJournal, takeProfit: true, takeProfitPath: join(o.dataDir, "takeprofit-gambler.json"), lessons: this.learner, paperSince: () => this.resets.gambler, paperAccount: () => this.paperAcct(this.gamblerLedger), liveAccount: () => this.gamblerLedger.account("live"), logPath: join(o.dataDir, "trades-gambler.jsonl"), settingsPath: join(o.dataDir, "gambler-settings.json"), warnGatePath: join(o.dataDir, "warngate-gambler.json") });
    // the same take-profit as Default: until it has buys of its own, it starts from the targets Default has learned (after that it learns from its own)
    if (this.gambler.tp && this.trader.tp && !this.gambler.tp.entries.length && JSON.stringify(this.gambler.tp.params) !== JSON.stringify(this.trader.tp.params)) {
      this.gambler.tp.params = { ...this.trader.tp.params };
      this.gambler.tp.save();
    }
    // THE LOOKER: when one side looks safe but the coin has started to turn back, it bets on the turn (cheap side, small stake, held to the end).
    // Its signs' scorecards start from the chart snapshots of every past buy of the other traders.
    this.lookerLedger = new Ledger(o.envName, o.dataDir, o.apiBase, undefined, "trades-looker.jsonl", "ledger-results-looker.json");
    this.lookerLedger.paperSince = () => this.resets.looker;
    this.lookerLedger.liveSince = () => this.resets.live.looker;
    this.lookerBrain = new LookerBrain(join(o.dataDir, "looker.json"));
    this.lookerBrain.seed(this.snaps.all());
    const lookerSettings = join(o.dataDir, "looker-settings.json");
    const lookerNew = !existsSync(lookerSettings);
    this.looker = new Trader({ ...common(), takeProfit: true, takeProfitPath: join(o.dataDir, "takeprofit-looker.json"), paperStartUsd: () => this.startFor("looker"), insightsPath: join(o.dataDir, "insights-looker.json"), insightsName: "looker", dipGuard: false, sniper: "looker", looker: this.lookerBrain, paperSince: () => this.resets.looker, paperAccount: () => this.paperAcct(this.lookerLedger), liveAccount: () => this.lookerLedger.account("live"), logPath: join(o.dataDir, "trades-looker.jsonl"), settingsPath: lookerSettings, sniperJournalPath: join(o.dataDir, "lookerjournal.json"), warnGatePath: join(o.dataDir, "warngate-looker.json") });
    // its bets are cheap and meant to be held to the end: no stop-loss unless you switch it on
    if (lookerNew) this.looker.setStopLoss(false);
    // every trader's P&L settles a window from the bot's own price feed the moment it closes; Kalshi's official result replaces it when published
    for (const L of [this.ledger, this.sniperLedger, this.sniper2Ledger, this.spicyLedger, this.gamblerLedger, this.lookerLedger]) L.estimate = (t, closeMs) => this.estimateResult(t, closeMs);
    // more ways to learn from each bet: the past bets to start from, and the entry-timing replays
    try {
      this.seedInsights();
    } catch {}
    this.learnDelays();
    this.syncSettings();
    this.handleTrade = createTradeHandler({ trader: this.trader, env: o.envName, tradeApi: env("TRADE_API", o.apiBase), onConfig: () => this.syncSettings() });

    for (const rt of this.rts.values()) {
      rt.collector.on("obs", (obs: { t: number; v: number }[]) => {
        rt.engine.recompute();
        if (rt.clients.size) {
          for (const c of rt.clients) send(c, "obs", obs);
          for (const c of rt.clients) send(c, "snapshot", this.snapshot(rt));
        }
      });
      rt.collector.on("state", () => rt.clients.forEach((c) => send(c, "snapshot", this.snapshot(rt))));
      rt.collector.on("market", (m: { ticker: string; openTime: string; closeTime: string; strike: number | null }) => {
        if (m?.ticker) rt.engine.noteMarket(m.ticker);
        if (m?.ticker) this.gamblerJournal.registerWindow({ asset: rt.symbol, ticker: m.ticker, openMs: Date.parse(m.openTime), closeMs: Date.parse(m.closeTime), strikeOfficial: m.strike });
        if (m?.ticker) this.learner.registerWindow({ asset: rt.symbol, ticker: m.ticker, openMs: Date.parse(m.openTime), closeMs: Date.parse(m.closeTime), strikeOfficial: m.strike });
        rt.engine.recompute();
        rt.clients.forEach((c) => send(c, "snapshot", this.snapshot(rt)));
      });
    }
  }

  /** What is on disk for the learning data, for the page's "saved" line. */
  savedInfo() {
    const f = join(this.dataDir, "learning.jsonl");
    let bytes = 0;
    let backups: number[] = [];
    try {
      bytes = existsSync(f) ? statSync(f).size : 0;
      const d = join(this.dataDir, "backups");
      if (existsSync(d)) backups = readdirSync(d).filter((x) => x.startsWith("learning.jsonl.") && x.endsWith(".bak")).map((x) => Number(x.slice(15, -4))).filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
    } catch {}
    return { file: "learning.jsonl", bytes, restored: this.learner.loaded, backups: backups.length, lastBackup: backups.at(-1) ?? null, rulesFile: "learning.jsonl" };
  }

  /** Dated copies of everything the bot has learned (self-throttled to one per hour, last 8 kept), so a damaged file never costs the history. */
  backups(): void {
    for (const f of ["learning.jsonl", "trades.jsonl"]) {
      try {
        rotateBackup(join(this.dataDir, f));
      } catch {}
    }
  }

  /** The risk level and whole / partial contracts you set in Options apply to EVERY trader, not only the paper one. */
  syncSettings() {
    for (const t of [this.sniper, this.sniper2, this.spicy, this.gambler, this.looker]) {
      if (t.savedCfg.risk !== this.trader.savedCfg.risk) t.setRisk(this.trader.savedCfg.risk);
      if (t.savedCfg.partial !== this.trader.savedCfg.partial) t.setPartial(this.trader.savedCfg.partial);
      if (t.savedCfg.autoShard !== this.trader.savedCfg.autoShard) t.setAutoShard(this.trader.savedCfg.autoShard);
    }
  }

  /** A trader's paper account: its own trades, or (shared balance on) the paper trades of every trader that shares it, together. */
  paperAcct(own: Ledger) {
    const self = this as unknown as Record<string, Ledger | undefined>;
    const mine = PAPER_LEDGERS.find(([, f]) => self[f] === own);
    if (!this.paperStart.shared || (mine && !sharesPaper(this.paperStart, mine[0]))) return own.account("paper");
    const all = PAPER_LEDGERS.filter(([n]) => sharesPaper(this.paperStart, n)).map(([, f]) => self[f]).filter((l): l is Ledger => !!l);
    const sum = { realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 };
    for (const l of all) {
      const a = l.account("paper");
      sum.realizedUsd += a.realizedUsd;
      sum.atWorkUsd += a.atWorkUsd;
      sum.open += a.open;
      sum.pending += a.pending;
    }
    return sum;
  }

  /** Every trader, by name, with its ledger. */
  traderList(): { name: string; label: string; trader: Trader; ledger: Ledger }[] {
    const all: [string, string, Trader | undefined, Ledger | undefined][] = [["paper", "Default", this.trader, this.ledger], ["sniper", "Sniper", this.sniper, this.sniperLedger], ["sniper2", "Sniper 2", this.sniper2, this.sniper2Ledger], ["spicy", "Spicy Sniper", this.spicy, this.spicyLedger], ["gambler", "Default Gambler", this.gambler, this.gamblerLedger], ["looker", "The Looker", this.looker, this.lookerLedger]];
    return all.filter((x) => x[2] && x[3]).map(([name, label, trader, ledger]) => ({ name, label, trader: trader!, ledger: ledger! }));
  }

  /** Each trader's learning starts from its own settled past bets. Done once. */
  private seedInsights() {
    const traders = this.traderList();
    const hourOf = (t: number) => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(new Date(t))) % 24;
    for (const me of traders) {
      const I = me.trader.insights;
      if (!I || I.seeded) continue;
      const rows: { at: number; mode: "paper" | "live"; asset: string; ticker: string; side: "YES" | "NO"; price: number; contracts: number; closeMs: number; p: number; secs: number; fav: number | null; agree: number | null; won: boolean | undefined }[] = [];
      if (me.name === "paper" || me.name === "gambler") {
        const L = me.name === "paper" ? this.learner : this.gamblerJournal;
        for (const t of L.trades) rows.push({ at: t.at, mode: t.mode, asset: t.asset, ticker: t.ticker, side: t.side, price: t.avgPrice, contracts: t.contracts, closeMs: t.closeMs, p: t.winCal, secs: t.secs, fav: t.favSigma, agree: t.agree, won: t.settled ? t.settled.won : undefined });
      } else {
        for (const e of me.trader.snj.entries) rows.push({ at: e.at, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, price: e.entry, contracts: e.contracts, closeMs: e.closeMs, p: e.pSide, secs: e.secsLeft, fav: e.favSigma, agree: null, won: e.outcome ? (e.outcome === "yes") === (e.side === "YES") : undefined });
      }
      const buys: BuyRec[] = rows
        .filter((r) => r.price > 0 && r.price < 1)
        .map((r) => {
          return { id: `${r.mode}:${r.ticker}:${r.at}`, at: r.at, mode: r.mode, asset: r.asset, ticker: r.ticker, side: r.side, price: r.price, contracts: r.contracts, closeMs: r.closeMs, feats: { p: r.p, price: r.price, secs: r.secs, fav: r.fav, agree: r.agree, hour: hourOf(r.at) }, won: r.won, source: "history" as const };
        });
      I.seed(buys);
    }
  }

  /** 3: when to enter, replayed on the chart snapshots of each trader's past buys (Default Gambler and The Looker borrow Default's charts). */
  learnDelays() {
    const who: Record<string, string> = { paper: "paper", gambler: "paper", sniper: "sniper", sniper2: "sniper2", spicy: "spicy" };
    const all = this.snaps.all();
    for (const p of this.traderList()) {
      const w = who[p.name];
      if (!w || !p.trader.insights) continue;
      try {
        p.trader.insights.learnDelays(all.filter((s) => s.who === w));
      } catch {}
    }
  }

  /** What a trader's paper account starts with: the shared amount while the balance is shared, else its own (the shared amount until you set one). */
  startFor(name: string): number {
    return sharesPaper(this.paperStart, name) ? this.paperStart.usd : this.paperStart.per[name] ?? this.paperStart.usd;
  }

  /** Keep a trader out of the shared paper balance (true: it gets its own paper account again) or put it back in (false). */
  setPaperSolo(name: string, solo: boolean) {
    if (!PAPER_LEDGERS.some(([n]) => n === name)) throw new Error("unknown trader");
    const rest = (this.paperStart.solo ?? []).filter((k) => k !== name);
    this.paperStart = { ...this.paperStart, solo: solo ? [...rest, name] : rest };
    try {
      writeAtomic(this.paperStartFile, JSON.stringify(this.paperStart));
    } catch {}
  }

  /** One paper balance shared by every trader (true), or one each (false). */
  setPaperShared(b: boolean) {
    this.paperStart = { ...this.paperStart, shared: !!b };
    try {
      writeAtomic(this.paperStartFile, JSON.stringify(this.paperStart));
    } catch {}
  }

  /** Every paper account starts with this amount (you type it). */
  /** Set a paper starting amount: the picked trader's own (`name`), or the shared one while the balance is shared (or with no trader named). */
  setPaperStart(usd: number, name?: string) {
    if (!(usd >= 1 && usd <= 100_000_000)) throw new Error("the paper balance must be between $1 and $100,000,000");
    const v = Math.round(usd * 100) / 100;
    if (name && !sharesPaper(this.paperStart, name)) {
      if (!this.algo(name)) throw new Error("unknown trader");
      this.paperStart = { ...this.paperStart, per: { ...this.paperStart.per, [name]: v } };
    } else this.paperStart = { ...this.paperStart, usd: v };
    try {
      writeAtomic(this.paperStartFile, JSON.stringify(this.paperStart));
    } catch {}
  }

  /** The five algorithms and what each runs on. */
  algo(name: string): { trader: Trader; ledger: Ledger; resetKey: "house" | "sniper" | "sniper2" | "spicy" | "gambler" | "looker" } | null {
    if (name === "paper") return { trader: this.trader, ledger: this.ledger, resetKey: "house" };
    if (name === "sniper") return { trader: this.sniper, ledger: this.sniperLedger, resetKey: "sniper" };
    if (name === "sniper2") return { trader: this.sniper2, ledger: this.sniper2Ledger, resetKey: "sniper2" };
    if (name === "spicy") return { trader: this.spicy, ledger: this.spicyLedger, resetKey: "spicy" };
    if (name === "gambler") return { trader: this.gambler, ledger: this.gamblerLedger, resetKey: "gambler" };
    if (name === "looker") return { trader: this.looker, ledger: this.lookerLedger, resetKey: "looker" };
    return null;
  }

  /** Start or stop one algorithm. Real money borrows the connected key and needs it; the other buttons never touch the key. */
  setAlgoMode(name: string, mode: "off" | "paper" | "live") {
    const a = this.algo(name);
    if (!a) throw new Error("unknown trader");
    if (mode === "live") {
      if (!this.trader.client) throw new Error("connect your Kalshi API key first (Connect panel)");
      if (a.trader !== this.trader) a.trader.setClient(this.trader.client);
    }
    a.trader.setMode(mode);
  }

  /** Machine Learning mode: only paper trading runs (the paper trader); the goal is lessons rather than profit. */
  setMachineLearning(on: boolean) {
    this.ml = on;
    try {
      writeAtomic(this.mlFile, JSON.stringify({ on }));
    } catch {}
    if (on) {
      for (const t of [this.trader, this.sniper, this.sniper2, this.spicy, this.gambler, this.looker]) if (t.mode === "live") t.setMode("off");
      if (this.trader.mode === "off") {
        this.trader.setMode("paper");
        this.mlStarted.trader = true;
      }
    } else {
      if (this.mlStarted.trader && this.trader.mode === "paper") this.trader.setMode("off");
      this.mlStarted = { trader: false };
    }
  }

  /** What Machine Learning mode is producing: lessons and how the calibrated calls are doing. */
  mlState() {
    const sum = this.learner.summary();
    const act = (x: { active: boolean }[]) => x.filter((r) => r.active).length;
    const latest = this.learner.rules.map((r) => ({ at: (r as { createdAt?: number }).createdAt ?? 0, kind: "trade rule", text: r.text })).sort((a, b) => b.at - a.at).slice(0, 4);
    return {
      on: this.ml,
      lessons: { tradeRules: act(this.learner.rules) },
      learning: { windows: sum.windowsLearned ?? 0, trades: sum.trades, calibrated: sum.calibration?.pooled?.n ?? 0 },
      latest,
      houseMode: this.trader.mode,
    };
  }

  start(): void {
    if (this.ml) this.setMachineLearning(true);
    this.backupTimer = setInterval(() => {
      this.backups();
    }, 10 * 60_000);
    this.ledgerTimer = setInterval(() => {
      void this.ledger.refresh().catch(() => {});
      void this.sniperLedger.refresh().catch(() => {});
      void this.sniper2Ledger.refresh().catch(() => {});
      void this.spicyLedger.refresh().catch(() => {});
      void this.gamblerLedger.refresh().catch(() => {});
      void this.lookerLedger.refresh().catch(() => {});
    }, 6_000);
    this.backups();
    this.hb = setInterval(() => this.heartbeat(), 1000);
    this.delayTimer = setInterval(() => this.learnDelays(), 15 * 60_000);
    // Start collectors a few at a time (each backfills ~48 requests).
    const queue = [...this.rts.values()];
    const worker = async () => {
      for (let rt = queue.shift(); rt && !this.stopped; rt = queue.shift()) {
        try {
          await rt.collector.start();
        } catch (e) {
          console.error(`[${this.envName}:${rt.symbol}] start failed:`, e instanceof Error ? e.message : e);
        }
        if (this.stopped) return;
        rt.ready = true;
        rt.engine.maybeTrain();
        console.log(`[${this.envName}:${rt.symbol}] ready: ${rt.collector.series.length} observations`);
      }
    };
    void Promise.all([worker(), worker(), worker()]).then(() => {
      if (this.stopped) return;
      this.allReady = true;
      console.log(`[${this.envName}] all assets ready`);
    });
  }

  /** Stop everything and drop the API key. Used when switching environments or shutting down. */
  stop(): void {
    this.stopped = true;
    if (this.hb) clearInterval(this.hb);
    if (this.delayTimer) clearInterval(this.delayTimer);
    this.trader.mode = "off";
    this.sniper.mode = "off";
    this.sniper2.mode = "off";
    this.spicy.mode = "off";
    this.gambler.mode = "off";
    this.looker.mode = "off";
    this.trader.setClient(null);
    for (const rt of this.rts.values()) rt.collector.stop();
    if (this.backupTimer) clearInterval(this.backupTimer);
    if (this.ledgerTimer) clearInterval(this.ledgerTimer);
    for (const r of this.sockets) {
      try {
        r.end();
      } catch {}
    }
    this.sockets.clear();
  }

  private statusPayload(rt: Rt, now = Date.now()) {
    const c = rt.collector;
    const s = c.series;
    return {
      now,
      symbol: rt.symbol,
      name: rt.name,
      ready: rt.ready,
      connection: c.state,
      lastSuccessAt: c.lastSuccessAt,
      lastNewObsAt: c.lastNewObsAt,
      lastObsT: s.lastT,
      feedLagMs: c.feedLagMs,
      pollRttMs: c.pollRttMs,
      pollMs: c.cfg.pollMs,
      lastPrice: s.lastV,
      stored: s.length,
      firstT: s.firstT,
      eventTicker: c.eventTicker,
      lastError: c.lastError,
      training: rt.engine.training,
    };
  }

  private snapshot(rt: Rt) {
    const e = rt.engine;
    return {
      status: this.statusPayload(rt),
      contract: e.contract,
      signal: e.signal,
      horizonSignals: e.horizonSignals,
      projection: e.projection,
      prevProjection: e.ghost,
      scorecard: e.scorecard(),
      patternRefresh: e.refresh,
      horizons: e.forecasts.map((f) => ({ ...f, market: e.comparisons[f.horizon] ?? null })),
      horizonStatus: e.models.length ? "ready" : e.training ? "training" : "collecting",
      comparisons: e.comparisons,
    };
  }

  private overview() {
    return [...this.rts.values()].map((rt) => {
      const g = rt.engine.signal;
      const c = rt.collector;
      const m = rt.engine.contract?.market;
      return {
        symbol: rt.symbol,
        name: rt.name,
        ready: rt.ready,
        connection: c.state,
        price: c.series.lastV,
        lean: g?.lean ?? null,
        p: g?.p ?? null,
        headline: g?.headline ?? (rt.ready ? "NO MARKET" : "loading"),
        secondsToClose: g?.secondsToClose ?? null,
        edge: g?.edge ?? null,
        hs: rt.engine.horizonSignals.map((h) => ({ horizon: h.horizon, lean: h.lean, validated: h.validated })),
        hasMarket: !!m,
        trained: rt.engine.models.length > 0,
      };
    });
  }

  /** The asset being watched in a browser polls fast; everything else idles at a low rate to keep load sane. */
  private retune() {
    for (const rt of this.rts.values()) {
      const watched = rt.clients.size > 0;
      // while any trader is running every asset is followed closely: a model that lags the price is how a dip looks like free profit
      const trading = [this.trader, this.sniper, this.sniper2, this.spicy, this.gambler, this.looker].some((t) => t.mode !== "off");
      rt.collector.cfg.pollMs = watched ? POLL_MS : trading ? 1500 : BG_POLL_MS;
      rt.collector.cfg.marketPollMs = watched ? MARKET_MS : BG_MARKET_MS;
      // prices have to be fresher where it matters: a trader holds a position in this coin's market (its stop, its target), or any trader is buying with
      // real money (a real order priced from a book seconds old often finds the price gone: that was half of all real orders not filling)
      const cur = rt.engine.contract?.market;
      const held = !!cur && [this.trader, this.sniper, this.sniper2, this.spicy, this.gambler, this.looker].some((t) => t.guards.has(cur.ticker));
      const anyLive = [this.trader, this.sniper, this.sniper2, this.spicy, this.gambler, this.looker].some((t) => t.mode === "live");
      rt.collector.cfg.bookPollMs = held || anyLive ? FAST_BOOK_MS : null;
      rt.engine.cfg.forecastMinIntervalMs = watched || trading ? 1500 : 15_000;
    }
  }

  /** Heartbeat doubles as the staleness clock: the UI must not show "live" when observations stopped. */
  private heartbeat() {
    this.retune();
    this.outageWatch();
    for (const L of [this.ledger, this.sniperLedger, this.sniper2Ledger, this.spicyLedger, this.gamblerLedger, this.lookerLedger]) L.estimateTick();
    for (const t of [this.sniper, this.sniper2, this.spicy, this.gambler, this.looker]) if (t.client && !this.trader.client) t.setClient(null); // key forgotten: every real-money trader stops with it
    for (const rt of this.rts.values()) {
      if (!rt.ready) continue;
      rt.collector.checkStale();
      rt.engine.maybeTrain();
      rt.engine.recompute(false);
      if (rt.clients.size) for (const c of rt.clients) send(c, "snapshot", this.snapshot(rt));
    }
    this.learnTick();
    this.snapTick();
    void this.trader.tick();
    void this.sniper.tick();
    void this.sniper2.tick();
    void this.spicy.tick();
    void this.gambler.tick();
    void this.looker.tick();
  }

  /**
   * Every 30 s: take the chart snapshot of every finished buy (Default, Sniper, Sniper 2, Spicy Sniper, Default Gambler) that does not have one yet, from the price feeds held in
   * memory (the last 72 hours). A buy is finished once its window has closed and its result is known.
   */
  private snapTick() {
    const now = Date.now();
    if (now - this.lastSnap < 30_000) return;
    if (![...this.rts.values()].every((r) => r.ready)) return; // wait for every coin's feed, or every buy would look uncovered
    this.lastSnap = now;
    if (!this.snapChecked) {
      this.snapChecked = true;
      const n = this.snaps.dropIncomplete(Math.max(1, this.rts.size - 3));
      if (n) console.log(`[${this.envName}] retaking ${n} chart snapshots that were taken before every coin's feed had loaded`);
    }
    const sliceOf = (a: string) => {
      const sr = this.rts.get(a)?.collector.series;
      return sr ? (from: number, to: number) => sr.slice(from, to) : null;
    };
    const assets = [...this.rts.keys()];
    const cands: SnapInput[] = [];
    const byId = (l: Ledger) => new Map(l.entries(now).map((e) => [e.id, e] as const));
    const saleOf = (e: LedgerEntry | undefined): SnapInput["sale"] => (e?.sold ? { at: e.closeMs ?? e.at, price: e.sold.price, kind: e.sold.reason.startsWith("stop-loss") ? "stop-loss" : e.sold.reason.startsWith("take-profit") ? "take-profit" : "sold" } : null);
    const hold = (side: "YES" | "NO", result: "yes" | "no" | null, price: number, contracts: number, feeUsd: number) => (result ? ((result === "yes") === (side === "YES") ? 1 - price : -price) * contracts - feeUsd : null);
    const win = (ticker: string, closeMs: number) => this.learner.windows.get(ticker) ?? { openMs: closeMs - 900_000, closeMs };
    const paperLed = byId(this.ledger);
    for (const t of this.learner.trades) {
      const id = snapId("paper", t.mode, t.ticker, t.at);
      if (this.snaps.has(id) || this.diskTried.has(id) || now < t.closeMs + 70_000 || !this.snaps.shouldTry(id, now)) continue;
      const result = t.settled?.result ?? this.officialResult(t.ticker);
      if (!result) continue;
      const le = paperLed.get(`${t.mode}:${t.ticker}:${t.at}`);
      const w = win(t.ticker, t.closeMs);
      const why = (t.entry?.why ?? []).join(" | ");
      const pm = why.match(/(\d+(?:\.\d+)?)% (UP|DOWN) \(validated\)/);
      const fee = t.feeUsd * t.contracts;
      cands.push({ who: "paper", mode: t.mode, at: t.at, asset: t.asset, ticker: t.ticker, side: t.side, price: t.avgPrice, contracts: t.contracts, secsLeft: t.secs, openMs: w.openMs, closeMs: w.closeMs, result, pnlUsd: le?.pnlUsd ?? hold(t.side, result, t.avgPrice, t.contracts, fee), holdUsd: hold(t.side, result, t.avgPrice, t.contracts, fee), sale: saleOf(le), agree: t.agree, patModel: pm ? ((pm[2] === "UP") === (t.side === "YES") ? +pm[1] / 100 : 1 - +pm[1] / 100) : null });
    }
    for (const [who, tr, led] of [["sniper", this.sniper, this.sniperLedger], ["sniper2", this.sniper2, this.sniper2Ledger], ["spicy", this.spicy, this.spicyLedger]] as const) {
      const leds = byId(led);
      for (const e of tr.snj.entries) {
        const id = snapId(who as Who, e.mode, e.ticker, e.at);
        if (this.snaps.has(id) || this.diskTried.has(id) || now < e.closeMs + 70_000 || !this.snaps.shouldTry(id, now)) continue;
        const result = e.outcome ?? this.officialResult(e.ticker);
        if (!result) continue;
        const le = leds.get(`${e.mode}:${e.ticker}:${e.at}`);
        const w = win(e.ticker, e.closeMs);
        cands.push({ who: who as Who, mode: e.mode, at: e.at, asset: e.asset, ticker: e.ticker, side: e.side, price: e.entry, contracts: e.contracts, secsLeft: e.secsLeft, openMs: w.openMs, closeMs: w.closeMs, result, pnlUsd: e.result?.netUsd ?? le?.pnlUsd ?? hold(e.side, result, e.entry, e.contracts, e.feeUsd), holdUsd: e.result?.holdNetUsd ?? hold(e.side, result, e.entry, e.contracts, e.feeUsd), sale: saleOf(le), agree: null, patModel: null });
      }
    }
    // up to 150 per pass (a few milliseconds each), newest first, so a first run over days of trades does not stall the server
    for (const c of cands.sort((a, b) => b.at - a.at).slice(0, 150)) {
      const snap = buildSnapshot(c, sliceOf, assets);
      const id = snapId(c.who, c.mode, c.ticker, c.at);
      if (snap) this.snaps.add(snap);
      else {
        this.snaps.markFailed(id, now);
        const first = this.rts.get(c.asset)?.collector.series.firstT;
        if (first != null && c.openMs - 1_800_000 < first) this.diskQueue.set(id, c); // older than the feed held in memory
      }
    }
    if (this.diskQueue.size && !this.diskBusy) void this.snapFromDisk();
    // once every finished buy that can have a snapshot has one, each trader's warning-sign gate starts from its past setups (once)
    else if (!cands.length && !this.diskBusy) this.seedGates();
  }

  private seedGates() {
    for (const [who, tr] of [["paper", this.trader], ["sniper", this.sniper], ["sniper2", this.sniper2], ["spicy", this.spicy]] as const) {
      if (tr.gate.seeded) continue;
      const own = this.snaps.gateHistory(who);
      // Spicy Sniper has Sniper's brain: with no setups of its own yet, it starts from Sniper's record
      tr.gate.seed(who === "spicy" && !own.length ? this.snaps.gateHistory("sniper") : own);
    }
  }

  /** Snapshots of older buys from the saved feed files: each file read once (a few seconds in all, yielding between coins), then let go. */
  private async snapFromDisk() {
    this.diskBusy = true;
    try {
      const assets = [...this.rts.keys()];
      const slicers = new Map<string, Slicer | null>();
      for (const a of assets) {
        slicers.set(a, await diskSlicer(join(this.dataDir, `obs-${a}.jsonl`)));
        await new Promise((r) => setImmediate(r));
      }
      const list = [...this.diskQueue.values()].sort((a, b) => b.at - a.at);
      this.diskQueue.clear();
      let i = 0;
      for (const c of list) {
        const id = snapId(c.who, c.mode, c.ticker, c.at);
        this.diskTried.add(id);
        if (this.snaps.has(id)) continue;
        const snap = buildSnapshot(c, (a) => slicers.get(a) ?? null, assets);
        if (snap) this.snaps.add(snap);
        if (++i % 40 === 0) await new Promise((r) => setImmediate(r));
      }
    } catch (e) {
      console.error(`[${this.envName}] snapshots from the saved feed failed:`, e instanceof Error ? e.message : e);
    } finally {
      this.diskBusy = false;
    }
  }

  /**
   * When Kalshi stops answering (every coin's feed disconnected or stale) for 45 s while a browser tab is open, restart the price feeds, and again
   * every 45 s until data flows again. The traders, their positions and settings are untouched; only the feeds start over (and fill the gap).
   */
  private outageWatch(now = Date.now()) {
    const rts = [...this.rts.values()].filter((r) => r.ready);
    if (!rts.length || this.stopped) return;
    const out = rts.every((r) => r.collector.state === "disconnected" || r.collector.state === "stale");
    if (!out) {
      if (this.outSince !== null) console.log(`[${this.envName}] Kalshi is answering again: data is flowing (${this.feedRestarts} feed restart${this.feedRestarts === 1 ? "" : "s"}).`);
      this.outSince = null;
      this.feedRestarts = 0;
      return;
    }
    if (this.outSince === null) {
      this.outSince = now;
      console.log(`[${this.envName}] Kalshi stopped answering (${rts[0].collector.lastError ?? "no new data"}): waiting a little before restarting the price feeds.`);
    }
    if (!this.hasTab() || now - this.outSince < 45_000 || now - this.lastFeedRestart < 45_000) return;
    this.lastFeedRestart = now;
    this.feedRestarts++;
    console.log(`[${this.envName}] Kalshi has not answered for ${Math.round((now - this.outSince) / 1000)} s: restarting the price feeds (attempt ${this.feedRestarts}).`);
    for (const r of rts) void r.collector.restart().catch((e) => console.error(`[${this.envName}:${r.symbol}] feed restart failed:`, e instanceof Error ? e.message : e));
  }

  /** The P&L's instant settlement of a closed window: our own feed's result when it is clear (too close to call: null, wait for Kalshi). */
  private estimateResult(ticker: string, closeMs: number): "yes" | "no" | null {
    const official = this.results.get(ticker)?.result;
    if (official) return official;
    const sym = ticker.match(/^KX([A-Z0-9]+?)15M-/)?.[1];
    if (!sym || !this.rts.has(sym)) return null;
    const w = this.learner.windows.get(ticker);
    const r = this.localResolve({ asset: sym, ticker, openMs: w?.openMs ?? closeMs - 900_000, closeMs: w?.closeMs ?? closeMs, strikeOfficial: w?.strikeOfficial ?? null });
    return r && r.confident ? r.result : null;
  }

  /** Settle a closed window from our own copy of the price feed (see localResolve.ts). */
  private localResolve(w: WindowInfo) {
    const series = this.rts.get(w.asset)?.collector.series;
    if (!series) return null;
    return resolveLocally((a, b) => series.slice(a, b), w.openMs, w.closeMs, w.strikeOfficial);
  }

  /** Official result of a closed window: from the cache, or fetched in the background (a few at a time) and returned next time. */
  private officialResult(ticker: string): "yes" | "no" | null {
    const c = this.results.get(ticker);
    if (c?.result) return c.result;
    const now = Date.now();
    if (c && now - c.last < 15_000) return null;
    if (this.resultsInflight >= 3) return null;
    const sym = ticker.match(/^KX([A-Z0-9]+?)15M-/)?.[1];
    const rt = sym ? this.rts.get(sym) : undefined;
    if (!rt) return null;
    this.results.set(ticker, { result: c?.result ?? null, last: now });
    this.resultsInflight++;
    void rt.collector.client
      .market(ticker)
      .then((m) => {
        if (m.result === "yes" || m.result === "no") this.results.set(ticker, { result: m.result, last: Date.now() });
      })
      .catch(() => {})
      .finally(() => this.resultsInflight--);
    return null;
  }

  /** Account positions in a window we did not open ourselves: look its times and target up once. */
  private ensureWindow(ticker: string) {
    if (this.learner.windows.has(ticker) || Date.now() - (this.lookups.get(ticker) ?? 0) < 60_000) return;
    this.lookups.set(ticker, Date.now());
    const sym = ticker.match(/^KX([A-Z0-9]+?)15M-/)?.[1];
    const rt = sym ? this.rts.get(sym) : undefined;
    if (!rt) return;
    void rt.collector.client.market(ticker).then((m) => { for (const L of [this.learner, this.gamblerJournal]) L.registerWindow({ asset: rt.symbol, ticker, openMs: Date.parse(m.openTime), closeMs: Date.parse(m.closeTime), strikeOfficial: m.strike }); }).catch(() => {});
  }

  /** Save a snapshot of every window's call at a few checkpoints, and score closed windows against Kalshi's real result. */
  private learnTick() {
    for (const rt of this.rts.values()) {
      const sig = rt.engine.signal;
      const m = rt.engine.contract?.market;
      if (!sig || !m || sig.pRaw === undefined || !(sig.secondsToClose > 0)) continue;
      const cp = CHECKPOINTS.find((c) => sig.secondsToClose <= c && sig.secondsToClose > c - 30);
      if (!cp) continue;
      this.learner.recordSnap({ at: Date.now(), asset: rt.symbol, ticker: m.ticker, closeMs: Date.parse(m.closeTime), secs: cp, rawP: sig.pRaw, mid: sig.mid ?? null, side: sig.side, price: sig.edge?.price ?? null, edgeClear: !!sig.edge?.clear, favSigma: sig.favSigma ?? null, agree: sig.agree ?? 0 });
    }
    const now = Date.now();
    if (now - this.lastResolve < 10_000) return;
    this.lastResolve = now;
    // Default's learning record and Default Gambler's journal settle the same windows the same way
    for (const L of [this.learner, this.gamblerJournal]) void L.resolve(
      async (asset, ticker) => {
        const m = await this.rts.get(asset)?.collector.client.market(ticker);
        return m?.result === "yes" || m?.result === "no" ? m.result : null;
      },
      (asset, fromMs, closeMs) => {
        const series = this.rts.get(asset)?.collector.series;
        if (!series) return null;
        const last60 = series.slice(closeMs - 59_000, closeMs);
        const span = series.slice(fromMs, closeMs);
        if (last60.length < 50) return null;
        return { final: last60.reduce((a, p) => a + p.v, 0) / last60.length, low: span.length ? Math.min(...span.map((p) => p.v)) : null, high: span.length ? Math.max(...span.map((p) => p.v)) : null };
      },
      4,
      (w) => this.localResolve(w)
    );
  }

  /** What a Sniper trader has learned, in the same shape the Paper trader's stop-loss panel shows: its settings, what changed, and every reviewed trade. */
  private snLearn(t: Trader) {
    const sj = t.snj.snapshot();
    const done = sj.entries.filter((e) => e.result);
    return {
      summary: sj.summary,
      params: sj.params,
      defaults: sj.defaults,
      changes: done.filter((e) => e.result!.changes.length).slice(0, 10).map((e) => ({ at: e.at, asset: e.asset, side: e.side, changes: e.result!.changes })),
      recent: done.slice(0, 30).map((e) => ({ at: e.at, asset: e.asset, side: e.side, contracts: e.contracts, entry: e.entry, how: e.result!.how, verdict: e.result!.verdict, netUsd: e.result!.netUsd, next: e.result!.next, changes: e.result!.changes, stop: e.result!.stop })),
    };
  }

  /** Handles every environment-specific API route. Returns false when the path is not one of them. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    const json = (body: unknown, code = 200) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    if (p.startsWith("/api/trade/")) {
      await this.handleTrade(req, res, p);
      return true;
    }
    if (p === "/api/assets") {
      json({ env: this.envName, apiBase: this.apiBase, tradeSize: TRADE_SIZE, default: this.defaultAsset, assets: [...this.rts.values()].map((r) => ({ symbol: r.symbol, name: r.name })) });
      return true;
    }
    if (p === "/api/overview") return json(this.overview()), true;
    if (p === "/api/algo/journal") {
      const a = this.algo(url.searchParams.get("which") ?? "sniper");
      if (!a || a.trader === this.trader) return json({ error: "no journal for this trader" }, 404), true;
      const sj = a.trader.snj.snapshot(Number(url.searchParams.get("n")) || 30);
      // a trader with a take-profit (Spicy Sniper): each trade also carries the take-profit part of "what to think about next time"
      const tp = a.trader.tp;
      const withLesson = (e: (typeof sj.entries)[number]) => {
        const les = tp!.lessonFor(e.at, e.ticker);
        return { ...e, tpLesson: les?.tp ?? null, stopLesson: tp!.rules.stopLearning ? (les?.stop ?? null) : null };
      };
      const entries = tp ? sj.entries.map(withLesson) : sj.entries;
      return json({ ...sj, entries, env: this.envName, mode: a.trader.mode }), true;
    }
    if (p === "/api/insights") {
      const a = this.algo(url.searchParams.get("which") ?? "paper");
      if (!a) return json({ error: "unknown trader" }, 404), true;
      if (!a.trader.insights) return json({ none: true, why: "The Looker learns with its own scorecards (its sign records), not these." }), true;
      return json(a.trader.insights.status()), true;
    }
    if (p === "/api/algo/state") {
      const name = url.searchParams.get("which") ?? "paper";
      const a = this.algo(name);
      if (!a) return json({ error: "unknown trader" }, 404), true;
      await a.ledger.refresh().catch(() => {});
      const sm = a.trader.summary();
      json({ which: name, mode: sm.mode, learning: this.ml, env: this.envName, realMoney: this.envName !== "demo", account: sm.account, ownBalanceUsd: a.trader.savedCfg.ownBalanceUsd ?? null, ownAccount: sm.ownAccount, plan: sm.plan.slice(0, 12), positions: sm.positions, stops: sm.stops, stopLoss: a.trader.savedCfg.stopLoss, tp: a.trader.tp ? a.trader.tp.snapshot() : null, stopCfg: { stopLoss: a.trader.savedCfg.stopLoss, stopCents: a.trader.savedCfg.stopCents, thesisStop: a.trader.savedCfg.thesisStop, thesisSd: a.trader.savedCfg.thesisSd, stopHoldSec: a.trader.savedCfg.stopHoldSec, stopChart: a.trader.savedCfg.stopChart, stopTrend: a.trader.savedCfg.stopTrend, stopTrendMoves: a.trader.savedCfg.stopTrendMoves }, brief: a.ledger.brief(), entries: a.ledger.entries().slice(0, url.searchParams.get("full") ? 400 : 20), entryTotal: a.ledger.entries().length, orders: url.searchParams.get("full") ? a.trader.log.slice(-60).reverse().map((e) => ({ at: e.at, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, requested: e.requested, filled: e.filled, avgPrice: e.avgPrice, limitPrice: e.limitPrice, status: e.status, note: (e.note ?? "").slice(0, 240) })) : undefined, paperReset: { since: this.resets[a.resetKey], archived: a.ledger.paperArchived() }, liveReset: { since: this.resets.live[a.resetKey], archived: a.ledger.liveArchived() }, params: name === "paper" || name === "gambler" ? null : a.trader.snj.params, snLearn: name === "paper" || name === "gambler" ? null : this.snLearn(a.trader), gate: a.trader.gate.status(), looker: name === "looker" ? this.lookerBrain.status() : null, spicy: name === "spicy" ? { conf: SPICY_CONF, ...spicyLimits(RISK_PRESETS[a.trader.cfg.risk]) } : null });
      return true;
    }
    if (p === "/api/ml/state") return json(this.mlState()), true;
    // the BOTS tab's decision log: every decision of every trader (bought, or the step that stopped it and why), and every order it sent, newest first
    // the trade pop-ups: every filled buy and every sale of every trader since `since` (ms), oldest first
    // the "position finished" pop-ups: every position held to the end of its window that finished in the last `within` ms (30 min by default), one
    // per trader, market and side (top-ups of the same market add up), with its result: won or lost, and what it made after fees
    if (p === "/api/positions/finished") {
      const now = Date.now();
      const within = Math.min(6 * 3600_000, Math.max(60_000, Number(url.searchParams.get("within")) || 1800_000));
      const out = new Map<string, { id: string; bot: string; botName: string; mode: string; asset: string; ticker: string; side: string; contracts: number; costUsd: number; pnlUsd: number; won: boolean; result: string | null; estimated: boolean; closeMs: number }>();
      for (const [key, name] of [["paper", "Default"], ["sniper", "Sniper"], ["sniper2", "Sniper 2"], ["spicy", "Spicy Sniper"], ["gambler", "Default Gambler"], ["looker", "The Looker"]] as const) {
        const a = this.algo(key);
        if (!a) continue;
        for (const e of a.ledger.entries(now)) {
          if (e.sold || e.pnlUsd === null || (e.status !== "won" && e.status !== "lost")) continue;
          const close = e.windowCloseMs ?? e.closeMs ?? e.at;
          if (close < now - within || close > now) continue;
          const id = `${key}:${e.mode}:${e.ticker}:${e.side}`;
          const p0 = out.get(id);
          if (p0) {
            p0.contracts += e.contracts;
            p0.costUsd += e.costUsd + e.feeUsd;
            p0.pnlUsd += e.pnlUsd;
            p0.estimated = p0.estimated || !!e.estimated;
          } else out.set(id, { id, bot: key, botName: name, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, contracts: e.contracts, costUsd: e.costUsd + e.feeUsd, pnlUsd: e.pnlUsd, won: e.status === "won", result: e.result, estimated: !!e.estimated, closeMs: close });
        }
      }
      const rows = [...out.values()].map((r) => ({ ...r, contracts: Math.round(r.contracts * 100) / 100 })).sort((x, y) => x.closeMs - y.closeMs);
      return json({ at: now, rows }), true;
    }
    if (p === "/api/trades/recent") {
      const since = Number(url.searchParams.get("since")) || Date.now() - 60_000;
      const traders = [
        ["paper", "Default", this.trader],
        ["sniper", "Sniper", this.sniper],
        ["sniper2", "Sniper 2", this.sniper2],
        ["spicy", "Spicy Sniper", this.spicy],
                  ["gambler", "Default Gambler", this.gambler],
        ["looker", "The Looker", this.looker],
      ] as const;
      const rows: Record<string, unknown>[] = [];
      for (const [key, name, t] of traders) {
        for (const e of t.log) if (e.at > since && e.filled > 0) rows.push({ kind: "buy", bot: key, botName: name, at: e.at, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, contracts: e.filled, price: e.avgPrice });
        for (const x of t.sells) if (x.at > since) rows.push({ kind: "sell", bot: key, botName: name, at: x.at, mode: x.mode, asset: x.asset, ticker: x.ticker, side: x.side, contracts: x.contracts, price: x.price, pnlUsd: x.pnlUsd, reason: x.reason });
      }
      rows.sort((a, b) => (a.at as number) - (b.at as number));
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 20));
      return json({ at: Date.now(), rows: rows.slice(-limit) }), true;
    }
    if (p === "/api/bots/decisions") {
      const which = url.searchParams.get("which") ?? "all";
      const coin = url.searchParams.get("coin") || null;
      const outcome = url.searchParams.get("outcome") ?? "all"; // all | buy | no
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 300));
      const list = (
        [
          ["paper", "Default", this.trader],
          ["sniper", "Sniper", this.sniper],
          ["sniper2", "Sniper 2", this.sniper2],
          ["spicy", "Spicy Sniper", this.spicy],
                    ["gambler", "Default Gambler", this.gambler],
        ["looker", "The Looker", this.looker],
        ] as const
      ).filter(([k]) => which === "all" || which === k);
      const rows: Record<string, unknown>[] = [];
      for (const [key, name, t] of list) {
        for (const d of t.decisions) {
          if (coin && d.asset !== coin) continue;
          if (outcome === "buy" && d.step !== "buy") continue;
          if (outcome === "no" && d.step === "buy") continue;
          rows.push({ kind: "decision", bot: key, botName: name, ...d });
        }
        // what came of each buy decision: the order (paper or real), filled or not and why
        for (const e of t.log) {
          if (coin && e.asset !== coin) continue;
          const got = e.filled > 0;
          if ((outcome === "buy" && !got) || (outcome === "no" && got)) continue;
          rows.push({ kind: "order", bot: key, botName: name, at: e.at, until: e.at, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, status: e.status, contracts: e.filled, requested: e.requested, price: e.avgPrice, limitPrice: e.limitPrice, reason: e.note ?? "" });
        }
        // and every sale (a stop-loss, a take-profit)
        if (outcome === "all") for (const x of t.sells) {
          if (coin && x.asset !== coin) continue;
          rows.push({ kind: "sell", bot: key, botName: name, at: x.at, until: x.at, mode: x.mode, asset: x.asset, ticker: x.ticker, side: x.side, contracts: x.contracts, price: x.price, pnlUsd: x.pnlUsd, reason: x.reason });
        }
      }
      rows.sort((a, b) => (b.until as number) - (a.until as number));
      return json({ at: Date.now(), total: rows.length, rows: rows.slice(0, limit), trees: TREES }), true;
    }
    // the BOTS tab: every trader's decision tree, where each market stands in it right now, and what it just did
    if (p === "/api/bots/live") {
      const bots = (
        [
          ["paper", "Default", this.trader],
          ["sniper", "Sniper", this.sniper],
          ["sniper2", "Sniper 2", this.sniper2],
          ["spicy", "Spicy Sniper", this.spicy],
                    ["gambler", "Default Gambler", this.gambler],
        ["looker", "The Looker", this.looker],
        ] as const
      ).map(([key, name, t]) => {
        const buys = t.log.slice(-8).map((e) => ({ at: e.at, kind: "buy" as const, mode: e.mode, asset: e.asset, side: e.side, contracts: e.filled, price: e.avgPrice, status: e.status, note: (e.note ?? "").slice(0, 160) }));
        const sells = t.sells.slice(-8).map((x) => ({ at: x.at, kind: "sell" as const, mode: x.mode, asset: x.asset, side: x.side, contracts: x.contracts, price: x.price, status: "sold", note: x.reason.slice(0, 160), pnlUsd: x.pnlUsd }));
        const planMode = t.mode === "off" ? (t.client ? "live" : "paper") : t.mode;
        const acct = t.accountViewFor(planMode);
        return {
          key,
          name,
          mode: t.mode,
          account: acct ? { source: acct.source, cashUsd: acct.cashUsd, equityUsd: acct.equityUsd, deployedUsd: acct.deployedUsd } : null,
          holding: t.guards.size,
          tree: TREES[key],
          plan: t.plan.map((r) => ({ asset: r.asset, ticker: r.ticker, step: r.step ?? null, state: r.state, side: r.side ?? null, reason: r.reason, secondsToClose: r.secondsToClose ?? null, winProb: r.winProb ?? null, contracts: r.contracts ?? null, limitPrice: r.limitPrice ?? null, votes: r.votes ?? null })),
          events: [...buys, ...sells].sort((a, b) => b.at - a.at).slice(0, 8),
        };
      });
      return json({ at: Date.now(), env: this.envName, learning: this.ml, bots }), true;
    }
    if (p === "/api/paper/state") {
      json({ start: this.paperStart, house: { since: this.resets.house, archived: this.ledger.paperArchived() }, sniper: { since: this.resets.sniper, archived: this.sniperLedger.paperArchived() }, sniper2: { since: this.resets.sniper2, archived: this.sniper2Ledger.paperArchived() }, spicy: { since: this.resets.spicy, archived: this.spicyLedger.paperArchived() }, gambler: { since: this.resets.gambler, archived: this.gamblerLedger.paperArchived() }, looker: { since: this.resets.looker, archived: this.lookerLedger.paperArchived() }, history: this.resets.history.slice(-10).reverse() });
      return true;
    }
    if (p === "/api/learning/state") {
      // Default's learning record, or (?which=gambler) Default Gambler's journal
      const gj = url.searchParams.get("which") === "gambler";
      const sm = (gj ? this.gamblerJournal : this.learner).summary(Number(url.searchParams.get("n")) || 40);
      const led = new Map((gj ? this.gamblerLedger : this.ledger).entries().map((e) => [e.id, e] as const));
      const c2 = (x: number) => `${Math.round(x * 100)}¢`;
      const m2 = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
      // each Paper journal entry also carries the stop-loss / take-profit lesson of the same buy, and the sale when one closed it early:
      // the result of a sold trade is its sale, and the window's end is what holding would have done
      const journal = (sm.journal ?? []).map((j: any) => {
        const le = led.get(`${j.mode}:${j.ticker}:${j.at}`);
        const sold = le?.sold && le.pnlUsd !== null ? { price: le.sold.price, reason: le.sold.reason, pnlUsd: le.pnlUsd, kind: le.sold.reason.startsWith("stop-loss") ? "stop-loss" : le.sold.reason.startsWith("take-profit") ? "take-profit" : "sold" } : null;
        let review = j.review;
        if (sold && review && j.settled) {
          const what = sold.kind === "stop-loss" ? "The stop-loss" : sold.kind === "take-profit" ? "The take-profit" : "An early sale";
          review = { ...review, happened: [`${what} sold it at ${c2(sold.price)}: ${m2(sold.pnlUsd)} after fees. The window then settled ${String(j.settled.result).toUpperCase()}: held to the end, your ${j.side} position would have ${j.settled.won ? "won" : "lost"} ${m2(j.settled.pnlUsd)}.`, ...review.happened.slice(1)] };
        }
        return { ...j, review, sold, snapId: gj ? null : snapId("paper", j.mode, j.ticker, j.at), lesson: (gj ? this.gambler : this.trader).tp?.lessonFor(j.at, j.ticker) ?? null };
      });
      return json({ ...sm, journal, saved: gj ? { file: "learning-gambler.jsonl", rulesFile: "learning-gambler.jsonl" } : this.savedInfo() }), true;
    }
    if (p === "/api/snapshots") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean).slice(0, 80);
      return json({ snaps: ids.map((id) => this.snaps.get(id)).filter(Boolean), total: this.snaps.size }), true;
    }
    if (p === "/api/snapshots/similar") {
      const r = this.snaps.similar(url.searchParams.get("id") ?? "", Math.min(24, Number(url.searchParams.get("k") ?? 12) || 12));
      return r ? json(r) : json({ error: "no snapshot for that trade yet" }, 404), true;
    }
    if (p === "/api/snapshots/study") return json({ ...this.snaps.study(Date.now()), gates: { paper: this.trader.gate.status(), sniper: this.sniper.gate.status(), sniper2: this.sniper2.gate.status(), spicy: this.spicy.gate.status() } }), true;
    if (!p.startsWith("/api/")) return false;
    const rt = this.rts.get((url.searchParams.get("asset") ?? this.defaultAsset).toUpperCase());
    if (!rt) return json({ error: "unknown asset" }, 404), true;
    if (p === "/api/state") return json({ ...this.snapshot(rt), diagnostics: rt.engine.diagnostics() }), true;
    if (p === "/api/series") {
      const to = Number(url.searchParams.get("to") ?? Infinity);
      const last = rt.collector.series.lastT ?? 0;
      const from = Number(url.searchParams.get("from") ?? last - 3600_000);
      const max = Math.min(20000, Number(url.searchParams.get("max") ?? 4000));
      const pts = rt.collector.series.slice(from, Number.isFinite(to) ? to : Infinity);
      json({ points: downsample(pts, max), raw: pts.length });
      return true;
    }
    if (p === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      rt.clients.add(res);
      this.sockets.add(res);
      this.retune();
      rt.engine.recompute(true);
      send(res, "snapshot", this.snapshot(rt));
      req.on("close", () => {
        rt.clients.delete(res);
        this.sockets.delete(res);
        this.retune();
      });
      return true;
    }
    return false;
  }
}
