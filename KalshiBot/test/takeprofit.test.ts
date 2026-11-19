import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { TakeProfit, simulate, TP_DEFAULT, TP_MIN } from "../src/trading/takeprofit.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = Date.UTC(2026, 0, 5, 22, 0, 0);
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });

test("replaying a watched buy at different targets: the target is hit at the target price, a stop comes first, otherwise it is held to the end", () => {
  const e = { contracts: 10, entry: 0.6, side: "YES" as const, stopBid: 0.39, samples: [[800, 0.62], [700, 0.7], [600, 0.95], [300, 0.5]] as [number, number][] };
  const hit = simulate(e, "no", 30); // target 90¢: the bid reached 95¢
  assert.equal(hit.how, "take-profit");
  assert.ok(hit.netUsd > 2.5 && hit.netUsd < 3); // +30¢ x10 minus both fees
  const none = simulate(e, "no", 40); // target 100¢ can never be hit: held, and the window ended NO
  assert.equal(none.how, "held");
  assert.ok(Math.abs(none.netUsd + 10 * 0.6 + 0) < 0.2 && none.netUsd < -6);
  const stopped = simulate({ ...e, samples: [[800, 0.3], [700, 0.95]] }, "yes", 30); // the stop is hit first
  assert.equal(stopped.how, "stop-loss");
  assert.ok(stopped.netUsd < 0);
  assert.equal(simulate({ ...e, samples: [] }, "yes", null).how, "held");
});

test("the take-profit target learns from replays: when selling earlier would have paid, it moves down 2¢ at a time, and a manual target overrides it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tpl-"));
  try {
    let now = T0;
    const tp = new TakeProfit(join(dir, "tp.json"), () => now);
    assert.equal(tp.levelCents(), TP_DEFAULT);
    // six buys at 60¢ whose bid only ever rose 20¢ and then fell: a 32¢ target never fires, a 15¢ target would have sold at a profit
    for (let i = 0; i < 6; i++) {
      const e = tp.open({ at: T0 + i, mode: "paper", asset: "BTC", ticker: "W" + i, side: "YES", contracts: 10, entry: 0.6, secsLeft: 800, closeMs: T0 + 1000, stopBid: null, levelCents: 32 });
      e.samples = [[790, 0.65], [700, 0.8], [500, 0.7], [100, 0.3]];
    }
    now = T0 + 5000;
    assert.equal(tp.tick(now, () => "no"), 6);
    const r = tp.entries[0].result!;
    assert.equal(r.how, "held");
    assert.ok(r.bestCents! < 32 && r.bestCents! >= TP_MIN);
    assert.match(r.happened, /never sold early/);
    assert.match(r.next, /would have made/);
    assert.equal(tp.params.learnedCents, 30); // one review: at most 2¢
    assert.equal(tp.log.length, 1);
    assert.match(tp.entries.at(-1)!.result!.change!, /target \+32¢ → \+30¢/);
    // it keeps following the evidence
    for (let k = 0; k < 3; k++) {
      const e = tp.open({ at: T0 + 100 + k, mode: "paper", asset: "BTC", ticker: "X" + k, side: "YES", contracts: 10, entry: 0.6, secsLeft: 800, closeMs: T0 + 6000, stopBid: null, levelCents: 30 });
      e.samples = [[790, 0.65], [700, 0.8], [100, 0.3]];
      now = T0 + 7000;
      tp.tick(now, () => "no");
    }
    assert.ok(tp.params.learnedCents < 30);
    // manual overrides, and is validated
    tp.set({ auto: false, manualCents: 25 });
    assert.equal(tp.levelCents(), 25);
    assert.throws(() => tp.set({ manualCents: 2 }), /between 5 and 90/);
    // it survives a restart
    const again = new TakeProfit(join(dir, "tp.json"), () => now);
    assert.equal(again.params.manualCents, 25);
    assert.equal(again.params.auto, false);
    assert.ok(again.entries.length >= 6);
    const snap = again.snapshot();
    assert.ok(snap.learning.trades >= 5 && snap.learning.table.length > 5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Paper trader: a buy in the first 5 minutes gets a take-profit (learned target above the price paid) and sells when the bid reaches it; a later buy is watched but gets none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tpt-"));
  try {
    let now = T0;
    const closeMs = T0 + 800_000;
    const bk = { v: book([[0.55, 500]], [[0.4, 500]]) }; // YES ask 60¢, bid 55¢
    const a = { engine: { signal: null, projection: null, contract: { market: { ticker: "T-X", closeTime: new Date(closeMs).toISOString(), openTime: new Date(closeMs - 900_000).toISOString(), strike: 100 } } }, collector: { bookFor: () => bk.v, series: { lastT: null, slice: () => [] } } } as any;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), takeProfit: true, takeProfitPath: join(dir, "tp.json"), now: () => now });
    tr.setMode("paper");
    const ctx = (secs: number) => ({ closeMs, winRaw: 0.8, winCal: 0.8, secs, favSigma: 1, agree: 1, price0: 100, sd: 1, strikeGap: null, patterns: [], why: ["w"], context: [] });
    const buy = (secs: number) => (tr as any).execute("paper", "BTC", "T-X", { side: "YES", contracts: 10, limitPrice: 0.9 }, "confident", "why", bk.v, ctx(secs));
    await buy(500); // 500 s left: not the first 5 minutes
    assert.equal(tr.guards.get("T-X")!.tp, undefined);
    assert.equal(tr.tp!.entries.length, 1); // every buy is watched for lessons, but a late one has no take-profit
    assert.equal(tr.tp!.entries[0].levelCents, null);
    tr.tp!.entries.length = 0;
    tr.guards.clear();
    await buy(800); // 800 s left: early
    const g = tr.guards.get("T-X")!;
    assert.equal(g.tp, true);
    assert.match(tr.log.at(-1)!.note, /take-profit at 92¢/); // 60¢ + 32¢
    assert.equal(tr.tp!.entries.length, 1);
    (tr as any).watchTp();
    assert.equal(tr.tp!.entries[0].samples.length, 1); // its bid is being watched
    assert.equal(tr.positions()[0].stop!.takeBid, 0.92);
    // the bid reaches the target: sold at once
    bk.v = book([[0.93, 500]], [[0.05, 500]]);
    now += 30_000;
    (tr as any).manageGuards();
    assert.equal(tr.sells.length, 1);
    assert.match(tr.sells[0].reason, /^take-profit: the bid reached 93¢/);
    assert.ok(tr.sells[0].pnlUsd > 2);
    assert.equal(tr.tp!.entries[0].exit!.kind, "take-profit");
    assert.equal(tr.positions()[0].sold.kind, "take-profit");
    // the review after the window closes
    now = closeMs + 5000;
    tr.tp!.tick(now, () => "yes");
    assert.equal(tr.tp!.entries[0].status, "reviewed");
    assert.equal(tr.tp!.entries[0].result!.how, "take-profit");
    const les = tr.tp!.lessonFor(tr.tp!.entries[0].at, "T-X")!;
    assert.equal(les.stop.length, 0);
    assert.match(les.tp.join(" "), /It took profit/);
    assert.match(les.tp.join(" "), /If it had stayed to the end/);
    assert.match(les.tp.join(" "), /Edit/);
    // a take-profit works with the stop-loss option off, and the user can turn it off
    tr.guards.clear();
    tr.setStopLoss(false);
    now = T0;
    bk.v = book([[0.55, 500]], [[0.4, 500]]);
    await buy(800);
    const g2 = tr.guards.get("T-X")!;
    assert.equal(g2.noStop, true);
    bk.v = book([[0.3, 500]], [[0.65, 500]]); // the bid collapses: no stop-loss, so it is held
    (tr as any).manageGuards();
    assert.equal(tr.sells.length, 1);
    tr.guards.clear();
    tr.tp!.set({ on: false });
    bk.v = book([[0.55, 500]], [[0.4, 500]]);
    tr.setStopLoss(true);
    await buy(800);
    assert.equal(tr.guards.get("T-X")!.tp, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stop-loss learning: every watched buy (early or late, top-ups included) is replayed at other stop widths, and the learned width moves at most 0.1 a review", () => {
  const dir = mkdtempSync(join(tmpdir(), "tps-"));
  try {
    let now = T0;
    const tp = new TakeProfit(join(dir, "tp.json"), () => now);
    assert.equal(tp.stopSnapshot().mult, 1);
    // six buys at 70¢ (some late, no take-profit) whose bid dips to 60¢ and recovers, then the side wins: the 21¢ basic stop (49¢) never fires,
    // but a tight stop (about 8¢ wide) would have sold at the dip, so a WIDER stop is no better; make the dip deeper than the basic stop instead
    for (let i = 0; i < 6; i++) {
      const e = tp.open({ at: T0 + i, mode: "paper", asset: "BTC", ticker: "S" + i, side: "YES", contracts: 10, entry: 0.7, secsLeft: i % 2 ? 300 : 800, closeMs: T0 + 1000, stopBid: 0.49, levelCents: null });
      e.samples = [[290, 0.6], [250, 0.45], [200, 0.8], [100, 0.95]];
    }
    // a top-up of the same market shares the samples
    const a = tp.open({ at: T0 + 10, mode: "paper", asset: "BTC", ticker: "TOP", side: "YES", contracts: 5, entry: 0.7, secsLeft: 800, closeMs: T0 + 1000, stopBid: 0.49, levelCents: null });
    const b = tp.open({ at: T0 + 11, mode: "paper", asset: "BTC", ticker: "TOP", side: "YES", contracts: 5, entry: 0.72, secsLeft: 790, closeMs: T0 + 1000, stopBid: 0.5, levelCents: null });
    now += 5000;
    tp.sample("TOP", 700, 0.74);
    assert.equal(a.samples.length, 1);
    assert.equal(b.samples.length, 1);
    now += 5000;
    tp.exited("TOP", "stop-loss", 0.45, now);
    assert.ok(a.exit && b.exit);
    now = T0 + 5000;
    assert.equal(tp.tick(now, () => "yes"), 8);
    const r = tp.entries[0].result!;
    assert.ok(r.stop);
    assert.equal(r.stop!.how, "not-hit");
    assert.match(r.stop!.happened, /stop-loss was 21¢ below/);
    // the stop at 49¢ was hit by the 45¢ dip in samples? the replay stops the entry out, so a wider stop would have won: the width grows
    assert.ok(tp.params.stopMult > 1 && tp.params.stopMult <= 1.1 + 1e-9);
    assert.equal(tp.stopSnapshot().log.length, 1);
    assert.equal(tp.snapshot().log.length, 0); // take-profit changes are listed apart
    assert.match(tp.entries.at(-1)!.result!.stop!.change ?? "", /stop width ×1 → ×1.1/);
    // the Paper trader applies it to its automatic width only while 'automatic' is on and no manual distance is set
    tp.set({ stopAuto: false });
    assert.equal(tp.stopSnapshot().mult, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Paper trader's automatic stop width follows the learned multiple; a manual distance overrides it; Sniper traders ignore it", () => {
  const dir = mkdtempSync(join(tmpdir(), "stw-"));
  try {
    const mk = (extra: Record<string, unknown>) => new Trader({ getAsset: () => undefined, listAssets: () => [], env: "demo", logPath: join(dir, "x" + Math.random() + ".jsonl"), now: () => T0, ...extra });
    const tr = mk({ takeProfit: true, takeProfitPath: join(dir, "tp.json") });
    const stopAt = (t: any, entry: number, auto: number) => t.stopAt(entry, auto);
    assert.equal(stopAt(tr, 0.6, 0.39), 0.39); // ×1: the basic width
    tr.tp!.params.stopMult = 2;
    assert.equal(stopAt(tr, 0.6, 0.39), 0.18); // 21¢ × 2 below 60¢
    tr.tp!.params.stopAuto = false;
    assert.equal(stopAt(tr, 0.6, 0.39), 0.39);
    tr.tp!.params.stopAuto = true;
    tr.setStopTuning({ stopCents: 10 });
    assert.equal(stopAt(tr, 0.6, 0.39), 0.5); // a manual distance wins
    const sn = mk({ sniper: "sniper", sniperJournalPath: join(dir, "sj.json") });
    assert.equal(stopAt(sn, 0.6, 0.39), 0.39);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("top-ups join the open guard: a later buy of the same market is sold together with the first one, whether or not it gets its own stop or target, and after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tpj-"));
  try {
    let now = T0;
    const closeMs = T0 + 800_000;
    const bk = { v: book([[0.55, 500]], [[0.4, 500]]) };
    const a = { engine: { signal: null, projection: null, contract: { market: { ticker: "T-X", closeTime: new Date(closeMs).toISOString(), openTime: new Date(closeMs - 900_000).toISOString(), strike: 100 } } }, collector: { bookFor: () => bk.v, series: { lastT: null, slice: () => [] } } } as any;
    const mk = () => new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), takeProfit: true, takeProfitPath: join(dir, "tp.json"), now: () => now });
    const tr = mk();
    tr.setMode("paper");
    tr.setStopLoss(false); // only an early take-profit is set
    const ctx = (secs: number) => ({ closeMs, winRaw: 0.8, winCal: 0.8, secs, favSigma: 1, agree: 1, price0: 100, sd: 1, strikeGap: null, patterns: [], why: ["w"], context: [] });
    const buy = (secs: number, n: number) => (tr as any).execute("paper", "BTC", "T-X", { side: "YES", contracts: n, limitPrice: 0.9 }, "confident", "why", bk.v, ctx(secs));
    await buy(800, 10); // early: take-profit
    await buy(200, 6); // late: no own take-profit or stop
    await buy(150, 4);
    assert.equal(tr.guards.get("T-X")!.contracts, 20);
    assert.equal(tr.guards.get("T-X")!.tp, true);
    // a restart keeps the one guard with all 20 contracts
    const tr2 = mk();
    assert.equal(tr2.guards.get("T-X")!.contracts, 20);
    assert.equal(tr2.guards.get("T-X")!.tp, true);
    bk.v = book([[0.95, 500]], [[0.02, 500]]);
    now += 30_000;
    (tr as any).manageGuards();
    assert.equal(tr.sells.length, 1);
    assert.equal(tr.sells[0].contracts, 20);
    // and once sold, a restart does not bring any part of it back
    assert.equal(mk().guards.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an open position reports its bid now and what it makes or loses if sold now, if it wins, if it loses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tpb-"));
  try {
    const now = T0;
    const closeMs = T0 + 800_000;
    const bk = { v: book([[0.7, 500]], [[0.25, 500]]) }; // YES bid 70¢, ask 75¢
    const a = { engine: { signal: null, projection: null, contract: { market: { ticker: "T-X", closeTime: new Date(closeMs).toISOString(), openTime: new Date(closeMs - 900_000).toISOString(), strike: 100 } } }, collector: { bookFor: () => bk.v, series: { lastT: null, slice: () => [] } } } as any;
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), takeProfit: true, takeProfitPath: join(dir, "tp.json"), now: () => now });
    tr.setMode("paper");
    const ctx = { closeMs, winRaw: 0.8, winCal: 0.8, secs: 500, favSigma: 1, agree: 1, price0: 100, sd: 1, strikeGap: null, patterns: [], why: ["w"], context: [] };
    await (tr as any).execute("paper", "BTC", "T-X", { side: "YES", contracts: 10, limitPrice: 0.9 }, "confident", "why", bk.v, ctx);
    const p = tr.positions().find((x: any) => x.phase === "open")!;
    assert.equal(p.bidNow.bid, 0.7);
    assert.ok(p.bidNow.ifWinUsd > 2 && p.bidNow.ifLoseUsd < -7);
    assert.ok(p.bidNow.ifSoldUsd < 0 && p.bidNow.ifSoldUsd > p.bidNow.ifLoseUsd); // bought at the 75¢ ask, sold into the 70¢ bid
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
