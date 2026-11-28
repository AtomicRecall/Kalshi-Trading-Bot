import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger, settle, summarize } from "../src/ledger/ledger.ts";
import { orderFee } from "../src/kalshi/fees.ts";

const NOW = 1_700_000_000_000;

/** SYNTHETIC order-log lines in the format the trader writes. */
const line = (o: Record<string, unknown>) =>
  JSON.stringify({ at: NOW - 3_600_000, mode: "paper", asset: "BTC", ticker: "T1", side: "YES", tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.4, feeUsd: null, orderId: "x", status: "filled", note: "why", ...o });

/** Fake Kalshi market endpoint: ticker -> {close, result}. */
function fakeApi(markets: Record<string, { close: number; result: string }>) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    const t = decodeURIComponent(String(url).split("/markets/")[1]);
    calls.push(t);
    const m = markets[t];
    if (!m) return new Response("nope", { status: 404 });
    return new Response(JSON.stringify({ market: { ticker: t, event_ticker: "E", status: m.result ? "finalized" : "active", close_time: new Date(m.close).toISOString(), result: m.result } }));
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("settlement arithmetic: a win pays $1 per contract minus what was paid and the fee; a loss loses the cost and the fee", () => {
  const w = settle("YES", 10, 0.4, 0.18, "yes");
  assert.equal(w.won, true);
  assert.ok(Math.abs(w.pnl - (10 * 0.6 - 0.18)) < 1e-9);
  const l = settle("YES", 10, 0.4, 0.18, "no");
  assert.equal(l.won, false);
  assert.ok(Math.abs(l.pnl - (-4 - 0.18)) < 1e-9);
  assert.equal(settle("NO", 10, 0.3, 0.1, "no").won, true);
  assert.equal(settle("NO", 10, 0.3, 0.1, "yes").won, false);
});

test("ledger lists every filled order, marks open / pending / won / lost from Kalshi's results, and splits paper from live", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    writeFileSync(
      join(dir, "trades.jsonl"),
      [
        line({ ticker: "WON", side: "YES", filled: 10, avgPrice: 0.4 }), // paper, window ended YES
        line({ ticker: "LOST", side: "NO", filled: 5, avgPrice: 0.6, mode: "live", feeUsd: 0.02 }), // live, window ended YES
        line({ ticker: "OPENW", filled: 4, avgPrice: 0.5 }), // window still running
        line({ ticker: "PEND", filled: 3, avgPrice: 0.5 }), // closed, no result yet
        line({ ticker: "NOFILL", filled: 0, avgPrice: null, status: "nofill" }), // an attempt that bought nothing: not a trade
      ].join("\n") + "\n"
    );
    const api = fakeApi({ WON: { close: NOW - 1000, result: "yes" }, LOST: { close: NOW - 1000, result: "yes" }, OPENW: { close: NOW + 600_000, result: "" }, PEND: { close: NOW - 1000, result: "" } });
    const led = new Ledger("demo", dir, "https://x.test", api.f);
    await led.refresh(NOW);
    const e = Object.fromEntries(led.entries(NOW).map((x) => [x.ticker, x]));
    assert.equal(Object.keys(e).length, 4);
    assert.equal(e.WON.status, "won");
    assert.equal(e.WON.mode, "paper");
    assert.ok(Math.abs(e.WON.feeUsd - orderFee(10, 0.4)) < 1e-9); // paper fee is estimated per order
    assert.ok(Math.abs(e.WON.pnlUsd! - (10 * 0.6 - orderFee(10, 0.4))) < 1e-9);
    assert.equal(e.LOST.status, "lost");
    assert.equal(e.LOST.mode, "live");
    assert.ok(Math.abs(e.LOST.feeUsd - 0.1) < 1e-9); // live: Kalshi's own per-contract fee x contracts
    assert.ok(Math.abs(e.LOST.pnlUsd! - (-3 - 0.1)) < 1e-9);
    assert.equal(e.OPENW.status, "open");
    assert.equal(e.OPENW.pnlUsd, null);
    assert.equal(e.PEND.status, "pending");
    const all = led.view("all", NOW);
    assert.equal(all.summary.trades, 4);
    assert.equal(all.summary.wins, 1);
    assert.equal(all.summary.losses, 1);
    assert.equal(all.summary.open, 1);
    assert.equal(all.summary.pending, 1);
    assert.equal(all.byMode.paper.trades, 3);
    assert.equal(all.byMode.live.trades, 1);
    assert.equal(led.view("paper", NOW).entries.every((x) => x.mode === "paper"), true);
    assert.equal(all.curve.length, 2);
    assert.ok(Math.abs(all.curve.at(-1)!.cum - all.summary.pnlUsd) < 1e-9);
    assert.equal(all.byAsset[0].key, "BTC");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("results are cached on disk so settled windows are never looked up twice, and a pending window is re-checked later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    writeFileSync(join(dir, "trades.jsonl"), line({ ticker: "A" }) + "\n" + line({ ticker: "B" }) + "\n");
    const api = fakeApi({ A: { close: NOW - 1000, result: "no" }, B: { close: NOW - 1000, result: "" } });
    const led = new Ledger("prod", dir, "https://x.test", api.f);
    await led.refresh(NOW);
    assert.deepEqual(api.calls.sort(), ["A", "B"]);
    assert.equal(existsSync(join(dir, "ledger-results.json")), true);
    await led.refresh(NOW + 30_000);
    assert.deepEqual(api.calls.sort(), ["A", "B", "B"]); // only the unsettled one is asked again
    const again = new Ledger("prod", dir, "https://x.test", api.f); // a fresh start remembers settled results
    assert.equal(again.entries(NOW).find((x) => x.ticker === "A")!.status, "lost");
    assert.equal(again.env, "prod");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the trade log is read again only when it changes: a new trade, a result learned or a window closing still shows at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const p = join(dir, "trades.jsonl");
    writeFileSync(p, line({ ticker: "A" }) + "\n");
    const api = fakeApi({ A: { close: NOW - 1000, result: "yes" }, B: { close: NOW + 60_000, result: "" } });
    const led = new Ledger("prod", dir, "https://x.test", api.f);
    const first = led.entries(NOW);
    assert.equal(first.length, 1);
    assert.equal(first[0].status, "pending"); // result not looked up yet
    first.pop(); // what a caller does with the list does not change the next answer
    assert.equal(led.entries(NOW).length, 1);
    // a new trade is appended
    appendFileSync(p, line({ ticker: "B", at: NOW - 1000 }) + "\n");
    assert.deepEqual(led.entries(NOW).map((e) => e.ticker).sort(), ["A", "B"]);
    // results learned
    await led.refresh(NOW);
    const after = led.entries(NOW);
    assert.equal(after.find((e) => e.ticker === "A")!.status, "won");
    assert.equal(after.find((e) => e.ticker === "B")!.status, "open");
    // B's window closes: open -> pending, without the log changing
    assert.equal(led.entries(NOW + 120_000).find((e) => e.ticker === "B")!.status, "pending");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger CSV has one row per trade with the profit, and quotes the reason text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    writeFileSync(join(dir, "trades.jsonl"), line({ ticker: "A", note: 'said "go" , then' }) + "\n");
    const led = new Ledger("demo", dir, "https://x.test", fakeApi({ A: { close: NOW - 1000, result: "yes" } }).f);
    await led.refresh(NOW);
    const csv = led.csv("all", NOW).trim().split("\n");
    assert.equal(csv.length, 2);
    assert.match(csv[0], /^time_utc,environment,mode,asset,market,side,contracts,avg_price,cost_usd,end_price,ended_for_usd,gross_usd,fee_usd,status,result,closed_utc,pnl_usd,roi,reason$/);
    assert.match(csv[1], /,demo,paper,BTC,A,YES,10,0\.4000,4\.0000,/);
    assert.match(csv[1], /,won,yes,/);
    assert.ok(csv[1].endsWith('"said ""go"" , then"'));
    assert.equal(summarize([]).winRate, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sale closes every buy of its market (top-ups included), not only the first one, and its fee is shared by contracts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const t0 = NOW - 600_000;
    writeFileSync(
      join(dir, "trades.jsonl"),
      [
        line({ ticker: "TU", at: t0, filled: 10, avgPrice: 0.6 }),
        line({ ticker: "TU", at: t0 + 5_000, filled: 5, avgPrice: 0.62 }), // top-up, sold with the first
        JSON.stringify({ kind: "sell", at: t0 + 60_000, mode: "paper", asset: "BTC", ticker: "TU", side: "YES", contracts: 15, price: 0.9, buyAt: t0, feeUsd: 0.3, reason: "take-profit: x", pnlUsd: 3 }),
      ].join("\n") + "\n"
    );
    const led = new Ledger("demo", dir, "https://x.test", fakeApi({ TU: { close: NOW + 600_000, result: "" } }).f);
    await led.refresh(NOW);
    const es = led.entries(NOW);
    assert.equal(es.length, 2);
    assert.ok(es.every((x) => x.sold && x.sold.price === 0.9 && x.status === "won"));
    const topUp = es.find((x) => x.contracts === 5)!;
    assert.ok(Math.abs(topUp.feeUsd - (orderFee(5, 0.62) + 0.1)) < 1e-9); // its own buy fee + a third of the 0.30 sale fee
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
