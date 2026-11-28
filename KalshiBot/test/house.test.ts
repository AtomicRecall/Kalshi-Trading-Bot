import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { assessEdge } from "../src/kalshi/liquidity.ts";
import { confidenceStake, evaluateCandidate, DEFAULT_TRADE_CONFIG } from "../src/trading/strategy.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });

function asset(p: number, bk: OrderBook, ticker: string) {
  const edge = assessEdge(p, bk, "YES", 5, 300);
  return { engine: { signal: { lean: "UP", side: "YES", p, headline: "UP / YES", detail: [], secondsToClose: 300, edge, edgeNote: edge.note }, contract: { market: { ticker } } }, collector: { bookFor: (t: string) => (t === ticker ? bk : null) } } as any;
}

test("PUT THE HOUSE DOWN looks at the current price: it does not buy a side the price is already on the wrong side of unless super sure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hg-"));
  try {
    const bk = book([], [[0.56, 500]]); // YES costs 44c
    const run = async (p: number, favSigma: number) => {
      const a = asset(p, bk, "T1");
      a.engine.signal.favSigma = favSigma;
      const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, `t-${Math.random()}.jsonl`), now: () => T0 });
      tr.setMode("paper");
      await tr.tick();
      return tr;
    };
    assert.ok((await run(0.8, 0.7)).log.length >= 1);
    const wrong = await run(0.8, -0.5); // 80% sure but the price sits on the other side of the line
    assert.equal(wrong.log.length, 0);
    assert.match(wrong.plan[0].reason, /wrong side of the line right now/);
    assert.ok((await run(0.96, -0.5)).log.length >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bet size follows confidence: a surer call gets more money, capped, even when a less sure one is at a cheaper price", () => {
  const bk = book([], [[0.65, 500]]);
  const house = (w: number) => { const c = evaluateCandidate({ cfg: { ...DEFAULT_TRADE_CONFIG }, lean: "UP", edge: assessEdge(w, bk, "YES", 5, 300), winProb: w, secondsToClose: 300, book: bk, equityUsd: 1000, marketExposureUsd: 0, heldSide: null, conflict: null }); return c.ok ? c.targetUsd : 0; };
  assert.ok(house(0.6) < house(0.8) && house(0.8) < house(0.95));
  assert.ok(house(0.95) <= 100 + 1e-6); // balanced: 10% per-market cap
  assert.ok(Math.abs(confidenceStake(0.95) - 1) < 1e-9 && confidenceStake(0.5) === 0 && confidenceStake(0.7) < confidenceStake(0.9));
});

test("the bot plays the prediction, not the market: it never switches to the other side because that side looks cheap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "side-"));
  try {
    const cheapNo = book([[0.8, 500]], [[0.15, 500]]); // YES ask 85c, NO ask 20c
    const a = asset(0.8, cheapNo, "T1"); // the prediction says YES (80%)
    const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), now: () => T0 });
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.filter((e) => e.side === "NO").length, 0); // never the cheap-looking other side
    assert.ok(tr.log.every((e) => e.side === "YES" && e.tier === "no-edge")); // YES at 85c is not ahead of 80%: at most a small no-edge buy of the predicted side
    const b = asset(0.8, book([], [[0.56, 500]]), "T2"); // YES at 44c: well ahead of the price
    const tr2 = new Trader({ getAsset: () => b, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t2.jsonl"), now: () => T0 });
    tr2.setMode("paper");
    await tr2.tick();
    assert.ok(tr2.log.length >= 1 && tr2.log[0].side === "YES");
    assert.match(tr2.log[0].note, /Carrying out the prediction UP\/YES at 80%/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
