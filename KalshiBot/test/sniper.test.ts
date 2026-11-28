import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });
function asset(o: { p?: number; secs?: number; end?: number; lo?: number; bk: OrderBook; price0?: number; sd?: number }) {
  const end = o.end ?? 100.6;
  return {
    engine: {
      signal: { lean: "UP", side: "YES", p: o.p ?? 0.985, headline: "x", detail: [], secondsToClose: o.secs ?? 100, edge: null, edgeNote: "", favSigma: 1.4, sd: o.sd ?? 0.1, price0: o.price0 ?? 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 100, med: end, lo: o.lo ?? end - 0.1, hi: end + 0.1, xlo: end - 0.2, xhi: end + 0.2 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-SN", closeTime: new Date(T0 + 200_000).toISOString(), openTime: new Date(T0 - 700_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => o.bk },
  } as any;
}
const run = async (o: Parameters<typeof asset>[0]) => {
  const dir = mkdtempSync(join(tmpdir(), "sn-"));
  try {
    const tr = new Trader({ getAsset: () => asset(o), listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniper: "sniper", now: () => T0 });
    tr.setMode("paper");
    await tr.tick();
    return { log: tr.log.slice(), reason: tr.plan[0]?.reason ?? "" };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("Sniper waits for the last moments and buys only when every projection line agrees; less time needs less proof, and 80-86c is bought only when extremely obvious and near the end", async () => {
  const good = book([[0.88, 500]], [[0.09, 500]]); // YES ask 91c
  const ok = await run({ bk: good });
  assert.equal(ok.log.length, 1);
  assert.equal(ok.log[0].side, "YES");
  assert.match(ok.log[0].note, /SNIPER: 100s left, YES at 91¢ \(87-93¢ \(must be 100% obvious\)\)\. Every projection line stays on the YES side/);
  assert.match(ok.log[0].note, /Stop-loss at 73¢/);
  assert.equal((await run({ bk: good, secs: 400 })).log.length, 0); // too early
  assert.match((await run({ bk: good, secs: 400 })).reason, /not in the last 5 minutes/);
  assert.match((await run({ bk: book([[0.8, 500]], [[0.17, 500]]), secs: 200 })).reason, /last 2\.5 minutes/); // 83c: wait for the end
  assert.equal((await run({ bk: book([[0.8, 500]], [[0.17, 500]]), secs: 120 })).log.length, 1); // 83c, extremely obvious, near the end: bought
  assert.match((await run({ bk: book([[0.7, 500]], [[0.27, 500]]), secs: 100 })).reason, /outside the 80-99¢ range/);
  assert.equal((await run({ bk: book([[0.96, 500]], [[0.02, 500]]) })).log.length, 1); // 98c still leaves a profit: bought
  assert.match((await run({ bk: book([[0.99, 500]], []) })).reason, /no YES price on offer/);
  const bad = await run({ bk: good, end: 99.8 }); // projected graph ends below the line
  assert.equal(bad.log.length, 0);
  assert.match(bad.reason, /not obvious: the projection lines/);
  assert.match((await run({ bk: good, lo: 99.9 })).reason, /not obvious/); // even its low edge must stay on the right side
  assert.match((await run({ bk: good, price0: 99.9 })).reason, /not obvious/); // the price itself is on the wrong side
  assert.match((await run({ bk: good, p: 0.9 })).reason, /only 90\.0% sure/);
  // the same margin: too thin with 100s left, enough with 40s left (less time, more confidence)
  const thin = { bk: good, sd: 0.25 };
  assert.match((await run({ ...thin, secs: 100 })).reason, /not obvious enough yet/);
  assert.equal((await run({ ...thin, secs: 40 })).log.length, 1);
});

test("Sniper with real money: needs a connected key, is blocked by Machine Learning mode, and places a buy-only order through the client when the rules pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snl-"));
  try {
    const placed: any[] = [];
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: T0 }),
      netYesPosition: async () => 0,
      placeBuy: async (o: any) => { placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: o.limitPrice - 0.01, feePaid: 0.01, raw: {} }; },
    };
    let ml = false;
    const tr = new Trader({ getAsset: () => asset({ bk: book([[0.88, 500]], [[0.09, 500]]) }), listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniper: "sniper", learning: () => ml, now: () => T0 });
    assert.throws(() => tr.setMode("live"), /connect an API key/);
    tr.setClient(client);
    ml = true;
    assert.throws(() => tr.setMode("live"), /Machine Learning mode is on/);
    ml = false;
    tr.setMode("live");
    await tr.refreshAccount();
    await tr.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(placed.length, 1);
    assert.equal(placed[0].side, "YES");
    assert.ok(placed[0].limitPrice <= 0.99 && placed[0].contracts >= 1);
    assert.equal(tr.log.at(-1)!.mode, "live");
    assert.match(tr.log.at(-1)!.note, /SNIPER/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { gain } from "../src/trading/sniperjournal.ts";

test("profit is shown as what it ended for minus what it cost: bought for $3.00, ended for $3.11 is +11c, not +$3.11", () => {
  assert.equal(gain(3.11 - 3.0), "+11¢");
  assert.equal(gain(-0.4), "-40¢");
  assert.equal(gain(1.25), "+$1.25");
  assert.equal(gain(0), "+0¢");
});

test("Sniper protects every buy: a price stop and a thesis stop (the price crossing the line), journals the trade, and writes what to think about next time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sns-"));
  try {
    const b = { bk: book([[0.88, 500]], [[0.09, 500]]) };
    let now = T0;
    let result: "yes" | "no" | null = null;
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "sniper", officialResult: () => result, now: () => now });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1);
    assert.equal(tr.guards.size, 1);
    const e = tr.snj.entries[0];
    assert.equal(e.side, "YES");
    assert.ok(e.checks.length >= 8 && e.checks.every((c) => c.ok));
    assert.match(e.why, /Every projection line stays on the YES side/);
    assert.equal(e.stopBid, 0.73);
    // the price crosses to the wrong side of the line with time left: the thesis stop sells
    a.engine.signal.price0 = 99.5; // 0.5 below the line, sd 0.1: well over 0.25 sd
    b.bk = book([[0.8, 500]], [[0.19, 500]]);
    now += 7000;
    await tr.tick();
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /thesis broken/);
    assert.ok(tr.sells[0].pnlUsd < 0);
    // after the window closes the journal explains what happened and what to think next time
    now = T0 + 300_000;
    result = "yes"; // it would have won if held: the stop was too sensitive
    await tr.tick();
    const r = tr.snj.entries[0].result!;
    assert.equal(tr.snj.entries[0].status, "reviewed");
    assert.equal(r.how, "stop");
    assert.match(r.happened, /Bought \d+ YES at 91¢ \(cost \$/);
    assert.match(r.happened, /holding would have made \+/);
    assert.match(r.next, /stop was too sensitive/);
    assert.ok(r.netCents < 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { SniperJournal } from "../src/trading/sniperjournal.ts";

test("Sniper journal: a held win is explained in cents; a loss with a thin margin is noted, then the second one raises the distance required", () => {
  const j = new SniperJournal(null, () => T0 + 400_000);
  const open = (t: string, fav = 1.2) => j.open({ at: T0, mode: "paper", asset: "BTC", ticker: t, side: "YES", contracts: 10, entry: 0.9, secsLeft: 200, closeMs: T0 + 300_000, stopBid: 0.72, why: "w", checks: [{ name: "last 5 minutes", ok: true, detail: "200s" }, { name: "model sure enough", ok: true, detail: "97%" }], favSigma: fav, pSide: 0.97, tightest: 0.2 });
  open("W");
  j.tick(T0 + 400_000, () => "yes");
  const w = j.entries[0].result!;
  assert.equal(w.verdict, "good");
  assert.match(w.happened, /ended for \$10\.00: \+\d+¢ after fees/);
  assert.equal(w.netCents, Math.round((w.netUsd / 10) * 100));
  open("L1");
  j.tick(T0 + 400_000, () => "no");
  assert.match(j.entries[1].result!.next, /only 1\.2 standard deviations/);
  assert.match(j.entries[1].result!.next, /First time: noted/);
  assert.equal(j.params.minFav, 1);
  open("L2");
  j.tick(T0 + 400_000, () => "no");
  assert.match(j.entries[2].result!.next, /now applied/);
  assert.equal(j.params.minFav, 1.25);
});

test("Sniper 2 waits for 85c, checks the distance from the target and the time, buys with under 2 minutes left when the model is sure enough, and puts a 25c stop below the price paid", async () => {
  const run2 = async (o: Parameters<typeof asset>[0] & { edge?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "s2-"));
    try {
      const tr = new Trader({ getAsset: () => asset(o), listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "s2j.json"), sniper: "sniper2", now: () => T0 });
      tr.setRequireEdge(o.edge ?? false);
      tr.setMode("paper");
      await tr.tick();
      return { tr, log: tr.log.slice(), reason: tr.plan[0]?.reason ?? "" };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const ask86 = book([[0.85, 500]], [[0.13, 500]]); // YES ask 87c
  const ok = await run2({ bk: ask86, p: 0.7, sd: 0.3, secs: 100 });
  assert.equal(ok.log.length, 1);
  assert.equal(ok.log[0].side, "YES");
  assert.match(ok.log[0].note, /SNIPER 2: YES reached 87¢ with 100s left/);
  assert.match(ok.log[0].note, /Stop-loss at 62¢ \(25¢ below\)/); // 20-30c below the price paid
  assert.equal(ok.tr.guards.size, 1);
  assert.equal(ok.tr.snj.kind, "sniper2");
  assert.equal(ok.tr.snj.params.minP, 0.6);
  assert.match((await run2({ bk: ask86, p: 0.7, secs: 130 })).reason, /not under 2 minutes yet/);
  assert.match((await run2({ bk: ask86, p: 0.7, secs: 100, edge: true })).reason, /^SNIPER 2: YES reached 87¢/); // "only buy when profit is expected" is retired: it buys
  assert.match((await run2({ bk: book([[0.7, 500]], [[0.28, 500]]), p: 0.7, secs: 100 })).reason, /waiting for a contract to reach 85¢/);
  assert.match((await run2({ bk: ask86, p: 0.55, sd: 0.3, secs: 100 })).reason, /only 55% sure \(needs 60%\)/);
  assert.match((await run2({ bk: ask86, p: 0.7, price0: 99.8, sd: 0.3, secs: 100 })).reason, /wrong side of the line/);
});

test("Sniper 2 learns its threshold from the journal: two losses raise the required chance by 5 points (never above 70%), three easy wins lower it by 2 (never below 50%)", () => {
  const j = new SniperJournal(null, () => T0 + 400_000, "sniper2");
  const open = (t: string, pSide: number) => j.open({ at: T0, mode: "paper", asset: "BTC", ticker: t, side: "YES", contracts: 10, entry: 0.87, secsLeft: 90, closeMs: T0 + 300_000, stopBid: 0.62, why: "w", checks: [{ name: "c", ok: true, detail: "d" }], favSigma: 1, pSide, tightest: 0.2 });
  open("L1", 0.62);
  j.tick(T0 + 400_000, () => "no");
  assert.equal(j.params.minP, 0.6);
  open("L2", 0.62);
  j.tick(T0 + 400_000, () => "no");
  assert.equal(j.params.minP, 0.65);
  for (const t of ["W1", "W2", "W3"]) { open(t, 0.7); j.tick(T0 + 400_000, () => "yes"); }
  assert.equal(j.params.minP, 0.63);
});

test("manual stop-loss: the distance below the price paid, the thesis stop on/off and its distance, and a confirm time are all yours to set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stp-"));
  try {
    const b = { bk: book([[0.88, 500]], [[0.09, 500]]) }; // YES ask 91c
    let now = T0;
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), settingsPath: join(dir, "s.json"), sniper: "sniper", now: () => now });
    assert.throws(() => tr.setStopTuning({ stopCents: 0 }), /between 1 and 95/);
    tr.setStopTuning({ stopCents: 40, thesisStop: false, stopHoldSec: 5 });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.guards.get("T-SN")!.stopBid, 0.51); // 91¢ - 40¢ instead of the automatic 73¢
    assert.equal(tr.positions()[0].stop!.stopBid, 0.51);
    // the price is on the wrong side of the line but the thesis stop is off, and the bid (80¢) is above the manual stop: it holds
    a.engine.signal.price0 = 99.5;
    b.bk = book([[0.8, 500]], [[0.19, 500]]);
    now += 7000;
    await tr.tick();
    assert.equal(tr.sells.length, 0);
    // the bid drops to the stop: it must stay there 5 s before it sells
    b.bk = book([[0.5, 500]], [[0.49, 500]]);
    now += 2000;
    await tr.tick();
    assert.equal(tr.sells.length, 0);
    now += 6000;
    await tr.tick();
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /stop-loss: the bid fell to 50¢ \(bought at 91¢, stop at 51¢\)/);
    // the settings survive a restart
    const again = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t2.jsonl"), settingsPath: join(dir, "s.json"), now: () => now });
    assert.equal(again.savedCfg.stopCents, 40);
    assert.equal(again.savedCfg.thesisStop, false);
    assert.equal(again.savedCfg.stopHoldSec, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { buildSellBody } from "../src/trading/tradeClient.ts";

test("sell orders: V2 selling YES offers it, selling NO bids YES at 1-p; legacy uses action sell; both immediate-or-cancel", () => {
  const y = buildSellBody({ ticker: "T", side: "YES", contracts: 5, minPrice: 0.6, clientOrderId: "c" }, "v2");
  assert.deepEqual([y.body.side, y.body.price, y.body.time_in_force], ["ask", "0.6000", "immediate_or_cancel"]);
  const n = buildSellBody({ ticker: "T", side: "NO", contracts: 5, minPrice: 0.6, clientOrderId: "c" }, "v2");
  assert.deepEqual([n.body.side, n.body.price], ["bid", "0.4000"]);
  const l = buildSellBody({ ticker: "T", side: "NO", contracts: 5, minPrice: 0.6, clientOrderId: "c" }, "legacy");
  assert.deepEqual([l.body.action, l.body.side, l.body.no_price], ["sell", "no", 60]);
  assert.throws(() => buildSellBody({ ticker: "T", side: "YES", contracts: 0, minPrice: 0.6, clientOrderId: "c" }, "v2"), /at least 0.01/);
  assert.equal(buildSellBody({ ticker: "T", side: "YES", contracts: 2.37, minPrice: 0.6, clientOrderId: "c" }, "v2").body.count, "2.37"); // partial holdings sell in hundredths
  assert.throws(() => buildSellBody({ ticker: "T", side: "YES", contracts: 0.5, minPrice: 0.6, clientOrderId: "c" }, "legacy"), /at least 1/);
});

test("real-money stop-loss: a real buy is protected like a paper one and sold (only what the bot bought, never more than the account holds) when the stop is hit", async () => {
  const run3 = async (held: number | null) => {
    const dir = mkdtempSync(join(tmpdir(), "rsl-"));
    try {
      const b = { bk: book([[0.88, 500]], [[0.09, 500]]) }; // YES ask 91c
      const a = asset({ bk: b.bk });
      a.collector.bookFor = () => b.bk;
      const placed: any[] = [];
      const sold: any[] = [];
      let bought = 0;
      const client: any = {
        keyId: "KEY-ID-1234",
        orderApi: "v2",
        account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: T0 }),
        netYesPosition: async () => (held === null ? bought : held),
        placeBuy: async (o: any) => { bought = o.contracts; placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: 0.91, feePaid: 0.01, raw: {} }; },
        placeSell: async (o: any) => { sold.push(o); return { orderId: "s1", filled: o.contracts, avgPrice: o.minPrice + 0.04, feePaid: 0.01, raw: {} }; },
      };
      let now = T0;
      const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "sniper", now: () => now });
      tr.setClient(client);
      tr.setMode("live");
      await tr.refreshAccount();
      await tr.tick();
      await new Promise((r) => setTimeout(r, 20));
      const guard = tr.guards.get("T-SN");
      const buyNote = tr.log.at(-1)!.note;
      b.bk = book([[0.6, 500]], [[0.39, 500]]); // the bid collapses to 60c, under the 73c stop
      now += 7000;
      await tr.tick();
      await new Promise((r) => setTimeout(r, 30));
      return { tr, placed, sold, guard, buyNote };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const ok = await run3(null);
  assert.equal(ok.placed.length, 1);
  assert.equal(ok.guard!.mode, "live");
  assert.equal(ok.guard!.stopBid, 0.73);
  assert.match(ok.buyNote, /LIVE \(stop-loss at 73¢\)/);
  assert.equal(ok.sold.length, 1);
  assert.equal(ok.sold[0].side, "YES");
  assert.equal(ok.sold[0].contracts, ok.placed[0].contracts); // exactly what it bought
  assert.equal(ok.sold[0].minPrice, 0.55); // a few cents under the 60c bid
  assert.equal(ok.tr.sells.length, 1);
  assert.equal(ok.tr.sells[0].mode, "live");
  assert.ok(ok.tr.sells[0].pnlUsd < 0);
  assert.equal(ok.tr.guards.size, 0);
  const none = await run3(0); // the account holds none of it any more: nothing is sold
  assert.equal(none.sold.length, 0);
  assert.equal(none.tr.guards.size, 0);
  const two = await run3(2); // holds only 2: sells at most 2 and keeps guarding the rest
  assert.equal(two.sold.length, 1);
  assert.equal(two.sold[0].contracts, 2);
  assert.equal(two.tr.guards.size, 1);
});

test("real orders follow the paper rule at send time: a price that ran away is not chased, the plan's own limit is sent, and a fresh account read saves a slow call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fast-"));
  try {
    const b = { bk: book([[0.88, 500]], [[0.09, 500]]) }; // YES ask 91c
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const placed: any[] = [];
    let netCalls = 0;
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: T0 }),
      netYesPosition: async () => { netCalls++; return 0; },
      placeBuy: async (o: any) => { placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: o.limitPrice - 0.01, feePaid: 0.01, raw: {} }; },
    };
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniper: "sniper", now: () => T0 });
    tr.setClient(client);
    tr.setMode("live");
    await tr.refreshAccount();
    const ctx = { closeMs: T0 + 200_000, winRaw: 0.98, winCal: 0.98, secs: 100, favSigma: 2, agree: 1, price0: 100.5, sd: 0.1, strikeGap: null, patterns: [], why: ["w"], context: [] };
    const exec = (limit: number) => (tr as any).execute("live", "BTC", "T-SN", { side: "YES", contracts: 5, limitPrice: limit, expectedAvg: 0.91 }, "super", "why", b.bk, ctx);
    b.bk = book([[0.94, 500]], [[0.03, 500]]); // the ask ran from 91c to 97c while the order was being prepared
    await exec(0.92);
    assert.equal(placed.length, 0);
    assert.match(tr.log.at(-1)!.note, /price moved from about 91¢ to 97¢/);
    b.bk = book([[0.88, 500]], [[0.09, 500]]); // back to 91c
    await exec(0.95); // the plan's limit is sent as it is, exactly what a paper buy fills against
    assert.equal(placed.length, 1);
    assert.equal(placed[0].limitPrice, 0.95);
    assert.equal(netCalls, 0); // the account read is fresh: no extra round trip before the order
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Machine Learning mode switches real buying off but a real position that is already held keeps its stop-loss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mlst-"));
  try {
    const b = { bk: book([[0.88, 500]], [[0.09, 500]]) };
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const sold: any[] = [];
    let bought = 0;
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: T0 }),
      netYesPosition: async () => bought,
      placeBuy: async (o: any) => { bought = o.contracts; return { orderId: "o1", filled: o.contracts, avgPrice: 0.91, feePaid: 0.01, raw: {} }; },
      placeSell: async (o: any) => { sold.push(o); return { orderId: "s1", filled: o.contracts, avgPrice: o.minPrice + 0.04, feePaid: 0.01, raw: {} }; },
    };
    let ml = false;
    let now = T0;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "sniper", learning: () => ml, now: () => now });
    tr.setClient(client);
    tr.setMode("live");
    await tr.refreshAccount();
    await tr.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(tr.guards.size, 1);
    ml = true; // Machine Learning mode goes on while the real position is held
    b.bk = book([[0.6, 500]], [[0.39, 500]]);
    now += 7000;
    await tr.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tr.mode, "off"); // no more real buying
    assert.equal(sold.length, 1); // but the stop still sold what it bought
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Sniper 2's stop-loss can be switched off and on: off, a buy gets no stop and is held to the end; switching applies at once to an open position", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s2off-"));
  try {
    const bk = { v: book([[0.85, 500]], [[0.13, 500]]) }; // YES ask 87c, bid 85c
    const a = asset({ bk: bk.v, p: 0.7, sd: 0.3, secs: 100 });
    a.collector.bookFor = () => bk.v;
    const mk = () => {
      const t = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t" + Math.random() + ".jsonl"), sniperJournalPath: join(dir, "s2j" + Math.random() + ".json"), sniper: "sniper2", now: () => T0 });
      t.setRequireEdge(false); // 87c against a 70% model: committed to the prediction, as in the test above
      return t;
    };
    // off: no stop, and the note and the journal say so
    const off = mk();
    off.setStopLoss(false);
    off.setMode("paper");
    await off.tick();
    assert.equal(off.log.length, 1);
    assert.match(off.log[0].note, /No stop-loss \(switched off\): held to the end/);
    assert.doesNotMatch(off.log[0].note, /Stop-loss at/);
    assert.equal(off.guards.size, 0);
    assert.equal(off.snj.entries[0].stopBid, null);
    // on: a stop under the buy; switched off while open, a falling bid no longer sells; switched on again, it does
    const on = mk();
    on.setStopTuning({ stopHoldSec: 0 });
    on.setMode("paper");
    await on.tick();
    assert.equal(on.guards.size, 1);
    on.setStopLoss(false);
    bk.v = book([[0.4, 500]], [[0.58, 500]]); // the bid collapses to 40c, under the 62c stop
    (on as any).manageGuards();
    assert.equal(on.sells.length, 0);
    assert.equal(on.positions().find((p: any) => p.phase === "open")?.stop?.stopBid ?? null, null); // the card shows no stop while it is off
    on.setStopLoss(true);
    (on as any).manageGuards();
    assert.equal(on.sells.length, 1);
    assert.match(on.sells[0].reason, /^stop-loss/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
