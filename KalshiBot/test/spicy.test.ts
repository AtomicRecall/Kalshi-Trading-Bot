import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader, spicyLimits } from "../src/trading/trader.ts";
import { RISK_PRESETS } from "../src/trading/strategy.ts";
import { TakeProfit, simulate, tpTarget, PAPER_TP, SPICY_TP } from "../src/trading/takeprofit.ts";
import { SniperJournal } from "../src/trading/sniperjournal.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });
// the same market as the Sniper tests: YES at 91¢ with 100 s left, every projection line above the line at 100
function asset(o: { p?: number; secs?: number; end?: number; bk: OrderBook }) {
  const end = o.end ?? 100.6;
  return {
    engine: {
      signal: { lean: "UP", side: "YES", p: o.p ?? 0.985, headline: "x", detail: [], secondsToClose: o.secs ?? 100, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 100, med: end, lo: end - 0.1, hi: end + 0.1, xlo: end - 0.2, xhi: end + 0.2 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-SN", closeTime: new Date(T0 + 200_000).toISOString(), openTime: new Date(T0 - 700_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => o.bk },
  } as any;
}
const ask91 = book([[0.88, 500]], [[0.09, 500]]); // YES ask 91¢ (500 offered), bid 88¢

const run = async (who: "sniper" | "spicy", o: Parameters<typeof asset>[0], prep?: (t: Trader) => void) => {
  const dir = mkdtempSync(join(tmpdir(), "sp-"));
  try {
    const tr = new Trader({ getAsset: () => asset(o), listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: who, now: () => T0 });
    prep?.(tr);
    tr.setMode("paper");
    await tr.tick();
    return { tr, log: tr.log.slice(), reason: tr.plan[0]?.reason ?? "" };
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("Spicy Sniper: Sniper's checks, but 95% sure is enough and it bets 2.5x Sniper's stake", async () => {
  // the same buy: Sniper puts 15% of its $1,000 in (163 contracts at 91¢), Spicy Sniper 37.5% (407)
  const sn = await run("sniper", { bk: ask91 });
  const sp = await run("spicy", { bk: ask91 });
  assert.equal(sn.log[0].filled, 163);
  assert.equal(sp.log[0].filled, 407);
  assert.match(sp.log[0].note, /SPICY SNIPER: 100s left, YES at 91¢ \(87-93¢ \(must be 100% obvious\)\)\. Every projection line stays on the YES side/);
  assert.match(sp.log[0].note, /Stake \$375\.00, 38% of its account \(up to 38% in one market, 2\.5x Sniper's\)/);
  assert.match(sp.log[0].note, /Stop-loss at 73¢/); // the same stop as Sniper
  assert.equal(sp.tr.snj.kind, "sniper");
  // Sniper has learned to ask for 99% (as on the real account): it skips a 97% call, Spicy Sniper takes it
  const learned = (t: Trader) => { t.snj.params.minP = 0.99; };
  const sn97 = await run("sniper", { bk: ask91, p: 0.97 }, learned);
  assert.equal(sn97.log.length, 0);
  assert.match(sn97.reason, /only 97\.0% sure: with 100s left it needs 99\.0%/);
  const sp97 = await run("spicy", { bk: ask91, p: 0.97 }, learned);
  assert.equal(sp97.log.length, 1);
  assert.match(sp97.log[0].note, /model 97\.0% sure, and 95% is enough for it \(Sniper would need 99\.0%\)/);
  assert.ok(sp97.tr.snj.entries[0].checks.some((c) => /95% is enough for Spicy Sniper/.test(c.name)));
  // below 95% it does not buy, and the projection lines still have to agree
  assert.match((await run("spicy", { bk: ask91, p: 0.94 })).reason, /only 94\.0% sure: with 100s left it needs 95\.0%$/);
  assert.match((await run("spicy", { bk: ask91, end: 99.8 })).reason, /not obvious: the projection lines/);
  // its limits at each risk level: 2.5x Sniper's share of the account in one market (at most half), 25 points more at work at once
  assert.deepEqual(spicyLimits(RISK_PRESETS.cautious), { perMarket: 0.225, deployed: 0.55 });
  assert.deepEqual(spicyLimits(RISK_PRESETS.balanced), { perMarket: 0.375, deployed: 0.75 });
  assert.deepEqual(spicyLimits(RISK_PRESETS.aggressive), { perMarket: 0.5, deployed: 0.95 });
});

test("take-profit rules: Spicy Sniper's target is never above 99¢ and applies to every buy; Paper's are unchanged", () => {
  const near = (x: number | null, y: number) => x !== null && Math.abs(x - y) < 1e-9;
  assert.ok(near(tpTarget(0.91, 20, SPICY_TP), 0.99)); // 111¢ is lowered to 99¢
  assert.ok(near(tpTarget(0.9, 5, SPICY_TP), 0.95));
  assert.equal(tpTarget(0.99, 20, SPICY_TP), null); // no room under 99¢
  assert.ok(near(tpTarget(0.6, 32, PAPER_TP), 0.92));
  assert.equal(tpTarget(0.7, 32, PAPER_TP), null); // 102¢: Paper gives it none
  // a 90¢ buy whose bid touched 99¢ with a minute left, then the window went the other way: the capped target banks it
  const e = { contracts: 10, entry: 0.9, side: "YES" as const, stopBid: null, samples: [[100, 0.95], [60, 0.99], [10, 0.4]] as [number, number][] };
  assert.equal(simulate(e, "no", 20, SPICY_TP).how, "take-profit");
  assert.ok(simulate(e, "no", 20, SPICY_TP).netUsd > 0);
  assert.equal(simulate(e, "no", 20).how, "held"); // uncapped, 110¢ is never reached
  const tp = new TakeProfit(null, () => T0, SPICY_TP);
  assert.equal(tp.levelCents(), 20);
  assert.ok(near(tp.targetFor(0.96, 30), 0.99)); // however late the buy
  assert.throws(() => tp.set({ manualCents: 25 }), /between 1 and 20/);
  assert.deepEqual(tp.snapshot().range, { min: 1, max: 20 });
  tp.set({ on: false });
  assert.equal(tp.targetFor(0.96), null);
  const paper = new TakeProfit(null, () => T0);
  assert.equal(paper.targetFor(0.6, 500), null); // too late for Paper's
  assert.ok(near(paper.targetFor(0.6, 800), 0.92));
  // it learns: six 90¢ buys whose bid reached 95¢ and then fell, the window ending against them: the target moves down 2¢
  const tp2 = new TakeProfit(null, () => T0, SPICY_TP);
  for (let i = 0; i < 6; i++) {
    const x = tp2.open({ at: T0 + i, mode: "paper", asset: "BTC", ticker: "W" + i, side: "YES", contracts: 10, entry: 0.9, secsLeft: 100, closeMs: T0 + 1000, stopBid: null, levelCents: 20 });
    x.samples = [[90, 0.93], [60, 0.95], [30, 0.6]];
  }
  assert.equal(tp2.tick(T0 + 5000, () => "no"), 6);
  assert.equal(tp2.params.learnedCents, 18);
  assert.equal(tp2.params.stopMult, 1); // its stop width is learned in its journal, not here
});

test("Spicy Sniper banks a win with its take-profit at 99¢; the journal writes it up as a take-profit, not a stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sptp-"));
  try {
    const b = { bk: ask91 };
    let now = T0;
    let result: "yes" | "no" | null = null;
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "spicy", takeProfit: true, takeProfitPath: join(dir, "tp.json"), officialResult: () => result, now: () => now });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 1);
    assert.match(tr.log[0].note, /^PAPER \(stop-loss at 73¢, take-profit at 99¢\): SPICY SNIPER/);
    const g = tr.guards.get("T-SN")!;
    assert.equal(g.tp, true);
    assert.equal(g.stopBid, 0.73);
    const pos = tr.positions().find((p: any) => p.phase === "open");
    assert.equal(pos.stop.takeBid, 0.99);
    assert.equal(pos.stop.stopBid, 0.73);
    assert.equal(tr.snj.entries[0].tpBid, 0.99);
    // the bid reaches 99¢ with time left: sold, the win banked
    b.bk = book([[0.99, 500]], []);
    now += 7000;
    await tr.tick();
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^take-profit: the bid reached 99¢ \(bought at 91¢, target 99¢\)/);
    assert.ok(tr.sells[0].pnlUsd > 0);
    assert.equal(tr.tp!.entries[0].exit!.kind, "take-profit");
    assert.equal(tr.plan[0].reason, "its take-profit already sold this window's position: not bought again");
    // the window then goes the other way: the take-profit saved the trade
    now = T0 + 300_000;
    result = "no";
    await tr.tick();
    const r = tr.snj.entries[0].result!;
    assert.equal(r.how, "take-profit");
    assert.equal(r.verdict, "good");
    assert.match(r.happened, /Its take-profit sold it at 99¢/);
    assert.match(r.happened, /taking the profit saved/);
    assert.equal(r.stop!.how, "not-hit");
    assert.match(r.stop!.next, /take-profit sold it before the stop could matter/);
    assert.match(r.call!.join(" "), /WRONG: the window ended NO, and its take-profit sold it before the end at 99¢/);
    assert.equal(tr.snj.params.stopMult, 1);
    assert.equal(tr.tp!.entries[0].result!.how, "take-profit");
    assert.match(tr.tp!.lessonFor(tr.tp!.entries[0].at, "T-SN")!.tp.join(" "), /It took profit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a take-profit that gave up the last cents of a win never widens the stop; two stops that would have won do", () => {
  const open = (j: SniperJournal, t: string, reason: string) => {
    j.open({ at: T0, mode: "paper", asset: "BTC", ticker: t, side: "YES", contracts: 10, entry: 0.9, secsLeft: 100, closeMs: T0 + 300_000, stopBid: 0.72, tpBid: 0.99, why: "w", checks: [{ name: "c", ok: true, detail: "d" }], favSigma: 2, pSide: 0.97, tightest: 0.2 });
    j.sold(t, { at: T0 + 100_000, price: reason.startsWith("take-profit") ? 0.99 : 0.7, reason, sellFee: 0.01 });
    j.tick(T0 + 400_000, () => "yes");
  };
  const tp = new SniperJournal(null, () => T0 + 400_000);
  for (const t of ["A", "B"]) open(tp, t, "take-profit: the bid reached 99¢ (bought at 90¢, target 99¢)");
  assert.equal(tp.params.stopMult, 1);
  assert.equal(tp.entries[1].result!.how, "take-profit");
  assert.match(tp.entries[1].result!.next, /gave up the last cents of a win/);
  const stop = new SniperJournal(null, () => T0 + 400_000);
  for (const t of ["A", "B"]) open(stop, t, "stop-loss: the bid fell to 70¢ (bought at 90¢, stop at 72¢)");
  assert.equal(stop.params.stopMult, 1.25);
});

test("Spicy Sniper with real money: the buy gets the same stop and take-profit, and the take-profit sells only what it bought", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spl-"));
  try {
    const b = { bk: ask91 };
    const a = asset({ bk: b.bk });
    a.collector.bookFor = () => b.bk;
    const placed: any[] = [];
    const sold: any[] = [];
    let bought = 0;
    const client: any = {
      keyId: "KEY-ID-1234",
      orderApi: "v2",
      account: async () => ({ balanceUsd: 200, positions: [], resting: [], fetchedAt: T0 }),
      netYesPosition: async () => bought,
      placeBuy: async (o: any) => { bought = o.contracts; placed.push(o); return { orderId: "o1", filled: o.contracts, avgPrice: 0.91, feePaid: 0.01, raw: {} }; },
      placeSell: async (o: any) => { sold.push(o); return { orderId: "s1", filled: o.contracts, avgPrice: 0.99, feePaid: 0.01, raw: {} }; },
    };
    let now = T0;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "spicy", takeProfit: true, takeProfitPath: join(dir, "tp.json"), now: () => now });
    tr.setClient(client);
    tr.setMode("live");
    await tr.refreshAccount();
    await tr.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(placed.length, 1);
    assert.equal(placed[0].contracts, 81); // 37.5% of the $200 account at 92¢ a contract
    assert.match(tr.log.at(-1)!.note, /^LIVE \(stop-loss at 73¢, take-profit at 99¢\): SPICY SNIPER/);
    b.bk = book([[0.99, 500]], []);
    now += 7000;
    await tr.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sold.length, 1);
    assert.equal(sold[0].contracts, 81);
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^take-profit/);
    assert.equal(tr.guards.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
