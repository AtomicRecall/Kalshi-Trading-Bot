import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { WINDOW_MS, windowEnd, windowGate } from "../src/windowclock.ts";
import { tradeProfit } from "../src/ledger/profit.ts";
import { orderFee } from "../src/kalshi/fees.ts";
import type { OrderBook } from "../src/types.ts";

// 22:13:20 UTC: the window ends at 22:15:00, 100 s later
const T0 = Date.UTC(2026, 0, 5, 22, 13, 20);
const END = windowEnd(T0);
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });

test("the shared 15-minute clock: a market is tradable only while it is the current window's market", () => {
  assert.equal(END - T0, 100_000);
  assert.equal(windowGate(T0, END), null);
  assert.equal(windowGate(T0, END + 2000), null); // a couple of seconds of slack in Kalshi's close time
  assert.match(windowGate(END + 5000, END)!, /previous window/); // 5 s after the boundary the old market is still loaded
  assert.match(windowGate(T0, END + WINDOW_MS)!, /later window/);
  assert.match(windowGate(T0, NaN)!, /no close time/);
});

function asset(o: { closeMs: number; bk: OrderBook; lastT?: number; issuedAt?: number; series?: { t: number; v: number }[] }) {
  return {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.985, headline: "x", detail: [], secondsToClose: (o.closeMs - T0) / 1000, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, issuedAt: o.issuedAt ?? T0, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 100, med: 100.6, lo: 100.5, hi: 100.7, xlo: 100.4, xhi: 100.8 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-W", closeTime: new Date(o.closeMs).toISOString(), openTime: new Date(o.closeMs - WINDOW_MS).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => o.bk, series: { lastT: o.lastT ?? T0, slice: () => o.series ?? [] } },
  } as any;
}
const mk = (a: any, extra: Record<string, unknown> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "cons-"));
  const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniper: "sniper", windowClock: true, dipGuard: true, now: () => T0, ...extra });
  tr.setMode("paper");
  return { tr, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const good = book([[0.88, 500]], [[0.09, 500]]);

test("a trader does not think about a market that is not the current window's: it waits for the new one", async () => {
  const stale = mk(asset({ closeMs: END - WINDOW_MS, bk: good })); // the previous window's market is still loaded
  try {
    await stale.tr.tick();
    assert.equal(stale.tr.log.length, 0);
    assert.match(stale.tr.plan[0].reason, /previous window/);
  } finally { stale.done(); }
  const fresh = mk(asset({ closeMs: END, bk: good }));
  try {
    await fresh.tr.tick();
    assert.equal(fresh.tr.log.length, 1); // the current window's market is traded normally
  } finally { fresh.done(); }
});

test("a dip is not free profit: a projection that lags the price, or a price still moving, delays the buy until the next projection", async () => {
  const lag = mk(asset({ closeMs: END, bk: good, issuedAt: T0 - 6000 })); // projection 6 s older than the newest price
  try {
    await lag.tr.tick();
    assert.equal(lag.tr.log.length, 0);
    assert.match(lag.tr.plan[0].reason, /behind the price: waiting for the next projection/);
  } finally { lag.done(); }
  // the price fell 0.4 (4 model sd) 10 s ago and has not settled; the projection predates the low
  const moving = [{ t: T0 - 20_000, v: 100.9 }, { t: T0 - 12_000, v: 100.5 }, { t: T0 - 6000, v: 100.55 }, { t: T0 - 2000, v: 100.45 }, { t: T0, v: 100.5 }];
  const m1 = mk(asset({ closeMs: END, bk: good, series: moving }));
  try {
    await m1.tr.tick();
    assert.equal(m1.tr.log.length, 0);
    assert.match(m1.tr.plan[0].reason, /still moving|sudden move/);
  } finally { m1.done(); }
  // settled after the dip and a projection issued afterwards: the buy goes ahead
  const settled = [{ t: T0 - 20_000, v: 100.9 }, { t: T0 - 14_000, v: 100.5 }, { t: T0 - 6000, v: 100.5 }, { t: T0 - 2000, v: 100.5 }, { t: T0, v: 100.5 }];
  const m2 = mk(asset({ closeMs: END, bk: good, series: settled, issuedAt: T0 - 500 }));
  try {
    await m2.tr.tick();
    assert.equal(m2.tr.log.length, 1);
  } finally { m2.done(); }
});

test("a loss is the cost of everything: contracts × price + the Kalshi fee", () => {
  const n = 20;
  const p = 0.93;
  const fee = orderFee(n, p);
  const lost = tradeProfit({ contracts: n, buyPrice: p, endPrice: 0, buyFee: fee });
  assert.ok(Math.abs(lost.netUsd + (n * p + fee)) < 1e-9);
  assert.ok(lost.netUsd < -n * p); // more than the contracts alone
});

test("shared options: risk level and 'only buy when profit is expected' set on one trader carry to the others through the same setters", () => {
  const dir = mkdtempSync(join(tmpdir(), "opt-"));
  try {
    const mkT = (name: string, s: "sniper" | "sniper2" | undefined) => new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, name + ".jsonl"), now: () => T0, ...(s ? { sniper: s } : {}) });
    const a = mkT("a", undefined);
    const b = mkT("b", "sniper");
    const c = mkT("c", "sniper2");
    a.setRisk("aggressive");
    a.setRequireEdge(false);
    for (const t of [b, c]) { t.setRisk(a.savedCfg.risk); t.setRequireEdge(a.savedCfg.requireEdge); }
    assert.equal(b.cfg.risk, "aggressive");
    assert.equal(c.savedCfg.requireEdge, false);
    a.setStopLoss(false);
    assert.equal(a.savedCfg.stopLoss, false);
    assert.equal(c.savedCfg.stopLoss, true); // Sniper 2 keeps its own stop
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("copy a paper trade with real money: exactly the same contract (never another coin or market), cut to the cash; one buy, never a sell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "copy-"));
  try {
    const mkA = (ticker: string, bk: OrderBook) => {
      const a = asset({ closeMs: END, bk });
      a.engine.contract.market.ticker = ticker;
      return a;
    };
    const assets: Record<string, any> = {
      BTC: mkA("T-A", book([[0.88, 500]], [[0.09, 500]])), // YES ask 91¢
      ETH: mkA("T-B", book([[0.2, 500]], [[0.3, 500]])), // YES ask 70¢: the cheapest
    };
    const placed: any[] = [];
    let cash = 500;
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: cash, positions: [], resting: [], fetchedAt: T0 }),
      netYesPosition: async () => 0,
      placeBuy: async (o: any) => { placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: o.limitPrice - 0.03, feePaid: 0.01, raw: {} }; },
    };
    let ml = false;
    const tr = new Trader({ getAsset: (s: string) => assets[s], listAssets: () => ["BTC", "ETH"], env: "demo", logPath: join(dir, "t.jsonl"), learning: () => ml, now: () => T0 });
    await assert.rejects(tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, false), /connect your Kalshi API key/);
    tr.setClient(client);
    ml = true;
    await assert.rejects(tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, false), /Machine Learning mode is on/);
    ml = false;
    // the same contract is open: a preview changes nothing, then one buy of that contract
    const p = await tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, false);
    assert.equal(p.kind, "exact");
    assert.equal(p.ticker, "T-A");
    assert.equal(p.contracts, 10);
    assert.equal(placed.length, 0);
    const done: any = await tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, true);
    assert.equal(placed.length, 1);
    assert.equal(placed[0].ticker, "T-A");
    assert.equal(placed[0].side, "YES");
    assert.equal(done.result.filled, 10);
    assert.equal(tr.log.at(-1)!.mode, "live");
    assert.match(tr.log.at(-1)!.note, /COPY of a paper trade \(exact, stop-loss at \d+¢\)/);
    // ETH's YES is cheaper, but a copy of BTC's contract never buys it: a copy of ETH's buys ETH's
    const eth: any = await tr.copyReal({ ticker: "T-B", side: "YES", contracts: 10 }, true);
    assert.equal(eth.ticker, "T-B");
    assert.equal(eth.asset, "ETH");
    assert.equal(placed.at(-1).ticker, "T-B");
    // the same side of the same market: a NO copy buys NO
    const no: any = await tr.copyReal({ ticker: "T-A", side: "NO", contracts: 5 }, false);
    assert.equal(no.ticker, "T-A");
    assert.equal(no.side, "NO");
    // that contract's window is over: nothing is bought, and it says why (it used to buy the cheapest other contract)
    await assert.rejects(tr.copyReal({ ticker: "OLD-WINDOW", side: "YES", contracts: 10 }, true), /no longer open.*Nothing was bought/);
    assert.equal(placed.length, 2);
    // nobody selling that side of that market: nothing is bought, even though another coin has an offer
    assets.BTC.collector.bookFor = () => book([], [[0.09, 500]]); // no YES bids, so nobody sells NO
    await assert.rejects(tr.copyReal({ ticker: "T-A", side: "NO", contracts: 5 }, true), /nobody is selling NO on BTC.*Nothing was bought/);
    assert.equal(placed.length, 2);
    assets.BTC.collector.bookFor = () => book([[0.88, 500]], [[0.09, 500]]);
    // the cash limits the size
    cash = 20;
    const small = await tr.copyReal({ ticker: "T-A", side: "YES", contracts: 100 }, false);
    assert.ok(small.contracts >= 1 && small.contracts < 100 && small.estCostUsd + small.estFeeUsd <= 20);
    cash = 0.5;
    await assert.rejects(tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, false), /not enough cash/);
    // an account holding the other side is never reduced
    cash = 500;
    client.netYesPosition = async () => -3;
    await assert.rejects(tr.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, true), /would reduce it/);
    assert.equal(placed.length, 2);
    // under 10 s left in its window: too late
    client.netYesPosition = async () => 0;
    const late = new Trader({ getAsset: (s: string) => assets[s], listAssets: () => ["BTC", "ETH"], env: "demo", logPath: join(dir, "t2.jsonl"), now: () => END - 8000 });
    late.setClient(client);
    await assert.rejects(late.copyReal({ ticker: "T-A", side: "YES", contracts: 10 }, true), /closes in 8s: too late to copy/);
    assert.equal(placed.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
