import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiveData, parseMarket, impliedProbability, eventTickerFor, KalshiClient } from "../src/kalshi/client.ts";
import { liveDataPayload, synthetic } from "./fixtures.ts";

// Shape copied from a real demo-api response (values synthetic).
const marketJson = {
  ticker: "KXBTC15M-26OCT261045-45",
  event_ticker: "KXBTC15M-26OCT261045",
  title: "BTC price up in next 15 mins?",
  status: "active",
  floor_strike: 79751.52,
  open_time: "2026-10-26T14:30:00Z",
  close_time: "2026-10-26T14:45:00Z",
  yes_bid_dollars: "0.7300",
  yes_ask_dollars: "0.8600",
  no_bid_dollars: "0.1400",
  no_ask_dollars: "0.2700",
  last_price_dollars: "0.8500",
  volume_fp: "1389.30",
  open_interest_fp: "860.92",
  rules_primary: "If the simple average ... then the market resolves to Yes.",
};

test("parseLiveData keeps timestamp/price pairs and drops junk points", () => {
  const p = liveDataPayload(synthetic(5), { event: "KXBTC15M-26OCT261045" });
  (p.live_data.details.timeseries as any[]).push({ t: 1, v: null }, { t: "x", v: 3 }, { t: 5, v: -1 });
  const ld = parseLiveData(p);
  assert.equal(ld.obs.length, 5);
  assert.equal(ld.eventTicker, "KXBTC15M-26OCT261045");
  assert.throws(() => parseLiveData({}), /timeseries/);
});

test("parseMarket converts dollar strings and exposes the strike and settlement rule", () => {
  const m = parseMarket(marketJson, 123);
  assert.equal(m.strike, 79751.52);
  assert.equal(m.yesBid, 0.73);
  assert.equal(m.yesAsk, 0.86);
  assert.equal(m.noAsk, 0.27);
  assert.equal(m.closeTime, "2026-10-26T14:45:00Z");
  assert.match(m.rulesPrimary, /resolves to Yes/);
  assert.throws(() => parseMarket({}), /ticker/);
});

test("implied probability: mid when the spread is sane, flagged last-trade when not, unavailable when absent", () => {
  const base = parseMarket(marketJson);
  const mid = impliedProbability({ ...base, yesBid: 0.6, yesAsk: 0.66 });
  assert.equal(mid.method, "mid");
  assert.ok(Math.abs(mid.p! - 0.63) < 1e-9);
  assert.ok(Math.abs(mid.spread! - 0.06) < 1e-9);
  const wide = impliedProbability({ ...base, yesBid: 0.21, yesAsk: 1.0, last: 0.4 });
  assert.equal(wide.method, "last-trade");
  assert.equal(wide.p, 0.4);
  const none = impliedProbability({ ...base, yesBid: null, yesAsk: null, last: null });
  assert.equal(none.method, "unavailable");
  assert.equal(none.p, null);
  assert.equal(impliedProbability(null).p, null);
});

test("event tickers use Eastern wall-clock time in both DST and standard time", () => {
  assert.equal(eventTickerFor("KXBTC15M", Date.UTC(2026, 9, 26, 14, 45)), "KXBTC15M-26OCT261045"); // EDT
  assert.equal(eventTickerFor("KXBTC15M", Date.UTC(2026, 0, 15, 15, 0)), "KXBTC15M-26JAN151000"); // EST
});

test("currentMarket ignores stale zombie markets and markets without a strike", async () => {
  const now = Date.UTC(2026, 9, 26, 14, 40);
  const zombie = { ...marketJson, ticker: "Z", close_time: "2026-05-05T04:00:00Z", floor_strike: null };
  const live = { ...marketJson, close_time: "2026-10-26T14:45:00Z" };
  const later = { ...marketJson, ticker: "L", close_time: "2026-10-26T15:00:00Z" };
  const c = new KalshiClient({ fetchImpl: (async () => new Response(JSON.stringify({ markets: [zombie, later, live] }))) as any });
  const m = await c.currentMarket(now);
  assert.equal(m?.ticker, "KXBTC15M-26OCT261045-45");
  const none = new KalshiClient({ fetchImpl: (async () => new Response(JSON.stringify({ markets: [zombie] }))) as any });
  assert.equal(await none.currentMarket(now), null);
});
