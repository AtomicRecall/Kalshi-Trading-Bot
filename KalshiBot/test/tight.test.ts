import { test } from "node:test";
import assert from "node:assert/strict";
import { pickSide, assessEdge } from "../src/kalshi/liquidity.ts";
import { orderFee, feePerContract, expectedProfit, maxProfitablePrice } from "../src/kalshi/fees.ts";
import { buildBuy, evaluateCandidate, DEFAULT_TRADE_CONFIG } from "../src/trading/strategy.ts";
import { Learner, type Snap } from "../src/learning/learner.ts";
import { rng } from "./fixtures.ts";
import type { OrderBook } from "../src/types.ts";

const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({
  yesBids: yes.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  noBids: no.map(([price, size]) => ({ price, size })).sort((a, b) => b.price - a.price),
  fetchedAt: 0,
});

test("the fee is per order, so bigger orders near 50 cents pay less per contract and thin edges that a per-contract fee rejects are taken", () => {
  assert.equal(orderFee(1, 0.5), 0.02);
  assert.equal(orderFee(40, 0.5), 0.7); // 0.07 * 40 * 0.25 = 0.70
  assert.ok(feePerContract(0.5, 40) < feePerContract(0.5, 1) / 1.1);
  // a 2.0c edge at 50c: a one-contract order loses to its 2c fee, a 40-contract order keeps 1.7c per contract
  assert.ok(expectedProfit(0.52, 0.5, 1) < 0.001); // no real profit after the 2c fee
  assert.ok(expectedProfit(0.52, 0.5, 40) > 0.0025);
  assert.ok(maxProfitablePrice(0.52, 0.005, 40) >= maxProfitablePrice(0.52, 0.005, 1));
  assert.ok(maxProfitablePrice(0.532, 0.005, 40) >= maxProfitablePrice(0.532, 0.005, 1));
  // the order is judged at the size that is actually bought
  const cfg = { ...DEFAULT_TRADE_CONFIG };
  const deep = book([], [[0.5, 500]]); // YES ask 0.50
  const plan = buildBuy("YES", 0.53, 50, deep, cfg, true);
  assert.equal(plan.action, "buy");
  if (plan.action === "buy") assert.ok(expectedProfit(0.53, plan.expectedAvg, plan.contracts) >= cfg.minEdgeAtLimit - 1e-9);
});

test("in a tight market the profitable side is chosen, even when the model's lean is slight or points the other way", () => {
  // model: 51% YES (leans YES). YES ask 0.53 (loses after fee); NO ask 0.46 (book prices NO too low): NO is the profitable side.
  const b = book([[0.54, 300]], [[0.47, 300]]);
  const pick = pickSide(0.51, b, 10, 300);
  assert.equal(pick.profitable, true);
  assert.equal(pick.side, "NO");
  assert.equal(pick.flipped, true);
  assert.equal(pick.yes.clear, false);
  assert.equal(pick.no.clear, true);
  assert.ok(pick.no.cents! > 0.5);
  // when nothing is profitable it falls back to the leaned side so the reason can be explained
  const nothing = pickSide(0.5, book([[0.5, 300]], [[0.5, 300]]), 10, 300); // asks 0.50 / 0.50: fees make both lose
  assert.equal(nothing.profitable, false);
  assert.equal(nothing.side, "YES");
  // an obvious lean still picks its own side
  const lean = pickSide(0.7, book([[0.4, 300]], [[0.56, 300]]), 10, 300);
  assert.equal(lean.side, "YES");
  assert.equal(lean.flipped, false);
});

test("a near 50/50 call with a profitable price is traded (no 'too close to call' dead zone when the book pays)", () => {
  const b = book([[0.54, 300]], [[0.47, 300]]);
  const pick = pickSide(0.505, b, 10, 300);
  const c = evaluateCandidate({ cfg: { ...DEFAULT_TRADE_CONFIG }, lean: "DOWN", edge: pick.edge, winProb: 0.495, secondsToClose: 300, book: b, equityUsd: 1000, marketExposureUsd: 0, heldSide: null, conflict: null });
  assert.equal(pick.side, "NO");
  assert.ok(c.ok, c.ok ? "" : c.reason);
});

// ---------------------------------------------------------------- learning how much to trust the market's price
const NOW = 1_700_000_000_000;
const snap = (i: number, over: Partial<Omit<Snap, "id" | "outcome">>): Omit<Snap, "id" | "outcome"> => ({ at: NOW - 1000 * (3000 - i), asset: "BTC", ticker: `M${i}`, closeMs: NOW - 5_000_000 + i * 1000, secs: 300, rawP: 0.5, mid: 0.5, side: "YES", price: 0.5, edgeClear: false, favSigma: 0.5, agree: 2, ...over });

async function teach(l: Learner, n: number, gen: (i: number, r: () => number) => { rawP: number; mid: number; yes: boolean }, seed: number) {
  const r = rng(seed);
  const truth = new Map<string, "yes" | "no">();
  for (let i = 0; i < n; i++) {
    const g = gen(i, r);
    const s = { ...snap(i, { rawP: g.rawP, mid: g.mid }), ticker: `M${i}` };
    l.recordSnap(s);
    truth.set(s.ticker, g.yes ? "yes" : "no");
  }
  let guard = 0;
  while (l.pending(NOW).length && guard++ < 500) {
    await l.resolve(async (_a, t) => truth.get(t) ?? null, () => null, 100);
    for (const k of (l as any).lastTry.keys()) (l as any).lastTry.delete(k);
  }
}

test("when the model is just noise next to a tight market, the learned blend follows the market price", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  // truth follows the market's mid; the model's probability is random noise
  await teach(l, 600, (_i, r) => { const mid = 0.25 + 0.5 * r(); return { rawP: 0.2 + 0.6 * r(), mid, yes: r() < mid }; }, 41);
  const q = l.summary().blend!;
  assert.ok(q && q.applied, JSON.stringify(q));
  assert.ok(q.brierBlend < q.brierCal);
  const p = l.calibrate("BTC", 0.8, 0.3); // model says 80%, the market says 30%
  assert.ok(Math.abs(p - 0.3) < Math.abs(p - 0.8), `blended ${p}`);
  assert.ok(p < 0.55);
  // without a tight market price the plain calibrated model is used
  assert.ok(Math.abs(l.calibrate("BTC", 0.8) - l.calibrate("BTC", 0.8, null)) < 1e-12);
});

test("when the model beats the market, the blend keeps following the model (and is only adopted if it helps on unseen windows)", async () => {
  const l = new Learner({ path: null, now: () => NOW });
  // truth follows the model's probability; the market's mid is noise
  await teach(l, 600, (_i, r) => { const p = 0.2 + 0.6 * r(); return { rawP: p, mid: 0.25 + 0.5 * r(), yes: r() < p }; }, 43);
  const p = l.calibrate("BTC", 0.75, 0.3);
  assert.ok(Math.abs(p - 0.75) < Math.abs(p - 0.3), `blended ${p}`);
  const none = new Learner({ path: null, now: () => NOW });
  await teach(none, 40, (_i, r) => ({ rawP: 0.5 + (r() - 0.5) * 0.2, mid: 0.5, yes: r() < 0.5 }), 5);
  assert.equal(none.summary().blend, null); // too few tight-market windows: no blend, no change
  assert.equal(none.calibrate("BTC", 0.7, 0.4) > 0 && none.calibrate("BTC", 0.7, 0.4) < 1, true);
});
