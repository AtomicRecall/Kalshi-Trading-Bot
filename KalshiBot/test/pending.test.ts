import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLocally, standing } from "../src/learning/localResolve.ts";
import { Learner, feePerContract } from "../src/learning/learner.ts";
import { Trader } from "../src/trading/trader.ts";
import { assessEdge } from "../src/kalshi/liquidity.ts";
import type { Obs, OrderBook } from "../src/types.ts";

const OPEN = 1_700_000_000_000;
const CLOSE = OPEN + 900_000;

/** SYNTHETIC feed: 1 observation per second, level(t) decides the price. */
function feed(level: (t: number) => number): (a: number, b: number) => Obs[] {
  return (from, to) => {
    const out: Obs[] = [];
    for (let t = Math.ceil(from / 1000) * 1000; t <= to; t += 1000) out.push({ t, v: level(t) });
    return out;
  };
}

test("local resolution follows Kalshi's rule: last-minute average vs opening-minute average", () => {
  const up = resolveLocally(feed((t) => (t > OPEN + 60_000 ? 80_300 : 80_000)), OPEN, CLOSE, 80_000);
  assert.equal(up!.result, "yes");
  assert.equal(up!.confident, true);
  assert.ok(Math.abs(up!.margin - 300) < 1e-6);
  const down = resolveLocally(feed((t) => (t > OPEN + 60_000 ? 79_700 : 80_000)), OPEN, CLOSE, 80_000);
  assert.equal(down!.result, "no");
  assert.equal(down!.confident, true);
  // a tie goes to YES ("at least")
  assert.equal(resolveLocally(feed(() => 80_000), OPEN, CLOSE, 80_000)!.result, "yes");
});

test("a result inside the measuring error, or where the feed and Kalshi's target disagree, is NOT called by us", () => {
  const close = resolveLocally(feed((t) => (t > OPEN + 60_000 ? 80_004 : 80_000)), OPEN, CLOSE, 80_000);
  assert.equal(close!.result, "yes");
  assert.equal(close!.confident, false);
  assert.match(close!.note, /inside our measuring error/);
  // feed says +100 vs its own opening average, but Kalshi's published target is higher than the final average
  const split = resolveLocally(feed((t) => (t > OPEN + 60_000 ? 80_100 : 80_000)), OPEN, CLOSE, 80_150);
  assert.equal(split!.result, "yes");
  assert.equal(split!.confident, false);
  assert.match(split!.note, /opposite/);
  // not enough data around open or close: no opinion
  assert.equal(resolveLocally(feed(() => 1), OPEN, CLOSE, 1) !== null, true);
  assert.equal(resolveLocally(() => [], OPEN, CLOSE, 80_000), null);
});

test("an open window reports where the leaned side stands right now", () => {
  assert.deepEqual(standing(80_050, 80_000, "YES"), { ahead: true, margin: 50 });
  assert.deepEqual(standing(80_050, 80_000, "NO"), { ahead: false, margin: -50 });
});

const lossy = (over: Record<string, unknown> = {}): any => ({
  at: CLOSE - 300_000, mode: "live", asset: "BTC", ticker: "TK", closeMs: CLOSE, side: "YES", contracts: 10, avgPrice: 0.9, feeUsd: feePerContract(0.9), tier: "no-edge",
  winRaw: 0.7, winCal: 0.66, secs: 100, favSigma: 0.2, agree: 1, price0: 80_000, sd: 40, strikeGap: null, requested: 10, limitPrice: 0.92, plannedAvg: 0.9,
  entry: { did: "Bought 10 YES", why: ["leans YES"], patterns: [], context: [] }, ...over,
});

test("pending windows are settled from our own feed without waiting for Kalshi, then confirmed", async () => {
  const l = new Learner({ path: null, now: () => CLOSE + 120_000 });
  l.registerWindow({ asset: "BTC", ticker: "TK", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 });
  l.recordTrade(lossy());
  const localFor = (w: any) => resolveLocally(feed((t) => (t > OPEN + 60_000 ? 79_700 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial);
  const notYet = async () => null; // Kalshi has not published a result
  const feedFor = () => ({ final: 79_700, low: 79_650, high: 80_020 });
  assert.equal(l.pending().length, 1);
  await l.resolve(notYet, feedFor, 3, localFor);
  const t = l.trades[0];
  assert.equal(t.settled!.result, "no");
  assert.equal(t.settled!.source, "local");
  assert.equal(t.settled!.confirmed, false);
  assert.equal(t.settled!.won, false);
  assert.ok(t.review && /OUR OWN reading/.test(t.review.happened[0]));
  assert.equal(l.pending().length, 1, "still waiting for Kalshi to confirm");
  // Kalshi agrees
  for (const k of (l as any).lastTry.keys()) (l as any).lastTry.delete(k);
  await l.resolve(async () => "no", feedFor, 3, localFor);
  assert.equal(t.settled!.source, "official");
  assert.equal(t.settled!.confirmed, true);
  assert.equal(l.localChecks.n, 1);
  assert.equal(l.localChecks.agree, 1);
  assert.equal(l.pending().length, 0);
});

test("if Kalshi disagrees with our own reading, the record is corrected and rules from the false loss are withdrawn", async () => {
  const l = new Learner({ path: null, now: () => CLOSE + 120_000 });
  l.registerWindow({ asset: "BTC", ticker: "TK", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 });
  l.recordTrade(lossy());
  const localFor = (w: any) => resolveLocally(feed((t) => (t > OPEN + 60_000 ? 79_700 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial);
  const feedFor = () => ({ final: 79_700, low: 79_650, high: 80_020 });
  await l.resolve(async () => null, feedFor, 3, localFor);
  const t = l.trades[0];
  assert.equal(t.settled!.won, false);
  const rulesFromFalseLoss = l.rules.filter((r) => r.fromTrade === t.id && r.active);
  assert.ok(rulesFromFalseLoss.length >= 1);
  for (const k of (l as any).lastTry.keys()) (l as any).lastTry.delete(k);
  await l.resolve(async () => "yes", feedFor, 3, localFor); // Kalshi says YES after all
  assert.equal(t.settled!.won, true);
  assert.equal(t.settled!.corrected, true);
  assert.equal(t.settled!.confirmed, true);
  assert.ok(t.settled!.pnlUsd > 0);
  assert.equal(l.localChecks.agree, 0);
  assert.match(t.review!.happened.join(" "), /own early reading of this window was WRONG/);
  assert.ok(rulesFromFalseLoss.every((r) => r.active === false && /got wrong/.test(r.retiredReason!)));
});

test("a close call is left for Kalshi (nothing is settled by guesswork)", async () => {
  const l = new Learner({ path: null, now: () => CLOSE + 120_000 });
  l.registerWindow({ asset: "BTC", ticker: "TK", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 });
  l.recordTrade(lossy());
  await l.resolve(async () => null, () => null, 3, (w) => resolveLocally(feed((t) => (t > OPEN + 60_000 ? 80_003 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial));
  assert.equal(l.trades[0].settled, undefined);
  assert.equal(l.pending().length, 1);
});

test("local settlements survive a restart and are still confirmed later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pend-"));
  try {
    const path = join(dir, "learning.jsonl");
    const a = new Learner({ path, now: () => CLOSE + 120_000 });
    a.registerWindow({ asset: "BTC", ticker: "TK", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 });
    a.recordTrade(lossy());
    await a.resolve(async () => null, () => ({ final: 79_700, low: 79_650, high: 80_020 }), 3, (w) => resolveLocally(feed((t) => (t > OPEN + 60_000 ? 79_700 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial));
    const b = new Learner({ path, now: () => CLOSE + 180_000 });
    assert.equal(b.trades[0].settled!.source, "local");
    assert.equal(b.pending().length, 1, "restored as awaiting confirmation");
    await b.resolve(async () => "no", () => ({ final: 79_700, low: 79_650, high: 80_020 }), 3);
    assert.equal(b.trades[0].settled!.confirmed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- positions: open vs pending vs settled
const deepNo: OrderBook = { yesBids: [], noBids: [{ price: 0.56, size: 500 }], fetchedAt: 0 };
function asset(ticker: string, openMs: number, closeMs: number, distance: number) {
  const edge = assessEdge(0.8, deepNo, "YES", 5, 300);
  return {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.8, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note },
      contract: { market: { ticker, openTime: new Date(openMs).toISOString(), closeTime: new Date(closeMs).toISOString(), strike: 80_000 }, model: {}, distanceToStrike: distance, strikeGraph: 80_000 },
    },
    collector: { bookFor: () => deepNo },
  } as any;
}

test("positions are split into OPEN (window running), PENDING (closed, awaiting payout, settled by us) and SETTLED (confirmed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pos-"));
  try {
    let now = CLOSE + 60_000;
    const learner = new Learner({ path: null, now: () => now });
    const windows = new Map<string, any>();
    const reg = (ticker: string, openMs: number, closeMs: number) => { const w = { asset: "BTC", ticker, openMs, closeMs, strikeOfficial: 80_000 }; windows.set(ticker, w); learner.registerWindow(w); };
    reg("OLD-PENDING", OPEN, CLOSE);
    reg("OLD-SETTLED", OPEN - 900_000, OPEN);
    reg("NOW-OPEN", CLOSE, CLOSE + 900_000);
    const tr = new Trader({
      getAsset: () => asset("NOW-OPEN", CLOSE, CLOSE + 900_000, 35),
      listAssets: () => ["BTC"],
      env: "demo",
      logPath: join(dir, "t.jsonl"),
      now: () => now,
      learner,
      windowInfo: (t) => windows.get(t),
      localResolve: (w) => resolveLocally(feed((t) => (t > w.openMs + 60_000 ? 80_300 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial),
    });
    const put = (ticker: string, closeMs: number, side: "YES" | "NO") => {
      (tr as any).record({ at: closeMs - 400_000, mode: "paper", asset: "BTC", ticker, side, tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.45, feeUsd: null, orderId: "paper", status: "filled", note: "t" });
      learner.recordTrade({ at: closeMs - 400_000, mode: "paper", asset: "BTC", ticker, closeMs, side, contracts: 10, avgPrice: 0.45, feeUsd: 0.02, tier: "confident", winRaw: 0.7, winCal: 0.7, secs: 300, favSigma: 1.5, agree: 3, price0: 80_000, sd: 50, strikeGap: null });
    };
    put("OLD-PENDING", CLOSE, "YES"); // closed a minute ago, no result yet: we read it from the feed
    put("OLD-SETTLED", OPEN, "NO");
    put("NOW-OPEN", CLOSE + 900_000, "YES");
    // the already-settled one is confirmed by Kalshi
    await learner.resolve(async (_a, t) => (t === "OLD-SETTLED" ? "yes" : null), () => null, 5);
    const pos = tr.positions(now);
    const by = Object.fromEntries(pos.map((p: any) => [p.ticker, p]));
    assert.equal(by["NOW-OPEN"].phase, "open");
    assert.ok(by["NOW-OPEN"].secsLeft > 0);
    assert.equal(by["NOW-OPEN"].standing.ahead, true); // price is 35 above the target and we hold YES
    assert.equal(by["OLD-PENDING"].phase, "pending");
    assert.equal(by["OLD-PENDING"].own.result, "yes");
    assert.equal(by["OLD-PENDING"].own.confident, true);
    assert.equal(by["OLD-PENDING"].ownWon, true);
    assert.ok(by["OLD-PENDING"].estPnlUsd > 0);
    assert.equal(by["OLD-SETTLED"].phase, "settled");
    assert.equal(by["OLD-SETTLED"].won, false); // we held NO, Kalshi said YES
    // open and pending are never mixed
    assert.deepEqual(pos.map((p: any) => p.phase), ["open", "pending", "settled"]);
    // once our own reading is recorded the position stays pending until Kalshi confirms
    for (const k of (learner as any).lastTry.keys()) (learner as any).lastTry.delete(k);
    await learner.resolve(async () => null, () => ({ final: 80_300, low: 80_000, high: 80_320 }), 5, (w) => resolveLocally(feed((t) => (t > w.openMs + 60_000 ? 80_300 : 80_000)), w.openMs, w.closeMs, w.strikeOfficial));
    const again = tr.positions(now).find((p: any) => p.ticker === "OLD-PENDING");
    assert.equal(again.phase, "pending");
    assert.equal(again.resolvedByUs, true);
    for (const k of (learner as any).lastTry.keys()) (learner as any).lastTry.delete(k);
    await learner.resolve(async () => "yes", () => null, 5);
    assert.equal(tr.positions(now).find((p: any) => p.ticker === "OLD-PENDING").phase, "settled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a closed position leaves PENDING as soon as Kalshi's official result is known, even if the learning journal never saw the trade", () => {
  const dir = mkdtempSync(join(tmpdir(), "pos2-"));
  try {
    const now = CLOSE + 20 * 60_000;
    const windows = new Map<string, any>([
      ["OLD-A", { asset: "BTC", ticker: "OLD-A", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 }],
      ["OLD-B", { asset: "BTC", ticker: "OLD-B", openMs: OPEN - 7_200_000, closeMs: CLOSE - 7_200_000, strikeOfficial: 80_000 }],
      ["OLD-C", { asset: "BTC", ticker: "OLD-C", openMs: OPEN, closeMs: CLOSE, strikeOfficial: 80_000 }],
    ]);
    const results = new Map<string, "yes" | "no">([["OLD-A", "no"], ["OLD-B", "yes"]]); // OLD-C: Kalshi has not published
    const asked: string[] = [];
    const tr = new Trader({ getAsset: () => undefined, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), now: () => now, learner: new Learner({ path: null, now: () => now }), windowInfo: (t) => windows.get(t), officialResult: (t) => (asked.push(t), results.get(t) ?? null) });
    const put = (ticker: string, side: "YES" | "NO") => (tr as any).record({ at: CLOSE - 400_000, mode: "live", asset: "BTC", ticker, side, tier: "confident", requested: 10, limitPrice: 0.5, filled: 10, avgPrice: 0.4, feeUsd: 0.02, orderId: "x", status: "filled", note: "t" });
    put("OLD-A", "NO"); // NO and Kalshi says no: won
    put("OLD-B", "YES"); // settled two hours ago: no longer listed
    put("OLD-C", "YES"); // no official result yet: still pending
    const pos: any[] = tr.positions(now);
    const by = Object.fromEntries(pos.map((p) => [p.ticker, p]));
    assert.equal(by["OLD-A"].phase, "settled");
    assert.equal(by["OLD-A"].won, true);
    assert.equal(by["OLD-A"].official, true);
    assert.ok(Math.abs(by["OLD-A"].pnlUsd - (10 * 0.6 - 10 * feePerContract(0.4))) < 1e-9);
    assert.equal(by["OLD-B"], undefined);
    assert.equal(by["OLD-C"].phase, "pending");
    assert.ok(asked.includes("OLD-C")); // it keeps asking Kalshi about the unresolved one
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
