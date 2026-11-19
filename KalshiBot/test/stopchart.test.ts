import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { TakeProfit } from "../src/trading/takeprofit.ts";
import { minuteMove } from "../src/analysis/snapshots.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });
const bidAt = (b: number) => book([[b, 500]], [[Math.max(0.01, Math.round((0.98 - b) * 100) / 100), 500]]); // YES bid b, YES ask b + 2¢
// SYNTHETIC chart feed: 31 minutes of a gentle wiggle, flat for the last 20 s except a final 5-second move of `delta` (in the coin's price)
function chart(lastT: number, delta: number) {
  const wig = (t: number) => 100.5 + 0.2 * Math.sin(t / 47_000);
  const flat = wig(lastT - 20_000);
  const pts: { t: number; v: number }[] = [];
  for (let t = lastT - 31 * 60_000; t <= lastT; t += 1000) pts.push({ t, v: (t < lastT - 20_000 ? wig(t) : flat) + (t > lastT - 5000 ? (delta * (t - (lastT - 5000))) / 5000 : 0) });
  return { lastT, slice: (a: number, b = Infinity) => pts.filter((p) => p.t >= a && p.t <= b) };
}
const UNIT = minuteMove(chart(T0, 0).slice, T0)!;

// a Sniper buy of YES at 91¢ (stop 73¢), then `step` moves the clock, the bid and the chart (its last-5-second move in one-minute moves toward YES)
function setup(client?: any) {
  const dir = mkdtempSync(join(tmpdir(), "sc-"));
  const bk = { v: book([[0.88, 500]], [[0.09, 500]]) };
  let now = T0;
  let result: "yes" | "no" | null = null;
  const a = {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.985, headline: "x", detail: [], secondsToClose: 100, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 100, med: 100.6, lo: 100.5, hi: 100.7, xlo: 100.4, xhi: 100.8 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-SN", closeTime: new Date(T0 + 200_000).toISOString(), openTime: new Date(T0 - 700_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => bk.v, series: chart(T0, 0) },
  } as any;
  const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "sniper", officialResult: () => result, now: () => now });
  if (client) tr.setClient(client);
  const step = (secs: number, bid: number, move: number) => {
    now += secs * 1000;
    bk.v = bidAt(bid);
    a.collector.series = chart(now, move * UNIT);
    (tr as any).manageGuards();
  };
  const wait = () => tr.positions().find((p: any) => p.phase === "open")?.stop?.wait ?? null;
  const close = async (r: "yes" | "no") => { now = T0 + 300_000; result = r; await tr.tick(); };
  return { tr, step, wait, close, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the chart check holds off a hit stop while the chart clearly turns back, the stop is over once the bid comes back, and the lesson says what holding off did", async () => {
  const s = setup();
  try {
    s.tr.setMode("paper");
    await s.tr.tick();
    assert.equal(s.tr.guards.get("T-SN")!.stopBid, 0.73);
    s.step(7, 0.7, 0.3); // the bid falls under the 73¢ stop while the chart turns back toward YES
    assert.equal(s.tr.sells.length, 0);
    assert.equal(s.wait().verdict, "back");
    assert.equal(s.wait().heldSec, 0);
    s.step(10, 0.69, 0.25); // still turning back: still held off
    assert.equal(s.tr.sells.length, 0);
    assert.equal(s.wait().heldSec, 10);
    s.step(3, 0.8, 0.1); // the bid is back above the stop: nothing is sold and the waiting stage is over
    assert.equal(s.tr.sells.length, 0);
    assert.equal(s.wait(), null);
    assert.equal(s.tr.snj.entries[0].held!.bid, 0.7);
    await s.close("yes"); // it won: selling at 70¢ would have been a loss
    const lines = s.tr.snj.entries[0].result!.stop!.lines!.join(" ");
    assert.match(lines, /Chart check: the stop was hit at 70¢ while the chart was turning back toward YES \(\+0\.30 one-minute moves in 5 s\), so it held off\. Selling then would have made -\$\d+\.\d\d; instead the bid came back and it was held to the end: \+\$\d+\.\d\d\. Holding off saved \$\d+\.\d\d here\./);
  } finally { s.done(); }
});

test("a hold-off lasts at most 30 s, and ends when the bid is 10¢ under the stop", async () => {
  const s = setup();
  try {
    s.tr.setMode("paper");
    await s.tr.tick();
    s.step(7, 0.7, 0.3);
    s.step(30, 0.7, 0.3); // turning back the whole time, but 30 s is the most it waits
    assert.equal(s.tr.sells.length, 1);
    assert.match(s.tr.sells[0].reason, /^stop-loss: the bid fell to 70¢ \(bought at 91¢, stop at 73¢\); it held off 30s while the chart turned back, the most it holds off \(chart \+0\.30 one-minute moves in 5 s\)/);
  } finally { s.done(); }
  const f = setup();
  try {
    f.tr.setMode("paper");
    await f.tr.tick();
    f.step(7, 0.7, 0.3);
    f.step(2, 0.62, 0.3); // 11¢ under the stop: sold, however the chart looks
    assert.equal(f.tr.sells.length, 1);
    assert.match(f.tr.sells[0].reason, /until the bid was 10¢ under the stop/);
  } finally { f.done(); }
});

test("the other way round: while the chart keeps going against it the stop sells at once without its confirm time; a flat chart waits the confirm time; switched off, it is the plain stop", async () => {
  const s = setup();
  try {
    s.tr.setStopTuning({ stopHoldSec: 5 });
    s.tr.setMode("paper");
    await s.tr.tick();
    s.step(7, 0.7, -0.3);
    assert.equal(s.tr.sells.length, 1);
    assert.match(s.tr.sells[0].reason, /; the chart is still moving against it \(chart -0\.30 one-minute moves in 5 s\), so it sold without waiting/);
  } finally { s.done(); }
  const flat = setup();
  try {
    flat.tr.setStopTuning({ stopHoldSec: 5 });
    flat.tr.setMode("paper");
    await flat.tr.tick();
    flat.step(7, 0.7, 0);
    assert.equal(flat.tr.sells.length, 0);
    assert.equal(flat.wait().verdict, "flat");
    assert.equal(flat.wait().confirmSec, 5);
    flat.step(5, 0.7, 0);
    assert.equal(flat.tr.sells.length, 1);
    assert.doesNotMatch(flat.tr.sells[0].reason, /chart/);
  } finally { flat.done(); }
  const off = setup();
  try {
    off.tr.setStopTuning({ stopChart: false });
    off.tr.setMode("paper");
    await off.tr.tick();
    off.step(7, 0.7, 0.3); // the chart turns back, but the check is off: sold at once as before
    assert.equal(off.tr.sells.length, 1);
    assert.equal(off.wait(), null);
  } finally { off.done(); }
});

test("real money: a held-off stop places no sell order, and sells only what it bought once the turn fades", async () => {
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
  const s = setup(client);
  try {
    s.tr.setMode("live");
    await s.tr.refreshAccount();
    await s.tr.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.tr.guards.get("T-SN")!.mode, "live");
    s.step(7, 0.7, 0.3);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sold.length, 0);
    s.step(4, 0.7, -0.2); // the chart turns against it again
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sold.length, 1);
    assert.equal(sold[0].contracts, bought);
    assert.match(s.tr.sells[0].reason, /it held off 4s while the chart turned back, until the turn faded/);
  } finally { s.done(); }
});

test("Paper's stop lesson also says what holding off did, whether the bid came back or the stop sold later", () => {
  const tp = new TakeProfit(null, () => T0);
  const e = tp.open({ at: T0, mode: "paper", asset: "BTC", ticker: "P", side: "YES", contracts: 10, entry: 0.6, secsLeft: 300, closeMs: T0 + 1000, stopBid: 0.39, levelCents: null });
  e.samples = [[290, 0.5], [200, 0.38], [100, 0.7]];
  tp.heldOff("P", { at: T0 + 10, bid: 0.38, move: 0.3 });
  tp.heldOff("P", { at: T0 + 20, bid: 0.37, move: 0.2 });
  assert.equal(e.held!.times, 2);
  tp.tick(T0 + 5000, () => "yes");
  const les = tp.lessonFor(T0, "P")!.stop.join(" ");
  assert.match(les, /Chart check: the stop was hit at 38¢ while the chart was turning back toward YES \(\+0\.30 one-minute moves in 5 s\), so it held off \(2 times\)\. Selling then would have made -\$2\.\d\d; instead the bid came back and it was held to the end: \+\$3\.\d\d\. Holding off saved \$\d\.\d\d here\./);
});
