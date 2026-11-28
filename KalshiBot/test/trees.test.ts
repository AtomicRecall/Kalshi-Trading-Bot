import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { TREES } from "../src/trading/trees.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: T0 });

// one coin, `secs` before the close, the model `p` sure of YES, YES costing 91¢
function world(secs: number, p: number) {
  const dir = mkdtempSync(join(tmpdir(), "tree-"));
  const a = {
    engine: {
      signal: { lean: "UP", side: "YES", p, headline: "x", detail: [], secondsToClose: secs, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: secs, med: 100.6, lo: 100.5, hi: 100.7, xlo: 100.4, xhi: 100.8 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-TR", closeTime: new Date(T0 + secs * 1000).toISOString(), openTime: new Date(T0 - 600_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => book([[0.88, 500]], [[0.09, 500]]), series: { lastT: null, slice: () => [] } },
  } as any;
  const mk = (extra: any) => new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `${extra.sniper ?? "paper"}.jsonl`), now: () => T0, ...extra });
  return { mk, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("every plan row names the step of its trader's decision tree where it stopped, and every step it can name is in that tree", async () => {
  const early = world(400, 0.985);
  try {
    const sn = early.mk({ sniper: "sniper", sniperJournalPath: join(early.dir, "sj.json") });
    await sn.tick();
    assert.equal(sn.plan[0].step, "time"); // not in the last 5 minutes yet
    const s2 = early.mk({ sniper: "sniper2", sniperJournalPath: join(early.dir, "s2.json") });
    await s2.tick();
    assert.equal(s2.plan[0].step, "time");
  } finally { early.done(); }
  const late = world(100, 0.985);
  try {
    const sn = late.mk({ sniper: "sniper", sniperJournalPath: join(late.dir, "sj.json") });
    await sn.tick();
    assert.equal(sn.plan[0].step, "buy"); // through every check
    assert.equal(sn.plan[0].state, "will-buy");
    const unsure = world(100, 0.9);
    try {
      const u = unsure.mk({ sniper: "sniper", sniperJournalPath: join(unsure.dir, "sj.json") });
      await u.tick();
      assert.equal(u.plan[0].step, "sure");
    } finally { unsure.done(); }
    // Amalgamation: stopped at the council, with each trader's answer on the row
    const stub = (key: string, name: string, good: boolean) => ({ key, name, trader: { opinion: () => ({ good, why: "because" }) } as any });
    const am = late.mk({ sniper: "amalgam", sniperJournalPath: join(late.dir, "am.json"), councilPath: join(late.dir, "c.json"), advisers: () => [stub("paper", "Paper", false), stub("sniper", "Sniper", false), stub("sniper2", "Sniper 2", true), stub("spicy", "Spicy Sniper", false)] });
    await am.tick();
    assert.equal(am.plan[0].step, "council");
    assert.equal(am.plan[0].votes!.length, 4);
    assert.deepEqual(am.plan[0].votes!.map((v) => v.good), [false, false, true, false]);
    // Paper: a 98.5% call at 91¢ gets through to a buy
    const pa = late.mk({});
    await pa.tick();
    assert.ok(pa.plan[0].step && TREES.paper.some((s) => s.id === pa.plan[0].step));
  } finally { late.done(); }
  // the trees themselves: every trader has one, each ends in BUY, no step twice
  for (const [k, t] of Object.entries(TREES)) {
    assert.equal(t.at(-1)!.id, "buy", k);
    assert.equal(new Set(t.map((s) => s.id)).size, t.length, k);
  }
});

test("every change of decision is written down once, with why; the same decision a second later only extends it", async () => {
  const w = world(400, 0.985);
  try {
    let now = T0;
    const sn = w.mk({ sniper: "sniper", sniperJournalPath: join(w.dir, "sj.json"), now: () => now });
    await sn.tick();
    now += 1000;
    await sn.tick(); // still "not in the last 5 minutes yet": the same decision, only its seconds changed
    assert.equal(sn.decisions.length, 1);
    const d = sn.decisions[0];
    assert.equal(d.step, "time");
    assert.equal(d.state, "no-call");
    assert.match(d.reason, /not in the last 5 minutes yet/);
    assert.equal(d.at, T0);
    assert.equal(d.until, T0 + 1000);
  } finally { w.done(); }
  // the model's chance moves from too low to enough: a rejection, then a buy, two entries
  const v = world(100, 0.9);
  try {
    let now = T0;
    const sn = v.mk({ sniper: "sniper", sniperJournalPath: join(v.dir, "sj.json"), now: () => now });
    await sn.tick();
    assert.equal(sn.decisions.length, 0); // seen once: not written yet (a check that flickers for one second is not a row)
    now += 1000;
    await sn.tick();
    assert.equal(sn.decisions.at(-1)!.step, "sure");
    assert.equal(sn.decisions.at(-1)!.at, T0); // written from when it was first seen
    (sn as any).deps.getAsset("BTC").engine.signal.p = 0.985;
    now += 1000;
    await sn.tick();
    assert.deepEqual(sn.decisions.map((x) => x.step), ["sure", "buy"]);
    assert.equal(sn.decisions[1].state, "will-buy");
  } finally { v.done(); }
});
