import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSnapshot, SnapshotStore, minuteMove, diskSlicer, type SnapInput, type Slicer } from "../src/analysis/snapshots.ts";

const OPEN = 1_800_000_000_000;
const CLOSE = OPEN + 900_000;

/** SYNTHETIC 1-second feed: a gentle wiggle (so a one-minute move can be measured), plus whatever shape `f` adds. */
function feed(base: number, f: (t: number) => number): Slicer {
  const pts: { t: number; v: number }[] = [];
  for (let t = OPEN - 2_400_000; t <= CLOSE + 5_000; t += 1000) pts.push({ t, v: base + Math.sin(t / 37_000) * base * 0.0004 + f(t) });
  return (a, b) => pts.filter((p) => p.t >= a && p.t <= b);
}
const inp = (o: Partial<SnapInput>): SnapInput => ({ who: "paper", mode: "paper", at: CLOSE - 170_000, asset: "BTC", ticker: "T-BTC", side: "NO", price: 0.97, contracts: 3, secsLeft: 170, openMs: OPEN, closeMs: CLOSE, result: "yes", pnlUsd: -1.21, holdUsd: -2.92, sale: null, agree: 1, patModel: 0.53, ...o });

test("a snapshot puts the coin against its line in one-minute moves, and spots a sharp move its way and a market-wide move just before the buy", () => {
  // every coin drops hard in the 5 minutes before the buy, then bounces back over the line
  const drop = (base: number) => (t: number) => (t > CLOSE - 470_000 && t <= CLOSE - 170_000 ? -base * 0.004 * ((t - (CLOSE - 470_000)) / 300_000) : t > CLOSE - 170_000 ? -base * 0.004 + base * 0.0055 * ((t - (CLOSE - 170_000)) / 170_000) : 0);
  const feeds: Record<string, Slicer> = { BTC: feed(78_000, drop(78_000)), ETH: feed(2_250, drop(2_250)), SOL: feed(140, drop(140)), XRP: feed(2.4, drop(2.4)), HYPE: feed(88, (t) => 0) };
  const s = buildSnapshot(inp({}), (a) => feeds[a] ?? null, Object.keys(feeds))!;
  assert.ok(s);
  assert.equal(s.path.length, 91); // every 10 s of the 15-minute window
  assert.ok(Math.abs(s.path[0]!) < 1.5); // it starts near the line
  assert.ok(s.f.favNow! > 2); // NO, well below the line when it bought
  assert.ok(s.f.own5m! >= 1.5); // the drop just before was a sharp move its way
  assert.equal(s.f.broadOf, 4);
  assert.equal(s.f.broad, 3); // three other coins dropped with it; HYPE did not
  assert.ok(s.path[90]! > 0); // and it ended above the line: the NO lost
  assert.equal(s.won, false);
  assert.ok(s.market.some((v) => v !== null));
  assert.ok(minuteMove(feeds.BTC, s.at)! > 0);
});

test("no snapshot without the feed of the window; similar trades come from other windows, one per position; the study splits out the warning sign", () => {
  const dir = mkdtempSync(join(tmpdir(), "snap-"));
  try {
    assert.equal(buildSnapshot(inp({}), () => null, ["BTC"]), null);
    const store = new SnapshotStore(join(dir, "s.jsonl"));
    const flat = feed(100, () => 0);
    const mk = (i: number, o: Partial<SnapInput>) => {
      const s = buildSnapshot(inp({ ticker: "T" + i, at: CLOSE - 150_000, ...o }), () => flat, ["BTC"])!;
      // shift each one into its own window so they count as different positions
      return { ...s, id: "paper:paper:T" + i + ":" + s.at, closeMs: CLOSE + i * 900_000 };
    };
    for (let i = 0; i < 8; i++) store.add(mk(i, { result: i < 6 ? "no" : "yes", pnlUsd: i < 6 ? 0.08 : -2.9 }));
    store.add({ ...mk(9, {}), id: "paper:paper:T9:top-up", ticker: "T9", side: "NO", closeMs: CLOSE + 9 * 900_000 });
    const again = new SnapshotStore(join(dir, "s.jsonl"));
    assert.equal(again.size, 9); // saved and read back
    const r = again.similar("paper:paper:T0:" + (CLOSE - 150_000))!;
    assert.ok(r.similar.length >= 6);
    assert.ok(r.similar.every((s) => s.id !== "paper:paper:T0:" + (CLOSE - 150_000)));
    assert.equal(r.summary.n, r.similar.length);
    const st = again.study(CLOSE + 20 * 900_000);
    assert.equal(st.overall.all.n, 9);
    assert.equal(st.overall.all.n, st.overall.sharp.n + st.overall.rest.n);
    assert.equal(st.losses.length, st.overall.all.n - st.overall.all.won);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("older trades read the saved feed file, sorted even if it was appended out of order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snapd-"));
  try {
    writeFileSync(join(dir, "obs-X.jsonl"), ["3000,3", "1000,1", "2000,2", "bad line", "4000,4", ""].join("\n"));
    const sl = (await diskSlicer(join(dir, "obs-X.jsonl")))!;
    assert.deepEqual(sl(1500, 3500).map((o) => o.v), [2, 3]);
    assert.deepEqual(sl(0, 10_000).map((o) => o.t), [1000, 2000, 3000, 4000]);
    assert.equal(await diskSlicer(join(dir, "missing.jsonl")), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
