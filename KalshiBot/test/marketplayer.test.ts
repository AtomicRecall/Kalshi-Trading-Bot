import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { MP, QuoteHistory, chartMove, mayRebuy, sideMid, trendSignal, type Quote, type TrendInput } from "../src/trading/marketplayer.ts";
import { TakeProfit, simulate, MARKET_TP } from "../src/trading/takeprofit.ts";
import { minuteMove } from "../src/analysis/snapshots.ts";
import { Ledger } from "../src/ledger/ledger.ts";
import { Collector } from "../src/data/collector.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const CLOSE = T0 + 380_000;
/** A book with one YES bid and one NO bid (so the YES ask is 1 - the NO bid), fetched at `at`. */
const bk = (bidYes: number, bidNo: number, at: number): OrderBook => ({ yesBids: [{ price: bidYes, size: 500 }], noBids: [{ price: bidNo, size: 500 }], fetchedAt: at });
const quote = (t: number, bidYes: number, askYes: number): Quote => ({ t, bidYes, askYes, bidNo: Math.round((1 - askYes) * 100) / 100, askNo: Math.round((1 - bidYes) * 100) / 100 });

// SYNTHETIC chart feed: 31 minutes of a gentle wiggle (it gives the coin's one-minute move), flat for the last 80 s, then a move of `k60` one-minute
// moves over the last 60 s of which `k15` in the last 15 s (positive = up).
const wig = (t: number) => 100.5 + 0.2 * Math.sin(t / 47_000);
/** The feed's points up to `lastT`, with a move of `d60` (in the coin's price) over the last 60 s of which `d15` in the last 15 s. */
function rawPts(lastT: number, d60: number, d15: number) {
  const flat = wig(lastT - 80_000);
  const pts: { t: number; v: number }[] = [];
  for (let t = lastT - 31 * 60_000; t <= lastT; t += 1000) {
    let v = t < lastT - 80_000 ? wig(t) : flat;
    if (t > lastT - 60_000) v += (d60 - d15) * Math.min(1, (t - (lastT - 60_000)) / 45_000);
    if (t > lastT - 15_000) v += d15 * ((t - (lastT - 15_000)) / 15_000);
    pts.push({ t, v });
  }
  return pts;
}
const UNIT = minuteMove((a, b) => rawPts(T0, 0, 0).filter((p) => p.t >= a && p.t <= b), T0)!;
const feed = (lastT: number, k60: number, k15: number) => {
  const pts = rawPts(lastT, k60 * UNIT, k15 * UNIT);
  return { lastT, slice: (a: number, b = Infinity) => pts.filter((p) => p.t >= a && p.t <= b) };
};

test("the trend rule: every condition has to hold, and the first that fails is the reason", () => {
  const now = T0 + 180_000;
  const q = quote(now, 0.6, 0.62);
  const before = quote(now - 180_000, 0.49, 0.51);
  const ok: TrendInput = { secs: 200, move60: 2.6, move15: 0.8, quote: q, bookAgeMs: 1000, before };
  const v = trendSignal(ok);
  assert.equal(v.buy, true);
  if (v.buy) {
    assert.equal(v.side, "YES");
    assert.equal(v.ask, 0.62);
    assert.ok(Math.abs(v.rise - 0.11) < 1e-9);
    assert.equal(v.riseSecs, 180);
    assert.equal(v.checks.length, 6);
    assert.match(v.reason, /^MARKET PLAYER: 200s left, YES at 62¢\. The coin rose 2\.60 one-minute moves in the last 60 s \(0\.80 in the last 15 s\) and the contract rose \+11¢ in the last 180s: buying the trend\./);
  }
  // a fall buys NO: the NO side of the same book rose when YES fell
  const down = trendSignal({ ...ok, move60: -2.6, move15: -0.8, quote: quote(now, 0.38, 0.4), before: quote(now - 180_000, 0.49, 0.51) });
  assert.equal(down.buy && down.side, "NO");
  const why = (o: Partial<TrendInput>) => { const r = trendSignal({ ...ok, ...o }); assert.equal(r.buy, false); return r.buy ? "" : r.reason; };
  assert.match(why({ secs: 380 }), /not in the last 5 minutes yet \(380s left\)/);
  assert.match(why({ secs: 100 }), /under 2 minutes left/);
  assert.match(why({ move60: null }), /too short or too old/);
  assert.match(why({ move60: 1.4 }), /no strong move: the coin rose 1\.40 one-minute moves in the last 60 s \(needs 2\)/);
  assert.match(why({ move15: 0.1 }), /the move has stopped: only 0\.10 in the last 15 s/);
  assert.match(why({ move15: -0.4 }), /it turned back 0\.40/);
  assert.match(why({ quote: quote(now, 0.3, 0.32), before: quote(now - 180_000, 0.2, 0.22) }), /YES costs only 32¢: it buys between 36¢ and 87¢/);
  assert.match(why({ quote: quote(now, 0.88, 0.9), before: quote(now - 180_000, 0.7, 0.72) }), /YES costs 90¢, above 87¢/);
  assert.match(why({ quote: quote(now, 0.57, 0.62) }), /the spread on YES is 5¢ \(at most 3¢\)/);
  assert.match(why({ before: null }), /no price of this market from about 3 minutes ago/);
  assert.match(why({ before: quote(now - 180_000, 0.58, 0.6) }), /the contract itself is not trending: YES moved \+2¢ in the last 180s \(needs \+5¢\)/);
  // everything says buy, but the prices are 8 s old: ask for a fresh book first
  const stale = trendSignal({ ...ok, bookAgeMs: 8000 });
  assert.equal(stale.buy, false);
  assert.equal(!stale.buy && stale.refresh, true);
  assert.match(!stale.buy ? stale.reason : "", /checking the newest prices/);
});

test("quote history, the chart move, and when a market may be bought again", () => {
  const h = new QuoteHistory();
  for (const [age, bid] of [[400, 0.4], [230, 0.45], [170, 0.5], [60, 0.55], [0, 0.6]] as [number, number][]) h.add("T", quote(T0 - age * 1000, bid, bid + 0.02));
  h.add("T", quote(T0 - 500_000, 0.1, 0.12)); // older than the newest: ignored
  assert.equal(h.of("T").length, 4); // the 400 s old one fell out of the 6 minutes kept
  assert.equal(h.around("T", T0, 180, 120, 240)!.bidYes, 0.5); // 170 s old is closest to 3 minutes
  assert.equal(h.around("T", T0, 180, 120, 160), null);
  assert.equal(sideMid(quote(T0, 0.6, 0.62), "NO"), 0.39);
  h.prune(T0 + 30 * 60_000);
  assert.equal(h.of("T").length, 0);
  // the chart move in one-minute moves; a stretch the feed does not cover is not measured
  const f = feed(T0, 3, 1);
  assert.ok(Math.abs(chartMove(f.slice(T0 - 60_000, T0), T0, 60, UNIT)! - 3) < 0.05);
  assert.ok(Math.abs(chartMove(f.slice(T0 - 15_000, T0), T0, 15, UNIT)! - 1) < 0.05);
  assert.equal(chartMove(f.slice(T0 - 20_000, T0), T0, 60, UNIT), null);
  assert.equal(chartMove(f.slice(T0 - 60_000, T0), T0, 60, null), null);
  // after a take-profit it may come back (a little later, a limited number of times); after a stop-loss or a sale before the close it does not
  assert.equal(mayRebuy(0, null, T0).ok, true);
  assert.match(mayRebuy(1, { at: T0 - 5000, reason: "take-profit: x" }, T0).why, /took a profit here 5s ago: it waits 20s/);
  assert.equal(mayRebuy(1, { at: T0 - 25_000, reason: "take-profit: x" }, T0).ok, true);
  assert.match(mayRebuy(MP.maxBuys, { at: T0 - 25_000, reason: "take-profit: x" }, T0).why, /bought this market 3 times/);
  assert.match(mayRebuy(1, { at: T0 - 90_000, reason: "stop-loss: x" }, T0).why, /its stop-loss sold this market/);
  assert.match(mayRebuy(1, { at: T0 - 90_000, reason: "time exit: x" }, T0).why, /sold this market before the close/);
});

test("Market Player's take-profit rules: replays sell what is left before the close, the stop is a flat 10¢, the target is capped at 99¢", () => {
  const e = { contracts: 10, entry: 0.62, side: "YES" as const, stopBid: 0.52, samples: [[190, 0.63], [120, 0.66], [58, 0.64], [10, 0.99]] as [number, number][] };
  const out = simulate(e, "yes", 10, MARKET_TP); // target 72¢ never reached: sold at 64¢ with under a minute left
  assert.equal(out.how, "time-exit");
  assert.ok(Math.abs(out.netUsd - (10 * 0.02 - 0.17 - 0.17)) < 0.011);
  assert.equal(simulate(e, "yes", 4, MARKET_TP).how, "take-profit"); // a 66¢ target was reached with 2 minutes left
  assert.equal(simulate({ ...e, samples: [[190, 0.5], [58, 0.64]] }, "yes", 10, MARKET_TP).how, "stop-loss");
  assert.equal(simulate(e, "yes", 10).how, "held"); // Paper's rules: no sale before the close
  const tp = new TakeProfit(null, () => T0, MARKET_TP);
  assert.equal(tp.levelCents(), 10);
  assert.ok(Math.abs(tp.targetFor(0.62, 200)! - 0.72) < 1e-9);
  assert.ok(Math.abs(tp.targetFor(0.95)! - 0.99) < 1e-9);
  assert.equal(tp.baseStopWidth(0.62), 0.1);
  assert.deepEqual(tp.stopSnapshot().example.map((x) => x.cents), [10, 10, 10]);
  assert.throws(() => tp.set({ manualCents: 50 }), /between 2 and 40/);
  // a buy sold before the close is written up with what another target would have done
  const x = tp.open({ at: T0, mode: "paper", asset: "BTC", ticker: "W", side: "YES", contracts: 10, entry: 0.62, secsLeft: 200, closeMs: T0 + 200_000, stopBid: 0.52, levelCents: 10 });
  x.samples = [[190, 0.63], [120, 0.66], [58, 0.64]];
  tp.exited("W", "time-exit", 0.64, T0 + 142_000);
  assert.equal(tp.tick(T0 + 300_000, () => "yes"), 1);
  assert.equal(x.result!.how, "time-exit");
  assert.match(x.result!.happened, /never reached the target \(the bid peaked \+4¢ from the price paid\), so it sold what was left at 64¢ before the close/);
  const les = tp.lessonFor(T0, "W")!;
  assert.equal(les.stop.length, 0);
  assert.match(les.tp.join(" "), /It never reached its take-profit: the target was \+10¢ \(sell at 72¢\) and the bid peaked \+4¢/);
  assert.match(les.tp.join(" "), /Best target for this trade: \+4¢ would have made/);
});

/** One coin's market for the Trader: its signal, its book and its chart are set by the test as time goes by. */
function rig(extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mp-"));
  const st = { now: T0, result: null as "yes" | "no" | null, refreshes: 0 };
  const a = {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.6, headline: "x", detail: [], secondsToClose: 380, edge: null, edgeNote: "", favSigma: 1, sd: 0.1, price0: 100.5 },
      projection: null,
      contract: { strikeGraph: 100, market: { ticker: "T-MP", closeTime: new Date(CLOSE).toISOString(), openTime: new Date(CLOSE - 900_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { book: bk(0.49, 0.49, T0), bookFor() { return this.book; }, series: feed(T0, 0, 0), refreshBook: async () => { st.refreshes++; return true; } },
  } as any;
  const mk = () => new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "mj.json"), sniper: "market", takeProfit: true, takeProfitPath: join(dir, "tp.json"), dipGuard: true, officialResult: () => st.result, now: () => st.now, ...extra });
  const tr = mk();
  /** Move the clock to `t` seconds after the start, set the prices and the chart's last move, and run one tick. */
  const step = async (t: number, bidYes: number, bidNo: number, k60 = 0, k15 = 0, bookAgeMs = 0) => {
    st.now = T0 + t * 1000;
    a.engine.signal.secondsToClose = (CLOSE - st.now) / 1000;
    a.collector.book = bk(bidYes, bidNo, st.now - bookAgeMs);
    a.collector.series = feed(st.now, k60, k15);
    if (tr.client) await tr.refreshAccount();
    await tr.tick();
    await new Promise((r) => setTimeout(r, 5));
  };
  return { tr, a, st, dir, mk, step, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("Market Player buys the trend, takes its profit, may buy the same market again, and stays out after its stop-loss", async () => {
  const r = rig();
  const { tr, step, st } = r;
  try {
    tr.setMode("paper");
    await step(0, 0.49, 0.49);
    assert.equal(tr.log.length, 0);
    assert.match(tr.plan[0].reason, /not in the last 5 minutes yet \(380s left\)/);
    // 3 minutes later: the coin rose 3 one-minute moves in 60 s (still rising) and YES went from 50¢ to 61¢: it buys (the dip guard does not stop it)
    await step(180, 0.6, 0.38, 3, 1);
    assert.equal(tr.log.length, 1);
    assert.equal(tr.log[0].filled, 158); // 10% of its $1,000 at 62¢ + 1¢
    assert.equal(tr.log[0].avgPrice, 0.62);
    assert.match(tr.log[0].note, /^PAPER \(stop-loss at 52¢, take-profit at 72¢, what is left is sold 60s before the close\): MARKET PLAYER: 200s left, YES at 62¢/);
    assert.match(tr.log[0].note, /Stake \$100\.00, 10% of its account\. Take-profit at 72¢\. Stop-loss at 52¢\. Whatever is left is sold 60s before the close\./);
    const g = tr.guards.get("T-MP")!;
    assert.deepEqual([g.contracts, g.stopBid, g.tp, g.exitSecs, g.thesis], [158, 0.52, true, 60, undefined]);
    assert.equal(tr.snj.kind, "market");
    assert.match(tr.snj.entries[0].exitPlan!, /Take-profit at 72¢/);
    assert.ok(Math.abs(tr.snj.entries[0].trend!.rise - 0.11) < 1e-9);
    assert.equal(tr.positions().find((p: any) => p.phase === "open").stop.exitSecs, 60);
    // while it holds the market it does not buy more of it, however strong the move
    await step(182, 0.6, 0.38, 3, 1);
    assert.equal(tr.log.length, 1);
    assert.match(tr.plan[0].reason, /holding 158 YES bought at 62¢/);
    // the bid reaches the target: sold, the profit taken; it does not buy again straight away
    await step(195, 0.72, 0.26);
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^take-profit: the bid reached 72¢ \(bought at 62¢, target 72¢\)/);
    assert.ok(tr.sells[0].pnlUsd > 10);
    assert.match(tr.plan[0].reason, /took a profit here 0s ago: it waits 20s/);
    // a new strong move 25 s later, the contract still far above 3 minutes ago: it buys the same market again
    await step(220, 0.74, 0.24, 3, 1);
    assert.equal(tr.log.length, 2);
    assert.equal(tr.log[1].avgPrice, 0.76);
    assert.equal(tr.guards.get("T-MP")!.stopBid, 0.66);
    // two rounds of one market: the first is a finished (sold) position, the second is the open one; the ledger agrees
    const pos = tr.positions();
    assert.equal(pos.length, 2);
    assert.deepEqual(pos.map((p: any) => [p.phase, p.contracts]), [["open", 129], ["settled", 158]]);
    assert.equal(pos[1].sold.kind, "take-profit");
    const led = new Ledger("demo", r.dir, "http://127.0.0.1:1", undefined, "t.jsonl", "lr.json").entries(st.now);
    assert.equal(led.length, 2);
    assert.deepEqual(led.map((e) => [e.contracts, !!e.sold]), [[129, false], [158, true]]);
    assert.ok(led[1].pnlUsd! > 10);
    // the trend turns: the bid falls under the stop while the chart keeps falling. Sold, and that market is left alone for the rest of the window
    await step(240, 0.6, 0.38, -2, -1.5);
    assert.equal(tr.sells.length, 2);
    assert.match(tr.sells[1].reason, /^stop-loss: the bid fell to 60¢ \(bought at 76¢, stop at 66¢\); the chart is still moving against it/);
    assert.equal(tr.sells[1].contracts, 129);
    assert.equal(tr.guards.size, 0);
    assert.match(tr.plan[0].reason, /its stop-loss sold this market: it leaves it alone/);
    await step(250, 0.6, 0.38, 3, 1);
    assert.equal(tr.log.length, 2);
    // after the close both rounds are written up: what the trend did, and what holding would have done
    st.result = "yes";
    await step(390, 0.99, 0.01);
    const [e1, e2] = tr.snj.entries;
    assert.equal(e1.result!.how, "take-profit");
    assert.equal(e1.result!.verdict, "good");
    assert.match(e1.result!.happened, /on a trend: the coin had risen \d\.\d\d one-minute moves in 60 s and the contract had risen 11¢ in 180s\. Its take-profit sold it at 72¢/);
    assert.match(e1.result!.happened, /held to the end it would have made/);
    assert.match(e1.result!.call!.join(" "), /Trend it saw: the coin rose \d\.\d\d one-minute moves in 60 s .* YES went from 62¢ to 72¢ \(\+10¢\) by the time it sold: the trend continued/);
    assert.equal(e2.result!.how, "stop");
    assert.equal(e2.result!.verdict, "bad");
    assert.equal(e2.result!.stop!.how, "stopped");
    assert.deepEqual(e2.result!.changes, []); // it changes no settings in the journal: its stop and target are learned by its take-profit
    assert.equal(tr.snj.params.stopMult, 1);
    assert.deepEqual(tr.tp!.entries.map((x) => x.result!.how), ["take-profit", "stop-loss"]);
    assert.match(tr.tp!.lessonFor(tr.tp!.entries[1].at, "T-MP")!.stop.join(" "), /It stopped out: bought at 76¢, the stop was 10¢ below that \(66¢\) and it sold at 60¢/);
  } finally { r.done(); }
});

test("Market Player never rides into the settlement: what is left is sold a minute before the close, and a restart keeps that", async () => {
  const r = rig();
  const { tr, step, st } = r;
  try {
    tr.setMode("paper");
    await step(0, 0.49, 0.49);
    await step(180, 0.6, 0.38, 3, 1);
    assert.equal(tr.log.length, 1);
    // a restart between the buy and the sale: the position is guarded again, with its stop, its target and its sale before the close
    const again = r.mk();
    const g = again.guards.get("T-MP")!;
    assert.deepEqual([g.contracts, g.stopBid, g.tp, g.exitSecs], [158, 0.52, true, 60]);
    // neither the target (72¢) nor the stop (52¢) is reached; 61 s before the close it still holds, at 60 s it sells
    await step(319, 0.64, 0.34);
    assert.equal(tr.sells.length, 0);
    await step(320, 0.64, 0.34);
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^time exit: 60s before the close it sells what is left at 64¢ \(bought at 62¢\)/);
    assert.ok(tr.sells[0].pnlUsd < 0 && tr.sells[0].pnlUsd > -3); // +2¢ a contract, less than the two fees
    assert.equal(tr.tp!.entries[0].exit!.kind, "time-exit");
    assert.equal(tr.positions()[0].sold.kind, "sold");
    assert.match(tr.plan[0].reason, /sold this market before the close: not bought again/);
    st.result = "yes";
    await step(390, 0.99, 0.01);
    const e = tr.snj.entries[0];
    assert.equal(e.result!.how, "time-exit");
    assert.match(e.result!.happened, /It had not reached its target, so it sold what was left at 64¢ before the close/);
    assert.match(e.result!.next, /The trend stalled/);
    assert.equal(tr.tp!.entries[0].result!.how, "time-exit");
    assert.match(tr.tp!.lessonFor(e.at, "T-MP")!.tp.join(" "), /It never reached its take-profit/);
  } finally { r.done(); }
});

test("Market Player asks for fresh prices before it buys, and is guarded even with its stop-loss and take-profit switched off", async () => {
  const r = rig();
  const { tr, step, st } = r;
  try {
    tr.setStopLoss(false);
    tr.tp!.set({ on: false });
    tr.setMode("paper");
    await step(0, 0.49, 0.49);
    await step(180, 0.6, 0.38, 3, 1, 8000); // everything says buy, but the book is 8 s old
    assert.equal(tr.log.length, 0);
    assert.equal(st.refreshes, 1);
    assert.match(tr.plan[0].reason, /strong move toward YES: checking the newest prices before buying/);
    await step(181, 0.6, 0.38, 3, 1);
    assert.equal(tr.log.length, 1);
    assert.match(tr.log[0].note, /^PAPER \(what is left is sold 60s before the close\): MARKET PLAYER/);
    assert.match(tr.log[0].note, /No take-profit \(switched off\)\. No stop-loss \(switched off\)\. Whatever is left is sold 60s before the close\./);
    const g = tr.guards.get("T-MP")!;
    assert.deepEqual([g.noStop, g.tp, g.exitSecs], [true, undefined, 60]);
    await step(250, 0.3, 0.68, -3, -1); // the bid collapses: no stop, so it holds
    assert.equal(tr.sells.length, 0);
    await step(321, 0.3, 0.68);
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^time exit/);
  } finally { r.done(); }
});

test("Market Player with real money: the buy is guarded the same way and the sale before the close sells only what it bought", async () => {
  const r = rig();
  const { tr, step, st } = r;
  try {
    const placed: any[] = [];
    const sold: any[] = [];
    let bought = 0;
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: st.now }),
      netYesPosition: async () => bought,
      placeBuy: async (o: any) => { bought = o.contracts; placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: 0.62, feePaid: 0.01, raw: {} }; },
      placeSell: async (o: any) => { sold.push(o); return { orderId: "s1", filled: o.contracts, avgPrice: 0.64, feePaid: 0.01, raw: {} }; },
    };
    tr.setClient(client);
    tr.setMode("live");
    await step(0, 0.49, 0.49);
    await step(180, 0.6, 0.38, 3, 1);
    assert.equal(placed.length, 1);
    assert.equal(placed[0].contracts, 31); // 10% of the $200 account at 63¢ a contract
    assert.match(tr.log.at(-1)!.note, /^LIVE \(stop-loss at 52¢, take-profit at 72¢, what is left is sold 60s before the close\): MARKET PLAYER/);
    const g = tr.guards.get("T-MP")!;
    assert.deepEqual([g.mode, g.exitSecs, g.tp], ["live", 60, true]);
    await step(320, 0.64, 0.34);
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(sold.length, 1);
    assert.equal(sold[0].contracts, 31);
    assert.equal(sold[0].minPrice, 0.59); // a few cents under the 64¢ bid
    assert.match(tr.sells[0].reason, /^time exit/);
    assert.equal(tr.guards.size, 0);
    assert.equal(tr.tp!.entries[0].exit!.kind, "time-exit");
  } finally { r.done(); }
});

test("the collector can refresh just the order book: stored and announced, never two at once, never a closed or an old market's", async () => {
  let calls = 0;
  let release: (() => void) | null = null;
  const client: any = { orderbook: async (t: string) => { calls++; if (release === null) await new Promise<void>((res) => { release = res; }); return { yesBids: [{ price: 0.5, size: 1 }], noBids: [], fetchedAt: Date.now(), ticker: t }; } };
  const c = new Collector(client, { pollMs: 1000, marketPollMs: 15_000, staleAfterMs: 20_000, backfillHours: 0, keepHours: 1 });
  const market = (ticker: string, closesInMs: number) => ({ ticker, eventTicker: "E", closeTime: new Date(Date.now() + closesInMs).toISOString(), openTime: new Date(Date.now() - 60_000).toISOString(), strike: 1 }) as any;
  assert.equal(await c.refreshBook(), false); // no market yet
  c.market = market("A", 100_000);
  let announced = 0;
  c.on("market", () => announced++);
  const first = c.refreshBook();
  assert.equal(await c.refreshBook(), false); // one is already in flight
  release!();
  assert.equal(await first, true);
  assert.deepEqual([calls, announced, c.bookTicker], [1, 1, "A"]);
  assert.ok(c.bookFor("A"));
  // the market rolls over while a request is out: the old market's book is not kept
  release = null;
  const second = c.refreshBook();
  await new Promise((res) => setTimeout(res, 5));
  c.market = market("B", 100_000);
  release!();
  assert.equal(await second, false);
  assert.equal(c.bookTicker, "A");
  c.market = market("C", -1000); // already closed
  assert.equal(await c.refreshBook(), false);
});
