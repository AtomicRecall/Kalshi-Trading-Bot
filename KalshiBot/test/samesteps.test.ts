import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { OrderLatency, DEFAULT_ORDER_MS } from "../src/trading/latency.ts";
import { assessEdge } from "../src/kalshi/liquidity.ts";
import type { OrderBook } from "../src/types.ts";

const book = (no: [number, number][], at: number): OrderBook => ({ yesBids: [], noBids: no.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price), fetchedAt: at });

/** One market whose order book changes to `after` when the bot asks Kalshi for a new one (what a real order would meet on arrival). */
function market(t: () => number, after: (at: number) => OrderBook) {
  let bk = book([[0.56, 500]], t()); // YES for sale at 44¢, deep
  const edge = assessEdge(0.8, bk, "YES", 5, 300);
  let asked = 0;
  return {
    asked: () => asked,
    asset: {
      engine: { signal: { lean: "UP", side: "YES", p: 0.8, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note }, contract: { market: { ticker: "T-BTC" } } },
      collector: {
        bookFor: (x: string) => (x === "T-BTC" ? bk : null),
        refreshBook: async () => {
          asked++;
          bk = after(t() + 1);
          return true;
        },
      },
    } as any,
  };
}

const latency = (ms: number) => ({ typicalMs: () => ms, note: () => {}, measured: 3 });

test("paper buys wait as long as a real order and fill against the order book of the moment they arrive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "samesteps-"));
  try {
    const t = 1_700_000_000_000;
    const mk = market(() => t, (at) => book([[0.56, 500]], at)); // the price is still there on arrival
    const tr = new Trader({ getAsset: () => mk.asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "a.jsonl"), now: () => t, orderLatency: latency(120) });
    tr.setMode("paper");
    const t0 = Date.now();
    await tr.tick();
    assert.ok(Date.now() - t0 >= 110, "it waited like a real order");
    assert.equal(mk.asked(), 1); // and looked at the book again on arrival
    assert.equal(tr.log.length, 1);
    assert.equal(tr.log[0].status, "filled");
    assert.match(tr.log[0].note, /order took \d+ ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper buys nothing when the price moved away while the order was on its way, as a real order would", async () => {
  const dir = mkdtempSync(join(tmpdir(), "samesteps-"));
  try {
    const t = 1_700_000_000_000;
    const mk = market(() => t, (at) => book([[0.3, 500]], at)); // by arrival YES costs 70¢, above the limit
    const tr = new Trader({ getAsset: () => mk.asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "b.jsonl"), now: () => t, orderLatency: latency(40) });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1);
    assert.equal(tr.log[0].status, "nofill");
    assert.equal(tr.log[0].filled, 0);
    assert.match(tr.log[0].note, /nothing was for sale/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a measured order time (tests, old setups) paper still fills at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "samesteps-"));
  try {
    const t = 1_700_000_000_000;
    const mk = market(() => t, (at) => book([[0.3, 500]], at));
    const tr = new Trader({ getAsset: () => mk.asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "c.jsonl"), now: () => t });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(mk.asked(), 0);
    assert.equal(tr.log[0].status, "filled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the order time is the median of the recent real orders, kept across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "latency-"));
  try {
    const p = join(dir, "order-latency.json");
    const l = new OrderLatency(p);
    assert.equal(l.typicalMs(), DEFAULT_ORDER_MS);
    for (const ms of [200, 900, 250, 300, 1]) l.note(ms); // 1 ms is not a real round trip: ignored
    assert.equal(l.measured, 4);
    assert.equal(l.typicalMs(), 300);
    assert.equal(new OrderLatency(p).typicalMs(), 300);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("just switched on, Default does not buy what was already a buy; it waits for a fresh setup or the next window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fresh-"));
  try {
    const t = 1_700_000_000_000;
    let ticker = "T-BTC";
    let bk = book([[0.56, 500]], t); // YES for sale at 44¢: a buy
    const edge = assessEdge(0.8, bk, "YES", 5, 300);
    const asset = {
      engine: { signal: { lean: "UP", side: "YES", p: 0.8, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note }, contract: { market: { get ticker() { return ticker; } } } },
      collector: { bookFor: (x: string) => (x === ticker ? bk : null) },
    } as any;
    const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "f.jsonl"), now: () => t, freshStart: true });
    await tr.tick(); // planning while off: it would buy
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 0); // already a buy when switched on: not bought
    assert.equal(tr.plan[0].step, "fresh");
    // the setup goes away (nobody sells YES), then comes back: a fresh setup, bought
    bk = book([], t);
    await tr.tick();
    bk = book([[0.56, 500]], t);
    await tr.tick();
    assert.equal(tr.log.length, 1);
    // switched off and on again, then the next window's market: bought at once (only what was there at the switch waits)
    tr.setMode("off");
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1);
    ticker = "T-BTC-NEXT";
    await tr.tick();
    assert.equal(tr.log.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
