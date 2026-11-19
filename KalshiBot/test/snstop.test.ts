import { test } from "node:test";
import assert from "node:assert/strict";
import { SniperJournal } from "../src/trading/sniperjournal.ts";

test("a stopped Sniper trade gets a stop-loss lesson from the replay", () => {
  let now = 1_000_000;
  const j = new SniperJournal(null, () => now);
  const e = j.open({ at: now, mode: "paper", asset: "BTC", ticker: "T1", side: "YES", contracts: 10, entry: 0.9, secsLeft: 300, closeMs: now + 300_000, stopBid: 0.8, why: "", checks: [], favSigma: 2, pSide: 0.97, tightest: 5 });
  for (const [s, b] of [[250, 0.85], [200, 0.78], [150, 0.9], [100, 0.95]] as [number, number][]) { now += 50_000; j.sample("T1", s, b); }
  j.sold("T1", { at: now, price: 0.78, reason: "stop", sellFee: 0.1 });
  now += 400_000;
  j.tick(now, () => "yes");
  const st = e.result!.stop!;
  assert.equal(st.how, "stopped");
  assert.equal(st.distCents, 10);
  assert.ok(st.bestCents === null || st.bestCents > 10);
  assert.match(st.next, /would have made/);
  assert.equal(e.samples, undefined);
});

test("a stopped Sniper trade keeps being tracked until the window's ending is known", () => {
  let now = 1_000_000;
  const j = new SniperJournal(null, () => now);
  const e = j.open({ at: now, mode: "paper", asset: "BTC", ticker: "T2", side: "NO", contracts: 5, entry: 0.8, secsLeft: 200, closeMs: now + 200_000, stopBid: 0.7, why: "", checks: [], favSigma: 2, pSide: 0.97, tightest: 5 });
  j.sold("T2", { at: now + 10_000, price: 0.69, reason: "stop", sellFee: 0.05 });
  now += 250_000;
  assert.equal(j.tick(now, () => null), 0, "no ending yet: stays open");
  j.sample("T2", 0, 0.99);
  assert.equal(j.tick(now + 1000, () => "no"), 1);
  assert.equal(e.outcome, "no");
  assert.ok(e.result!.holdNetUsd !== undefined);
});

test("every reviewed Sniper trade says what pattern it saw, whether the call was right and why, and a stopped one also gives the stop-loss lesson with an edit", () => {
  let now = 1_000_000;
  const j = new SniperJournal(null, () => now);
  const lost = j.open({ at: now, mode: "paper", asset: "BTC", ticker: "L1", side: "YES", contracts: 10, entry: 0.9, secsLeft: 300, closeMs: now + 300_000, stopBid: 0.8, why: "", checks: [{ name: "far from the line", ok: true, detail: "x" }], favSigma: 1.2, pSide: 0.96, tightest: 3 });
  for (const [s, b] of [[250, 0.85], [200, 0.7], [150, 0.4], [100, 0.1]] as [number, number][]) { now += 50_000; j.sample("L1", s, b); }
  j.sold("L1", { at: now - 100_000, price: 0.78, reason: "stop", sellFee: 0.1 });
  now += 400_000;
  j.tick(now, () => "no"); // the call was wrong and the stop saved money
  const r = lost.result!;
  assert.match(r.call!.join(" "), /Pattern it saw: far from the line/);
  assert.match(r.call!.join(" "), /was WRONG/);
  assert.match(r.call!.join(" "), /Why it was wrong/);
  assert.match(r.call!.join(" "), /What to do next time/);
  assert.match(r.stop!.lines!.join(" "), /stopped out/);
  assert.match(r.stop!.lines!.join(" "), /good idea/);
  assert.match(r.stop!.lines!.join(" "), /Best stop for this trade/);
  assert.match(r.stop!.lines!.join(" "), /Edit/);
  const won = j.open({ at: now, mode: "paper", asset: "ETH", ticker: "W1", side: "YES", contracts: 5, entry: 0.9, secsLeft: 100, closeMs: now + 100_000, stopBid: null, why: "", checks: [], favSigma: 2.5, pSide: 0.97, tightest: 9 });
  now += 200_000;
  j.tick(now, () => "yes");
  assert.match(won.result!.call!.join(" "), /was RIGHT/);
  assert.equal(won.result!.stop!.lines!.length, 0);
});
