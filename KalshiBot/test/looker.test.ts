import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LookerBrain, featuresFromSnapshot, judgeFlips, SIGNS, REC_MIN, type SignRecord } from "../src/trading/looker.ts";
import { Trader } from "../src/trading/trader.ts";
import { Ledger } from "../src/ledger/ledger.ts";
import { orderFee } from "../src/kalshi/fees.ts";
import type { Snapshot } from "../src/analysis/snapshots.ts";

const T0 = 1_700_000_100_000 - (1_700_000_100_000 % 900_000); // a window open

/** A SYNTHETIC past buy of the favorite (YES at `price`) whose path ends `endDist` from the line and turned back `turn` in the last 60 s. */
function snap(i: number, o: { price?: number; turn: number; won: boolean }): Snapshot {
  const openMs = T0 + i * 900_000;
  const at = openMs + 840_000; // 60 s left
  const k = Math.floor((at - openMs) / 10_000);
  const path = Array.from({ length: 91 }, (_, j) => (j <= k - 6 ? 3 : j <= k ? 3 + (o.turn * (j - (k - 6))) / 6 : 3 + o.turn));
  return {
    id: "s" + i, who: "paper", mode: "paper", at, asset: "BTC", ticker: "KXBTC15M-T" + i, side: "YES", price: o.price ?? 0.85, contracts: 1, secsLeft: 60, openMs, closeMs: openMs + 900_000,
    target: 100, unit: 1, path, market: [], sale: null, result: o.won ? "yes" : "no", won: o.won, pnlUsd: null, holdUsd: null,
    f: { favNow: 3 + o.turn, own5m: 0, broad: 0, broadOf: 8, agree: null, patModel: null },
  };
}

test("measurements from a chart snapshot: how far it turned back in the last 30 and 60 seconds", () => {
  const f = featuresFromSnapshot(snap(0, { turn: -2, won: true }));
  assert.ok(Math.abs((f.m60 ?? 0) + 2) < 1e-9);
  assert.ok(Math.abs((f.m30 ?? 0) + 1) < 1e-9);
  assert.ok(SIGNS.find((s) => s.id === "snapback")!.test(f));
});

test("a sign is bet on only once its scorecard says betting the turn pays, and stops when it no longer does", () => {
  // the cheap side costs about 16¢: turning back hard was followed by a flip 40% of the time (pays), a mild turn never (never pays)
  const hist: Snapshot[] = [];
  for (let i = 0; i < 30; i++) hist.push(snap(i, { turn: -2, won: i % 5 >= 2 }));
  const brain = new LookerBrain(null);
  brain.seed(hist);
  assert.ok(brain.records.snapback.length >= REC_MIN);
  assert.equal(brain.isOpen("snapback"), true);
  const j = judgeFlips(brain.records.snapback);
  assert.ok(j.rate! > 0.35 && j.perContract! > 0);

  const none = new LookerBrain(null);
  none.seed(Array.from({ length: 30 }, (_, i) => snap(i, { turn: -2, won: true })));
  assert.equal(none.isOpen("snapback"), false); // no turn ever came: it only watches

  // live results that stop paying close it again
  const now = T0 + 100 * 900_000;
  for (let i = 0; i < 60; i++) brain.note({ at: now, asset: "BTC", ticker: "L" + i, side: "YES", opp: 0.16, closeMs: now, signs: ["snapback"], bought: true });
  brain.tick(now + 1000, () => "yes");
  assert.equal(brain.isOpen("snapback"), false);
});

test("The Looker buys the cheap side when one side looks safe and the coin is snapping back, and only watches when the sign does not pay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "looker-"));
  try {
    const openMs = T0;
    const now = openMs + 840_000; // 60 s left
    // the feed: a quiet half hour before the window (so a one-minute move can be measured), the line at 100, then up to 104 and back to 102 in the last minute
    const obs: { t: number; v: number }[] = [];
    for (let t = openMs - 1_900_000; t <= now; t += 1000) {
      const wob = Math.sin(t / 7000) * 0.5;
      const v = t < openMs ? 100 + wob : t < now - 60_000 ? 104 + wob * 0.2 : 104 - (2 * (t - (now - 60_000))) / 60_000;
      obs.push({ t, v });
    }
    const series = { slice: (a: number, b: number) => obs.filter((o) => o.t >= a && o.t <= b), lastT: now };
    const book = { yesBids: [{ price: 0.83, size: 500 }], noBids: [{ price: 0.84, size: 500 }], fetchedAt: now }; // YES ask 16¢, NO ask 17¢? (YES ask = 1 - NO bid)
    // YES looks safe: YES ask 1 - 0.16 = 0.84... make YES the favorite: NO bid 0.16 -> YES ask 0.84; YES bid 0.83 -> NO ask 0.17
    book.noBids = [{ price: 0.16, size: 500 }];
    const asset = {
      engine: { signal: { lean: "UP", side: "YES", p: 0.97, headline: "UP / YES", detail: [], secondsToClose: 60, sd: 1, edge: null }, contract: { market: { ticker: "KXBTC15M-LOOK", openTime: new Date(openMs).toISOString(), closeTime: new Date(openMs + 900_000).toISOString(), strike: 100 } } },
      collector: { bookFor: (t: string) => (t === "KXBTC15M-LOOK" ? book : null), series },
    } as any;
    const brain = new LookerBrain(null);
    brain.seeded = true;
    brain.open.snapback = true;
    const mk = (b: LookerBrain, name: string) => new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, name + ".jsonl"), sniperJournalPath: join(dir, name + "-j.json"), now: () => now, sniper: "looker", looker: b });
    const tr = mk(brain, "a");
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1, JSON.stringify(tr.plan.slice(0, 2)));
    assert.equal(tr.log[0].side, "NO"); // the cheap side: it bets on the turn
    assert.ok(tr.log[0].limitPrice <= 0.35);
    assert.equal(tr.snj.entries.length, 1); // in its own journal
    assert.equal(brain.watching.length, 1); // and the setup is scored later

    const shut = new LookerBrain(null);
    shut.seeded = true; // every sign only watched
    const tr2 = mk(shut, "b");
    tr2.setMode("paper");
    await tr2.tick();
    assert.equal(tr2.log.length, 0);
    assert.equal(shut.watching.length, 1); // still watched and scored
    assert.match(tr2.plan.find((r) => r.ticker === "KXBTC15M-LOOK")!.reason, /only watches|Only watching/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the P&L settles a closed window from the bot's own feed at once, and Kalshi's official result replaces it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "instant-"));
  try {
    const close = T0 + 900_000;
    writeFileSync(join(dir, "trades.jsonl"), JSON.stringify({ at: T0 + 600_000, mode: "paper", asset: "BTC", ticker: "KXBTC15M-X", side: "YES", tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.4, feeUsd: null, orderId: "x", status: "filled", note: "" }) + "\n");
    let official = "";
    const f = (async () => new Response(JSON.stringify({ market: { ticker: "KXBTC15M-X", status: official ? "finalized" : "closed", close_time: new Date(close).toISOString(), result: official } }))) as unknown as typeof fetch;
    const led = new Ledger("demo", dir, "https://x.test", f);
    let asked = 0;
    led.estimate = () => (asked++, "no");
    // window still running: undecided, nothing estimated
    assert.equal(led.entries(close - 5000)[0].pnlUsd, null);
    led.estimateTick(close - 5000);
    assert.equal(asked, 0);
    // 2 s after the close: settled from our own feed, marked estimated, counted in the account
    led.estimateTick(close + 2000);
    let e = led.entries(close + 2000)[0];
    assert.equal(e.status, "lost");
    assert.equal(e.estimated, true);
    assert.ok(Math.abs(e.pnlUsd! + (4 + orderFee(10, 0.4))) < 1e-9);
    assert.ok(led.account("paper", close + 2000).realizedUsd < 0);
    assert.equal(led.view("paper", close + 2000).curve.length, 1);
    // Kalshi publishes the official result (YES): it replaces our estimate
    official = "yes";
    await led.refresh(close + 120_000);
    e = led.entries(close + 120_000)[0];
    assert.equal(e.status, "won");
    assert.equal(e.estimated, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scorecard arithmetic: what the cheap side's price needs and what betting the turn made per contract", () => {
  const rec = (flipped: boolean): SignRecord => ({ at: 0, asset: "BTC", ticker: "T", side: "YES", opp: 0.2, flipped, source: "history" });
  const j = judgeFlips([rec(true), rec(false), rec(false), rec(false)]);
  assert.equal(j.n, 4);
  assert.equal(j.flips, 1);
  const fee = 0.07 * 0.2 * 0.8;
  assert.ok(Math.abs(j.needs! - (0.2 + fee)) < 1e-9);
  assert.ok(Math.abs(j.perContract! - ((0.8 - 3 * 0.2) / 4 - fee)) < 1e-9);
});

test("The Looker's take-profit: when the cheap side's bid climbs to its target, it sells and banks the gain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "looker-tp-"));
  try {
    const openMs = T0;
    let now = openMs + 840_000; // 60 s left
    const obs: { t: number; v: number }[] = [];
    for (let t = openMs - 1_900_000; t <= now; t += 1000) {
      const wob = Math.sin(t / 7000) * 0.5;
      obs.push({ t, v: t < openMs ? 100 + wob : t < now - 60_000 ? 104 + wob * 0.2 : 104 - (2 * (t - (now - 60_000))) / 60_000 });
    }
    const series = { slice: (a: number, b: number) => obs.filter((o) => o.t >= a && o.t <= b), lastT: now };
    const book = { yesBids: [{ price: 0.83, size: 500 }], noBids: [{ price: 0.16, size: 500 }], fetchedAt: now }; // YES looks safe at 84¢, NO costs 17¢
    const asset = {
      engine: { signal: { lean: "UP", side: "YES", p: 0.97, headline: "UP / YES", detail: [], secondsToClose: 60, sd: 1, edge: null }, contract: { market: { ticker: "KXBTC15M-LOOK", openTime: new Date(openMs).toISOString(), closeTime: new Date(openMs + 900_000).toISOString(), strike: 100 } } },
      collector: { bookFor: (t: string) => (t === "KXBTC15M-LOOK" ? book : null), series },
    } as any;
    const brain = new LookerBrain(null);
    brain.seeded = true;
    brain.open.snapback = true;
    const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "a.jsonl"), sniperJournalPath: join(dir, "a-j.json"), now: () => now, sniper: "looker", looker: brain, takeProfit: true, takeProfitPath: join(dir, "tp.json") });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1);
    assert.equal(tr.log[0].side, "NO");
    const entry = tr.log[0].avgPrice!;
    assert.match(tr.log[0].note, /take-profit/); // the buy has one
    assert.equal(tr.tp!.levelCents(), 20);
    // the turn comes: NO's bid climbs past the price paid + 20¢
    now += 10_000;
    book.yesBids = [{ price: 0.5, size: 500 }];
    book.noBids = [{ price: Math.round((entry + 0.25) * 100) / 100, size: 500 }];
    book.fetchedAt = now;
    await tr.tick();
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^take-profit/);
    assert.ok(tr.sells[0].price >= entry + 0.2 - 1e-9);
    assert.ok(tr.sells[0].pnlUsd! > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
