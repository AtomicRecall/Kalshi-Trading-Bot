import { test } from "node:test";
import assert from "node:assert/strict";
import { handlePublic, type PublicSource, type PublicTrader, type PublicCoin } from "../src/server/public-api.ts";
import type { LedgerEntry } from "../src/ledger/ledger.ts";

const WIN = 900_000;
// 10:05 into a window: it opened at NOW0 and closes 10 minutes later
const NOW0 = Math.floor(Date.UTC(2026, 11, 5, 15, 0) / WIN) * WIN;
const NOW = NOW0 + 300_000;

function entry(p: Partial<LedgerEntry>): LedgerEntry {
  return {
    id: Math.random().toString(36).slice(2), at: NOW0 - WIN + 60_000, mode: "paper", asset: "BTC", ticker: "KXBTC15M-X", side: "YES", tier: "", contracts: 10, requested: 10,
    avgPrice: 0.5, limitPrice: 0.5, feeUsd: 0.1, costUsd: 5, status: "won", closeMs: NOW0, windowCloseMs: NOW0, result: "yes", endPrice: 1, endedForUsd: 10, grossUsd: 5,
    pnlUsd: 4.9, roi: 0.96, note: "", ...p,
  };
}
function trader(name: string, mode: string, entries: LedgerEntry[], extra: Record<string, unknown> = {}): PublicTrader {
  return {
    name,
    trader: {
      mode,
      summary: () => ({
        account: { cashUsd: 900, equityUsd: 1010, deployedUsd: 110, startUsd: 1000, realizedUsd: 10 },
        ownAccount: null,
        positions: [],
        keyHint: "SECRET…KEY",
        ...extra,
      }) as any,
    },
    ledger: { entries: () => entries },
  };
}
function coin(symbol: string): PublicCoin {
  return {
    symbol, name: symbol, ready: true,
    collector: { state: "live", series: { lastV: 101, lastT: NOW - 1000 } },
    engine: {
      contract: { market: { ticker: `KX${symbol}15M-X`, strike: 100.2, openTime: new Date(NOW0).toISOString(), closeTime: new Date(NOW0 + WIN).toISOString(), yesBid: 0.6, yesAsk: 0.62, noBid: 0.37, noAsk: 0.4 }, implied: { p: 0.61 }, strikeGraph: 100, strikeOfficial: 100.2 },
      signal: { lean: "UP", side: "YES", p: 0.7, headline: "leans UP" },
      projection: { issuedAt: NOW - 1000, insufficient: false, pts: [{ s: 0, med: 101, lo: 100.5, hi: 101.5, xlo: 100, xhi: 102 }, { s: 60, med: 101.2, lo: 100.4, hi: 101.9, xlo: 99.8, xhi: 102.5 }] },
    },
  };
}
function source(traders: PublicTrader[]): () => PublicSource {
  return () => ({ envName: "prod", rts: new Map([["BTC", coin("BTC")], ["ETH", coin("ETH")]]), traderList: () => traders });
}
function call(src: () => PublicSource, method: string, url: string, opts: { code?: string; headers?: Record<string, string> } = {}) {
  let status = 0;
  let headers: Record<string, string> = {};
  let body = "";
  const req = { method, url, headers: opts.headers ?? {} } as any;
  const res = { writeHead: (c: number, h: Record<string, string>) => { status = c; headers = h ?? {}; }, end: (b?: string) => { body = b ?? ""; } } as any;
  handlePublic(src, req, res, { code: opts.code, startedAt: NOW - 60_000, now: () => NOW });
  return { status, headers, json: body ? JSON.parse(body) : null, body };
}

const openPos = { asset: "BTC", ticker: "KXBTC15M-X", side: "YES", contracts: 12, avgPrice: 0.62, costUsd: 7.44, mode: "paper", phase: "open", closeMs: NOW0 + WIN, secsLeft: 600, bidNow: { bid: 0.71, ifSoldUsd: 1.06 } };
const lossPos = { ...openPos, asset: "ETH", side: "NO", contracts: 8, avgPrice: 0.41, costUsd: 3.28, bidNow: { bid: 0.33, ifSoldUsd: -0.66 } };

test("network API: /api/status has the window, every trader's balance and P&L, the overall P&L in each trader's own money, and every open position", () => {
  const traders = [
    trader("paper", "paper", [entry({ pnlUsd: 4.9 }), entry({ status: "lost", pnlUsd: -5.1 }), entry({ mode: "live", pnlUsd: 100 })], { positions: [openPos, lossPos] }),
    // running on real money: only its real trades count toward its P&L and the overall figure
    trader("sniper", "live", [entry({ mode: "live", pnlUsd: 2.5 }), entry({ mode: "paper", pnlUsd: 50 })]),
  ];
  const r = call(source(traders), "GET", "/api/status");
  assert.equal(r.status, 200);
  assert.equal(r.headers["access-control-allow-origin"], "*");
  const j = r.json;
  assert.equal(j.env, "real");
  assert.equal(j.window.secondsLeft, 600);
  assert.equal(j.window.closesAtMs, NOW0 + WIN);
  assert.equal(j.window.elapsedPct, 33.3);
  // Default: +4.90 - 5.10 in paper; Sniper: +2.50 in real money
  assert.equal(j.pnl.totalUsd, 2.3);
  assert.equal(j.pnl.paperUsd, -0.2);
  assert.equal(j.pnl.realUsd, 2.5);
  assert.equal(j.pnl.direction, "UP");
  assert.equal(j.pnl.trades, 3);
  const d = j.traders.find((t: any) => t.key === "paper");
  assert.equal(d.name, "Default");
  assert.equal(d.running, true);
  assert.equal(d.money, "paper");
  assert.deepEqual(d.balance, { cashUsd: 900, totalUsd: 1010, startedWithUsd: 1000, atWorkUsd: 110, changeUsd: 10, changePct: 1 });
  assert.equal(d.pnl.wins, 1);
  assert.equal(d.pnl.losses, 1);
  assert.equal(d.real.pnlUsd, 100);
  assert.equal(d.openPositions, 2);
  assert.equal(j.traders.find((t: any) => t.key === "sniper").money, "real");
  assert.equal(j.positions.openCount, 2);
  const btc = j.positions.open.find((p: any) => p.coin === "BTC");
  assert.equal(btc.traderName, "Default");
  assert.equal(btc.avgPriceCents, 62);
  assert.equal(btc.sellPriceNowCents, 71);
  assert.equal(btc.winningNow, true);
  assert.equal(j.positions.open.find((p: any) => p.coin === "ETH").winningNow, false);
  assert.equal(j.coins.length, 2);
  // nothing private leaves: the key hint in a trader's summary is never copied out
  assert.ok(!r.body.includes("SECRET"));
});

test("network API: one coin comes with this window's target, the model's call and its predicted path; unknown coins and traders are a 404", () => {
  const src = source([trader("paper", "off", [])]);
  const r = call(src, "GET", "/api/coins/btc");
  assert.equal(r.status, 200);
  const c = r.json.coin;
  assert.equal(c.symbol, "BTC");
  assert.equal(c.target, 100);
  assert.equal(c.targetOfficial, 100.2);
  assert.equal(c.aboveTarget, true);
  assert.equal(c.distanceFromTarget, 1);
  assert.equal(c.model.lean, "UP");
  assert.equal(c.model.chanceUpPct, 70);
  assert.equal(c.model.chanceDownPct, 30);
  assert.equal(c.model.bestBuy, "YES");
  assert.equal(c.market.yesAskCents, 62);
  assert.equal(c.market.impliedYesPct, 61);
  assert.equal(c.prediction.points.length, 2);
  assert.equal(c.prediction.points[1].at, new Date(NOW - 1000 + 60_000).toISOString());
  assert.equal(c.prediction.points[1].extremeHigh, 102.5);
  // the list leaves the path out (it is long)
  assert.equal(call(src, "GET", "/api/coins").json.coins[0].prediction, undefined);
  assert.equal(call(src, "GET", "/api/coins/NOPE").status, 404);
  assert.equal(call(src, "GET", "/api/traders/nobody").status, 404);
  assert.equal(call(src, "GET", "/api/positions?trader=nobody").status, 404);
  assert.equal(call(src, "GET", "/api/nothing-here").status, 404);
  const t = call(src, "GET", "/api/traders/paper");
  assert.equal(t.status, 200);
  assert.equal(t.json.trader.running, false);
  assert.deepEqual(t.json.trader.recentTrades, []);
});

test("network API: it is read-only (anything but GET is refused) and an access code, when set, is needed on every request", () => {
  const src = source([trader("paper", "paper", [])]);
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal(call(src, m, "/api/status").status, 405);
  assert.equal(call(src, "OPTIONS", "/api/status").status, 204);
  assert.equal(call(src, "HEAD", "/api/status").body, "");
  assert.equal(call(src, "GET", "/api/status", { code: "1234" }).status, 401);
  assert.equal(call(src, "GET", "/api/status?code=wrong", { code: "1234" }).status, 401);
  assert.equal(call(src, "GET", "/api/status?code=1234", { code: "1234" }).status, 200);
  assert.equal(call(src, "GET", "/api/status", { code: "1234", headers: { "x-access-code": "1234" } }).status, 200);
  // the index lists every endpoint
  const idx = call(src, "GET", "/").json;
  assert.ok(idx.endpoints.some((e: any) => e.path === "/api/status"));
  assert.equal(call(src, "GET", "/api/health").json.feedsLive, 2);
});

test("network API: /api/window lists only the trades bought in the window running now; /api/trades/recent the latest results, newest first", () => {
  const traders = [
    trader("paper", "paper", [
      entry({ at: NOW0 + 30_000, windowCloseMs: NOW0 + WIN, closeMs: NOW0 + WIN, status: "open", pnlUsd: null, result: null }),
      entry({ at: NOW0 - 600_000, asset: "ETH", status: "lost", result: "no", pnlUsd: -2 }),
      entry({ at: NOW0 - 2 * WIN + 60_000, windowCloseMs: NOW0 - WIN, closeMs: NOW0 - WIN, asset: "SOL", pnlUsd: 1 }),
    ]),
  ];
  const w = call(source(traders), "GET", "/api/window").json;
  assert.equal(w.trades.length, 1);
  assert.equal(w.trades[0].status, "open");
  const rec = call(source(traders), "GET", "/api/trades/recent?limit=5").json.trades;
  assert.deepEqual(rec.map((t: any) => t.coin), ["ETH", "SOL"]);
  assert.equal(rec[0].result, "LOST");
  assert.equal(call(source(traders), "GET", "/api/trades/recent?limit=1").json.trades.length, 1);
});
