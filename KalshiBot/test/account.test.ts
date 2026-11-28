import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPrivateKey } from "../src/trading/signer.ts";
import { TradeClient } from "../src/trading/tradeClient.ts";
import { Trader, PAPER_EQUITY_USD } from "../src/trading/trader.ts";
import { Ledger } from "../src/ledger/ledger.ts";
import { orderFee } from "../src/kalshi/fees.ts";

const NOW = 1_700_000_000_000;
const line = (o: Record<string, unknown>) => JSON.stringify({ at: NOW - 3_600_000, mode: "paper", asset: "BTC", ticker: "T1", side: "YES", tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.4, feeUsd: null, orderId: "x", status: "filled", note: "why", ...o });
function fakeApi(markets: Record<string, { close: number; result: string }>) {
  return (async (url: string) => {
    const t = decodeURIComponent(String(url).split("/markets/")[1]);
    const m = markets[t];
    if (!m) return new Response("nope", { status: 404 });
    return new Response(JSON.stringify({ market: { ticker: t, event_ticker: "E", status: m.result ? "finalized" : "active", close_time: new Date(m.close).toISOString(), result: m.result } }));
  }) as unknown as typeof fetch;
}

test("paper account: total = $1,000 + profit already made; cash = total - money riding on open and awaiting windows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acct-"));
  try {
    writeFileSync(join(dir, "trades.jsonl"), [line({ ticker: "WON", filled: 10, avgPrice: 0.4 }), line({ ticker: "PEND", filled: 10, avgPrice: 0.5 }), line({ ticker: "RUN", filled: 4, avgPrice: 0.5 })].join("\n") + "\n");
    const led = new Ledger("demo", dir, "https://x.test", fakeApi({ WON: { close: NOW - 1000, result: "yes" }, PEND: { close: NOW - 1000, result: "" }, RUN: { close: NOW + 600_000, result: "" } }));
    await led.refresh(NOW);
    const a = led.account("paper", NOW);
    const won = 10 * 0.6 - orderFee(10, 0.4);
    assert.ok(Math.abs(a.realizedUsd - won) < 1e-9);
    assert.ok(Math.abs(a.atWorkUsd - (10 * 0.5 + orderFee(10, 0.5) + 4 * 0.5 + orderFee(4, 0.5))) < 1e-9);
    assert.equal(a.open, 1);
    assert.equal(a.pending, 1);
    assert.deepEqual(led.account("live", NOW), { realizedUsd: 0, atWorkUsd: 0, open: 0, pending: 0 });
    const tr = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "none.jsonl"), now: () => NOW, paperAccount: () => led.account("paper", NOW) });
    tr.setMode("paper");
    const v = tr.accountView()!;
    assert.ok(Math.abs(v.equityUsd - (PAPER_EQUITY_USD + won)) < 1e-9);
    assert.ok(Math.abs(v.cashUsd - (v.equityUsd - a.atWorkUsd)) < 1e-9);
    assert.ok(Math.abs(v.deployedUsd - a.atWorkUsd) < 1e-9);
    assert.equal(v.realizedUsd, won);
    // without a ledger the old fixed figures are kept
    const plain = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "none2.jsonl"), now: () => NOW });
    plain.setMode("paper");
    assert.equal(plain.accountView()!.equityUsd, PAPER_EQUITY_USD);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("header brief: profit today and all time for paper and live, win rate, and every undecided position", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brief-"));
  try {
    const old = NOW - 3 * 86_400_000;
    writeFileSync(
      join(dir, "trades.jsonl"),
      [
        line({ ticker: "OLDW", at: old }), // settled three days ago
        line({ ticker: "TODW" }), // settled today, a winner
        line({ ticker: "TODL", side: "NO", avgPrice: 0.6, filled: 5, mode: "live", feeUsd: 0.02 }), // live loser today
        line({ ticker: "RUN", filled: 4, avgPrice: 0.5 }),
      ].join("\n") + "\n"
    );
    const led = new Ledger("demo", dir, "https://x.test", fakeApi({ OLDW: { close: old + 900_000, result: "yes" }, TODW: { close: NOW - 1000, result: "yes" }, TODL: { close: NOW - 1000, result: "yes" }, RUN: { close: NOW + 600_000, result: "" } }));
    await led.refresh(NOW);
    const b = led.brief(NOW);
    assert.equal(b.paper.all.trades, 3);
    assert.equal(b.paper.all.wins, 2);
    assert.equal(b.paper.today.wins, 1);
    assert.equal(b.paper.today.trades, 2); // the winner and the still-running one; the 3-day-old one is not today
    assert.equal(b.live.all.losses, 1);
    assert.ok(b.live.today.pnlUsd < 0);
    assert.ok(Math.abs(b.paper.all.pnlUsd - 2 * (10 * 0.6 - orderFee(10, 0.4))) < 1e-9);
    assert.equal(b.positions.length, 1);
    assert.equal(b.positions[0].ticker, "RUN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Kalshi balance: cash and Kalshi's own value of the positions are both read, so the live total is Kalshi's number", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = loadPrivateKey(privateKey.export({ type: "pkcs1", format: "pem" }) as string);
  const f = (async (url: string) => {
    if (String(url).endsWith("/portfolio/balance")) return new Response(JSON.stringify({ balance: 12345, portfolio_value: 678 }));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const c = new TradeClient("https://x.test/trade-api/v2", "KEY-ID-1234", key, "v2", f);
  const b = await c.balanceInfo();
  assert.equal(b.cashUsd, 123.45);
  assert.equal(b.portfolioUsd, 6.78);
  assert.equal(await c.balanceUsd(), 123.45);
  const tr = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(tmpdir(), "nope-" + Date.now() + ".jsonl"), now: () => NOW });
  tr.setClient(c);
  tr.snapshot = { balanceUsd: 123.45, portfolioUsd: 6.78, positions: [{ ticker: "A", net: 10, exposureUsd: 5 }], resting: [], fetchedAt: NOW };
  const v = tr.accountView()!;
  assert.equal(v.source, "live");
  assert.ok(Math.abs(v.equityUsd - 130.23) < 1e-9); // cash + Kalshi's value, not cash + cost
  assert.equal(v.marked, true);
  tr.snapshot = { balanceUsd: 123.45, positions: [{ ticker: "A", net: 10, exposureUsd: 5 }], resting: [], fetchedAt: NOW }; // older reply without a portfolio value
  assert.ok(Math.abs(tr.accountView()!.equityUsd - 128.45) < 1e-9);
  assert.equal(tr.accountView()!.marked, false);
});

test("trader options survive a restart, but trading mode always starts OFF", () => {
  const dir = mkdtempSync(join(tmpdir(), "set-"));
  try {
    const mk = () => new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "t.jsonl"), settingsPath: join(dir, "trader-settings.json"), now: () => NOW });
    const a = mk();
    a.setRisk("aggressive");
    a.setPartial(true);
    a.setMode("paper");
    const b = mk();
    assert.equal(b.cfg.risk, "aggressive");
    assert.equal(b.savedCfg.partial, true); // whole / partial contracts is kept
    assert.equal(b.cfg.requireEdge, false); // "only buy when profit is expected" is retired: always off
    assert.equal(b.mode, "off");
    writeFileSync(join(dir, "trader-settings.json"), "{broken"); // damaged file: the backup copy is used
    assert.equal(mk().cfg.risk, "aggressive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper accounts can start from the connected account's balance instead of $1,000", () => {
  let start = 1000;
  const tr = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(tmpdir(), "ps-" + Date.now() + ".jsonl"), now: () => NOW, paperStartUsd: () => start, paperAccount: () => ({ realizedUsd: 12.5, atWorkUsd: 20, open: 1, pending: 0 }) });
  tr.setMode("paper");
  assert.equal(tr.accountView()!.equityUsd, 1012.5);
  start = 37.4; // the connected account holds $37.40
  const v = tr.accountView()!;
  assert.ok(Math.abs(v.equityUsd - 49.9) < 1e-9 && v.startUsd === 37.4);
  assert.ok(Math.abs(v.cashUsd - 29.9) < 1e-9);
});
