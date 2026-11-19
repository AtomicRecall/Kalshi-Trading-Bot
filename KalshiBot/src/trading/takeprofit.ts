import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";
import { orderFee } from "../kalshi/fees.ts";
import { settlementPrice, tradeProfit } from "../ledger/profit.ts";

/**
 * The Paper trader's take-profit. A buy made in the first 5 minutes of a window gets a target 25-40¢ above the price paid (it starts at 32¢): when the
 * contract's bid reaches it, the position is sold and the profit is taken. Every such buy is also WATCHED to the end of its window (the bid, every
 * couple of seconds), so that when the result is known the journal can replay it at every other target and see whether selling earlier or later would
 * have made more. The target then drifts toward the level that would have earned the most over the last trades (at most 2¢ per review).
 *
 * Spicy Sniper has its own, with its own rules (SPICY_TP): it buys only in the last minutes at 80-99¢, so every buy gets a target 1-20¢ above the
 * price paid, and a target above 99¢ sells at 99¢: the win is banked before the window settles.
 *
 * Market Player has one too (MARKET_TP): a target 4-25¢ above the price paid, a basic stop 10¢ below it whose multiple is learned here, and it
 * sells whatever is left a minute before the close, so its replays end there and not at the settlement.
 */
export const TP_MIN = 10;
export const TP_MAX = 60;
export const TP_DEFAULT = 32;
/** Only buys with this much time left count as "early" (the first 5 minutes of a 15-minute window). */
export const TP_EARLY_SECS = 600;
/** The automatic stop-loss width is this multiple of the basic width (6-30¢, 35% of the price paid); the multiple is learned from replays. */
export const STOP_MULT_MIN = 0.4;
export const STOP_MULT_MAX = 2.5;
export const autoStopWidth = (entry: number) => Math.min(0.3, Math.max(0.06, 0.35 * entry));
/** The basic stop width under a trader's rules: a flat distance when its rules give one (Market Player), else Paper's 35% of the price paid. */
const baseWidth = (entry: number, rules?: Pick<TpRules, "stopBase">) => rules?.stopBase ?? autoStopWidth(entry);
const stopFrom = (entry: number, mult: number, rules?: Pick<TpRules, "stopBase">) => Math.max(0.01, Math.round((entry - baseWidth(entry, rules) * mult) * 100) / 100);
const SAMPLE_MS = 2000;
const WINDOW_TRADES = 40;
const MIN_TRADES = 5;

/** What a trader's take-profit may do: where its learned target moves and starts (¢ above the price paid), which buys get one, and the highest price it sells at. */
export interface TpRules {
  min: number;
  max: number;
  start: number;
  /** A target you set yourself must be within these (¢ above the price paid). */
  manualMin: number;
  manualMax: number;
  /** Only buys with at least this much time left get a take-profit (0 = every buy). */
  earlySecs: number;
  /** The highest target. */
  cap: number;
  /** true: a target above the cap is lowered to it (the win is taken at the cap); false: that buy gets no take-profit. */
  clamp: boolean;
  /** Whether it also learns the automatic stop width (Paper, Market Player); the Snipers learn theirs in their journal. */
  stopLearning: boolean;
  /** Whatever is left is sold at the bid when this many seconds are left, instead of being held to the settlement (Market Player); replays do the same. */
  exitSecs?: number;
  /** A flat basic stop distance below the price paid, in dollars, in place of Paper's 35% of the price (Market Player). The learned multiple applies to it. */
  stopBase?: number;
}
/** Paper: buys in the first 5 minutes get a target 10-60¢ above the price paid (starting at 32¢), only when that is 97¢ or less. */
export const PAPER_TP: TpRules = { min: TP_MIN, max: TP_MAX, start: TP_DEFAULT, manualMin: 5, manualMax: 90, earlySecs: TP_EARLY_SECS, cap: 0.97, clamp: false, stopLearning: true };
/** Spicy Sniper: every buy gets a target 1-20¢ above the price paid, never above 99¢. It starts at 20¢, which for its 80-99¢ buys means selling at 99¢. */
export const SPICY_TP: TpRules = { min: 1, max: 20, start: 20, manualMin: 1, manualMax: 20, earlySecs: 0, cap: 0.99, clamp: true, stopLearning: false };
/** Market Player: every buy gets a target 4-25¢ above the price paid (starting at 10¢), never above 99¢; a basic stop 10¢ below it, whose multiple is learned here; and what is left is sold 60 s before the close. */
export const MARKET_TP: TpRules = { min: 4, max: 25, start: 10, manualMin: 2, manualMax: 40, earlySecs: 0, cap: 0.99, clamp: true, stopLearning: true, exitSecs: 60, stopBase: 0.1 };

/** The chart check's part of a stop lesson: it held off the stop while the chart turned back; did that pay against selling when the stop was first hit? */
export function chartCheckLine(e: { contracts: number; entry: number; side: "YES" | "NO"; held?: { bid: number; move: number; times: number } }, net: number, after: string, fmt: (usd: number) => string): string {
  const h = e.held!;
  const plain = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: h.bid, buyFee: orderFee(e.contracts, e.entry), sellFee: orderFee(e.contracts, h.bid) }).netUsd;
  const d = net - plain;
  return `Chart check: the stop was hit at ${Math.round(h.bid * 100)}¢ while the chart was turning back toward ${e.side} (+${h.move.toFixed(2)} one-minute moves in 5 s), so it held off${h.times > 1 ? ` (${h.times} times)` : ""}. Selling then would have made ${fmt(plain)}; instead ${after}: ${fmt(net)}. ${Math.abs(d) < 0.005 ? "No difference on this trade." : d > 0 ? `Holding off saved ${fmt(d).replace(/^\+/, "")} here.` : `Holding off cost ${fmt(-d).replace(/^\+/, "")} here.`}`;
}

/** The price a target `levelCents` above `entry` sells at under these rules, or null when the buy cannot have one (above the cap, or no room under it). */
export function tpTarget(entry: number, levelCents: number, rules: Pick<TpRules, "cap" | "clamp">): number | null {
  const raw = entry + levelCents / 100;
  const t = rules.clamp ? Math.min(raw, rules.cap) : raw;
  return t <= rules.cap + 1e-9 && t > entry + 1e-9 ? t : null;
}

export interface TpParams {
  /** Take-profit on or off. */
  on: boolean;
  /** true: the learned target is used; false: the manual one. */
  auto: boolean;
  manualCents: number;
  learnedCents: number;
  /** Stop-loss: when its distance is left blank, true = the learned width multiple is used, false = the basic automatic width. */
  stopAuto: boolean;
  stopMult: number;
}
export const DEFAULT_TP: TpParams = { on: true, auto: true, manualCents: TP_DEFAULT, learnedCents: TP_DEFAULT, stopAuto: true, stopMult: 1 };

export interface TpEntry {
  id: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  contracts: number;
  entry: number;
  secsLeft: number;
  closeMs: number;
  /** The stop-loss that was in force (null = none), so the replay stops out the same way. */
  stopBid: number | null;
  /** The trend stop was in force instead (the coin's one-minute moves against the position that sell it): there was no price stop. */
  stopTrend?: number;
  /** The target (¢ above the price paid) that was set, or null when no take-profit was set. */
  levelCents: number | null;
  /** [seconds left, bid] after the buy, oldest first. */
  samples: [number, number][];
  exit?: { kind: "take-profit" | "stop-loss" | "time-exit"; price: number; at: number; trend?: boolean };
  /** The chart check held off its stop (see Trader): the first time's bid, the chart's turn, how many times. */
  held?: { at: number; bid: number; move: number; times: number };
  outcome?: "yes" | "no";
  status: "open" | "reviewed";
  result?: {
    how: "take-profit" | "stop-loss" | "time-exit" | "held";
    netUsd: number;
    holdNetUsd: number | null;
    /** How far above the price paid the bid went at its highest (¢). */
    peakCents: number | null;
    bestCents: number | null;
    bestNetUsd: number | null;
    happened: string;
    next: string;
    change: string | null;
    /** What the replays say about the stop-loss on this trade. */
    stop?: { how: "stopped" | "not-hit" | "off"; bestMult: number | null; bestNetUsd: number | null; happened: string; next: string; change: string | null };
  };
}

interface Saved {
  version: 1;
  params: TpParams;
  entries: TpEntry[];
  log: { at: number; from: number; to: number; why: string; kind?: "tp" | "stop" }[];
}

const lastOf = <T,>(a: T[], f: (x: T) => boolean): T | undefined => { for (let i = a.length - 1; i >= 0; i--) if (f(a[i])) return a[i]; return undefined; };
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const cents = (x: number) => `${Math.round(x * 100)}¢`;
const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;

/** Replay a watched buy with the take-profit at `levelCents` (null = none): what it would have made after fees, and how it would have ended. Under rules
 * that lower a target to their cap (Spicy Sniper's, Market Player's), the replay lowers it the same way; under rules with a time exit (Market Player's)
 * it sells what is left at the bid once that little time remains. */
export function simulate(e: Pick<TpEntry, "contracts" | "entry" | "stopBid" | "samples" | "side">, outcome: "yes" | "no", levelCents: number | null, rules?: Pick<TpRules, "cap" | "clamp" | "exitSecs">) {
  const buyFee = orderFee(e.contracts, e.entry);
  const target = levelCents === null ? null : rules?.clamp ? tpTarget(e.entry, levelCents, rules) : e.entry + levelCents / 100;
  const done = (end: number, how: "take-profit" | "stop-loss" | "time-exit" | "held", sell: boolean) => ({ how, netUsd: tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: end, buyFee, sellFee: sell ? orderFee(e.contracts, end) : 0 }).netUsd });
  for (const [secs, bid] of e.samples) {
    if (e.stopBid !== null && secs > 45 && bid <= e.stopBid) return done(bid, "stop-loss", true);
    if (target !== null && target <= 0.99 && secs > 20 && bid >= target) return done(target, "take-profit", true);
    if (rules?.exitSecs && secs <= rules.exitSecs) return done(bid, "time-exit", true);
  }
  return done(settlementPrice(e.side, outcome), "held", false);
}

export class TakeProfit {
  params: TpParams = { ...DEFAULT_TP };
  entries: TpEntry[] = [];
  log: Saved["log"] = [];
  restored: "none" | "main" | "backup" = "none";
  savedAt = 0;
  /** What this take-profit may do (Paper's rules or Spicy Sniper's), and the settings it starts from. */
  readonly rules: TpRules;
  readonly defaults: TpParams;
  private lastSample = new Map<string, number>();
  private file: string | null;
  private now: () => number;

  constructor(path: string | null, now: () => number = Date.now, rules: TpRules = PAPER_TP) {
    this.file = path;
    this.now = now;
    this.rules = rules;
    this.defaults = { ...DEFAULT_TP, manualCents: rules.start, learnedCents: rules.start };
    this.params = { ...this.defaults };
    if (!path) return;
    const r = readJsonSafe<Saved>(path);
    if (!r || r.value?.version !== 1) return;
    this.params = { ...this.defaults, ...r.value.params };
    this.entries = r.value.entries ?? [];
    this.log = r.value.log ?? [];
    this.restored = r.from;
  }

  save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ version: 1, params: this.params, entries: this.entries.slice(-120), log: this.log.slice(-60) } satisfies Saved));
      this.savedAt = this.now();
    } catch {}
  }

  /** The target in cents above the price paid that a new buy gets right now. */
  levelCents(): number {
    return this.params.auto ? this.params.learnedCents : this.params.manualCents;
  }

  /** The price a buy at `entry` sells at (`secsLeft` when it is being bought), or null: take-profit off, a buy too late for one, or no room under the cap. */
  targetFor(entry: number, secsLeft?: number): number | null {
    if (!this.params.on || (secsLeft !== undefined && secsLeft < this.rules.earlySecs)) return null;
    return tpTarget(entry, this.levelCents(), this.rules);
  }

  set(t: { on?: boolean; auto?: boolean; manualCents?: number; stopAuto?: boolean }) {
    if (t.manualCents !== undefined) {
      const { manualMin: lo, manualMax: hi } = this.rules;
      if (!(Number.isFinite(t.manualCents) && t.manualCents >= lo && t.manualCents <= hi)) throw new Error(`the take-profit must be between ${lo} and ${hi} cents above the price paid`);
      this.params.manualCents = Math.round(t.manualCents);
    }
    if (t.on !== undefined) this.params.on = !!t.on;
    if (t.auto !== undefined) this.params.auto = !!t.auto;
    if (t.stopAuto !== undefined) this.params.stopAuto = !!t.stopAuto;
    this.save();
  }

  open(o: Omit<TpEntry, "id" | "samples" | "status">): TpEntry {
    const e: TpEntry = { ...o, id: `${o.at}:${o.ticker}`, samples: [], status: "open" };
    this.entries.push(e);
    this.save();
    return e;
  }

  /** A bid on this market's side, seen `secsLeft` before the close. Kept every couple of seconds. */
  sample(ticker: string, secsLeft: number, bid: number) {
    const now = this.now();
    if (now - (this.lastSample.get(ticker) ?? 0) < SAMPLE_MS) return;
    if (secsLeft < 0) return;
    let any = false;
    // every buy of this market still being watched shares the same bid (a top-up in the same window has its own entry)
    for (const e of this.entries) {
      if (e.ticker !== ticker || e.status !== "open") continue;
      any = true;
      if (e.samples.length < 500) e.samples.push([Math.round(secsLeft), bid]);
    }
    if (any) this.lastSample.set(ticker, now);
  }

  /** The chart check held off this market's stop: kept on every open buy of it for the lesson. */
  heldOff(ticker: string, h: { at: number; bid: number; move: number }) {
    let hit = false;
    for (const e of this.entries) {
      if (e.ticker !== ticker || e.status !== "open" || e.exit) continue;
      if (e.held) e.held.times++;
      else e.held = { ...h, times: 1 };
      hit = true;
    }
    if (hit) this.save();
  }

  /** The basic stop distance below a buy at `entry` under this trader's rules (before the learned multiple). */
  baseStopWidth(entry: number): number {
    return baseWidth(entry, this.rules);
  }

  exited(ticker: string, kind: "take-profit" | "stop-loss" | "time-exit", price: number, at: number, trend = false) {
    let hit = false;
    for (const e of this.entries) {
      if (e.ticker !== ticker || e.status !== "open" || e.exit) continue;
      e.exit = { kind, price, at, ...(trend ? { trend: true } : {}) };
      hit = true;
    }
    if (hit) this.save();
  }

  openTickers(): TpEntry[] {
    return this.entries.filter((e) => e.status === "open");
  }

  /** Review every watched buy whose window has closed and whose result is known (or has been unknown for 10 minutes), then learn. */
  tick(now: number, outcomeOf: (ticker: string) => "yes" | "no" | null): number {
    let n = 0;
    for (const e of this.entries) {
      if (e.status !== "open" || now < e.closeMs) continue;
      const o = outcomeOf(e.ticker);
      if (!o && now < e.closeMs + 600_000) continue;
      if (o) e.outcome = o;
      e.result = this.review(e);
      e.status = "reviewed";
      n++;
    }
    if (n) {
      const ch = this.learn();
      const chS = this.rules.stopLearning ? this.learnStop() : null;
      const last = lastOf(this.entries, (x: TpEntry) => !!x.result);
      if (ch && last?.result) last.result.change = ch;
      if (chS && last?.result?.stop) last.result.stop.change = chS;
      this.save();
    }
    return n;
  }

  private review(e: TpEntry): NonNullable<TpEntry["result"]> {
    const o = e.outcome;
    const hold = o ? simulate({ ...e, stopBid: null, samples: [] }, o, null).netUsd : null;
    let net: number;
    let how: "take-profit" | "stop-loss" | "time-exit" | "held";
    if (e.exit) {
      how = e.exit.kind;
      net = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.exit.price, buyFee: orderFee(e.contracts, e.entry), sellFee: orderFee(e.contracts, e.exit.price) }).netUsd;
    } else {
      how = "held";
      net = hold ?? 0;
    }
    const peak = e.samples.length ? Math.max(...e.samples.map((s) => s[1])) : null;
    const peakCents = peak === null ? null : Math.round((peak - e.entry) * 100);
    let bestCents: number | null = null;
    let bestNet: number | null = null;
    if (o) {
      for (let c = this.rules.min; c <= this.rules.max; c++) {
        const r = simulate(e, o, c, this.rules).netUsd;
        if (bestNet === null || r > bestNet + 1e-9) {
          bestNet = r;
          bestCents = c;
        }
      }
    }
    const tgt = e.levelCents === null ? "no take-profit was set" : `the take-profit was +${e.levelCents}¢ (sell at ${cents(tpTarget(e.entry, e.levelCents, this.rules) ?? e.entry + e.levelCents / 100)})`;
    const head = `Bought ${e.contracts} ${e.side} at ${cents(e.entry)} with ${Math.round(e.secsLeft)}s left; ${tgt}.`;
    let happened: string;
    if (how === "take-profit") happened = `${head} The bid reached the target and it sold at ${cents(e.exit!.price)}: ${money(net)} after fees.${hold !== null ? ` Holding to the end would have made ${money(hold)}.` : ""}`;
    else if (how === "stop-loss") happened = `${head} The ${e.exit!.trend ? "trend stop-loss (the coin's chart turned against it)" : "stop-loss"} sold it at ${cents(e.exit!.price)}: ${money(net)} after fees.${hold !== null ? ` Holding to the end would have made ${money(hold)}.` : ""}`;
    else if (how === "time-exit") happened = `${head} It never reached the target${peakCents !== null ? ` (the bid peaked ${peakCents >= 0 ? "+" : ""}${peakCents}¢ from the price paid)` : ""}, so it sold what was left at ${cents(e.exit!.price)} before the close: ${money(net)} after fees.${hold !== null ? ` Holding to the end would have made ${money(hold)}.` : ""}`;
    else happened = `${head} It never sold early${peakCents !== null ? `: the bid peaked ${peakCents >= 0 ? "+" : ""}${peakCents}¢ from the price paid` : ""}${o ? `, and the window ended ${o.toUpperCase()}` : ""}: ${money(net)} after fees.`;
    let next: string;
    if (bestCents === null || bestNet === null) next = "The result was never reported, so this trade is not used for learning.";
    else if (bestNet > net + 0.005) next = `A target of +${bestCents}¢${this.rules.clamp ? ` (sell at ${cents(tpTarget(e.entry, bestCents, this.rules) ?? e.entry)})` : ""} would have made ${money(bestNet)} instead of ${money(net)}: ${e.levelCents !== null && bestCents > e.levelCents ? "selling later" : e.levelCents !== null && bestCents < e.levelCents ? "selling earlier" : "a take-profit"} would have paid more on this one. One trade proves little: the target moves only on the last ${WINDOW_TRADES} trades together.`;
    else next = `No other target would have beaten this ${money(net)} on this trade.`;
    return { how, netUsd: net, holdNetUsd: hold, peakCents, bestCents, bestNetUsd: bestNet, happened, next, change: null, stop: this.reviewStop(e, o ?? null, net, hold) };
  }

  /**
   * The "what to think about next time" lines for one finished buy: the stop-loss part if its stop-loss sold it, the take-profit part if its take-profit
   * did. Each says where it sold, what holding to the end would have done, what the best setting would have been, and what is edited because of it.
   */
  lessonFor(at: number, ticker: string): { stop: string[]; tp: string[] } | null {
    const e = this.entries.find((x) => x.id === `${at}:${ticker}`);
    if (!e?.result) return null;
    const r = e.result;
    const out = { stop: [] as string[], tp: [] as string[] };
    const hold = r.holdNetUsd;
    const ended = e.outcome ? ` (the window ended ${e.outcome.toUpperCase()})` : "";
    if (e.exit?.kind === "stop-loss" && e.exit.trend) {
      out.stop.push(`It stopped out on the trend: bought at ${cents(e.entry)}, the coin's chart moved against it${e.stopTrend ? ` (${e.stopTrend} one-minute moves in 60 s sells it)` : ""} and it sold at ${cents(e.exit.price)}: ${money(r.netUsd)} after fees.`);
      if (hold !== null) out.stop.push(`If it had stayed to the end${ended}: ${money(hold)}. ${hold > r.netUsd + 0.005 ? `The stop cost ${money(hold - r.netUsd)} here, so it was a bad idea on this trade.` : `The stop saved ${money(r.netUsd - hold)} here, so it was a good idea on this trade.`}`);
      else out.stop.push("The result was never reported, so it cannot be said whether holding would have been better.");
      out.stop.push("Edit: none. The trend stop does not use a distance below the price paid, so there is no stop width to change; how strong a move sells it is your setting.");
    } else if (e.exit?.kind === "stop-loss") {
      const st = r.stop;
      const dist = e.stopBid === null ? null : Math.round((e.entry - e.stopBid) * 100);
      out.stop.push(`It stopped out: bought at ${cents(e.entry)}, the stop was ${dist ?? "?"}¢ below that (${e.stopBid === null ? "?" : cents(e.stopBid)}) and it sold at ${cents(e.exit.price)}: ${money(r.netUsd)} after fees.`);
      if (hold !== null) out.stop.push(`If it had stayed to the end${ended}: ${money(hold)}. ${hold > r.netUsd + 0.005 ? `The stop cost ${money(hold - r.netUsd)} here, so it was a bad idea on this trade.` : `The stop saved ${money(r.netUsd - hold)} here, so it was a good idea on this trade.`}`);
      else out.stop.push("The result was never reported, so it cannot be said whether holding would have been better.");
      const better = !!st && st.bestMult !== null && st.bestNetUsd !== null && st.bestNetUsd > r.netUsd + 0.005;
      if (st && st.bestMult !== null && st.bestNetUsd !== null) {
        if (hold !== null && hold > st.bestNetUsd + 0.005 && hold > r.netUsd + 0.005) out.stop.push(`Best stop for this trade: none at all (holding made ${money(hold)}; the best stop width made ${money(st.bestNetUsd)}).`);
        else if (better) out.stop.push(`Best stop for this trade: ${Math.round(baseWidth(e.entry, this.rules) * st.bestMult * 100)}¢ below the price paid (×${st.bestMult} of the basic width) would have made ${money(st.bestNetUsd)} instead of ${money(r.netUsd)}.`);
        else out.stop.push(`Best stop for this trade: the one it had. No other stop width would have done better than ${money(r.netUsd)}: a tighter stop would have sold at the same moment (the bid fell past all of them between two checks), and a wider one would have sold later and lower.`);
      } else out.stop.push("No price samples were kept, so the best stop for this trade cannot be worked out.");
      out.stop.push(st?.change ? `Edit applied: ${st.change}.` : better ? `Edit: this trade alone pulls the stop width toward ×${st!.bestMult}; the width (now ×${this.params.stopMult.toFixed(1)}) moves only on the last ${WINDOW_TRADES} trades together, at most ×0.1 a review, so one trade does not change it.` : `Edit: none. This trade does not argue for a different width (now ×${this.params.stopMult.toFixed(1)}).`);
    }
    // the chart check held off its stop: whether it sold later or the bid came back, compare with selling when the stop was first hit
    if (e.held) out.stop.push(chartCheckLine(e, r.netUsd, e.exit ? (e.exit.kind === "time-exit" ? `it sold what was left at ${cents(e.exit.price)} before the close` : `${e.exit.kind === "take-profit" ? "its take-profit" : "the stop"} sold it at ${cents(e.exit.price)}`) : "the bid came back and it was held to the end", money));
    // sold before the close without reaching its target (Market Player): the take-profit part says what a different target would have done
    if (e.exit?.kind === "time-exit") {
      out.tp.push(`It never reached its take-profit: ${e.levelCents === null ? "none was set" : `the target was +${e.levelCents}¢ (sell at ${cents(tpTarget(e.entry, e.levelCents, this.rules) ?? e.entry)})`}${r.peakCents !== null ? ` and the bid peaked ${r.peakCents >= 0 ? "+" : ""}${r.peakCents}¢ from the price paid` : ""}. It sold what was left at ${cents(e.exit.price)} before the close: ${money(r.netUsd)} after fees.`);
      if (hold !== null) out.tp.push(`If it had stayed to the end${ended}: ${money(hold)}. ${hold > r.netUsd + 0.005 ? `Selling before the close cost ${money(hold - r.netUsd)} here.` : `Selling before the close saved ${money(r.netUsd - hold)} here.`}`);
      else out.tp.push("The result was never reported, so it cannot be said whether holding would have been better.");
      if (r.bestCents !== null && r.bestNetUsd !== null) out.tp.push(r.bestNetUsd > r.netUsd + 0.005 ? `Best target for this trade: +${r.bestCents}¢ would have made ${money(r.bestNetUsd)} instead of ${money(r.netUsd)}.` : `No target would have beaten this ${money(r.netUsd)}: the price never offered more.`);
      out.tp.push(r.change ? `Edit applied: ${r.change}.` : `Edit: ${r.bestCents !== null && e.levelCents !== null && r.bestCents !== e.levelCents && r.bestNetUsd !== null && r.bestNetUsd > r.netUsd + 0.005 ? `this trade alone pulls the target toward +${r.bestCents}¢` : "nothing to change from this trade alone"}; the target (now +${this.levelCents()}¢) moves only on the last ${WINDOW_TRADES} trades together, at most 2¢ a review, so one trade does not change it.`);
    }
    if (e.exit?.kind === "take-profit") {
      out.tp.push(`It took profit: bought at ${cents(e.entry)}, the target was +${e.levelCents ?? "?"}¢ and it sold at ${cents(e.exit.price)}: ${money(r.netUsd)} after fees.`);
      if (hold !== null) out.tp.push(`If it had stayed to the end${ended}: ${money(hold)}. ${hold > r.netUsd + 0.005 ? `Selling cost ${money(hold - r.netUsd)} here, so taking profit was a bad idea on this trade.` : `Selling saved ${money(r.netUsd - hold)} here, so taking profit was a good idea on this trade.`}`);
      else out.tp.push("The result was never reported, so it cannot be said whether holding would have been better.");
      if (r.bestCents !== null && r.bestNetUsd !== null) out.tp.push(r.bestNetUsd > r.netUsd + 0.005 ? `Best target for this trade: +${r.bestCents}¢ would have made ${money(r.bestNetUsd)} instead of ${money(r.netUsd)}.` : `No other target would have beaten this ${money(r.netUsd)}.`);
      out.tp.push(r.change ? `Edit applied: ${r.change}.` : `Edit: ${r.bestCents !== null && e.levelCents !== null && r.bestCents !== e.levelCents ? `this trade alone pulls the target toward +${r.bestCents}¢` : "nothing to change from this trade alone"}; the target (now +${this.levelCents()}¢) moves only on the last ${WINDOW_TRADES} trades together, at most 2¢ a review, so one trade does not change it.`);
    }
    return out;
  }

  /** The stop-loss lesson of one trade: did the stop fire, and would a wider or narrower one have done better? */
  private reviewStop(e: TpEntry, o: "yes" | "no" | null, net: number, hold: number | null): NonNullable<NonNullable<TpEntry["result"]>["stop"]> {
    const stopped = e.exit?.kind === "stop-loss";
    const trend = e.stopTrend !== undefined || !!e.exit?.trend;
    const how = trend ? (stopped ? "stopped" : "not-hit") : e.stopBid === null ? "off" : stopped ? "stopped" : "not-hit";
    const dist = e.stopBid === null ? null : Math.round((e.entry - e.stopBid) * 100);
    let bestMult: number | null = null;
    let bestNet: number | null = null;
    if (o && e.samples.length) {
      const used = e.stopBid === null ? 1 : (e.entry - e.stopBid) / baseWidth(e.entry, this.rules);
      for (let m = STOP_MULT_MIN; m <= STOP_MULT_MAX + 1e-9; m += 0.1) {
        const r = simulate({ ...e, stopBid: stopFrom(e.entry, m, this.rules) }, o, e.levelCents, this.rules).netUsd;
        const mm = Math.round(m * 10) / 10;
        if (bestNet === null || r > bestNet + 1e-9 || (Math.abs(r - bestNet) <= 1e-9 && Math.abs(mm - used) < Math.abs(bestMult! - used))) {
          bestNet = r;
          bestMult = mm;
        }
      }
    }
    const head = trend ? `The stop-loss followed the coin's trend, not the contract's price${e.stopTrend ? ` (${e.stopTrend} one-minute moves against it in 60 s sells)` : ""}.` : how === "off" ? "No stop-loss was set on this buy." : `The stop-loss was ${dist}¢ below the price paid (sell at ${cents(e.stopBid!)}).`;
    let happened: string;
    if (how === "stopped" && trend) happened = `${head} The trend turned against it and it sold at ${cents(e.exit!.price)}: ${money(net)} after fees.${hold !== null ? ` Holding to the end would have made ${money(hold)}${hold > net + 0.005 ? ": the stop sold too early here" : ": the stop saved money here"}.` : ""}`;
    else if (how === "not-hit" && trend) happened = `${head} The trend never turned that hard against it${e.exit ? " before it was sold another way" : ""}: ${money(net)} after fees.`;
    else if (how === "stopped") happened = `${head} The bid fell to it and it sold at ${cents(e.exit!.price)}: ${money(net)} after fees.${hold !== null ? ` Holding to the end would have made ${money(hold)}${hold > net + 0.005 ? ": the stop sold too early here" : ": the stop saved money here"}.` : ""}`;
    else if (how === "not-hit") happened = `${head} The bid never fell that far${e.exit ? " before it was sold another way" : ""}: ${money(net)} after fees.`;
    else happened = `${head} ${money(net)} after fees.`;
    let next: string;
    if (bestMult === null || bestNet === null) next = "No result or no price samples, so this trade is not used to learn the stop width.";
    else if (bestNet > net + 0.005) next = `A stop at ×${bestMult} of the basic width (${Math.round(baseWidth(e.entry, this.rules) * bestMult * 100)}¢ below the price paid) would have made ${money(bestNet)} instead of ${money(net)}. One trade proves little: the width moves only on the last ${WINDOW_TRADES} trades together, by at most ×0.1 a review.`;
    else next = `No other stop width would have beaten this ${money(net)} on this trade.`;
    return { how, bestMult, bestNetUsd: bestNet, happened, next, change: null };
  }

  /** Average net profit per contract at each target over the latest reviewed trades (the curve the target follows), plus how many trades it used. */
  curve(): { n: number; byCents: Map<number, number>; holdAvg: number | null } {
    // only buys that could have had a take-profit (Paper: the first 5 minutes) say anything about where to put it
    const rev = this.entries.filter((e) => e.status === "reviewed" && e.outcome && e.samples.length && e.secsLeft >= this.rules.earlySecs).slice(-WINDOW_TRADES);
    const byCents = new Map<number, number>();
    if (!rev.length) return { n: 0, byCents, holdAvg: null };
    for (let c = this.rules.min; c <= this.rules.max; c++) byCents.set(c, rev.reduce((a, e) => a + simulate(e, e.outcome!, c, this.rules).netUsd / e.contracts, 0) / rev.length);
    const holdAvg = rev.reduce((a, e) => a + simulate({ ...e, stopBid: null, samples: [] }, e.outcome!, null).netUsd / e.contracts, 0) / rev.length;
    return { n: rev.length, byCents, holdAvg };
  }

  /** Average net profit per contract at each stop width (a multiple of the basic width) over the latest reviewed trades, any time of the window. */
  stopCurve(): { n: number; byMult: Map<number, number>; noStopAvg: number | null; heldAvg: number | null } {
    const rev = this.entries.filter((e) => e.status === "reviewed" && e.outcome && e.samples.length).slice(-WINDOW_TRADES);
    const byMult = new Map<number, number>();
    if (!rev.length) return { n: 0, byMult, noStopAvg: null, heldAvg: null };
    for (let m = STOP_MULT_MIN; m <= STOP_MULT_MAX + 1e-9; m += 0.1) byMult.set(Math.round(m * 10) / 10, rev.reduce((a, e) => a + simulate({ ...e, stopBid: stopFrom(e.entry, m, this.rules) }, e.outcome!, e.levelCents, this.rules).netUsd / e.contracts, 0) / rev.length);
    const noStopAvg = rev.reduce((a, e) => a + simulate({ ...e, stopBid: null }, e.outcome!, e.levelCents, this.rules).netUsd / e.contracts, 0) / rev.length;
    const heldAvg = rev.reduce((a, e) => a + simulate({ ...e, stopBid: null, samples: [] }, e.outcome!, null).netUsd / e.contracts, 0) / rev.length;
    return { n: rev.length, byMult, noStopAvg, heldAvg };
  }

  /** Move the learned stop width toward the best multiple (smoothed over neighbours, at most ×0.1 a review, only for a clear gain). */
  private learnStop(): string | null {
    const { n, byMult } = this.stopCurve();
    if (n < MIN_TRADES) return null;
    const r1 = (x: number) => Math.round(x * 10) / 10;
    const sm = (m: number) => {
      const v = [m - 0.1, m, m + 0.1].map((k) => byMult.get(r1(k))).filter((x): x is number => x !== undefined);
      return v.reduce((a, b) => a + b, 0) / v.length;
    };
    const cur = r1(this.params.stopMult);
    let best = STOP_MULT_MIN;
    for (let m = STOP_MULT_MIN; m <= STOP_MULT_MAX + 1e-9; m += 0.1) if (sm(r1(m)) > sm(r1(best))) best = r1(m);
    if (sm(best) - sm(cur) <= 0.005) return null;
    const to = r1(clamp(cur + clamp(best - cur, -0.1, 0.1), STOP_MULT_MIN, STOP_MULT_MAX));
    if (to === cur) return null;
    const why = `over the last ${n} trades a stop of ×${best} would have earned ${(sm(best) * 100).toFixed(1)}¢ a contract against ${(sm(cur) * 100).toFixed(1)}¢ at ×${cur}`;
    this.log.push({ at: this.now(), from: cur, to, why, kind: "stop" });
    this.params.stopMult = to;
    return `stop width ×${cur} → ×${to} (${why})`;
  }

  /** Move the learned target toward the best level (smoothed over neighbours, at most 2¢ a review, only for a clear gain). */
  private learn(): string | null {
    const { n, byCents } = this.curve();
    if (n < MIN_TRADES) return null;
    const sm = (c: number) => {
      const v = [c - 1, c, c + 1].map((k) => byCents.get(k)).filter((x): x is number => x !== undefined);
      return v.reduce((a, b) => a + b, 0) / v.length;
    };
    const { min, max } = this.rules;
    let best = min;
    for (let c = min; c <= max; c++) if (sm(c) > sm(best)) best = c;
    const cur = Math.round(this.params.learnedCents);
    if (sm(best) - sm(cur) <= 0.005) return null;
    const to = clamp(cur + clamp(best - cur, -2, 2), min, max);
    if (to === cur) return null;
    const why = `over the last ${n} trades a target of +${best}¢ would have earned ${(sm(best) * 100).toFixed(1)}¢ a contract against ${(sm(cur) * 100).toFixed(1)}¢ at +${cur}¢`;
    this.log.push({ at: this.now(), from: cur, to, why, kind: "tp" });
    this.params.learnedCents = to;
    return `target +${cur}¢ → +${to}¢ (${why})`;
  }

  /** The stop-loss twin of the take-profit panel: what width is used, what the replays say, what changed, and every watched trade's stop lesson. */
  stopSnapshot() {
    const c = this.stopCurve();
    const table = [...c.byMult.entries()].filter(([k]) => Math.round(k * 10) % 2 === 0).map(([k, v]) => ({ mult: k, avgCents: v * 100 }));
    const done = this.entries.filter((e) => e.result?.stop);
    const m = this.params.stopAuto ? this.params.stopMult : 1;
    return {
      auto: this.params.stopAuto,
      mult: m,
      learnedMult: this.params.stopMult,
      range: { min: STOP_MULT_MIN, max: STOP_MULT_MAX },
      example: [0.4, 0.6, 0.8].map((p) => ({ price: p, cents: Math.round(baseWidth(p, this.rules) * m * 100) })),
      learning: { trades: c.n, needs: MIN_TRADES, table, noStopAvgCents: c.noStopAvg === null ? null : c.noStopAvg * 100, heldAvgCents: c.heldAvg === null ? null : c.heldAvg * 100 },
      summary: { watched: this.entries.length, reviewed: done.length, stopped: done.filter((e) => e.result!.stop!.how === "stopped").length },
      log: this.log.filter((x) => x.kind === "stop").slice(-8).reverse(),
    };
  }

  snapshot() {
    const c = this.curve();
    const done = this.entries.filter((e) => e.result);
    const step = this.rules.max - this.rules.min >= 30 ? 5 : 2;
    const table = [...c.byCents.entries()].filter(([k]) => k % step === 0).map(([k, v]) => ({ cents: k, avgCents: v * 100 }));
    return {
      params: this.params,
      levelCents: this.levelCents(),
      defaults: this.defaults,
      range: { min: this.rules.min, max: this.rules.max },
      rules: this.rules,
      learning: { trades: c.n, holdAvgCents: c.holdAvg === null ? null : c.holdAvg * 100, table, needs: MIN_TRADES },
      summary: { watched: this.entries.length, reviewed: done.length, tookProfit: done.filter((e) => e.result!.how === "take-profit").length, netUsd: done.reduce((a, e) => a + e.result!.netUsd, 0) },
      log: this.log.filter((x) => x.kind !== "stop").slice(-8).reverse(),
      stop: this.stopSnapshot(),
      entries: this.entries.slice(-60).reverse().map((e) => ({ ...e, samples: undefined, sampleCount: e.samples.length })),
      persist: { restored: this.restored, savedAt: this.savedAt },
    };
  }
}
