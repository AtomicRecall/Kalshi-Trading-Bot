import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader, FRESH_BOOK_MS } from "../src/trading/trader.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][], fetchedAt: number): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt });

// a Sniper buy of YES at 91¢ (the NO bid of 9¢), planned from a book `age` ms old; fetching the book again gives `fresh`
function setup(age: number, fresh: OrderBook | null) {
  const dir = mkdtempSync(join(tmpdir(), "fb-"));
  const now = T0;
  const st = { book: book([[0.88, 500]], [[0.09, 500]], now - age), fetches: 0 };
  const a = {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.985, headline: "x", detail: [], secondsToClose: 100, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 100, med: 100.6, lo: 100.5, hi: 100.7, xlo: 100.4, xhi: 100.8 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-SN", closeTime: new Date(T0 + 200_000).toISOString(), openTime: new Date(T0 - 700_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: {
      bookFor: () => st.book,
      refreshBook: async () => {
        st.fetches++;
        if (fresh) st.book = fresh;
        return !!fresh;
      },
      series: { lastT: null, slice: () => [] },
    },
  } as any;
  const tr = new Trader({ getAsset: () => a, listAssets: () => ["BTC"], env: "demo", logPath: join(dir, "t.jsonl"), sniperJournalPath: join(dir, "sj.json"), sniper: "sniper", now: () => now });
  tr.setStopTuning({ thesisStop: false });
  return { tr, st, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a buy is priced from a fresh order book: an old one is fetched again first, and a price that ran away is not bought, on paper as on real money", async () => {
  // the price is still there: fetched again, then bought at it
  const same = setup(10_000, book([[0.88, 500]], [[0.09, 500]], T0));
  try {
    same.tr.setMode("paper");
    await same.tr.tick();
    assert.equal(same.st.fetches, 1);
    assert.equal(same.tr.log.at(-1)!.status, "filled");
    assert.equal(same.tr.log.at(-1)!.avgPrice, 0.91);
  } finally { same.done(); }
  // the price ran from 91¢ to 96¢ while the book was old: a paper buy is not made, just as a real order would not fill
  const ran = setup(10_000, book([[0.88, 500]], [[0.04, 500]], T0));
  try {
    ran.tr.setMode("paper");
    await ran.tr.tick();
    const last = ran.tr.log.at(-1)!;
    assert.equal(last.status, "blocked");
    assert.equal(last.filled, 0);
    assert.match(last.note ?? "", /price moved from about 91¢ to 96¢ before the order went out.*not chasing it/);
  } finally { ran.done(); }
  // a book younger than FRESH_BOOK_MS is used as it is
  const young = setup(FRESH_BOOK_MS - 1000, null);
  try {
    young.tr.setMode("paper");
    await young.tr.tick();
    assert.equal(young.st.fetches, 0);
    assert.equal(young.tr.log.at(-1)!.status, "filled");
  } finally { young.done(); }
});
