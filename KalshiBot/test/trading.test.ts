import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify, constants } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPrivateKey, signMessage, authHeaders } from "../src/trading/signer.ts";
import { TradeClient, TradeError, parseBalance, buildShardTransferBody, buildBuyBody, parseBuyResponse, parsePositions, parseRestingOrders } from "../src/trading/tradeClient.ts";
import { evaluateCandidate, allocate, buildBuy, DEFAULT_TRADE_CONFIG, RISK_PRESETS, roundQty, qtyStep, type CandidateInput } from "../src/trading/strategy.ts";
import { Trader } from "../src/trading/trader.ts";
import { tradeGuard } from "../src/server/tradeRoutes.ts";
import { assessEdge } from "../src/kalshi/liquidity.ts";
import type { OrderBook } from "../src/types.ts";

const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({
  yesBids: yes.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  noBids: no.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  fetchedAt: 0,
});

// ---------------------------------------------------------------- signing
test("RSA-PSS signatures verify with the public key over timestamp+METHOD+path (query stripped)", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  const k = loadPrivateKey(pem);
  assert.equal(k.type, "rsa");
  const h = authHeaders("KEY-ID-1234", k, "get", "/trade-api/v2/portfolio/positions?ticker=ABC", 1700000000000);
  assert.equal(h["KALSHI-ACCESS-KEY"], "KEY-ID-1234");
  assert.equal(h["KALSHI-ACCESS-TIMESTAMP"], "1700000000000");
  const ok = verify("sha256", Buffer.from("1700000000000GET/trade-api/v2/portfolio/positions"), { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, Buffer.from(h["KALSHI-ACCESS-SIGNATURE"], "base64"));
  assert.equal(ok, true);
});

test("Ed25519 keys are supported and PEM pasted with literal \\n sequences is repaired", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = (privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim().replace(/\n/g, "\\n");
  const k = loadPrivateKey(pem);
  assert.equal(k.type, "ed25519");
  const sig = signMessage(k, "hello");
  assert.equal(verify(null, Buffer.from("hello"), publicKey, Buffer.from(sig, "base64")), true);
  assert.throws(() => loadPrivateKey("not a key"), /could not read the private key/);
});

// ---------------------------------------------------------------- order shapes: buys only
test("V2 order bodies: YES buy is a bid; NO buy is the complementary YES price; always immediate-or-cancel", () => {
  const yes = buildBuyBody({ ticker: "T", side: "YES", contracts: 7.9, limitPrice: 0.44, clientOrderId: "c1" }, "v2");
  assert.equal(yes.path, "/portfolio/events/orders");
  assert.deepEqual(yes.body, { ticker: "T", side: "bid", count: "7.90", price: "0.4400", time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross", client_order_id: "c1", cancel_order_on_pause: true });
  const no = buildBuyBody({ ticker: "T", side: "NO", contracts: 3, limitPrice: 0.3, clientOrderId: "c2" }, "v2");
  assert.equal(no.body.side, "ask");
  assert.equal(no.body.price, "0.7000"); // buying NO at 30c == offering YES at 70c
  assert.equal(no.body.time_in_force, "immediate_or_cancel");
});

test("legacy order bodies are explicit buys", () => {
  const y = buildBuyBody({ ticker: "T", side: "YES", contracts: 4, limitPrice: 0.61, clientOrderId: "c" }, "legacy");
  assert.equal(y.path, "/portfolio/orders");
  assert.equal(y.body.action, "buy");
  assert.equal(y.body.side, "yes");
  assert.equal(y.body.yes_price, 61);
  const n = buildBuyBody({ ticker: "T", side: "NO", contracts: 4, limitPrice: 0.2, clientOrderId: "c" }, "legacy");
  assert.equal(n.body.action, "buy");
  assert.equal(n.body.side, "no");
  assert.equal(n.body.no_price, 20);
  assert.equal("yes_price" in n.body, false);
});

test("order builder rejects nonsense and the module exposes no sell path", () => {
  assert.throws(() => buildBuyBody({ ticker: "T", side: "YES", contracts: 0.004, limitPrice: 0.5, clientOrderId: "c" }, "v2"), /at least 0.01/);
  assert.throws(() => buildBuyBody({ ticker: "T", side: "YES", contracts: 0.5, limitPrice: 0.5, clientOrderId: "c" }, "legacy"), /at least 1/); // the legacy API takes whole contracts only
  assert.throws(() => buildBuyBody({ ticker: "T", side: "YES", contracts: 1, limitPrice: 1.2, clientOrderId: "c" }, "v2"), /between 0 and 1/);
  assert.throws(() => buildBuyBody({ ticker: "T", side: "SELL" as any, contracts: 1, limitPrice: 0.5, clientOrderId: "c" }, "v2"), /YES or NO/);
  const src = readFileSync(new URL("../src/trading/tradeClient.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/trading/trader.ts", import.meta.url), "utf8");
  assert.equal((src.match(/action:\s*["']sell["']/g) ?? []).length, 1); // the legacy stop-loss sale in buildSellBody, nothing else
  assert.equal((src.match(/\.placeSell\(/g) ?? []).length, 1); // called only from the trader's stop-loss sale
  assert.equal(/cancel(Order)?\(/.test(src), false);
  assert.equal(/method:\s*["']DELETE["']/.test(src), false);
});

test("responses parse for both formats", () => {
  const v2 = parseBuyResponse({ order_id: "o1", fill_count: "6.00", average_fill_price: "0.4500", average_fee_paid: "0.0200" }, "v2");
  assert.deepEqual([v2.orderId, v2.filled, v2.avgPrice, v2.feePaid], ["o1", 6, 0.45, 0.02]);
  const lg = parseBuyResponse({ order: { order_id: "o2", taker_fill_count: 5, taker_fill_cost: 250, taker_fees: 10 } }, "legacy");
  assert.deepEqual([lg.filled, lg.avgPrice, lg.feePaid], [5, 0.5, 0.1]);
  assert.equal(parseBuyResponse({ order_id: "x", fill_count: "0.00" }, "v2").avgPrice, null);
});

test("client signs every request, sends the key id, and reads balance / position", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const k = loadPrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }) as string);
  const calls: { url: string; init: any }[] = [];
  const f = (async (url: string, init: any) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/portfolio/balance")) return new Response(JSON.stringify({ balance: 12345 }));
    if (String(url).includes("/portfolio/positions")) return new Response(JSON.stringify({ market_positions: [{ ticker: "T1", position: -3 }] }));
    return new Response(JSON.stringify({ order_id: "o9", fill_count: "2.00", average_fill_price: "0.4000" }), { status: 201 });
  }) as unknown as typeof fetch;
  const c = new TradeClient("https://demo.test/", "ABCDEFGH-1234", k, "v2", f);
  assert.equal(await c.balanceUsd(), 123.45);
  assert.equal(await c.netYesPosition("T1"), -3);
  assert.equal(await c.netYesPosition("OTHER"), 0);
  const r = await c.placeBuy({ ticker: "T1", side: "YES", contracts: 2, limitPrice: 0.42, clientOrderId: "id" });
  assert.equal(r.filled, 2);
  for (const call of calls) {
    assert.ok(call.url.startsWith("https://demo.test/trade-api/v2/"));
    assert.equal(call.init.headers["KALSHI-ACCESS-KEY"], "ABCDEFGH-1234");
    assert.ok(call.init.headers["KALSHI-ACCESS-SIGNATURE"].length > 50);
  }
  const post = calls.find((c) => c.init.method === "POST")!;
  assert.equal(post.url, "https://demo.test/trade-api/v2/portfolio/events/orders");
  assert.equal(JSON.parse(post.init.body).side, "bid");
});

// ---------------------------------------------------------------- account parsing
test("positions and resting orders parse across cent / dollar / V2 field variants", () => {
  const pos = parsePositions({ market_positions: [{ ticker: "A", position: -3, market_exposure: 150 }, { ticker: "B", position_fp: "5.00", market_exposure_dollars: "2.2500" }, { ticker: "C", position: 0 }, { ticker: "D", position: 4 }] });
  assert.deepEqual(pos.map((p) => [p.ticker, p.net, p.exposureUsd]), [["A", -3, 1.5], ["B", 5, 2.25], ["D", 4, 2]]); // D: unknown cost assumed 50c
  const rest = parseRestingOrders({
    orders: [
      { ticker: "A", side: "yes", action: "buy", remaining_count: 10, yes_price: 40 },
      { ticker: "B", side: "no", action: "buy", remaining_count_fp: "4.00", no_price_dollars: "0.3000" },
      { ticker: "C", side: "yes", action: "sell", remaining_count: 2, yes_price: 60 },
      { ticker: "E", side: "ask", remaining_count_fp: "3.00", price: "0.7000" },
      { ticker: "F", side: "bid", remaining_count_fp: "0.00", price: "0.5" },
    ],
  });
  assert.deepEqual(rest.map((r) => [r.ticker, r.intent]), [["A", "bullish"], ["B", "bearish"], ["C", "bearish"], ["E", "bearish"]]);
  assert.ok(Math.abs(rest[0].committedUsd - 4) < 1e-9);
  assert.ok(Math.abs(rest[1].committedUsd - 1.2) < 1e-9);
  assert.equal(rest[2].committedUsd, 0); // selling reserves no cash
});

// ---------------------------------------------------------------- sizing from the account itself (Kelly)
const deepNo = book([], [[0.56, 500]]); // YES ask 0.44, deep
function cand(over: Partial<CandidateInput> = {}): CandidateInput {
  return { cfg: { ...DEFAULT_TRADE_CONFIG }, lean: "UP", edge: assessEdge(0.95, deepNo, "YES", 5, 300), winProb: 0.95, secondsToClose: 300, book: deepNo, equityUsd: 1000, marketExposureUsd: 0, heldSide: null, conflict: null, ...over };
}

test("stake is a fraction of the account (no dollar setting), grows with edge, and is capped per market", () => {
  const strong = evaluateCandidate(cand());
  assert.ok(strong.ok);
  if (strong.ok) {
    assert.equal(strong.tier, "super");
    assert.ok(Math.abs(strong.targetUsd - 100) < 1e-6, `target ${strong.targetUsd}`); // balanced: 10% per-market cap of $1000
  }
  const small = evaluateCandidate(cand({ equityUsd: 100 }));
  assert.ok(small.ok && Math.abs(small.targetUsd - 15) < 1e-6); // scales with the money you have, and a small account (under $500) backs its sure bets harder: 15% instead of 10%
  const mid = evaluateCandidate(cand({ edge: assessEdge(0.62, deepNo, "YES", 5, 300), winProb: 0.62 }));
  assert.ok(mid.ok);
  if (mid.ok && strong.ok) {
    assert.equal(mid.tier, "confident");
    assert.ok(mid.targetUsd < strong.targetUsd); // less edge, less money
  }
  const caut = evaluateCandidate(cand({ cfg: { ...DEFAULT_TRADE_CONFIG, risk: "cautious" } }));
  assert.ok(caut.ok && caut.targetUsd < 100);
  assert.ok(RISK_PRESETS.aggressive.deployed < 1 && RISK_PRESETS.aggressive.perMarket < RISK_PRESETS.aggressive.deployed); // never the whole account
});

test("money already in a market counts toward its target; opposite-side holdings, conflicts, late windows and bad books block", () => {
  // a stake smaller than one contract with nothing bought yet is not "already holds it": it says the account is too small
  const tiny = evaluateCandidate(cand({ cfg: { ...DEFAULT_TRADE_CONFIG, requireEdge: false }, edge: assessEdge(0.45, deepNo, "YES", 5, 300), winProb: 0.45, equityUsd: 2 })) as any;
  assert.equal(tiny.ok, false);
  assert.match(tiny.reason, /too small to buy here/);
  assert.doesNotMatch(tiny.reason, /already at the target/);
  const top = evaluateCandidate(cand({ marketExposureUsd: 60 }));
  assert.ok(top.ok && Math.abs(top.wantUsd - 40) < 1e-6); // tops up only the difference
  assert.equal(evaluateCandidate(cand({ marketExposureUsd: 100 })).ok, false);
  assert.match((evaluateCandidate(cand({ heldSide: "NO" })) as any).reason, /will not fight/);
  assert.match((evaluateCandidate(cand({ conflict: "you have resting orders the other way" })) as any).reason, /resting/);
  assert.equal(evaluateCandidate(cand({ secondsToClose: 30 })).ok, false);
  assert.equal(evaluateCandidate(cand({ book: null })).ok, false);
  assert.equal(evaluateCandidate(cand({ equityUsd: 0 })).ok, false);
  assert.equal(evaluateCandidate(cand({ lean: null, edge: null })).ok, false);
  const empty = book([], []);
  assert.equal(evaluateCandidate(cand({ edge: assessEdge(0.8, empty, "YES", 5, 300), book: empty })).ok, false); // not buyable
});

test("partial contracts: with the option on, a stake buys hundredths of a contract; off, whole contracts only", () => {
  const whole = buildBuy("YES", 0.95, 10, deepNo, { ...DEFAULT_TRADE_CONFIG }, true); // $10 at 44c
  assert.equal(whole.action, "buy");
  if (whole.action === "buy") assert.equal(whole.contracts, 22); // 22 whole contracts ($9.68)
  const part = buildBuy("YES", 0.95, 10, deepNo, { ...DEFAULT_TRADE_CONFIG, partial: true }, true);
  assert.equal(part.action, "buy");
  if (part.action === "buy") {
    assert.ok(part.contracts > 22 && part.contracts <= 22.73, `${part.contracts}`); // $10 / 44c = 22.72 contracts
    assert.equal(Math.round(part.contracts * 100) / 100, part.contracts); // in hundredths
    assert.ok(part.contracts * part.limitPrice <= 10 + 1e-9);
  }
  assert.equal(roundQty(3.789, true), 3.78);
  assert.equal(roundQty(3.789, false), 3);
  assert.equal(qtyStep(true), 0.01);
});

test("allocation spreads the budget: scales everyone down to fit the account-wide cap and the cash", () => {
  const c = (kelly: number, want: number) => ({ ok: true as const, kelly, wantUsd: want });
  const free = allocate([c(0.4, 100), c(0.3, 100), c(0.2, 100)], { cashUsd: 1000, equityUsd: 1000, deployedUsd: 0, risk: "balanced" });
  assert.deepEqual(free.map((a) => a.spendUsd), [100, 100, 100]);
  assert.deepEqual(free.map((a) => a.cand.kelly), [0.4, 0.3, 0.2]); // best edge first
  const tight = allocate([c(0.4, 100), c(0.3, 100), c(0.2, 100)], { cashUsd: 1000, equityUsd: 1000, deployedUsd: 350, risk: "balanced" });
  assert.ok(Math.abs(tight.reduce((a, x) => a + x.spendUsd, 0) - 150) < 1e-6); // only 150 left under the 50% cap
  assert.ok(tight.every((x) => x.spendUsd < 100));
  const poor = allocate([c(0.4, 100)], { cashUsd: 20, equityUsd: 1000, deployedUsd: 0, risk: "balanced" });
  assert.equal(poor[0].spendUsd, 20); // cash is a hard limit
  assert.deepEqual(allocate([c(0.4, 100)], { cashUsd: 1000, equityUsd: 1000, deployedUsd: 500, risk: "balanced" }), []); // cap reached
});

test("dollars become a concrete immediate-or-cancel buy within price ceiling, slippage and the dollar budget", () => {
  const b = buildBuy("YES", 0.8, 100, deepNo, { ...DEFAULT_TRADE_CONFIG, maxContractsPerOrder: 1000 });
  assert.equal(b.action, "buy");
  if (b.action === "buy") {
    assert.equal(b.contracts, 227); // floor(100 / 0.44)
    assert.ok(b.contracts * b.limitPrice <= 100 + 1e-9);
    assert.ok(b.limitPrice <= 0.77 + 1e-9); // model 0.80 - 3c
  }
  assert.equal(buildBuy("YES", 0.8, 0.2, deepNo, DEFAULT_TRADE_CONFIG).action, "skip"); // cannot afford one
  assert.equal(buildBuy("YES", 0.8, 1.5, deepNo, DEFAULT_TRADE_CONFIG).action, "skip"); // below the minimum order size
  const dear = book([], [[0.21, 500]]); // ask 0.79 > ceiling 0.77
  assert.equal(buildBuy("YES", 0.8, 100, dear, DEFAULT_TRADE_CONFIG).action, "skip");
  const capped = buildBuy("YES", 0.8, 100000, deepNo, { ...DEFAULT_TRADE_CONFIG, maxContractsPerOrder: 50 });
  assert.equal(capped.action === "buy" ? capped.contracts : -1, 50);
});

// ---------------------------------------------------------------- trader
function fakeAsset(p: number, bk: OrderBook, ticker: string) {
  const edge = assessEdge(p, bk, "YES", 5, 300);
  return {
    engine: { signal: { lean: "UP", side: "YES", p, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note }, contract: { market: { ticker } } },
    collector: { bookFor: (t: string) => (t === ticker ? bk : null) },
  } as any;
}

test("paper mode: virtual $1,000, sizes itself, spreads across markets, never deploys everything, tops up only to target, survives restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trader-"));
  try {
    const path = join(dir, "trades.jsonl");
    const assets: Record<string, any> = { BTC: fakeAsset(0.8, deepNo, "T-BTC"), ETH: fakeAsset(0.78, deepNo, "T-ETH"), SOL: fakeAsset(0.76, deepNo, "T-SOL"), XRP: fakeAsset(0.75, deepNo, "T-XRP"), DOGE: fakeAsset(0.74, deepNo, "T-DOGE"), ZEC: fakeAsset(0.8, deepNo, "T-ZEC") };
    let t = 1_700_000_000_000;
    const mk = () => new Trader({ getAsset: (s) => assets[s], listAssets: () => Object.keys(assets), env: "demo", logPath: path, now: () => t });
    const tr = mk();
    assert.equal(tr.mode, "off");
    await tr.tick();
    assert.equal(tr.log.length, 0);
    tr.setMode("paper");
    for (let k = 0; k < 20; k++) {
      t += 7000; // beyond the per-market cooldown
      await tr.tick();
    }
    const markets = new Set(tr.log.map((e) => e.ticker));
    assert.ok(markets.size >= 3, "spread across several markets");
    const deployed = tr.accountView()!.deployedUsd;
    assert.ok(deployed <= 500 + 1e-6, `deployed ${deployed} must stay under the 50% cap`);
    assert.ok(deployed > 100);
    for (const tk of markets) {
      const spent = tr.log.filter((e) => e.ticker === tk).reduce((a, e) => a + e.filled * (e.avgPrice ?? 0), 0);
      assert.ok(spent <= 100 + 1e-6, `${tk} spent ${spent} within the 10% per-market cap`);
    }
    const n = tr.log.length;
    const tr2 = mk(); // restart: ledger restored from disk, so windows are not double bought
    tr2.setMode("paper");
    for (let k = 0; k < 5; k++) {
      t += 7000;
      await tr2.tick();
    }
    assert.ok(tr2.log.length >= n); // history restored, so earlier buys count toward each window target
    assert.ok(tr2.accountView()!.deployedUsd <= 500 + 1e-6);
    for (const tk of markets) assert.ok(tr2.log.filter((e) => e.ticker === tk).reduce((a, e) => a + e.filled * (e.avgPrice ?? 0), 0) <= 100 + 1e-6);
    assert.throws(() => tr2.setMode("live"), /connect an API key/);
    tr2.setRisk("cautious");
    assert.equal(tr2.summary().risk, "cautious");
    assert.throws(() => tr2.setRisk("yolo" as any), /risk must be/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function liveFixture(opts: { positions?: any[]; resting?: any[]; balance?: number; net?: number | Error; accountAgeMs?: number } = {}) {
  const placed: any[] = [];
  const tried: any[] = [];
  const snap = { balanceUsd: opts.balance ?? 500, positions: opts.positions ?? [], resting: opts.resting ?? [], fetchedAt: 0 };
  const client: any = {
    keyId: "ABCDEFGH-1",
    orderApi: "v2",
    account: async (now: number) => ({ ...snap, fetchedAt: now - (opts.accountAgeMs ?? 0) }),
    netYesPosition: async () => {
      if (opts.net instanceof Error) throw opts.net;
      return opts.net ?? 0;
    },
    placeBuy: async (o: any) => {
      placed.push(o);
      return { orderId: "o", filled: o.contracts, avgPrice: 0.44, feePaid: 0.01, raw: {} };
    },
    balanceUsd: async () => snap.balanceUsd,
  };
  return { client, placed, tried };
}

test("real money trades exactly like paper: the same buy and the same size, whatever the real balance; only a refusal for lack of cash sends a smaller order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "same-"));
  try {
    const asset = fakeAsset(0.95, deepNo, "T-BTC");
    const flat = () => ({ realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 });
    const first = async (mode: "paper" | "live", balance: number) => {
      let t = 1_700_000_000_000;
      const fx = liveFixture({ balance });
      // Kalshi's own check: every contract at the full limit price, plus the fee, must be covered by the cash
      const place = fx.client.placeBuy;
      fx.client.placeBuy = async (o: any) => {
        if (o.contracts * o.limitPrice + Math.ceil(7 * o.contracts * o.limitPrice * (1 - o.limitPrice)) / 100 > balance) {
          fx.tried.push(o);
          throw new TradeError(400, "Kalshi returned HTTP 400", '{"error":{"code":"insufficient_balance","message":"insufficient balance"}}');
        }
        return place(o);
      };
      const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `t${Math.random()}.jsonl`), now: () => t, paperAccount: flat, liveAccount: flat });
      tr.setClient(fx.client);
      tr.setMode(mode);
      for (let k = 0; k < 3 && !tr.log.length; k++) {
        t += 7000;
        await tr.tick();
        await new Promise((r) => setTimeout(r, 5));
      }
      return { tr, fx, e: tr.log[0] };
    };
    const paper = await first("paper", 500);
    assert.ok(paper.e && paper.e.requested > 0);
    for (const bal of [50_000, 500]) {
      const live = await first("live", bal);
      assert.equal(live.fx.placed.length, 1);
      assert.equal(live.fx.placed[0].side, paper.e.side);
      assert.equal(live.fx.placed[0].contracts, paper.e.requested);
      assert.equal(live.fx.placed[0].limitPrice, paper.e.limitPrice);
    }
    // a small account: the exact paper order is still sent first; only Kalshi's refusal sends what the cash covers
    const poor = await first("live", 5);
    assert.equal(poor.fx.tried.length, 1);
    assert.equal(poor.fx.tried[0].contracts, paper.e.requested);
    assert.equal(poor.fx.tried[0].limitPrice, paper.e.limitPrice);
    assert.equal(poor.fx.placed.length, 1);
    assert.ok(poor.fx.placed[0].contracts < paper.e.requested && poor.fx.placed[0].contracts >= 1);
    assert.equal(poor.e.requested, poor.fx.placed[0].contracts); // the log shows what went through
    assert.match(poor.e.note, /refused the paper size of \d+: insufficient balance; sent \d+/);
    // no cash at all: the paper order is still sent, and Kalshi's refusal is written down
    const broke = await first("live", 0);
    assert.equal(broke.fx.tried.length, 1);
    assert.equal(broke.fx.tried[0].contracts, paper.e.requested);
    assert.equal(broke.fx.placed.length, 0);
    assert.equal(broke.e.status, "error");
    assert.match(broke.e.note, /Kalshi refused it: insufficient balance/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Kalshi exchange shards: the cash on the crypto shard is read, moves are built right, and a crypto order is sized from the crypto shard's cash", async () => {
  const b = parseBalance({ balance: 1043, portfolio_value: 0, balance_breakdown: [{ exchange_index: 0, balance: "9.00" }, { exchange_index: 2, balance: "1.43" }] });
  assert.equal(b.cashUsd, 10.43);
  assert.deepEqual(b.shardCashUsd, { 0: 9, 2: 1.43 });
  assert.equal(parseBalance({ balance: 500 }).shardCashUsd, undefined); // no breakdown reported: unknown, not zero
  const t = buildShardTransferBody(1.5, 0, 2, "id-1");
  assert.deepEqual(t, { source: "event_contract", destination: "event_contract", amount: 15000, source_exchange_shard: 0, destination_exchange_shard: 2, client_transfer_id: "id-1" }); // centicents
  assert.throws(() => buildShardTransferBody(1, 2, 2, "x"), /already on that shard/);
  assert.throws(() => buildShardTransferBody(0, 0, 2, "x"), /at least/);
  // $50 in total but only $1 on the crypto shard: Kalshi refuses the paper-size order, and the retry is sized to the $1 there and says why
  const dir = mkdtempSync(join(tmpdir(), "shard-"));
  try {
    const asset = fakeAsset(0.95, deepNo, "T-BTC");
    const flat = () => ({ realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 });
    let t0 = 1_700_000_000_000;
    const fx = liveFixture({ balance: 50 });
    fx.client.account = async (now: number) => ({ balanceUsd: 50, shardCashUsd: { 0: 49, 2: 1 }, positions: [], resting: [], fetchedAt: now });
    const place = fx.client.placeBuy;
    fx.client.placeBuy = async (o: any) => {
      if (o.contracts * o.limitPrice > 1) {
        fx.tried.push(o);
        throw new TradeError(400, "Kalshi returned HTTP 400", JSON.stringify({ error: { code: "insufficient_balance" } }));
      }
      return place(o);
    };
    const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "s.jsonl"), now: () => t0, paperAccount: flat, liveAccount: flat });
    tr.setClient(fx.client);
    tr.setMode("live");
    for (let k = 0; k < 3 && !tr.log.length; k++) { t0 += 7000; await tr.tick(); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(tr.accountView()!.cryptoCashUsd, 1);
    assert.equal(fx.tried.length, 1);
    assert.equal(fx.placed.length, 1);
    assert.ok(fx.placed[0].contracts * fx.placed[0].limitPrice <= 1);
    assert.match(tr.log[0].note, /only 1\.00 of your 50\.00 is on Kalshi's crypto shard/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic move to the crypto shard: the client moves only the shortfall from the richest shard and waits for it to show", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const k = loadPrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }) as string);
  const shards: Record<number, number> = { 0: 9.8, 2: 0.63 };
  const posts: any[] = [];
  const f = (async (url: string, init: any) => {
    if (String(url).endsWith("/portfolio/balance")) return new Response(JSON.stringify({ balance: 1043, balance_breakdown: Object.entries(shards).map(([i, v]) => ({ exchange_index: Number(i), balance: v.toFixed(2) })) }));
    if (String(url).endsWith("/portfolio/intra_exchange_instance_transfer")) {
      const b = JSON.parse(init.body);
      posts.push(b);
      shards[b.source_exchange_shard] -= b.amount / 10000; // Kalshi applies the move
      shards[b.destination_exchange_shard] += b.amount / 10000;
      return new Response(JSON.stringify({ transfer_id: "t1" }));
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const c = new TradeClient("https://x.test/trade-api/v2", "KEY-ID-1234", k, "v2", f);
  c.moveWaitMs = 0;
  const r = await c.ensureShardCash(3, 2, () => "id-1");
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], { source: "event_contract", destination: "event_contract", amount: 23700, source_exchange_shard: 0, destination_exchange_shard: 2, client_transfer_id: "id-1" }); // $2.37 = the shortfall
  assert.equal(r.movedUsd, 2.37);
  assert.equal(r.fromShard, 0);
  assert.ok(Math.abs(r.haveUsd - 3) < 1e-9);
  // already enough there: nothing is moved
  const again = await c.ensureShardCash(2, 2, () => "id-2");
  assert.equal(again.movedUsd, 0);
  assert.equal(posts.length, 1);
});

test("automatic move to the crypto shard: on, a refused order gets the cash moved over and is sent again at the paper size; off, nothing is moved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoshard-"));
  try {
    const asset = fakeAsset(0.95, deepNo, "T-BTC");
    const flat = () => ({ realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 });
    const run = async (auto: boolean) => {
      let t0 = 1_700_000_000_000;
      const fx = liveFixture({ balance: 500 });
      let crypto = 1; // $1 on the crypto shard, the rest elsewhere
      const moves: number[] = [];
      fx.client.account = async (now: number) => ({ balanceUsd: 500, shardCashUsd: { 0: 500 - crypto, 2: crypto }, positions: [], resting: [], fetchedAt: now });
      fx.client.ensureShardCash = async (need: number) => { const amt = Math.max(0, Math.ceil((need - crypto) * 100) / 100); moves.push(amt); crypto += amt; return { movedUsd: amt, fromShard: 0, haveUsd: crypto }; };
      const place = fx.client.placeBuy;
      fx.client.placeBuy = async (o: any) => {
        if (o.contracts * o.limitPrice > crypto) { fx.tried.push(o); throw new TradeError(400, "Kalshi returned HTTP 400", JSON.stringify({ error: { code: "insufficient_balance" } })); }
        return place(o);
      };
      const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `a${auto}.jsonl`), now: () => t0, paperAccount: flat, liveAccount: flat });
      tr.setAutoShard(auto);
      tr.setClient(fx.client);
      tr.setMode("live");
      for (let k = 0; k < 3 && !tr.log.length; k++) { t0 += 7000; await tr.tick(); await new Promise((r) => setTimeout(r, 5)); }
      return { tr, fx, moves };
    };
    const on = await run(true);
    assert.equal(on.moves.length, 1);
    assert.equal(on.fx.tried.length, 1); // the first, refused try
    assert.equal(on.fx.placed.length, 1);
    assert.equal(on.fx.placed[0].contracts, on.fx.tried[0].contracts); // sent again at the very same (paper) size
    assert.match(on.tr.log[0].note, /moved \d+\.\d\d from Kalshi shard 0 to the crypto shard first/);
    const off = await run(false);
    assert.equal(off.moves.length, 0); // never moves money unless the setting is on
    assert.ok(off.fx.placed.length === 0 || off.fx.placed[0].contracts * off.fx.placed[0].limitPrice <= 1); // only what the $1 there covers
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Default Gambler is Default with a big bet on the call: the same checks, any price under 99c, a bigger stake", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gamble-"));
  try {
    let t = 1_700_000_000_000;
    const run = async (gamble: boolean, p: number, bk: OrderBook) => {
      const a = fakeAsset(p, bk, "T-BTC");
      const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `g${Math.random()}.jsonl`), now: () => t, gamble });
      tr.setMode("paper");
      t += 7000;
      await tr.tick();
      await new Promise((r) => setTimeout(r, 5));
      return tr;
    };
    // the same call at a good price: both buy YES, the Gambler puts much more on it
    const def = await run(false, 0.8, deepNo);
    const gam = await run(true, 0.8, deepNo);
    assert.equal(def.log[0].side, "YES");
    assert.equal(gam.log[0].side, "YES");
    assert.ok(gam.log[0].requested > def.log[0].requested * 1.4, `${gam.log[0].requested} vs ${def.log[0].requested}`);
    assert.match(gam.log[0].note, /bets on UP: the prediction is 80% UP/);
    // a high price: Default will not buy a contract that is not priced right, the Gambler still bets on the call
    const dear = book([], [[0.04, 500]]); // YES at 96c
    assert.equal((await run(false, 0.8, dear)).log.length, 0);
    const g96 = await run(true, 0.8, dear);
    assert.equal(g96.log.length, 1);
    assert.ok(g96.log[0].avgPrice! >= 0.95);
    // 99c: nothing to win, no bet
    const top = await run(true, 0.97, book([], [[0.005, 500]]));
    assert.equal(top.log.length, 0);
    assert.match(top.plan[0].reason, /99¢ even a right call pays nothing/);
    // Default's own checks still apply: too close to 50/50, no bet
    const flat = await run(true, 0.51, deepNo);
    assert.equal(flat.log.length, 0);
    assert.match(flat.plan[0].reason, /too close to 50\/50/);
    // Default's settings: stop-loss on, take-profit off unless given (here none is set up)
    assert.equal(gam.savedCfg.stopLoss, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Default Gambler follows Default's lessons: a losing setup is skipped, a playbook rule shrinks the bet, and it never writes to the lessons", async () => {
  const dir = mkdtempSync(join(tmpdir(), "glessons-"));
  try {
    let t = 1_700_000_000_000;
    const writes: string[] = [];
    const lessons = (veto: boolean, factor: number) => ({
      check: () => ({ veto, reasons: veto ? ["learned lesson: BTC no-edge late has lost 0.30 per contract on average over 12 past cases (25% won)"] : [] }),
      peek: () => ({ skip: null, factor, rules: factor < 1 ? [{ id: "R7", text: "smaller bets on BTC near 50/50" }] : [] }),
      consult: () => { writes.push("consult"); return { skip: null, factor: 1, rules: [] }; },
      recordTrade: () => { writes.push("recordTrade"); },
    }) as any;
    const run = async (L: any) => {
      const a = fakeAsset(0.6, deepNo, "T-BTC");
      const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `l${Math.random()}.jsonl`), now: () => t, gamble: true, lessons: L });
      tr.setMode("paper");
      t += 7000;
      await tr.tick();
      await new Promise((r) => setTimeout(r, 5));
      return tr;
    };
    const blocked = await run(lessons(true, 1));
    assert.equal(blocked.log.length, 0);
    assert.equal(blocked.plan[0].step, "lessons");
    assert.match(blocked.plan[0].reason, /learned lesson: BTC/);
    const full = await run(lessons(false, 1));
    const half = await run(lessons(false, 0.5));
    assert.equal(full.log.length, 1);
    assert.equal(half.log.length, 1);
    assert.ok(Math.abs(half.log[0].requested - full.log[0].requested / 2) <= 1, `${half.log[0].requested} vs ${full.log[0].requested}`); // the bet is halved
    assert.deepEqual(writes, []); // read only: never consult (which records), never recordTrade
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Default Gambler writes every buy to its own journal, never to Default's lessons", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gjournal-"));
  try {
    let t = 1_700_000_000_000;
    const journal: any[] = [];
    const lessonWrites: string[] = [];
    const lessons = { check: () => ({ veto: false, reasons: [] }), peek: () => ({ skip: null, factor: 1, rules: [] }), consult: () => { lessonWrites.push("consult"); return { skip: null, factor: 1, rules: [] }; }, recordTrade: () => { lessonWrites.push("recordTrade"); } } as any;
    const own = { recordTrade: (r: any) => { journal.push(r); return r; } } as any;
    const a = fakeAsset(0.8, deepNo, "T-BTC");
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "g.jsonl"), now: () => t, gamble: true, lessons, journal: own });
    tr.setMode("paper");
    t += 7000;
    await tr.tick();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(tr.log.length, 1);
    assert.equal(journal.length, 1); // the buy is in its own journal
    assert.equal(journal[0].asset, "BTC");
    assert.equal(journal[0].contracts, tr.log[0].filled);
    assert.match(journal[0].entry.did, /Bought .* YES/);
    assert.deepEqual(lessonWrites, []); // and Default's lessons are only read
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("traders run independently: one trader's buy on the shared Kalshi account does not count as another trader's holding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "indep-"));
  try {
    const asset = fakeAsset(0.95, deepNo, "T-BTC");
    const flat = () => ({ realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 });
    let t = 1_700_000_000_000;
    const fx = liveFixture({ balance: 50_000 });
    const mk = (name: string) => new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `${name}.jsonl`), now: () => t, paperAccount: flat, liveAccount: flat });
    const a = mk("a");
    const b = mk("b");
    for (const tr of [a, b]) { tr.setClient(fx.client); tr.setMode("live"); }
    // A buys first; the account now holds YES on T-BTC
    for (let k = 0; k < 3 && !a.log.length; k++) { t += 7000; await a.tick(); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(fx.placed.length, 1);
    fx.client.account = async (now: number) => ({ balanceUsd: 50_000, positions: [{ ticker: "T-BTC", net: fx.placed[0].contracts, exposureUsd: 50 }], resting: [], fetchedAt: now });
    await b.refreshAccount();
    // B still makes its own full buy, as if A did not exist (the same side, so Kalshi allows it)
    for (let k = 0; k < 3 && !b.log.length; k++) { t += 7000; await b.tick(); await new Promise((r) => setTimeout(r, 5)); }
    assert.equal(fx.placed.length, 2);
    assert.equal(fx.placed[1].contracts, fx.placed[0].contracts);
    assert.ok(!b.plan.some((r) => r.state === "at-target"));
    // each trader's log holds only its own order
    assert.equal(a.log.length, 1);
    assert.equal(b.log.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live mode reads the account: respects your positions and resting orders, fails closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trader-"));
  try {
    const asset = fakeAsset(0.95, deepNo, "T-BTC");
    let t = 1_700_000_000_000;
    const run = async (fx: ReturnType<typeof liveFixture>, ticks = 3) => {
      const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `t${Math.random()}.jsonl`), now: () => t });
      tr.setClient(fx.client);
      tr.setMode("live");
      for (let k = 0; k < ticks; k++) {
        t += 7000;
        await tr.tick();
        await new Promise((r) => setTimeout(r, 5));
      }
      return tr;
    };
    // normal: balance $500, nothing else -> 10% cap = $50 -> floor(50/0.44) = 113 contracts, YES
    const ok = liveFixture({ balance: 500 });
    const tr = await run(ok);
    assert.ok(ok.placed.length >= 1);
    assert.equal(ok.placed[0].side, "YES");
    assert.equal(ok.placed[0].contracts, 113);
    assert.equal(tr.log.at(-1)!.mode, "live");
    assert.ok(!JSON.stringify(tr.summary()).includes("PRIVATE"));
    // you already hold NO there -> do not fight it
    const holdNo = liveFixture({ positions: [{ ticker: "T-BTC", net: -10, exposureUsd: 4 }] });
    await run(holdNo);
    assert.equal(holdNo.placed.length, 0);
    // you have a resting order pushing the other way -> do not counteract it
    const resting = liveFixture({ resting: [{ ticker: "T-BTC", intent: "bearish", remaining: 5, committedUsd: 1.5 }] });
    const trR = await run(resting);
    assert.equal(resting.placed.length, 0);
    assert.match(trR.lastDecision.BTC, /will not fight/);
    // a same-side position on the account that this trader did not buy does not shrink its buy: money at work is its own buys, as in paper
    const other = liveFixture({ balance: 500, positions: [{ ticker: "T-BTC", net: 100, exposureUsd: 40 }] });
    await run(other, 2);
    assert.equal(other.placed.length, 1);
    assert.ok(other.placed[0].contracts > 32);
    // account-wide cap already used -> no buy
    const full = liveFixture({ balance: 100, positions: [{ ticker: "OTHER", net: 5, exposureUsd: 400 }] });
    await run(full);
    assert.equal(full.placed.length, 0);
    // positions endpoint failing at order time -> no buy (the account read is 10 s old, so the order re-checks the position itself)
    const down = liveFixture({ net: new Error("positions endpoint down"), accountAgeMs: 10_000 });
    const trD = await run(down);
    assert.equal(down.placed.length, 0);
    assert.equal(trD.log.at(-1)!.status, "error");
    // account cannot be read at all -> never buys
    const broken = liveFixture();
    broken.client.account = async () => {
      throw new Error("401");
    };
    const trB = await run(broken);
    assert.equal(broken.placed.length, 0);
    assert.match(trB.lastDecision.all, /cannot read the account|waiting|balance unknown/);
    tr.setClient(null);
    assert.equal(tr.mode, "off"); // forgetting the key stops live trading
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trading endpoints refuse non-local hosts, cross-origin pages, non-JSON and missing tokens", () => {
  const h = (headers: Record<string, string>) => ({ headers }) as any;
  assert.equal(tradeGuard(h({ host: "localhost:5173" }), false, "tok"), null);
  assert.match(tradeGuard(h({ host: "evil.example.com" }), false, "tok")!, /localhost/);
  assert.match(tradeGuard(h({ host: "localhost:5173", origin: "http://evil.example.com" }), false, "tok")!, /cross-origin/);
  assert.match(tradeGuard(h({ host: "localhost:5173", "content-type": "text/plain", "x-trade-token": "tok" }), true, "tok")!, /JSON/);
  assert.match(tradeGuard(h({ host: "localhost:5173", "content-type": "application/json" }), true, "tok")!, /token/);
  assert.equal(tradeGuard(h({ host: "127.0.0.1:5173", origin: "http://127.0.0.1:5173", "content-type": "application/json", "x-trade-token": "tok" }), true, "tok"), null);
});

test("without a price edge it still buys the leaned side (small, conviction-scaled), unless edge is required or it cannot be bought", () => {
  const fair = book([], [[0.4, 500]]); // YES ask 0.60 vs model 0.62: no edge
  const loose = { ...DEFAULT_TRADE_CONFIG, requireEdge: false };
  assert.equal(evaluateCandidate(cand({ book: fair, edge: assessEdge(0.62, fair, "YES", 5, 300), winProb: 0.62 })).ok, true); // default now: "only buy when profit is expected" is off, so it buys the lean
  const noEdge = evaluateCandidate(cand({ book: fair, edge: assessEdge(0.62, fair, "YES", 5, 300), winProb: 0.62, cfg: loose }));
  assert.ok(noEdge.ok);
  if (noEdge.ok) {
    assert.equal(noEdge.tier, "no-edge");
    assert.equal(noEdge.hasEdge, false);
    assert.ok(noEdge.targetUsd > 0 && noEdge.targetUsd < 100 * 0.5); // small: well under the per-market cap
    const plan = buildBuy("YES", 0.62, noEdge.wantUsd, fair, DEFAULT_TRADE_CONFIG, noEdge.hasEdge);
    assert.equal(plan.action, "buy");
  }
  const dearer = book([], [[0.04, 500]]); // YES ask 0.96: above the no-edge price limit
  assert.equal(evaluateCandidate(cand({ book: dearer, edge: assessEdge(0.8, dearer, "YES", 5, 300), cfg: loose })).ok, false);
  assert.equal(evaluateCandidate(cand({ book: fair, edge: assessEdge(0.62, fair, "YES", 5, 300), winProb: 0.62, cfg: { ...DEFAULT_TRADE_CONFIG, requireEdge: true } })).ok, false);
  const empty = book([], []);
  assert.equal(evaluateCandidate(cand({ book: empty, edge: assessEdge(0.62, empty, "YES", 5, 300), winProb: 0.62, cfg: loose })).ok, false); // nobody selling: cannot buy
  assert.equal(evaluateCandidate(cand({ lean: null, edge: null })).ok, false); // still needs a call to pick a side
  assert.equal(evaluateCandidate(cand({ book: fair, edge: assessEdge(0.62, fair, "YES", 5, 300), winProb: 0.62, heldSide: "NO", cfg: loose })).ok, false); // still never fights a position
});

test("the plan is visible before anything is bought: preview while OFF, queued orders, and holdings after buying", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trader-"));
  try {
    const assets: Record<string, any> = { BTC: fakeAsset(0.8, deepNo, "T-BTC"), ETH: fakeAsset(0.65, book([], [[0.4, 500]]), "T-ETH") };
    let t = 1_700_000_000_000;
    const tr = new Trader({ getAsset: (s) => assets[s], listAssets: () => Object.keys(assets), env: "demo", logPath: join(dir, "p.jsonl"), now: () => t });
    await tr.tick(); // OFF: preview only
    assert.equal(tr.log.length, 0);
    const planned = tr.plan.filter((r) => r.state === "will-buy");
    assert.equal(planned.length, 2);
    const btc = planned.find((r) => r.asset === "BTC")!;
    assert.equal(btc.side, "YES");
    assert.ok(btc.contracts! > 0 && btc.limitPrice! > 0 && btc.costUsd! > 0);
    assert.equal(btc.tier, "super");
    assert.equal(planned.find((r) => r.asset === "ETH")!.tier, "confident"); // a thin 3-cent profit is still taken
    tr.setMode("paper");
    t += 7000;
    await tr.tick();
    assert.equal(tr.log.length, 1);
    const h = tr.holdings();
    assert.equal(h.length, 1);
    assert.equal(h[0].asset, "BTC");
    assert.ok(h[0].contracts > 0 && Math.abs(h[0].avgPrice - 0.44) < 1e-9);
    assert.ok(tr.summary().plan.length >= 2 && tr.summary().holdings.length === 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when only a few contracts are offered it buys all of them instead of refusing (2 of 10 offered -> buys 2)", () => {
  const shallow = book([], [[0.44, 2]]); // only 2 NO... modelled here as 2 YES contracts at 0.56
  const edge = assessEdge(0.8, shallow, "YES", 10, 300);
  assert.equal(edge.clear, true);
  assert.equal(edge.liquidity.status, "ok");
  assert.match(edge.liquidity.note, /only 2 of 10/);
  const c = evaluateCandidate(cand({ book: shallow, edge, winProb: 0.8 }));
  assert.ok(c.ok, c.ok ? "" : c.reason);
  const plan = buildBuy("YES", 0.8, c.ok ? c.wantUsd : 0, shallow, DEFAULT_TRADE_CONFIG, true);
  assert.equal(plan.action, "buy");
  if (plan.action === "buy") assert.equal(plan.contracts, 2);
  // a few good contracts plus a much worse level: only the good ones are bought
  const mixed = book([], [[0.44, 2], [0.2, 500]]);
  const p2 = buildBuy("YES", 0.9, 50, mixed, DEFAULT_TRADE_CONFIG, true);
  assert.equal(p2.action === "buy" ? p2.contracts : -1, 2);
});

test("profit-focused: any positive profit after Kalshi's fee is taken, however small, including near-certain 97c contracts", () => {
  // thin edge: win 66% vs ask 60c + 2c fee = about 4c expected profit
  const mid = book([], [[0.4, 500]]);
  const thin = evaluateCandidate(cand({ book: mid, edge: assessEdge(0.66, mid, "YES", 5, 300), winProb: 0.66 }));
  assert.ok(thin.ok, thin.ok ? "" : thin.reason);
  if (thin.ok) {
    assert.equal(thin.hasEdge, true);
    assert.match(thin.reason, /expected profit/);
    assert.ok(thin.wantUsd >= DEFAULT_TRADE_CONFIG.minOrderUsd); // never rounds a profitable trade down to nothing
    assert.equal(buildBuy("YES", 0.66, thin.wantUsd, mid, DEFAULT_TRADE_CONFIG, true).action, "buy");
  }
  // almost-sure thing priced at 97c: 99% - 97c - 1c fee = about 1c profit: still bought (used to be refused by a 95c cap)
  const sure = book([], [[0.03, 500]]);
  const e = assessEdge(0.99, sure, "YES", 5, 300);
  assert.equal(e.clear, true);
  const c = evaluateCandidate(cand({ book: sure, edge: e, winProb: 0.99 }));
  assert.ok(c.ok);
  const plan = buildBuy("YES", 0.99, c.ok ? c.wantUsd : 0, sure, DEFAULT_TRADE_CONFIG, true);
  assert.equal(plan.action, "buy");
  // but a price where the fee wipes out the profit is not
  assert.equal(buildBuy("YES", 0.98, 50, book([], [[0.02, 500]]), DEFAULT_TRADE_CONFIG, true).action, "skip");
});

test("a clock that is off is corrected from Kalshi's Date header: an expired-timestamp 401 is retried once with Kalshi's time", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = loadPrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }) as string);
  const stamps: number[] = [];
  const serverNow = Date.now() + 5 * 60_000; // this computer is 5 minutes behind Kalshi
  const f = (async (_url: string, init: any) => {
    const ts = Number(init.headers["KALSHI-ACCESS-TIMESTAMP"]);
    stamps.push(ts);
    const headers = { date: new Date(serverNow).toUTCString() };
    if (Math.abs(ts - serverNow) > 30_000) return new Response(JSON.stringify({ error: { code: "header_timestamp_expired" } }), { status: 401, headers });
    return new Response(JSON.stringify({ balance: 5000 }), { headers });
  }) as unknown as typeof fetch;
  const c = new TradeClient("https://x.test/trade-api/v2", "KEY-ID-1234", key, "v2", f);
  assert.equal(await c.balanceUsd(), 50);
  assert.equal(stamps.length, 2); // first try rejected, second signed with Kalshi's time
  assert.ok(Math.abs(stamps[1] - serverNow) < 5000);
  stamps.length = 0;
  await c.balanceUsd();
  assert.equal(stamps.length, 1); // remembered: no more retries
});

test("V2 NO orders: the reply's average price is the YES price, so it is flipped back to what the NO contract really cost or sold for", async () => {
  const reply = (avg: string) => new Response(JSON.stringify({ order_id: "o", fill_count: "3.00", average_fill_price: avg }), { status: 201 });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const k = loadPrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }) as string);
  const mk = (avg: string) => new TradeClient("https://demo.test/", "ABCDEFGH-1234", k, "v2", (async () => reply(avg)) as unknown as typeof fetch);
  // bought NO with a limit of 85¢; the reply says 0.18 (YES terms): it cost 82¢
  const b = await mk("0.1800").placeBuy({ ticker: "T", side: "NO", contracts: 3, limitPrice: 0.85, clientOrderId: "i" });
  assert.ok(Math.abs(b.avgPrice! - 0.82) < 1e-9);
  // a YES buy is unchanged
  const y = await mk("0.4000").placeBuy({ ticker: "T", side: "YES", contracts: 3, limitPrice: 0.42, clientOrderId: "i" });
  assert.equal(y.avgPrice, 0.4);
  // sold NO with a floor of 60¢; the reply says 0.30: it sold at 70¢
  const s = await mk("0.3000").placeSell({ ticker: "T", side: "NO", contracts: 3, minPrice: 0.6, clientOrderId: "i" });
  assert.ok(Math.abs(s.avgPrice! - 0.7) < 1e-9);
});

test("a key file with the Key ID and the private key separated by a space fills both boxes, even when the PEM lost its line breaks", async () => {
  const page = "../public/keyfile.js"; // plain browser module, no types
  const { splitKeyFile } = await import(page);
  const id = "a952bcbe-ec3b-4b5b-b8f9-11dae589608c";
  const body = "MIIEpAIBAAKCAQEA".repeat(10);
  const flat = `${id} -----BEGIN RSA PRIVATE KEY----- ${body} -----END RSA PRIVATE KEY-----`;
  const a = splitKeyFile(flat);
  assert.equal(a.keyId, id);
  assert.match(a.pem, /^-----BEGIN RSA PRIVATE KEY-----\n[A-Za-z0-9+/=]{64}\n/);
  assert.match(a.pem, /-----END RSA PRIVATE KEY-----\n$/);
  assert.equal(a.pem.replace(/-----[^-]+-----|\s/g, ""), body);
  const b = splitKeyFile(`-----BEGIN PRIVATE KEY-----\r\n${body}\r\n-----END PRIVATE KEY-----\r\n${id}\r\n`); // id after the key, real line breaks
  assert.equal(b.keyId, id);
  assert.equal(b.pem.replace(/-----[^-]+-----|\s/g, ""), body);
  assert.deepEqual(splitKeyFile(id), { keyId: id, pem: "" });
  assert.deepEqual(splitKeyFile("nonsense with spaces"), { keyId: "", pem: "" });
  // the pem it builds is loadable
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const real = (privateKey.export({ type: "pkcs1", format: "pem" }) as string).replace(/\n/g, " ");
  const c = splitKeyFile(`${id} ${real}`);
  assert.ok(loadPrivateKey(c.pem));
});
