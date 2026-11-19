import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOrderbook, resolveApiBase, startEnvFor, KalshiClient, KALSHI_ENVS } from "../src/kalshi/client.ts";
import { askLadder, fillCost, assessLiquidity, assessEdge } from "../src/kalshi/liquidity.ts";
import type { OrderBook } from "../src/types.ts";

// Shape copied from a real demo-api response (values synthetic): bids only, ascending.
const realShape = { orderbook_fp: { no_dollars: [["0.0600", "20.00"], ["0.1000", "19.00"], ["0.5600", "14.00"]], yes_dollars: [] } };

const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({
  yesBids: yes.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  noBids: no.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  fetchedAt: 0,
});

test("order book parsing: dollar format, legacy cent format, best bid first, junk dropped", () => {
  const b = parseOrderbook(realShape, 5);
  assert.deepEqual(b.noBids.map((l) => l.price), [0.56, 0.1, 0.06]);
  assert.equal(b.yesBids.length, 0);
  assert.equal(b.fetchedAt, 5);
  const legacy = parseOrderbook({ orderbook: { yes: [[40, 10], [41, 5]], no: null } });
  assert.deepEqual(legacy.yesBids, [{ price: 0.41, size: 5 }, { price: 0.4, size: 10 }]);
  assert.equal(legacy.noBids.length, 0);
  assert.equal(parseOrderbook({ orderbook_fp: { yes_dollars: [["0.5", "0"], ["x", "3"], ["0.4", "2"]], no_dollars: [] } }).yesBids.length, 1);
  assert.throws(() => parseOrderbook({ nope: 1 }), /not recognised/);
});

test("buying YES lifts NO bids: ask = 1 - NO bid, cheapest first; buying NO lifts YES bids", () => {
  const b = book([[0.4, 30]], [[0.56, 14], [0.5, 100]]);
  assert.deepEqual(askLadder(b, "YES"), [{ price: 0.44, size: 14 }, { price: 0.5, size: 100 }]);
  assert.deepEqual(askLadder(b, "NO"), [{ price: 0.6, size: 30 }]);
});

test("fill cost walks the book and reports slippage and partial fills", () => {
  const lad = [{ price: 0.44, size: 14 }, { price: 0.5, size: 100 }];
  const f = fillCost(lad, 20);
  assert.equal(f.fully, true);
  assert.ok(Math.abs(f.avgPrice! - (14 * 0.44 + 6 * 0.5) / 20) < 1e-9);
  assert.ok(Math.abs(f.slippage! - (f.avgPrice! - 0.44)) < 1e-12);
  const part = fillCost([{ price: 0.44, size: 3 }], 10);
  assert.equal(part.fully, false);
  assert.equal(part.filled, 3);
  assert.equal(fillCost([], 5).avgPrice, null);
});

test("liquidity status: ok / thin / none / unknown", () => {
  const deep = book([], [[0.55, 200]]);
  assert.equal(assessLiquidity(deep, "YES", 10).status, "ok");
  const part = assessLiquidity(book([], [[0.55, 4]]), "YES", 10); // fewer than 10 offered: buy what is there
  assert.equal(part.status, "ok");
  assert.equal(part.fill.filled, 4);
  assert.equal(part.fill.fully, false);
  assert.match(part.note, /will buy those 4/);
  const far = assessLiquidity(book([], [[0.55, 4], [0.2, 100]]), "YES", 10); // the rest is 35c worse: only the good 4 are used
  assert.equal(far.status, "ok");
  assert.equal(far.fill.filled, 4);
  assert.equal(assessLiquidity(book([], [[0.55, 0.4]]), "YES", 10).status, "thin"); // under one contract
  assert.equal(assessLiquidity(deep, "NO", 10).status, "none"); // nobody bids YES, so NO cannot be bought
  assert.equal(assessLiquidity(null, "YES", 10).status, "unknown");
});

test("a good-looking edge in an empty or thin book is flagged illiquid and never 'clear'", () => {
  // model says YES 80%; best YES ask 0.44 would be a 36c edge on paper
  const small = assessEdge(0.8, book([], [[0.56, 3]]), "YES", 10, 300); // only 3 offered: a partial buy is still a clear edge
  assert.equal(small.clear, true);
  assert.equal(small.illiquid, false);
  const thin = assessEdge(0.8, book([], [[0.56, 0.4]]), "YES", 10, 300);
  assert.equal(thin.onPaper, true);
  assert.equal(thin.clear, false);
  assert.equal(thin.illiquid, true);
  assert.match(thin.note, /not buyable/);
  const none = assessEdge(0.8, book([], []), "YES", 10, 300);
  assert.equal(none.clear, false);
  assert.equal(none.illiquid, true);
  const unknown = assessEdge(0.8, null, "YES", 10, 300);
  assert.equal(unknown.clear, false);
  // same edge in a deep book is clear, priced at the average fill
  const deep = assessEdge(0.8, book([], [[0.56, 200]]), "YES", 10, 300);
  assert.equal(deep.clear, true);
  assert.ok(Math.abs(deep.price! - 0.44) < 1e-9);
  assert.equal(deep.strong, true);
  // thin edge, closing window and weak win chance are not edges even with liquidity
  assert.equal(assessEdge(0.8, book([], [[0.56, 200]]), "YES", 10, 10).clear, false);
  // profit is judged AFTER Kalshi's fee: ask 0.44 costs a 2c fee, so 45% is a loss and 47% a thin but real profit
  assert.equal(assessEdge(0.45, book([], [[0.56, 200]]), "YES", 10, 300).clear, false);
  const thinProfit = assessEdge(0.47, book([], [[0.56, 200]]), "YES", 10, 300);
  assert.equal(thinProfit.clear, true);
  assert.ok(thinProfit.cents! > 0.4 && thinProfit.cents! < 1.5);
  assert.equal(assessEdge(0.8, book([], [[0.21, 200]]), "YES", 10, 300).clear, false); // ask 0.79 + fee: no profit
});

test("environment switch: demo by default, real API on request, explicit URL wins, junk rejected", () => {
  assert.equal(resolveApiBase().apiBase, KALSHI_ENVS.demo);
  assert.equal(resolveApiBase("prod").apiBase, KALSHI_ENVS.prod);
  assert.equal(resolveApiBase("PROD").env, "prod");
  assert.equal(resolveApiBase("demo", "https://example.test/").apiBase, "https://example.test");
  assert.throws(() => resolveApiBase("staging"), /unknown KALSHI_ENV/);
});

test("the server starts on the REAL Kalshi unless KALSHI_ENV=demo; a custom KALSHI_API url starts on demo unless KALSHI_ENV=prod", () => {
  assert.equal(startEnvFor({}), "prod");
  assert.equal(startEnvFor({ KALSHI_ENV: "demo" }), "demo");
  assert.equal(startEnvFor({ KALSHI_ENV: "REAL" }), "prod");
  assert.equal(startEnvFor({ KALSHI_API: "http://127.0.0.1:9999" }), "demo");
  assert.equal(startEnvFor({ KALSHI_ENV: "prod", KALSHI_API: "http://127.0.0.1:9999" }), "prod");
  assert.throws(() => startEnvFor({ KALSHI_ENV: "staging" }), /unknown KALSHI_ENV/);
});

test("client fetches the order book from the configured base", async () => {
  const seen: string[] = [];
  const c = new KalshiClient({ apiBase: "https://x.test", fetchImpl: (async (u: string) => (seen.push(String(u)), new Response(JSON.stringify(realShape)))) as any });
  const b = await c.orderbook("KXBTC15M-TEST-00");
  assert.equal(seen[0], "https://x.test/trade-api/v2/markets/KXBTC15M-TEST-00/orderbook");
  assert.equal(b.noBids[0].price, 0.56);
});
