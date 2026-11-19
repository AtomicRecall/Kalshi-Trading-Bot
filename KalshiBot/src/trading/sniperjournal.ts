import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";
import { orderFee } from "../kalshi/fees.ts";
import { settlementPrice, tradeProfit } from "../ledger/profit.ts";
import { simulate, chartCheckLine } from "./takeprofit.ts";

/**
 * The Sniper journal: every Sniper buy written up as the trade, what it cost, why it was bought (each check it passed, with the numbers), what happened
 * (settled, or sold by a stop), and what to think about next time before buying. Profit is always what the trade ended for minus what it cost:
 * bought for $3.00 and ended for $3.11 is +11¢, not +$3.11.
 */
export interface SniperCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SniperParams {
  /** Model probability of the side needed before buying. */
  minP: number;
  /** How many standard deviations the crypto must be on the right side of the line. */
  minFav: number;
  /** Stop-loss width multiplier. */
  stopMult: number;
}
export const DEFAULT_SNIPER: SniperParams = { minP: 0.95, minFav: 1.0, stopMult: 1 };
/** Sniper 2 starts at 60% (the journal moves it between 50% and 70%) and keeps a 25¢ stop-loss (20-30¢). */
export const DEFAULT_SNIPER2: SniperParams = { minP: 0.6, minFav: 0, stopMult: 1 };
/** Market Player uses none of these (it does not ask the model, and its stop and target are learned by its take-profit); they are here so the journal's shape stays the same. */
export const DEFAULT_MARKET: SniperParams = { minP: 0, minFav: 0, stopMult: 1 };

export interface SniperEntry {
  id: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  contracts: number;
  entry: number;
  costUsd: number;
  feeUsd: number;
  secsLeft: number;
  closeMs: number;
  stopBid: number | null;
  /** The trend stop was in force instead (the coin's one-minute moves against the position that sell it): there was no price stop. */
  stopTrend?: number;
  /** Where its take-profit sells (Spicy Sniper, Market Player), when it had one. */
  tpBid?: number | null;
  /** Market Player: how it will sell (in words, for the card), and the trend it bought. */
  exitPlan?: string;
  trend?: { move60: number; move15: number; rise: number; riseSecs: number; spread: number };
  why: string;
  checks: SniperCheck[];
  favSigma: number | null;
  pSide: number;
  /** Tightest margin between any projection line and the line to beat, in dollars of the crypto's price. */
  tightest: number | null;
  /** [seconds left, bid] after the buy, so a stop-loss can be replayed at other widths. Dropped once reviewed. */
  samples?: [number, number][];
  sale?: { at: number; price: number; reason: string; sellFee: number };
  /** The chart check held off its stop: when the stop was first hit and the bid a plain stop would have sold at then, the chart's turn, how many times. */
  held?: { at: number; bid: number; move: number; times: number };
  outcome?: "yes" | "no";
  status: "open" | "reviewed";
  result?: {
    endedForUsd: number;
    netUsd: number;
    /** What it ended for minus what it cost, in cents per contract ("+11¢"). */
    netCents: number;
    /** "time-exit": Market Player sold what was left before the close. */
    how: "settled" | "stop" | "take-profit" | "time-exit";
    holdNetUsd?: number;
    happened: string;
    next: string;
    verdict: "good" | "bad";
    changes: string[];
    /** The stop-loss lesson of this trade: did it fire, and would a different distance have done better? */
    stop?: { how: "stopped" | "not-hit" | "off"; distCents: number | null; bestCents: number | null; bestNetUsd: number | null; happened: string; next: string; lines?: string[] };
    /** Win / loss part of "what to think about next time": the pattern it saw, whether the call was right and why, what to do next time. */
    call?: string[];
  };
}

interface Saved {
  version: 1;
  params: SniperParams;
  entries: SniperEntry[];
  watch: Record<string, number>;
}

const cents = (x: number) => `${Math.round(x * 100)}¢`;
/** "+11¢" for under a dollar, "+$1.25" above: the gain over what it cost, never the amount it came back as. */
export const gain = (usd: number) => (Math.abs(usd) < 1 ? `${usd >= 0 ? "+" : "-"}${Math.round(Math.abs(usd) * 100)}¢` : `${usd >= 0 ? "+" : "-"}$${Math.abs(usd).toFixed(2)}`);
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const r2 = (x: number) => Math.round(x * 100) / 100;

export class SniperJournal {
  params: SniperParams;
  readonly defaults: SniperParams;
  readonly kind: "sniper" | "sniper2" | "market" | "amalgam";
  entries: SniperEntry[] = [];
  restored: "none" | "main" | "backup" = "none";
  savedAt = 0;
  /** The most it ever asks the model for (Spicy Sniper: 95%), so its lessons quote what it really requires. */
  capP = 1;
  private watch = new Map<string, number>();
  private lastSample = new Map<string, number>();
  private file: string | null;
  private now: () => number;

  constructor(path: string | null, now: () => number = Date.now, kind: "sniper" | "sniper2" | "market" | "amalgam" = "sniper") {
    this.file = path;
    this.now = now;
    this.kind = kind;
    this.defaults = kind === "sniper2" ? DEFAULT_SNIPER2 : kind === "market" || kind === "amalgam" ? DEFAULT_MARKET : DEFAULT_SNIPER;
    this.params = { ...this.defaults };
    if (!path) return;
    const r = readJsonSafe<Saved>(path);
    if (!r || r.value?.version !== 1) return;
    this.params = { ...this.defaults, ...r.value.params };
    this.entries = r.value.entries ?? [];
    this.watch = new Map(Object.entries(r.value.watch ?? {}));
    this.restored = r.from;
  }

  save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ version: 1, params: this.params, entries: this.entries.slice(-300), watch: Object.fromEntries(this.watch) } satisfies Saved));
      this.savedAt = this.now();
    } catch {}
  }

  open(o: Omit<SniperEntry, "id" | "costUsd" | "feeUsd" | "status">): SniperEntry {
    const e: SniperEntry = { ...o, id: `${o.at}:${o.ticker}`, costUsd: o.contracts * o.entry, feeUsd: orderFee(o.contracts, o.entry), status: "open" };
    this.entries.push(e);
    this.save();
    return e;
  }

  openTickers(): SniperEntry[] {
    return this.entries.filter((e) => e.status === "open");
  }

  /** A bid on this market's side, kept every couple of seconds for every open buy of it. */
  sample(ticker: string, secsLeft: number, bid: number) {
    const now = this.now();
    if (now - (this.lastSample.get(ticker) ?? 0) < 2000 || secsLeft < 0) return;
    for (const e of this.entries) {
      if (e.ticker !== ticker || e.status !== "open") continue;
      (e.samples ??= []);
      if (e.samples.length < 450) e.samples.push([Math.round(secsLeft), bid]);
    }
    this.lastSample.set(ticker, now);
  }

  /** The chart check held off this market's stop because the chart was turning back: kept for the lesson (the first time's bid is what a plain stop would have sold at). */
  heldOff(ticker: string, h: { at: number; bid: number; move: number }) {
    const e = this.entries.find((x) => x.ticker === ticker && x.status === "open" && !x.sale);
    if (!e) return;
    if (e.held) e.held.times++;
    else e.held = { ...h, times: 1 };
    this.save();
  }

  sold(ticker: string, s: { at: number; price: number; reason: string; sellFee: number }) {
    const e = this.entries.find((x) => x.ticker === ticker && x.status === "open" && !x.sale);
    if (e) {
      e.sale = s;
      this.save();
    }
  }

  /** Review every entry whose window has closed and whose result is known (or has been unknown for 10 minutes). */
  tick(now: number, outcomeOf: (ticker: string) => "yes" | "no" | null): number {
    let n = 0;
    for (const e of this.entries) {
      if (e.status !== "open" || now < e.closeMs) continue;
      const o = outcomeOf(e.ticker);
      if (!o && now < e.closeMs + 600_000) continue; // a stopped trade waits for the ending too: that is what the stop is judged against
      if (o) e.outcome = o;
      e.result = this.kind === "market" ? this.reviewMarket(e) : this.review(e);
      e.result.stop = this.reviewStop(e, e.result.netUsd, e.result.holdNetUsd);
      e.result.call = this.kind === "market" ? this.callLinesMarket(e) : this.kind === "amalgam" ? this.callLinesAmalgam(e) : this.callLines(e);
      delete e.samples;
      e.status = "reviewed";
      n++;
    }
    if (n) this.save();
    return n;
  }

  private bump(k: string): number {
    const v = (this.watch.get(k) ?? 0) + 1;
    this.watch.set(k, v);
    return v;
  }

  private review(e: SniperEntry): NonNullable<SniperEntry["result"]> {
    const holdNet = e.outcome ? tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: settlementPrice(e.side, e.outcome), buyFee: e.feeUsd }).netUsd : undefined;
    const changes: string[] = [];
    const p = this.params;
    const side = e.side;
    const perContract = (net: number) => `${gain(net / e.contracts)} per contract`;
    let how: "settled" | "stop" | "take-profit" = "settled";
    let ended: number;
    let net: number;
    let happened: string;
    let next: string;
    let good: boolean;
    if (e.sale && e.sale.reason.startsWith("take-profit")) {
      // sold by its take-profit (Spicy Sniper): the win was banked before the end; the target itself is learned by the take-profit
      how = "take-profit";
      const pr = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.sale.price, buyFee: e.feeUsd, sellFee: e.sale.sellFee });
      ended = pr.endedForUsd;
      net = pr.netUsd;
      good = net > 0;
      const vsHold = holdNet !== undefined ? (holdNet > net ? ` The window ended ${e.outcome!.toUpperCase()}, so holding would have made ${gain(holdNet)}, ${gain(holdNet - net)} more than taking the profit.` : ` The window ended ${e.outcome!.toUpperCase()}, so holding would have made ${gain(holdNet)}: taking the profit saved ${gain(net - holdNet)}.`) : "";
      happened = `Bought ${e.contracts} ${side} at ${cents(e.entry)} (cost $${e.costUsd.toFixed(2)}). Its take-profit sold it at ${cents(e.sale.price)}: ended for $${ended.toFixed(2)}, ${gain(net)} after fees (${perContract(net)}).${vsHold}`;
      next = holdNet !== undefined && holdNet > net ? "Taking the profit gave up the last cents of a win; the take-profit's target learns from every trade like this one." : "Taking the profit banked the win before the window could turn: keep the take-profit.";
    } else if (e.sale) {
      how = "stop";
      const pr = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.sale.price, buyFee: e.feeUsd, sellFee: e.sale.sellFee });
      ended = pr.endedForUsd;
      net = pr.netUsd;
      good = net > 0;
      const savedTxt = holdNet !== undefined ? (holdNet < net ? ` The window ended ${e.outcome!.toUpperCase()}, so holding would have made ${gain(holdNet)}: the stop saved ${gain(net - holdNet)}.` : ` The window ended ${e.outcome!.toUpperCase()}, so holding would have made ${gain(holdNet)}, ${gain(holdNet - net)} more than the stop.`) : "";
      happened = `Bought ${e.contracts} ${side} at ${cents(e.entry)} (cost $${e.costUsd.toFixed(2)}). Sold early at ${cents(e.sale.price)} because ${e.sale.reason}: ended for $${ended.toFixed(2)}, ${gain(net)} after fees (${perContract(net)}).${savedTxt}`;
      if (holdNet !== undefined && holdNet > net && e.sale.reason.startsWith("stop-loss (trend)")) {
        // a trend stop has no width below the price paid: nothing to widen
        next = "It would have won if held: the coin's move against it did not last. The trend stop sells on a move of the strength you set; a stronger setting sells less often.";
      } else if (holdNet !== undefined && holdNet > net && this.kind === "amalgam") {
        next = "It would have won if held: the stop sold a trade the council had right. Its stop is the ordinary one (or your own distance); the council is still scored on how the window ended.";
      } else if (holdNet !== undefined && holdNet > net) {
        const k = this.bump("stop-too-tight");
        next = `It would have won if held: the stop was too sensitive for a trade this late. Before buying, ask whether an ordinary wobble could reach the stop.`;
        if (k >= 2) {
          const to = r2(clamp(p.stopMult * 1.25, 1, 2));
          changes.push(`stop width ×${p.stopMult} → ×${to}`);
          p.stopMult = to;
          next += " Second time: the stop is now wider.";
        } else next += " First time: noted.";
      } else next = "The stop did its job: it cut the loss when the picture changed. Keep the stop.";
    } else {
      const res = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.outcome ? settlementPrice(side, e.outcome) : 0, buyFee: e.feeUsd });
      ended = res.endedForUsd;
      net = res.netUsd;
      good = res.endPrice === 1;
      happened = e.outcome
        ? `Bought ${e.contracts} ${side} at ${cents(e.entry)} (cost $${e.costUsd.toFixed(2)}). The window ended ${e.outcome.toUpperCase()}, so the contract ended for $${ended.toFixed(2)}: ${gain(net)} after fees (${perContract(net)}).`
        : `Bought ${e.contracts} ${side} at ${cents(e.entry)} (cost $${e.costUsd.toFixed(2)}). The result was never reported, so it is not scored.`;
      if (this.kind === "amalgam") {
        // Amalgamation changes nothing here: whom it trusts and how much agreement it needs are learned by its council from every call (see amalgamation.ts)
        const said = (ok: boolean) => e.checks.filter((c) => c.ok === ok && / trade$/.test(c.name)).map((c) => c.name.replace(/ \(trusted.*$/, "")).join(", ") || "nobody";
        next = good ? `It paid ${gain(net)}. The traders that called it a good trade (${said(true)}) gain trust; those that did not (${said(false)}) lose some.` : `It lost. The traders that called it a good trade (${said(true)}) lose trust; those that did not (${said(false)}) gain some. If approvals like this keep losing, it asks for more agreement before buying.`;
      } else if (this.kind === "sniper2") {
        const lo = 0.5, hi = 0.7;
        if (good) {
          next = `It paid ${gain(net)}. The model was ${(e.pSide * 100).toFixed(0)}% sure and the threshold is ${Math.round(p.minP * 100)}%.`;
          if (e.pSide < p.minP + 0.08) {
            const k = this.bump("easy-win");
            if (k >= 3) {
              this.watch.set("easy-win", 0);
              const to = r2(clamp(p.minP - 0.02, lo, hi));
              if (to !== p.minP) { changes.push(`required chance ${Math.round(p.minP * 100)}% → ${Math.round(to * 100)}%`); p.minP = to; next += " Three wins near the threshold: it can ask for a little less."; }
            }
          }
        } else {
          next = `It lost at ${(e.pSide * 100).toFixed(0)}% sure (the threshold was ${Math.round(p.minP * 100)}%): risking ${cents(e.entry)} to win ${cents(1 - e.entry)} needs a higher chance than that to pay.`;
          const k = this.bump("plain-loss");
          if (k >= 2) {
            this.watch.set("plain-loss", 0);
            const to = r2(clamp(p.minP + 0.05, lo, hi));
            if (to !== p.minP) { changes.push(`required chance ${Math.round(p.minP * 100)}% → ${Math.round(to * 100)}%`); p.minP = to; next += " Second loss: the required chance is now higher."; }
          } else next += " First time: noted.";
        }
      } else if (good) next = `Every check held and it paid ${gain(net)}. Keep requiring: ${e.checks.filter((c) => c.ok).slice(0, 3).map((c) => c.name).join("; ")}. Remember the reward was small against the price: ${cents(1 - e.entry)} to win ${cents(e.entry)} at risk.`;
      else {
        const thin = e.favSigma !== null && e.favSigma < 1.6;
        next = `It lost although every check passed. ${thin ? `The crypto was only ${e.favSigma!.toFixed(1)} standard deviations from the line: a bigger distance would have been safer. ` : ""}Before buying next time, remember the risk is ${cents(e.entry)} to make ${cents(1 - e.entry)}: it needs to be right about ${Math.round((e.entry / 1) * 100 + 1)}% of the time to break even, so only buy when the margin is large.`;
        const key = thin ? "thin-distance" : "plain-loss";
        const k = this.bump(key);
        if (k >= 2) {
          if (thin) {
            const to = r2(clamp(p.minFav + 0.25, 1, 3));
            changes.push(`required distance from the line ${p.minFav} → ${to} SD`);
            p.minFav = to;
          } else {
            const to = r2(clamp(p.minP + 0.01, 0.95, 0.99));
            changes.push(`required probability ${Math.round(p.minP * 100)}% → ${Math.round(to * 100)}%`);
            p.minP = to;
          }
          next += " Second time: now applied.";
        } else next += " First time: noted.";
      }
    }
    return { endedForUsd: ended, netUsd: net, netCents: Math.round((net / e.contracts) * 100), how, holdNetUsd: holdNet, happened, next, verdict: good ? "good" : "bad", changes };
  }

  /**
   * Market Player's write-up: the trend it bought, how it sold (take-profit, stop-loss, or what was left before the close) and what holding to the
   * end would have done. It changes no settings here: its target and its stop width are learned by its take-profit from replays.
   */
  private reviewMarket(e: SniperEntry): NonNullable<SniperEntry["result"]> {
    const holdNet = e.outcome ? tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: settlementPrice(e.side, e.outcome), buyFee: e.feeUsd }).netUsd : undefined;
    const per = (net: number) => `${gain(net / e.contracts)} per contract`;
    const t = e.trend;
    const bought = `Bought ${e.contracts} ${e.side} at ${cents(e.entry)} (cost $${e.costUsd.toFixed(2)}) on a trend${t ? `: the coin had ${e.side === "YES" ? "risen" : "fallen"} ${Math.abs(t.move60).toFixed(2)} one-minute moves in 60 s and the contract had risen ${Math.round(t.rise * 100)}¢ in ${t.riseSecs}s` : ""}.`;
    if (!e.sale) {
      // it could not be sold (no bid to sell into, or a real sale that did not fill), so it rode to the settlement after all
      const res = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.outcome ? settlementPrice(e.side, e.outcome) : 0, buyFee: e.feeUsd });
      const happened = e.outcome
        ? `${bought} It could not be sold before the close, so it rode to the end: the window ended ${e.outcome.toUpperCase()} and the contract ended for $${res.endedForUsd.toFixed(2)}: ${gain(res.netUsd)} after fees (${per(res.netUsd)}).`
        : `${bought} It was not sold and the result was never reported, so it is not scored.`;
      return { endedForUsd: res.endedForUsd, netUsd: res.netUsd, netCents: Math.round((res.netUsd / e.contracts) * 100), how: "settled", holdNetUsd: holdNet, happened, next: "It is not meant to hold to the end: this only happens when there is no bid to sell into, or a real sale does not fill.", verdict: res.endPrice === 1 ? "good" : "bad", changes: [] };
    }
    const tp = e.sale.reason.startsWith("take-profit");
    const stop = e.sale.reason.startsWith("stop-loss");
    const pr = tradeProfit({ contracts: e.contracts, buyPrice: e.entry, endPrice: e.sale.price, buyFee: e.feeUsd, sellFee: e.sale.sellFee });
    const net = pr.netUsd;
    const vsHold = holdNet === undefined ? "" : ` The window ended ${e.outcome!.toUpperCase()}: held to the end it would have made ${gain(holdNet)}${holdNet > net ? `, ${gain(holdNet - net)} more than selling` : `, so selling saved ${gain(net - holdNet)}`}.`;
    const sold = tp ? `Its take-profit sold it at ${cents(e.sale.price)}` : stop ? `Its stop-loss sold it at ${cents(e.sale.price)}` : `It had not reached its target, so it sold what was left at ${cents(e.sale.price)} before the close`;
    const happened = `${bought} ${sold}: ended for $${pr.endedForUsd.toFixed(2)}, ${gain(net)} after fees (${per(net)}).${vsHold}`;
    const next = tp
      ? "The trend carried it to its target. Its take-profit learns from every trade whether a nearer or a further target would have paid more."
      : stop
        ? "The trend it bought turned around. Its stop-loss learns from every trade whether a tighter or a wider stop would have lost less."
        : net > 0
          ? "The trend continued, but not as far as its target in the time left: a nearer target would have locked this in sooner."
          : "The trend stalled: it reached neither its target nor its stop in the time left.";
    return { endedForUsd: pr.endedForUsd, netUsd: net, netCents: Math.round((net / e.contracts) * 100), how: tp ? "take-profit" : stop ? "stop" : "time-exit", holdNetUsd: holdNet, happened, next, verdict: net > 0 ? "good" : "bad", changes: [] };
  }

  /** Market Player's "what to think about next time": the trend it saw, what the market then did, and what it does about it. */
  private callLinesMarket(e: SniperEntry): string[] {
    const r = e.result!;
    const t = e.trend;
    const out: string[] = [];
    out.push(`Trend it saw: ${t ? `the coin ${e.side === "YES" ? "rose" : "fell"} ${Math.abs(t.move60).toFixed(2)} one-minute moves in 60 s (${Math.abs(t.move15).toFixed(2)} in the last 15 s) and ${e.side} had risen ${Math.round(t.rise * 100)}¢ in ${t.riseSecs}s` : "not recorded"}; bought ${Math.round(e.secsLeft)}s before the close at ${cents(e.entry)}.`);
    if (e.sale) {
      const moved = Math.round((e.sale.price - e.entry) * 100);
      out.push(`What the market did: ${e.side} went from ${cents(e.entry)} to ${cents(e.sale.price)} (${moved >= 0 ? "+" : ""}${moved}¢) by the time it sold: the trend ${moved > 0 ? "continued" : moved < 0 ? "reversed" : "stalled"}.`);
    }
    if (e.outcome) out.push(`It does not bet on the result, but for the record the window ended ${e.outcome.toUpperCase()}${r.holdNetUsd !== undefined && e.sale ? `: held to the end this trade would have made ${gain(r.holdNetUsd)} instead of ${gain(r.netUsd)}` : ""}.`);
    out.push(`What to do next time: ${r.next}`);
    return out;
  }

  /** Amalgamation's "what to think about next time": its own call, what each trader answered, whether the call was right, and what it does about it. */
  private callLinesAmalgam(e: SniperEntry): string[] {
    const r = e.result!;
    const out: string[] = [];
    const votes = e.checks.filter((c) => / trade$/.test(c.name));
    out.push(`Its own call: ${e.side} at ${Math.round(e.pSide * 100)}%, bought ${Math.round(e.secsLeft)}s before the close at ${cents(e.entry)}.`);
    for (const v of votes) out.push(`${v.name}: ${v.detail}.`);
    if (!e.outcome) {
      out.push("The window's result was never reported, so it cannot be said whether the call was right.");
      return out;
    }
    const right = settlementPrice(e.side, e.outcome) === 1;
    out.push(`Its call (${e.side}) was ${right ? "RIGHT" : "WRONG"}: the window ended ${e.outcome.toUpperCase()}${e.sale ? `, and it was sold before the end at ${cents(e.sale.price)}` : ""}: ${gain(r.netUsd)} after fees.`);
    out.push(`What to do next time: ${r.next}`);
    return out;
  }

  private reviewStop(e: SniperEntry, net: number, hold: number | undefined): NonNullable<NonNullable<SniperEntry["result"]>["stop"]> {
    // the trend stop was in force: it follows the coin's chart, so there is no distance below the price paid to replay or learn
    if (e.stopTrend !== undefined || e.sale?.reason.startsWith("stop-loss (trend)")) {
      const sold = !!e.sale && e.sale.reason.startsWith("stop-loss");
      const tpSold = !!e.sale && e.sale.reason.startsWith("take-profit");
      const head = `The stop-loss followed the coin's trend, not the contract's price${e.stopTrend ? ` (${e.stopTrend} one-minute moves against it in 60 s sells)` : ""}.`;
      const held = hold !== undefined ? ` Holding to the end would have made ${gain(hold)}${hold > net + 0.005 ? ": the stop sold too early here" : ": the stop saved money here"}.` : "";
      const happened = sold ? `${head} The trend turned against it and it sold at ${cents(e.sale!.price)}: ${gain(net)} after fees.${held}` : `${head} ${tpSold ? `Its take-profit sold it first, at ${cents(e.sale!.price)}` : e.sale ? "It was sold another way first" : "The trend never turned that hard against it"}: ${gain(net)} after fees.`;
      const lines: string[] = [];
      if (sold) {
        lines.push(`It stopped out on the trend: bought at ${cents(e.entry)}, the coin's chart moved against it and it sold at ${cents(e.sale!.price)}: ${gain(net)} after fees.`);
        lines.push(hold !== undefined ? `If it had stayed to the end (the window ended ${e.outcome!.toUpperCase()}): ${gain(hold)}. ${hold > net + 0.005 ? `The stop cost ${gain(hold - net)} here, so it was a bad idea on this trade.` : `The stop saved ${gain(net - hold)} here, so it was a good idea on this trade.`}` : "The result was never reported, so it cannot be said whether holding would have been better.");
        lines.push("Edit: none. The trend stop does not use a distance below the price paid, so there is no stop width to change; how strong a move sells it is your setting.");
      }
      return { how: sold ? "stopped" : "not-hit", distCents: null, bestCents: null, bestNetUsd: null, happened, next: "The trend stop has no distance to learn: how strong a move against the position sells it is your setting.", lines };
    }
    if (this.kind === "market") {
      // Market Player's stop is replayed and learned by its take-profit (with its own exits), which also writes the stop lines of the lesson
      const stopSold = !!e.sale && e.sale.reason.startsWith("stop-loss");
      const dist = e.stopBid === null ? null : Math.round((e.entry - e.stopBid) * 100);
      const head = e.stopBid === null ? "No stop-loss was set on this buy." : `The stop-loss was ${dist}¢ below the price paid (sell at ${cents(e.stopBid)}).`;
      const happened = stopSold ? `${head} It sold at ${cents(e.sale!.price)}: ${gain(net)} after fees.` : `${head} ${e.sale ? "It was sold another way before the bid fell that far" : "The bid never fell that far"}: ${gain(net)} after fees.`;
      return { how: e.stopBid === null ? "off" : stopSold ? "stopped" : "not-hit", distCents: dist, bestCents: null, bestNetUsd: null, happened, next: "Its stop width is learned from replays of every trade (see its stop-loss panel).", lines: [] };
    }
    // a sale by the take-profit (Spicy Sniper) came before the stop could matter: the stop was not hit, and other stop distances are not tried
    const tpSold = !!e.sale && e.sale.reason.startsWith("take-profit");
    const how = e.stopBid === null ? "off" : e.sale && !tpSold ? "stopped" : "not-hit";
    const distCents = e.stopBid === null ? null : Math.round((e.entry - e.stopBid) * 100);
    let bestCents: number | null = null;
    let bestNet: number | null = null;
    if (!tpSold && e.outcome && e.samples?.length) {
      const used = distCents ?? 25;
      for (let d = 3; d <= 60; d++) {
        const sb = e.entry - d / 100;
        if (sb <= 0) break;
        const r = simulate({ contracts: e.contracts, entry: e.entry, side: e.side, samples: e.samples, stopBid: sb }, e.outcome, null).netUsd;
        // ties go to the distance closest to the one that was used
        if (bestNet === null || r > bestNet + 1e-9 || (Math.abs(r - bestNet) <= 1e-9 && Math.abs(d - used) < Math.abs((bestCents ?? 0) - used))) { bestNet = r; bestCents = d; }
      }
      const none = simulate({ contracts: e.contracts, entry: e.entry, side: e.side, samples: [], stopBid: null }, e.outcome, null).netUsd;
      if (none > (bestNet ?? -Infinity) + 1e-9) { bestNet = none; bestCents = null; }
    }
    const head = how === "off" ? "No stop-loss was set on this buy." : `The stop-loss was ${distCents}¢ below the price paid (sell at ${cents(e.stopBid!)}).`;
    const held = hold !== undefined ? ` Holding to the end would have made ${gain(hold)}${hold > net + 0.005 ? ": the stop sold too early here" : ": the stop saved money here"}.` : "";
    const happened = how === "stopped" ? `${head} It sold at ${cents(e.sale!.price)}: ${gain(net)} after fees.${held}` : tpSold ? `${head} Its take-profit sold it first, at ${cents(e.sale!.price)}: ${gain(net)} after fees.` : how === "not-hit" ? `${head} The bid never fell that far: ${gain(net)} after fees.` : `${head} ${gain(net)} after fees.`;
    let next: string;
    if (tpSold) next = "Its take-profit sold it before the stop could matter, so no other stop distance is tried on this one.";
    else if (!e.outcome || !e.samples?.length) next = "No result or no price samples were kept for this trade, so no other stop distance could be tried.";
    else if (bestNet !== null && bestNet > net + 0.005) next = bestCents === null ? `With no stop-loss at all it would have made ${gain(bestNet)} instead of ${gain(net)}: this stop did more harm than good on this one.` : `A stop ${bestCents}¢ below the price paid (sell at ${cents(e.entry - bestCents / 100)}) would have made ${gain(bestNet)} instead of ${gain(net)}: ${distCents !== null && bestCents > distCents ? "a wider" : distCents !== null && bestCents < distCents ? "a tighter" : "a"} stop would have paid more. One trade proves little.`;
    else next = `No other stop distance would have beaten this ${gain(net)} on this trade.`;
    const lines: string[] = [];
    if (how === "stopped") {
      lines.push(`It stopped out: bought at ${cents(e.entry)}, the stop was ${distCents}¢ below that (${cents(e.stopBid!)}) and it sold at ${cents(e.sale!.price)}: ${gain(net)} after fees.`);
      lines.push(hold !== undefined ? `If it had stayed to the end (the window ended ${e.outcome!.toUpperCase()}): ${gain(hold)}. ${hold > net + 0.005 ? `The stop cost ${gain(hold - net)} here, so it was a bad idea on this trade.` : `The stop saved ${gain(net - hold)} here, so it was a good idea on this trade.`}` : "The result was never reported, so it cannot be said whether holding would have been better.");
      lines.push(!e.samples?.length || bestNet === null ? "No price samples were kept, so the best stop for this trade cannot be worked out." : bestNet <= net + 0.005 ? `Best stop for this trade: the one it had. No other stop distance would have done better than ${gain(net)}.` : bestCents === null ? `Best stop for this trade: none at all (holding made ${gain(bestNet)}).` : `Best stop for this trade: ${bestCents}¢ below the price paid (sell at ${cents(e.entry - bestCents / 100)}) would have made ${gain(bestNet)} instead of ${gain(net)}.`);
      const applied = e.result?.changes.filter((c) => c.startsWith("stop width")) ?? [];
      const tooTight = hold !== undefined && hold > net;
      lines.push(applied.length ? `Edit applied: ${applied.join("; ")}.` : tooTight ? `Edit: none yet. The stop width (now ×${this.params.stopMult}) widens by ×1.25 (up to ×2) after the second stop that would have won if held; this was number ${this.watch.get("stop-too-tight") ?? 1}.` : "Edit: none. The stop did its job on this trade, so the width stays.");
    }
    if (e.held) lines.push(chartCheckLine(e, net, e.sale ? (tpSold ? `its take-profit sold it at ${cents(e.sale.price)}` : `it sold later at ${cents(e.sale.price)}`) : "the bid came back and it was held to the end", gain));
    return { how, distCents, bestCents, bestNetUsd: bestNet, happened, next, lines };
  }

  /** The win / loss lesson: the pattern it saw, whether its call was right and why, and what to do next time. */
  private callLines(e: SniperEntry): string[] {
    const r = e.result!;
    const p = this.params;
    const out: string[] = [];
    const passed = e.checks.filter((c) => c.ok).map((c) => c.name);
    out.push(`Pattern it saw: ${passed.length ? passed.slice(0, 4).join("; ") : "no check recorded"}; the model was ${Math.round(e.pSide * 100)}% sure of ${e.side}${e.favSigma !== null ? `, the crypto ${e.favSigma.toFixed(1)} standard deviations from the line` : ""}${e.tightest !== null ? `, tightest projection margin $${e.tightest >= 1 ? e.tightest.toFixed(2) : e.tightest.toFixed(4)}` : ""}, bought ${Math.round(e.secsLeft)}s before the close at ${cents(e.entry)}.`);
    if (!e.outcome) {
      out.push("The window's result was never reported, so it cannot be said whether the call was right.");
      return out;
    }
    const right = settlementPrice(e.side, e.outcome) === 1;
    const tpSold = !!e.sale && e.sale.reason.startsWith("take-profit");
    const askP = Math.round(Math.min(p.minP, this.capP) * 100);
    out.push(`Its call (${e.side}) was ${right ? "RIGHT" : "WRONG"}: the window ended ${e.outcome.toUpperCase()}${tpSold ? `, and its take-profit sold it before the end at ${cents(e.sale!.price)}, ${gain(r.netUsd)}` : e.sale ? `, and the stop sold it before the end, ${gain(r.netUsd)}` : `, ${gain(r.netUsd)} after fees`}.`);
    if (right) out.push(tpSold ? `Why it was right: the price stayed on its side of the line${e.favSigma !== null ? ` (it started ${e.favSigma.toFixed(1)} standard deviations clear)` : ""}; the take-profit banked the win at ${cents(e.sale!.price)} before the end.` : e.sale ? "Why it was right: the price stayed on its side of the line to the end. The stop sold a trade the call had right, so the cost was the stop's, not the prediction's (see the stop-loss part above)." : `Why it was right: the price stayed on its side of the line${e.favSigma !== null ? ` (it started ${e.favSigma.toFixed(1)} standard deviations clear)` : ""} and the ${Math.round(e.pSide * 100)}% call held.`);
    else {
      const why: string[] = [];
      if (e.favSigma !== null && e.favSigma < 1.6) why.push(`it was only ${e.favSigma.toFixed(1)} standard deviations from the line, a small move flips that`);
      if (e.secsLeft > 240) why.push(`it bought with ${Math.round(e.secsLeft)}s left, plenty of time for the price to cross`);
      if (e.entry >= 0.9) why.push(`it paid ${cents(e.entry)}, so one miss costs far more than a win makes`);
      if (e.pSide < 0.8) why.push(`the model was only ${Math.round(e.pSide * 100)}% sure, which loses about one in ${Math.max(2, Math.round(1 / Math.max(0.01, 1 - e.pSide)))}`);
      out.push(`Why it was wrong: the price ended on the other side of the line; ${why.length ? why.join("; ") : "nothing in the checks was off, the window simply went the other way"}.${tpSold ? ` Its take-profit had already sold it at ${cents(e.sale!.price)}, so the turn cost it nothing.` : ""}`);
    }
    const suggest = `${e.favSigma !== null && e.favSigma < 1.6 ? `ask for more distance from the line than ${e.favSigma.toFixed(1)} standard deviations (it asks for ${p.minFav.toFixed(2)} now)` : `ask for a higher model chance than ${Math.round(e.pSide * 100)}% (it asks for ${askP}% now)`}`;
    if (!e.sale) out.push(`What to do next time: ${r.next}${r.changes.length ? ` Applied: ${r.changes.join("; ")}.` : ""}`);
    else if (tpSold) out.push(right ? `What to do next time: keep requiring what it required (model ${askP}%+${p.minFav > 0 ? `, ${p.minFav.toFixed(2)}× distance` : ""}); the call was right, and the take-profit only decided when to cash it in.` : `What to do next time: ${suggest}. This is a suggestion only: a trade its take-profit sold does not change those settings by itself, the next loss held to the end of the same kind does.`);
    else if (right) out.push(`What to do next time: keep requiring what it required (model ${askP}%+${p.minFav > 0 ? `, ${p.minFav.toFixed(2)}× distance` : ""}); the prediction was fine, so the lesson is about the stop.`);
    else out.push(`What to do next time: ${suggest}. This is a suggestion only: a stopped trade does not change those settings by itself, the next unstopped loss of the same kind does.`);
    return out;
  }

  summary() {
    const done = this.entries.filter((e) => e.result);
    return { trades: done.length, open: this.entries.filter((e) => e.status === "open").length, wins: done.filter((e) => e.result!.verdict === "good").length, netUsd: done.reduce((a, e) => a + e.result!.netUsd, 0) };
  }

  snapshot() {
    return { summary: this.summary(), params: this.params, defaults: this.defaults, kind: this.kind, entries: this.entries.slice(-30).reverse().map(({ samples, ...e }) => e), persist: { restored: this.restored, savedAt: this.savedAt } };
  }
}
