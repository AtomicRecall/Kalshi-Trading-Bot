import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Insights, type BuyRec, type Feats } from "../src/learning/insights.ts";
import { Trader } from "../src/trading/trader.ts";
import { assessEdge } from "../src/kalshi/liquidity.ts";
import type { Snapshot } from "../src/analysis/snapshots.ts";

const T0 = 1_700_000_000_000;
const feats = (o: Partial<Feats> = {}): Feats => ({ p: 0.9, price: 0.85, secs: 120, fav: 2, agree: 3, hour: 12, ...o });
let k = 0;
/** A SYNTHETIC settled buy with what one other trader ("sniper") thought of it. */
function buy(won: boolean, sniper: { agree: boolean; step: string | null }, o: Partial<BuyRec> = {}): BuyRec {
  k++;
  return { id: "b" + k, at: T0 + k * 1000, mode: "paper", asset: "BTC", ticker: "T" + k, side: "YES", price: 0.85, contracts: 10, closeMs: T0 + k * 1000 + 60_000, feats: feats(), peers: [{ peer: "sniper", agree: sniper.agree, opposite: false, step: sniper.step, reason: sniper.step ?? "it would buy it too" }], won, source: "history", ...o };
}

test("6: a refusal of another trader that keeps coming before this trader's losses is borrowed; one that refuses winners is not", () => {
  const I = new Insights(null, "paper");
  const rows: BuyRec[] = [];
  // when Sniper refused at "obvious", this trader lost 9 of 12; when Sniper agreed, it won
  for (let i = 0; i < 12; i++) rows.push(buy(i % 4 === 0, { agree: false, step: "obvious" }));
  for (let i = 0; i < 30; i++) rows.push(buy(true, { agree: true, step: null }));
  I.seed(rows);
  assert.ok(I.borrowed.has("sniper:obvious"));
  assert.ok(I.borrowed.has("sniper:any"));

  const J = new Insights(null, "paper");
  const rows2: BuyRec[] = [];
  for (let i = 0; i < 20; i++) rows2.push(buy(true, { agree: false, step: "time" })); // Sniper refused, but those bets won
  for (let i = 0; i < 20; i++) rows2.push(buy(i % 2 === 0, { agree: true, step: null }));
  J.seed(rows2);
  assert.equal(J.borrowed.size, 0);
});

test("6: a trader does not buy what another trader refuses for a borrowed reason, and scores what it blocked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ins-"));
  try {
    const t = T0;
    const bk = { yesBids: [], noBids: [{ price: 0.56, size: 500 }], fetchedAt: t }; // YES for sale at 44¢
    const edge = assessEdge(0.8, bk as any, "YES", 5, 300);
    const asset = { engine: { signal: { lean: "UP", side: "YES", p: 0.8, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note }, contract: { market: { ticker: "T-BTC", closeTime: new Date(t + 300_000).toISOString() } } }, collector: { bookFor: (x: string) => (x === "T-BTC" ? bk : null) } } as any;
    let refuse = true;
    const peer = { viewOf: () => (refuse ? { agree: false, opposite: false, step: "obvious", reason: "not obvious enough yet" } : { agree: true, opposite: false, step: null, reason: "it would buy it too" }) } as any;
    const tr = new Trader({ getAsset: () => asset, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "a.jsonl"), now: () => t, insightsPath: join(dir, "ins.json"), insightsName: "paper", peers: () => [{ name: "sniper", trader: peer }] });
    tr.insights!.seeded = true;
    tr.insights!.borrowed.add("sniper:obvious");
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.length, 0);
    const row = tr.plan.find((r) => r.ticker === "T-BTC")!;
    assert.equal(row.step, "peer");
    assert.match(row.reason, /not obvious enough yet/);
    assert.equal(tr.insights!.blocks[0].step, "peer:sniper:obvious");
    // Sniper now agrees: bought, with what Sniper thought kept for scoring
    refuse = false;
    await tr.tick();
    assert.equal(tr.log.length, 1);
    assert.equal(tr.insights!.buys.length, 1);
    assert.equal(tr.insights!.buys[0].peers[0].agree, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("1: a check that keeps refusing winners is loosened through the trader's own setting", () => {
  const I = new Insights(null, "sniper");
  const calls: string[] = [];
  I.loosen = (step) => (calls.push(step), "required chance 95% → 94.5%");
  I.seeded = true;
  for (let i = 0; i < 16; i++) I.addBlock({ at: T0 + i, asset: "BTC", ticker: "B" + i, side: "YES", price: 0.8, step: "sure", closeMs: T0 + 1000, source: "live" });
  for (let i = 0; i < 16; i++) I.addBlock({ at: T0 + i, asset: "BTC", ticker: "C" + i, side: "YES", price: 0.8, step: "obvious", closeMs: T0 + 1000, source: "live" });
  // "sure" refused 16 winners; "obvious" refused 16 losers
  I.tick(T0 + 2000, (t) => (t.startsWith("B") ? "yes" : "no"));
  assert.deepEqual(calls, ["sure"]);
  const cards = Object.fromEntries(I.checkCards().map((c) => [c.step, c]));
  assert.ok(cards.sure.mean > 0 && cards.obvious.mean < 0);
  assert.match(I.log.at(-1)!.text, /sure/);
});

test("2: its own model is used only when it predicts better than a flat rate, and then vetoes bets it gives less than the price needs", () => {
  const I = new Insights(null, "paper");
  const rows: BuyRec[] = [];
  // SYNTHETIC: bets close to the line (fav 0.3) lose 70% of the time, clear ones (fav 4) win 95%
  for (let i = 0; i < 300; i++) {
    const close = i % 2 === 0;
    rows.push(buy(close ? i % 10 < 3 : i % 20 !== 1, { agree: true, step: null }, { feats: feats({ fav: close ? 0.3 : 4 }) }));
  }
  I.seed(rows);
  assert.equal(I.model.active, true);
  assert.ok(I.modelVeto(feats({ fav: 0.3 }), 0.85)); // ~30% against 85¢: skipped
  assert.equal(I.modelVeto(feats({ fav: 4 }), 0.85), null); // ~95%: fine
  const flat = new Insights(null, "paper");
  flat.seed(Array.from({ length: 200 }, (_, i) => buy(i % 3 !== 0, { agree: true, step: null }, { feats: feats({ fav: (i % 7) - 2 }) })));
  assert.equal(flat.model.active, false); // nothing to learn: no veto
});

test("5: the stake follows its record by how sure it was", () => {
  const I = new Insights(null, "paper");
  const rows: BuyRec[] = [];
  for (let i = 0; i < 40; i++) rows.push(buy(i % 4 !== 0, { agree: true, step: null }, { price: 0.96, feats: feats({ p: 0.97, price: 0.96 }) })); // 75% at 96¢: losing
  for (let i = 0; i < 40; i++) rows.push(buy(i % 2 === 0, { agree: true, step: null }, { price: 0.3, feats: feats({ p: 0.6, price: 0.3 }) })); // 50% at 30¢: paying
  I.seed(rows);
  assert.ok(I.stakeMult(0.97).m < 1);
  assert.ok(I.stakeMult(0.6).m > 1);
  assert.equal(I.stakeMult(0.92).m, 1); // no record there
});

test("3: waiting before entering is learned where the past charts say it paid", () => {
  const I = new Insights(null, "paper");
  const snaps: Snapshot[] = [];
  for (let i = 0; i < 30; i++) {
    const openMs = T0 + i * 900_000;
    const at = openMs + 600_000; // bought with 5 minutes left, after a sharp move its way
    const b = 60;
    const flips = i % 3 === 0; // a third of them turn back within 30 s and lose
    const path = Array.from({ length: 91 }, (_, j) => (j < b ? 2 : flips ? (j >= b + 3 ? -1 : 1) : 2));
    snaps.push({ id: "s" + i, who: "paper", mode: "paper", at, asset: "BTC", ticker: "S" + i, side: "YES", price: 0.8, contracts: 1, secsLeft: 300, openMs, closeMs: openMs + 900_000, target: 100, unit: 1, path, market: [], sale: null, result: flips ? "no" : "yes", won: !flips, pnlUsd: null, holdUsd: null, f: { favNow: 2, own5m: 2, broad: 0, broadOf: 8, agree: null, patModel: null } });
  }
  I.learnDelays(snaps);
  assert.ok(I.delayFor("sharp") >= 30);
  assert.equal(I.delayFor("clear"), 0);
});
