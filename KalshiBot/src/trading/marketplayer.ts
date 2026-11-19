import type { Side } from "../kalshi/liquidity.ts";
import type { SniperCheck } from "./sniperjournal.ts";

/**
 * MARKET PLAYER: the trader that plays the market's own trend instead of predicting how a window settles. It buys a contract that is already
 * rising when the coin makes a strong move the same way, and sells when there is a profit (a take-profit), when the trend fails (a stop-loss), or a
 * minute before the close, whichever comes first. It never holds a position into the settlement on purpose.
 *
 * The rule comes from the saved market prices of about 6,000 real windows (Oct 27 - Nov 13 2026; four checkpoints per window). Plainly buying a
 * side that had risen and selling it minutes later lost 2-3¢ a contract after the spread and Kalshi's fees: the continuation was only about 1¢. One
 * pattern stood out. In the last 5 minutes of a window, when the coin's chart had moved 2 or more of its one-minute moves in 60 seconds and the
 * contract itself had risen 5¢+ over the minutes before, that side went on to rise about 6-7¢ over the next 1.5-2 minutes (about 130 cases with
 * every filter; about +3¢ a contract after a 2¢ spread and both fees, give or take 2¢; nothing of it 10 minutes before the close, nothing for a
 * contract under 35¢ or one that had not been rising). The likely reason: Kalshi's chart is a 60-second average, so after a sudden move it keeps
 * moving the same way for up to a minute while it catches up. That is a thin edge on few cases, so every number here is a starting point.
 */
/** A number from the environment (MP_BURST, MP_RISE: for trying the rule with other thresholds), else the default. */
const envNum = (key: string, dflt: number): number => {
  const raw = process.env[key];
  const v = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};

export const MP = {
  /** It buys only in the last 5 minutes of a window, and not with under 2 minutes left (it needs time to sell at a profit). */
  lastSecs: 300,
  minSecs: 120,
  /** The coin's chart must have moved this many one-minute moves toward the side over the last 60 seconds ... */
  burst: envNum("MP_BURST", 2),
  burstSecs: 60,
  /** ... and still be moving that way over the last 15 seconds. */
  still: 0.3,
  stillSecs: 15,
  /** The contract itself must have risen this much against its price of about 3 minutes ago (a quote 2-4 minutes old stands in for it). */
  rise: envNum("MP_RISE", 0.05),
  riseSecs: 180,
  riseMinSecs: 120,
  riseMaxSecs: 240,
  /** It pays between 36¢ and 87¢: under that the pattern was not there, above it too little is left to gain. */
  askMin: 0.36,
  askMax: 0.87,
  /** Getting in and out costs the spread: at most 3¢. */
  maxSpread: 0.03,
  /** The order book it buys from may be this old at the most; an older one is fetched again first. */
  bookMaxAgeMs: 5000,
  /** What is left is sold this long before the close. */
  exitSecs: 60,
  /** The basic stop-loss distance below the price paid (the learned multiple applies to it). */
  stopBase: 0.1,
  /** After a take-profit it may buy the same market again on a new signal: at most this many buys per market per window, this long after the sale. */
  maxBuys: 3,
  reentryGapMs: 20_000,
};
export type MarketRule = typeof MP;

/** One market's prices at one moment (one entry per order book received). */
export interface Quote {
  t: number;
  bidYes: number | null;
  askYes: number | null;
  bidNo: number | null;
  askNo: number | null;
}

/** The mid of one side's bid and ask, when both are on offer. */
export function sideMid(q: Quote, side: Side): number | null {
  const bid = side === "YES" ? q.bidYes : q.bidNo;
  const ask = side === "YES" ? q.askYes : q.askNo;
  return bid === null || ask === null ? null : (bid + ask) / 2;
}

/** Every market's prices over the last minutes, newest last: what "the contract has been rising" is measured from. Kept in memory only. */
export class QuoteHistory {
  private map = new Map<string, Quote[]>();

  /** Keep a quote (one per order book: an older or repeated book is ignored) and drop what is older than `keepMs`. */
  add(ticker: string, q: Quote, keepMs = 360_000) {
    const list = this.map.get(ticker) ?? [];
    if (list.length && q.t <= list[list.length - 1].t) return;
    list.push(q);
    while (list.length && q.t - list[0].t > keepMs) list.shift();
    this.map.set(ticker, list);
  }

  of(ticker: string): Quote[] {
    return this.map.get(ticker) ?? [];
  }

  /** The stored quote closest to `secs` seconds before `now`, at least `minSecs` and at most `maxSecs` old; null when there is none. */
  around(ticker: string, now: number, secs: number, minSecs: number, maxSecs: number): Quote | null {
    let best: Quote | null = null;
    for (const q of this.of(ticker)) {
      const age = (now - q.t) / 1000;
      if (age < minSecs || age > maxSecs) continue;
      if (!best || Math.abs(age - secs) < Math.abs((now - best.t) / 1000 - secs)) best = q;
    }
    return best;
  }

  /** Forget markets whose newest quote is older than `keepMs` (their window is over). */
  prune(now: number, keepMs = 1_200_000) {
    for (const [k, list] of this.map) if (!list.length || now - list[list.length - 1].t > keepMs) this.map.delete(k);
  }
}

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

export interface TrendInput {
  /** Seconds until the window closes. */
  secs: number;
  /** The coin's chart move over the last 60 s and the last 15 s, in its one-minute moves (positive = up); null when the feed is too short or stale to say. */
  move60: number | null;
  move15: number | null;
  /** The market's prices in the order book in hand, and how old that book is. */
  quote: Quote | null;
  bookAgeMs: number;
  /** The market's prices about 3 minutes ago (QuoteHistory.around), or null when there are none that old. */
  before: Quote | null;
}

export type TrendVerdict =
  | { buy: false; state: "no-call" | "waiting"; reason: string; side?: Side; refresh?: boolean }
  | { buy: true; side: Side; ask: number; bid: number; spread: number; rise: number; riseSecs: number; move60: number; move15: number; checks: SniperCheck[]; reason: string };

const c = (x: number) => `${Math.round(x * 100)}¢`;
const sc = (x: number) => `${x >= 0 ? "+" : "-"}${Math.round(Math.abs(x) * 100)}¢`;
const n2 = (x: number) => Math.abs(x).toFixed(2);

/**
 * Is there a trend to buy right now? Every condition has to hold; the first one that fails is the reason shown on the page. The freshness of the
 * order book is checked last, so a new book is only asked for when everything else already says buy.
 */
export function trendSignal(i: TrendInput, p: MarketRule = MP): TrendVerdict {
  const no = (reason: string, state: "no-call" | "waiting" = "no-call", extra: { side?: Side; refresh?: boolean } = {}): TrendVerdict => ({ buy: false, state, reason, ...extra });
  if (i.secs > p.lastSecs) return no(`not in the last ${Math.round(p.lastSecs / 60)} minutes yet (${Math.round(i.secs)}s left)`);
  if (i.secs < p.minSecs) return no(`under ${Math.round(p.minSecs / 60)} minutes left: too late to buy and still sell at a profit`);
  if (i.move60 === null || i.move15 === null) return no("the coin's chart is too short or too old to measure its move", "waiting");
  if (Math.abs(i.move60) < p.burst) return no(`no strong move: the coin ${i.move60 >= 0 ? "rose" : "fell"} ${n2(i.move60)} one-minute moves in the last ${p.burstSecs} s (needs ${p.burst})`);
  const side: Side = i.move60 > 0 ? "YES" : "NO";
  const dir = side === "YES" ? 1 : -1;
  const verb = side === "YES" ? "rose" : "fell";
  if (dir * i.move15 < p.still) return no(`the coin ${verb} ${n2(i.move60)} one-minute moves in ${p.burstSecs} s but the move has stopped: ${dir * i.move15 >= 0 ? "only " : "it turned back "}${n2(i.move15)} in the last ${p.stillSecs} s (needs ${p.still} the same way)`, "no-call", { side });
  const q = i.quote;
  const ask = q ? (side === "YES" ? q.askYes : q.askNo) : null;
  const bid = q ? (side === "YES" ? q.bidYes : q.bidNo) : null;
  if (!q || ask === null || bid === null) return no(`the coin ${verb} ${n2(i.move60)} one-minute moves, but there is no ${side} price on offer`, "no-call", { side });
  if (ask < p.askMin - 1e-9) return no(`${side} costs only ${c(ask)}: it buys between ${c(p.askMin)} and ${c(p.askMax)}`, "no-call", { side });
  if (ask > p.askMax + 1e-9) return no(`${side} costs ${c(ask)}, above ${c(p.askMax)}: too little left to gain`, "no-call", { side });
  const spread = ask - bid;
  if (spread > p.maxSpread + 1e-9) return no(`the spread on ${side} is ${c(spread)} (at most ${c(p.maxSpread)}): too costly to get in and out`, "no-call", { side });
  const was = i.before ? sideMid(i.before, side) : null;
  if (!i.before || was === null) return no(`the coin ${verb} ${n2(i.move60)} one-minute moves, but there is no price of this market from about ${Math.round(p.riseSecs / 60)} minutes ago to compare with yet`, "waiting", { side });
  const rise = (ask + bid) / 2 - was;
  const riseSecs = Math.round((q.t - i.before.t) / 1000);
  if (rise < p.rise - 1e-9) return no(`the contract itself is not trending: ${side} moved ${sc(rise)} in the last ${riseSecs}s (needs +${c(p.rise)})`, "no-call", { side });
  if (i.bookAgeMs > p.bookMaxAgeMs) return no(`strong move toward ${side}: checking the newest prices before buying`, "waiting", { side, refresh: true });
  const checks: SniperCheck[] = [
    { name: `last ${Math.round(p.lastSecs / 60)} minutes of the window`, ok: true, detail: `${Math.round(i.secs)}s left (it buys from ${p.lastSecs}s down to ${p.minSecs}s)` },
    { name: "strong move of the coin", ok: true, detail: `it ${verb} ${n2(i.move60)} one-minute moves in the last ${p.burstSecs} s (needs ${p.burst})` },
    { name: "the move is still running", ok: true, detail: `${n2(i.move15)} the same way in the last ${p.stillSecs} s (needs ${p.still})` },
    { name: "the contract itself is trending", ok: true, detail: `${side} rose ${sc(rise)} in the last ${riseSecs}s (needs +${c(p.rise)})` },
    { name: "price it can still gain from", ok: true, detail: `${side} costs ${c(ask)} (it buys between ${c(p.askMin)} and ${c(p.askMax)})` },
    { name: "cheap to get in and out", ok: true, detail: `spread ${c(spread)} (at most ${c(p.maxSpread)}), prices ${(i.bookAgeMs / 1000).toFixed(1)}s old` },
  ];
  const reason = `MARKET PLAYER: ${Math.round(i.secs)}s left, ${side} at ${c(ask)}. The coin ${verb} ${n2(i.move60)} one-minute moves in the last ${p.burstSecs} s (${n2(i.move15)} in the last ${p.stillSecs} s) and the contract rose ${sc(rise)} in the last ${riseSecs}s: buying the trend.`;
  return { buy: true, side, ask, bid, spread, rise, riseSecs, move60: i.move60, move15: i.move15, checks, reason };
}

/**
 * May it buy a market it has already sold in this window? After a take-profit, yes: on a new signal, a little later, a limited number of times.
 * After a stop-loss or a sale before the close it leaves that market alone for the rest of the window.
 */
export function mayRebuy(buys: number, lastSale: { at: number; reason: string } | null, now: number, p: MarketRule = MP): { ok: boolean; why: string } {
  if (!lastSale) return { ok: true, why: "" };
  if (lastSale.reason.startsWith("stop-loss")) return { ok: false, why: "its stop-loss sold this market: it leaves it alone for the rest of this window" };
  if (!lastSale.reason.startsWith("take-profit")) return { ok: false, why: "it sold this market before the close: not bought again in this window" };
  if (buys >= p.maxBuys) return { ok: false, why: `it has bought this market ${buys} times in this window (at most ${p.maxBuys})` };
  if (now - lastSale.at < p.reentryGapMs) return { ok: false, why: `it took a profit here ${Math.round((now - lastSale.at) / 1000)}s ago: it waits ${Math.round(p.reentryGapMs / 1000)}s before buying this market again` };
  return { ok: true, why: "" };
}
