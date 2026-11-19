import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldTrain, Engine } from "../src/server/engine.ts";

test("retraining is forced right after a window closes, and otherwise follows the schedule", () => {
  const base = { hasModels: true, now: 1_000_000, lastStart: 999_000, retrainMs: 600_000, force: false };
  assert.equal(shouldTrain(base), false); // just trained, schedule not due
  assert.equal(shouldTrain({ ...base, force: true }), true); // a window just closed
  assert.equal(shouldTrain({ ...base, now: 1_700_000 }), true); // schedule due
  assert.equal(shouldTrain({ ...base, hasModels: false }), true);
});

test("noteMarket detects a closed window, queues a refresh and records which window it was", () => {
  const eng = new Engine({ series: { length: 5000 }, client: {} } as any, { retrainMs: 600_000, forecastMinIntervalMs: 1000, minTrainSeconds: 0, tradeSize: 10, maxSlippage: 0.05 }, { run: async () => ({}) } as any);
  eng.noteMarket("KXBTC15M-26OCT261500-00", 1000);
  assert.equal(eng.forceTrain, false); // first sight of a window is not a close
  eng.noteMarket("KXBTC15M-26OCT261500-00", 2000);
  assert.equal(eng.forceTrain, false);
  eng.noteMarket("KXBTC15M-26OCT261515-15", 3000); // the market rolled to the next window
  assert.equal(eng.forceTrain, true);
  assert.equal(eng.refresh!.closedTicker, "KXBTC15M-26OCT261500-00");
  assert.equal(eng.refresh!.status, "queued");
  assert.equal(eng.refresh!.obsAtClose, 5000);
});
