import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { minuteMove } from "../src/analysis/snapshots.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });
const bidAt = (b: number) => book([[b, 500]], [[Math.max(0.01, Math.round((0.98 - b) * 100) / 100), 500]]);
// SYNTHETIC chart feed: 31 minutes of a gentle wiggle, flat for the last 90 s except a steady move of `delta` (in the coin's price) over the last 60 s
function chart(lastT: number, delta: number) {
  const wig = (t: number) => 100.5 + 0.2 * Math.sin(t / 47_000);
  const flat = wig(lastT - 90_000);
  const pts: { t: number; v: number }[] = [];
  for (let t = lastT - 31 * 60_000; t <= lastT; t += 1000) pts.push({ t, v: (t < lastT - 90_000 ? wig(t) : flat) + (t > lastT - 60_000 ? (delta * (t - (lastT - 60_000))) / 60_000 : 0) });
  return { lastT, slice: (a: number, b = Infinity) => pts.filter((p) => p.t >= a && p.t <= b) };
}
const UNIT = minuteMove(chart(T0, 0).slice, T0)!;

// a Sniper buy of YES at 91¢ (price stop 73¢); `step` moves the clock, the bid and the chart (its last-60-second move in one-minute moves toward YES)
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ts-"));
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
  const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), settingsPath: join(dir, "set.json"), sniper: "sniper", officialResult: () => result, now: () => now });
  const step = (secs: number, bid: number, move: number) => {
    now += secs * 1000;
    bk.v = bidAt(bid);
    a.collector.series = chart(now, move * UNIT);
    (tr as any).manageGuards();
  };
  const close = async (r: "yes" | "no") => { now = T0 + 300_000; result = r; await tr.tick(); };
  return { tr, dir, step, close, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("with the trend stop on, a fall of the contract's price alone does not sell; the coin's chart moving against the position does", async () => {
  const s = setup();
  try {
    s.tr.setStopTuning({ stopTrend: true, stopTrendMoves: 1.5, thesisStop: false });
    s.tr.setMode("paper");
    await s.tr.tick();
    assert.equal(s.tr.guards.size, 1);
    assert.match(s.tr.log.at(-1)!.note ?? "", /trend stop-loss \(sells when the coin moves 1\.5 one-minute moves against it in 60 s\)/);
    const info = s.tr.positions().find((p: any) => p.phase === "open")!.stop as any;
    assert.equal(info.stopBid, null);
    assert.equal(info.trend.moves, 1.5);
    s.step(7, 0.5, 0); // the bid is far under the old 73¢ price stop, the chart is flat: no sale
    assert.equal(s.tr.sells.length, 0);
    s.step(5, 0.5, -1.2); // against it, but not 1.5 moves
    assert.equal(s.tr.sells.length, 0);
    s.step(5, 0.89, 2); // a strong move WITH the position never sells
    assert.equal(s.tr.sells.length, 0);
    s.step(5, 0.86, -2); // 2 one-minute moves against YES in 60 s, still going: sold, although the bid is well above the price stop
    assert.equal(s.tr.sells.length, 1);
    assert.match(s.tr.sells[0].reason, /^stop-loss \(trend\): the coin moved 2\.00 one-minute moves against YES in 60 s/);
    assert.equal(s.tr.sells[0].price, 0.86);
    assert.equal(s.tr.guards.size, 0);
    await s.close("yes");
    const e = s.tr.snj.entries[0];
    assert.equal(e.stopBid, null);
    assert.equal(e.stopTrend, 1.5);
    assert.equal(e.result!.stop!.how, "stopped");
    assert.match(e.result!.stop!.happened, /followed the coin's trend, not the contract's price/);
    assert.match(e.result!.stop!.lines![0], /^It stopped out on the trend/);
    assert.equal(s.tr.snj.params.stopMult, 1); // a trend stop-out never widens the price stop
  } finally { s.done(); }
});

test("the trend stop is off by default (the price stop sells as before), is saved with the trader's settings, and can be switched while a position is open", async () => {
  const s = setup();
  try {
    assert.equal(s.tr.savedCfg.stopTrend, false);
    s.tr.setStopTuning({ stopChart: false });
    s.tr.setMode("paper");
    await s.tr.tick();
    s.step(7, 0.8, -3); // the chart is going hard against it, but the trend stop is off and the bid is above 73¢
    assert.equal(s.tr.sells.length, 0);
    s.tr.setStopTuning({ stopTrend: true, stopTrendMoves: 2.5 });
    s.step(1, 0.8, -3); // switched on: the open position follows it at once
    assert.equal(s.tr.sells.length, 1);
    assert.match(s.tr.sells[0].reason, /^stop-loss \(trend\)/);
    const again = new Trader({ getAsset: () => undefined as any, listAssets: () => [], env: "demo", logPath: join(s.dir, "t2.jsonl"), settingsPath: join(s.dir, "set.json"), sniper: "sniper" });
    assert.equal(again.savedCfg.stopTrend, true);
    assert.equal(again.savedCfg.stopTrendMoves, 2.5);
    assert.throws(() => s.tr.setStopTuning({ stopTrendMoves: 0.1 }), /between 0\.3 and 10/);
  } finally { s.done(); }
});

test("with stop-losses switched off the trend stop does not sell either", async () => {
  const s = setup();
  try {
    s.tr.setStopTuning({ stopTrend: true, thesisStop: false });
    s.tr.setMode("paper");
    await s.tr.tick();
    s.tr.setStopLoss(false);
    s.step(7, 0.6, -4);
    assert.equal(s.tr.sells.length, 0);
  } finally { s.done(); }
});
