import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Learner, feePerContract, type Snap } from "../src/learning/learner.ts";
import { orderFee } from "../src/kalshi/fees.ts";
import { rng } from "./fixtures.ts";

const NOW = 1_700_000_000_000;
const snap = (i: number, over: Partial<Omit<Snap, "id" | "outcome">> = {}): Omit<Snap, "id" | "outcome"> => ({ at: NOW - 1000 * (1000 - i), asset: "BTC", ticker: `T${i}`, closeMs: NOW - 3_000_000 + i * 1000, secs: 300, rawP: 0.7, side: "YES", price: 0.6, edgeClear: false, favSigma: 1, agree: 3, ...over });

/** Feed a learner n windows with a chosen real YES rate, then let it learn from the results. */
async function teach(l: Learner, n: number, yesRate: number, over: Partial<Omit<Snap, "id" | "outcome">> = {}, seed = 1, tag = "") {
  const r = rng(seed);
  const truth = new Map<string, "yes" | "no">();
  for (let i = 0; i < n; i++) {
    const s = { ...snap(i, over), ticker: `T${tag}${i}` };
    l.recordSnap(s);
    truth.set(s.ticker, r() < yesRate ? "yes" : "no");
  }
  let guard = 0;
  while (l.pending(NOW).length && guard++ < 400) {
    await l.resolve(async (_a, t) => truth.get(t) ?? null, () => null, 50);
    for (const k of (l as any).lastTry.keys()) (l as any).lastTry.delete(k);
  }
}

test("snapshots are saved once per window and checkpoint; results are fetched only for closed windows", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  assert.equal(l.recordSnap(snap(1)), true);
  assert.equal(l.recordSnap(snap(1)), false); // same ticker + checkpoint
  assert.equal(l.recordSnap(snap(1, { secs: 180 })), true);
  l.recordSnap(snap(2, { closeMs: NOW + 600_000 })); // still open
  const pend = l.pending(NOW);
  assert.deepEqual(pend.map((p) => p.ticker), ["T1"]);
  let asked: string[] = [];
  await l.resolve(async (_a, t) => (asked.push(t), "yes"), () => null);
  assert.deepEqual(asked, ["T1"]);
  assert.ok(l.snaps.filter((s) => s.ticker === "T1").every((s) => s.outcome === "yes"));
  assert.equal(l.pending(NOW).length, 0);
});

test("calibration: no change without evidence; an over-confident model is pulled toward what really happened", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  assert.equal(l.calibrate("BTC", 0.9), 0.9);
  // model says 90% but YES really happens 60% of the time
  await teach(l, 400, 0.6, { rawP: 0.9 });
  const c = l.calibrate("BTC", 0.9);
  assert.ok(c < 0.75, `calibrated ${c}`);
  assert.ok(c > 0.5);
  assert.equal(l.calibrate("ETH", 0.9) === 0.9, false); // pooled evidence still applies to an asset with little data
  assert.ok(l.calibrate("BTC", 0.5) > 0.1 && l.calibrate("BTC", 0.5) < 0.8);
  // a model that is already right is left alone
  const ok = new Learner({ path: null, now: () => NOW });
  await teach(ok, 400, 0.7, { rawP: 0.7 }, 7);
  assert.ok(Math.abs(ok.calibrate("BTC", 0.7) - 0.7) < 0.08, `ok ${ok.calibrate("BTC", 0.7)}`);
});

test("lessons: a situation that keeps losing is vetoed (with the reason), a profitable one is not", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  // buying at 90c with no edge: wins only 45% -> big average loss
  await teach(l, 120, 0.45, { price: 0.9, edgeClear: false, side: "YES", rawP: 0.7 }, 3);
  const bad = l.check({ asset: "BTC", tier: "no-edge", price: 0.9, secs: 300, favSigma: 1, agree: 3 });
  assert.equal(bad.veto, true);
  assert.match(bad.reasons.join(" "), /learned lesson: .*85–95¢|learned lesson: .*no price edge/);
  // a different kind of situation that wins is not caught by the lesson, even in the same world
  await teach(l, 120, 0.8, { price: 0.4, edgeClear: true, side: "YES", secs: 180, favSigma: 2, agree: 4, rawP: 0.85 }, 4, "g");
  const fine = l.check({ asset: "BTC", tier: "edge", price: 0.4, secs: 180, favSigma: 2, agree: 4 });
  assert.equal(fine.veto, false);
  assert.equal(l.check({ asset: "BTC", tier: "no-edge", price: 0.9, secs: 300, favSigma: 1, agree: 3 }).veto, true);
  // opposite world: 55c buys that win 80% are never vetoed
  const good = new Learner({ path: null, now: () => NOW });
  await teach(good, 120, 0.8, { price: 0.55, edgeClear: true, side: "YES" }, 5);
  assert.equal(good.check({ asset: "BTC", tier: "edge", price: 0.55, secs: 300, favSigma: 1, agree: 3 }).veto, false);
  assert.ok(good.summary().lessons.length === 0);
});

const lossTrade = (over: Partial<Parameters<Learner["recordTrade"]>[0]> = {}): Parameters<Learner["recordTrade"]>[0] => ({
  at: NOW - 400_000,
  mode: "live",
  asset: "ETH",
  ticker: "TX",
  closeMs: NOW - 100_000,
  side: "YES",
  contracts: 24,
  avgPrice: 0.9,
  feeUsd: feePerContract(0.9),
  tier: "no-edge",
  winRaw: 0.66,
  winCal: 0.6,
  secs: 120,
  favSigma: 0.2,
  agree: 1,
  price0: 2300,
  sd: 2,
  strikeGap: 1.5,
  requested: 30,
  limitPrice: 0.92,
  plannedAvg: 0.88,
  entry: { did: "Bought 24 YES on ETH at 90¢", why: ["leans YES at 66%"], patterns: [{ horizon: 3, name: "Bullish reversal", dir: 1, strength: 0.9, status: "confirmed" }], context: ["Look-alike history (3m): 9 of 14 went UP"] },
  ...over,
});

test("every settled trade gets a review: what happened, what did not go as planned, why, what to do next, and what was applied", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  l.recordTrade(lossTrade());
  l.recordSnap({ ...snap(0), ticker: "TX", asset: "ETH", closeMs: NOW - 100_000 });
  await l.resolve(async () => "no", () => ({ final: 2294.5, low: 2291, high: 2301 }));
  const t = l.trades[0];
  assert.equal(t.settled!.won, false);
  assert.ok(Math.abs(t.settled!.pnlUsd - (-21.6 - feePerContract(0.9) * 24)) < 1e-9);
  const r = t.review!;
  assert.equal(r.verdict, "loss");
  assert.match(r.happened.join(" "), /settled NO\. Your YES position lost/);
  assert.match(r.happened.join(" "), /averaged 2294\.50/);
  assert.match(r.happened.join(" "), /2\.8 model standard deviations against it/);
  const np = r.notAsPlanned.join(" | ");
  assert.match(np, /Only 24 of the planned 30 contracts filled/);
  assert.match(np, /paid 90¢ instead of the planned 88¢/i);
  assert.match(np, /expected to win with 60% probability and lost/);
  const why = r.why.join(" | ");
  assert.match(why, /paid 90¢ for something it only rated 66% likely/);
  assert.match(why, /only 0\.2 standard deviations/);
  assert.match(why, /Only 1 of the four/);
  assert.match(why, /Bullish reversal/);
  assert.ok(r.next.length >= 3);
  assert.equal(r.applied.length, r.next.length);
  assert.ok(r.applied.every((a) => l.rules.some((x) => x.id === a.ruleId && x.active)));
  assert.ok(l.rules.every((x) => x.because.length > 10 && x.text.length > 10));
});

test("the lesson is actually applied: a similar situation is blocked or shrunk, a different one is not", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  l.recordTrade(lossTrade());
  await l.resolve(async () => "no", () => ({ final: 2294.5, low: 2291, high: 2301 }));
  const similar = l.consult({ asset: "ETH", side: "YES", tier: "no-edge", price: 0.9, secs: 100, favSigma: 0.2, agree: 1, patterns: ["Bullish reversal"], ticker: "NEXT1", closeMs: NOW + 300_000 });
  assert.ok(similar.skip, "should be blocked");
  assert.match(similar.skip!.because, /paid 90¢|bought|moved|differs/);
  const noEdgeOnly = l.consult({ asset: "BTC", side: "YES", tier: "no-edge", price: 0.9, secs: 500, favSigma: 2, agree: 4, patterns: [], ticker: "NEXT2", closeMs: NOW + 300_000 });
  assert.ok(noEdgeOnly.skip, "paying 90c with no edge is blocked for any asset");
  const different = l.consult({ asset: "BTC", side: "NO", tier: "edge", price: 0.4, secs: 500, favSigma: 2, agree: 4, patterns: [], ticker: "NEXT3", closeMs: NOW + 300_000 });
  assert.equal(different.skip, null);
  assert.equal(different.factor, 1);
  // a split-models situation is shrunk, not blocked
  const split = l.consult({ asset: "SOL", side: "YES", tier: "edge", price: 0.5, secs: 500, favSigma: 2, agree: 1, patterns: [], ticker: "NEXT4", closeMs: NOW + 300_000 });
  assert.equal(split.skip, null);
  assert.equal(split.factor, 0.5);
  // ETH requires more distance from the target after the volatility surprise
  const near = l.consult({ asset: "ETH", side: "YES", tier: "edge", price: 0.5, secs: 500, favSigma: 0.8, agree: 4, patterns: [], ticker: "NEXT5", closeMs: NOW + 300_000 });
  assert.ok(near.skip);
  assert.equal(l.consult({ asset: "ETH", side: "YES", tier: "edge", price: 0.5, secs: 500, favSigma: 2.5, agree: 4, patterns: [], ticker: "NEXT6", closeMs: NOW + 300_000 }).skip, null);
});

test("a winning trade is reviewed too (no rules), and notes when luck was involved", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  l.recordTrade(lossTrade({ ticker: "TW", asset: "BTC", side: "NO", tier: "confident", avgPrice: 0.4, requested: 24, limitPrice: 0.42, plannedAvg: 0.4, winRaw: 0.7, winCal: 0.68, secs: 300, favSigma: 1.5, agree: 3, price0: 80000, sd: 50, strikeGap: null }));
  await l.resolve(async () => "no", () => ({ final: 79980, low: 79990, high: 80090 }));
  const r = l.trades[0].review!;
  assert.equal(r.verdict, "win");
  assert.match(r.happened[0], /won/);
  assert.match(r.notAsPlanned.join(" "), /underwater/); // price was 1.8 sd against it at one point
  assert.match(r.why.join(" "), /right side of the target|agreed|real price edge/);
  assert.equal(r.applied.length, 0);
  assert.equal(l.rules.length, 0);
  assert.ok(l.trades[0].review!.next.length >= 1);
});

test("a rule that keeps blocking winners is retired (it has to earn its keep)", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  l.recordTrade(lossTrade({ secs: 400, favSigma: 2, agree: 4, strikeGap: null, winRaw: 0.8, avgPrice: 0.9, tier: "no-edge", price0: 2300, sd: 2, patterns: undefined } as any));
  await l.resolve(async () => "no", () => ({ final: 2295, low: 2290, high: 2301 }));
  const rule = l.rules.find((r) => r.when.tier === "no-edge" && r.when.priceMin !== undefined)!;
  assert.ok(rule);
  for (let i = 0; i < 9; i++) {
    const ticker = `S${i}`;
    const c = l.consult({ asset: "ETH", side: "YES", tier: "no-edge", price: 0.9, secs: 400, favSigma: 2, agree: 4, patterns: [], ticker, closeMs: NOW - 200_000 });
    assert.ok(c.skip || !rule.active);
    l.recordSnap({ ...snap(100 + i), ticker, asset: "ETH", closeMs: NOW - 200_000 });
  }
  await l.resolve(async () => "yes", () => null, 20); // every blocked trade would have won
  assert.equal(rule.active, false);
  assert.match(rule.retiredReason!, /too cautious/);
  assert.equal(l.consult({ asset: "ETH", side: "YES", tier: "no-edge", price: 0.9, secs: 400, favSigma: 2, agree: 4, patterns: [], ticker: "AFTER", closeMs: NOW + 1000 }).skip, null);
});

test("decisions, reviews and rules are remembered across a restart without duplicating anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "learn-"));
  try {
    const path = join(dir, "learning.jsonl");
    const a = new Learner({ path, now: () => NOW });
    a.recordTrade(lossTrade());
    await a.resolve(async () => "no", () => ({ final: 2294.5, low: 2291, high: 2301 }));
    a.consult({ asset: "ETH", side: "YES", tier: "no-edge", price: 0.9, secs: 100, favSigma: 0.2, agree: 1, patterns: [], ticker: "N1", closeMs: NOW + 1000 });
    const rulesBefore = a.rules.map((r) => r.id + ":" + r.stats.applied);
    const b = new Learner({ path, now: () => NOW });
    assert.deepEqual(b.rules.map((r) => r.id + ":" + r.stats.applied), rulesBefore);
    assert.equal(b.trades.length, 1);
    assert.equal(b.trades[0].entry!.did, "Bought 24 YES on ETH at 90¢");
    assert.deepEqual(b.trades[0].review, a.trades[0].review);
    assert.equal(b.trades[0].settled!.won, false);
    assert.ok(b.consult({ asset: "ETH", side: "YES", tier: "no-edge", price: 0.9, secs: 100, favSigma: 0.2, agree: 1, patterns: [], ticker: "N2", closeMs: NOW + 1000 }).skip);
    assert.equal(b.summary().journal[0].review!.verdict, "loss");
    assert.ok(b.summary().rules.length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("everything learned survives a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "learn-"));
  try {
    const path = join(dir, "learning.jsonl");
    const a = new Learner({ path, now: () => NOW });
    await teach(a, 200, 0.45, { price: 0.9, side: "YES", rawP: 0.8 }, 11);
    const before = a.calibrate("BTC", 0.8);
    const vetoBefore = a.check({ asset: "BTC", tier: "no-edge", price: 0.9, secs: 300, favSigma: 1, agree: 3 }).veto;
    const b = new Learner({ path, now: () => NOW });
    assert.equal(b.snaps.filter((s) => s.outcome).length, a.snaps.filter((s) => s.outcome).length);
    assert.ok(Math.abs(b.calibrate("BTC", 0.8) - before) < 1e-9);
    assert.equal(b.check({ asset: "BTC", tier: "no-edge", price: 0.9, secs: 300, favSigma: 1, agree: 3 }).veto, vetoBefore);
    assert.equal(vetoBefore, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fee estimate follows Kalshi's formula and the quality check compares raw vs corrected on unseen windows", async () => {
  // the fee is charged once per ORDER and rounded up: one contract at 50c pays 2c, ten pay 18c in total (1.8c each)
  assert.equal(orderFee(1, 0.5), 0.02);
  assert.equal(orderFee(10, 0.5), 0.18);
  assert.equal(orderFee(100, 0.5), 1.75);
  assert.equal(feePerContract(0.5, 1), 0.02);
  assert.ok(Math.abs(feePerContract(0.5) - 0.018) < 1e-12);
  assert.equal(feePerContract(0.9, 1), 0.01);
  const l = new Learner({ path: null, now: () => NOW });
  await teach(l, 300, 0.55, { rawP: 0.85 }, 21);
  const q = l.summary().calibration.quality!;
  assert.ok(q && q.n >= 60);
  assert.ok(q.brierCal <= q.brierRaw + 1e-9, `${q.brierCal} vs ${q.brierRaw}`);
});
