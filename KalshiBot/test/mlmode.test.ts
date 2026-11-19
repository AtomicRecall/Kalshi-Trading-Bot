import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger/ledger.ts";
import { PaperResets } from "../src/persist/resets.ts";
import { Trader } from "../src/trading/trader.ts";

const NOW = 1_700_000_000_000;
const line = (o: Record<string, unknown>) => JSON.stringify({ at: NOW - 3_600_000, mode: "paper", asset: "BTC", ticker: "T1", side: "YES", tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.4, feeUsd: null, orderId: "x", status: "filled", note: "why", ...o });
const api = (m: Record<string, { close: number; result: string }>) => (async (url: string) => {
  const t = decodeURIComponent(String(url).split("/markets/")[1]);
  const x = m[t];
  return x ? new Response(JSON.stringify({ market: { ticker: t, event_ticker: "E", status: x.result ? "finalized" : "active", close_time: new Date(x.close).toISOString(), result: x.result } })) : new Response("no", { status: 404 });
}) as unknown as typeof fetch;

test("reset paper P&L: earlier paper trades stop counting (nothing is deleted), live trades are untouched, and the reset is remembered", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rst-"));
  try {
    writeFileSync(join(dir, "trades.jsonl"), [line({ ticker: "A", at: NOW - 7_200_000 }), line({ ticker: "B", at: NOW - 3_000_000 }), line({ ticker: "L", mode: "live", feeUsd: 0.01, at: NOW - 7_200_000 })].join("\n") + "\n");
    const led = new Ledger("demo", dir, "https://x.test", api({ A: { close: NOW - 6_000_000, result: "yes" }, B: { close: NOW - 2_000_000, result: "no" }, L: { close: NOW - 6_000_000, result: "yes" } }));
    await led.refresh(NOW);
    const before = led.view("paper", NOW).summary.trades;
    assert.equal(before, 2);
    assert.notEqual(led.account("paper", NOW).realizedUsd, 0);
    const r = new PaperResets(dir);
    r.reset("house", { house: before }, NOW - 5_000_000); // reset between trade A and trade B
    led.paperSince = () => r.house;
    assert.equal(led.view("paper", NOW).summary.trades, 1); // only B counts now
    assert.equal(led.paperArchived(), 1);
    assert.equal(led.view("live", NOW).summary.trades, 1); // real trades are never reset
    assert.equal(led.brief(NOW).paper.all.trades, 1);
    const again = new PaperResets(dir); // remembered across a restart
    assert.equal(again.house, NOW - 5_000_000);
    assert.equal(again.history.length, 1);
    again.reset("house", {}, NOW);
    led.paperSince = () => again.house;
    assert.equal(led.account("paper", NOW).realizedUsd, 0);
    assert.equal(led.account("paper", NOW).atWorkUsd, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Machine Learning mode: paper only, small stakes, buys leans with no expected profit; outside it the focus is steady profit (an expected profit is always required)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ml-"));
  try {
    let ml = false;
    const tr = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "t.jsonl"), now: () => NOW, learning: () => ml });
    tr.cfg = { ...tr.cfg, requireEdge: false, risk: "aggressive" }; // whatever was saved...
    assert.equal(tr.cfg.requireEdge, false); // the saved no-edge test option applies on paper...
    tr.cfg = { ...tr.cfg, requireEdge: true };
    assert.equal(tr.cfg.requireEdge, true);
    assert.equal(tr.cfg.risk, "aggressive");
    ml = true;
    assert.equal(tr.cfg.requireEdge, false); // learning: also takes leans with no expected profit
    assert.equal(tr.cfg.risk, "cautious"); // ...with small stakes
    assert.equal(tr.savedCfg.risk, "aggressive"); // your own choice is kept for when you leave
    assert.throws(() => tr.setMode("live"), /Machine Learning mode is on/);
    ml = false;
    tr.setMode("paper");
    assert.equal(tr.mode, "paper");
    // real money already running when learning mode is switched on is stopped at the next tick
    const live = new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "t2.jsonl"), now: () => NOW, learning: () => ml });
    (live as any).client = { keyId: "KEY-ID-1234" };
    live.setMode("live");
    ml = true;
    await live.tick();
    assert.equal(live.mode, "off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

