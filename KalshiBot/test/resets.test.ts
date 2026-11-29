import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PaperResets } from "../src/persist/resets.ts";
import { Ledger } from "../src/ledger/ledger.ts";

const T0 = 1_700_000_000_000;
const buy = (at: number, mode: "paper" | "live", ticker: string) => ({ at, mode, asset: "BTC", ticker, side: "YES", tier: "confident", requested: 5, limitPrice: 0.6, filled: 5, avgPrice: 0.55, feeUsd: mode === "live" ? 0.01 : null, orderId: "o", status: "filled" });

test("a real-money P&L reset sets earlier real trades aside (kept in the log), leaves paper alone, and is remembered across a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "rs-"));
  try {
    writeFileSync(join(dir, "trades.jsonl"), [buy(T0, "live", "T-1"), buy(T0 + 1000, "paper", "T-2"), buy(T0 + 5000, "live", "T-3")].map((x) => JSON.stringify(x)).join("\n") + "\n");
    const r = new PaperResets(dir);
    const led = new Ledger("demo", dir, "http://127.0.0.1:9");
    led.paperSince = () => r.house;
    led.liveSince = () => r.live.house;
    assert.equal(led.entries().length, 3);
    r.resetLive("house", { house: 2 }, T0 + 2000);
    // the real trade before the reset no longer counts; the paper trade and the later real one do
    assert.deepEqual(led.entries().map((e) => e.ticker).sort(), ["T-2", "T-3"]);
    assert.equal(led.liveArchived(), 1);
    assert.equal(led.paperArchived(), 0);
    assert.equal(r.house, 0); // the paper account is not reset by it
    assert.equal(r.history.at(-1)!.mode, "live");
    // after a restart
    const again = new PaperResets(dir);
    assert.equal(again.live.house, T0 + 2000);
    assert.equal(again.live.sniper, 0);
    // a paper reset does not touch the real-money one
    again.reset("house", {}, T0 + 3000);
    assert.equal(new PaperResets(dir).live.house, T0 + 2000);
    // "all" resets every trader's real-money P&L
    again.resetLive("all", {}, T0 + 4000);
    assert.deepEqual(Object.values(new PaperResets(dir).live), [T0 + 4000, T0 + 4000, T0 + 4000, T0 + 4000, T0 + 4000, T0 + 4000, T0 + 4000]); // every trader, the Default Gambler and The Looker included
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
