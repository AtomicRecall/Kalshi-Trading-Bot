import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WarnGate, binomCdf, judge, type GateRecord, type GateSetup } from "../src/trading/warngate.ts";
import { Trader } from "../src/trading/trader.ts";

const T0 = 1_800_000_000_000;
const setup = (i: number, o: Partial<GateSetup> = {}): GateSetup => ({ at: T0 + i * 900_000, asset: "BTC", ticker: "T" + i, side: "NO", price: 0.96, closeMs: T0 + i * 900_000 + 120_000, own5m: 2.5, broad: 5, broadOf: 8, bought: true, ...o });
const rec = (i: number, won: boolean, o: Partial<GateSetup> = {}): GateRecord => ({ ...setup(i, o), won, source: "history" });

test("how sure it is that the setup pays: the chance its real win rate beats what the prices need", () => {
  assert.ok(Math.abs(binomCdf(22, 23, 0.98) - (1 - 0.98 ** 23)) < 1e-12);
  assert.equal(binomCdf(5, 5, 0.9), 1);
  assert.ok(Math.abs(binomCdf(0, 3, 0.5) - 0.125) < 1e-12);
  // 22 right out of 22 at 98¢: still only about 37% sure (a 98¢ bet has to be right 98%+ of the time)
  const j = judge(Array.from({ length: 22 }, (_, i) => rec(i, true, { price: 0.98 })));
  assert.ok(j.pGood! > 0.3 && j.pGood! < 0.45);
  // 25 right out of 30 at 96¢: it loses money, and it is close to sure of that
  const k = judge(Array.from({ length: 30 }, (_, i) => rec(i, i % 6 !== 0)));
  assert.equal(k.won, 25);
  assert.ok(k.pGood! < 0.01);
  assert.ok(k.perContract! < 0);
});

test("the gate skips the setup while it loses, watches every skipped one, and buys again once a clean run says it pays", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    let now = T0;
    const file = join(dir, "g.json");
    const g = new WarnGate(file, () => now);
    assert.equal(g.allows(), false); // nothing read from past trades yet: skip to be safe
    g.seed(Array.from({ length: 30 }, (_, i) => rec(i, i % 6 !== 0))); // 25 of 30 right at 96¢
    assert.equal(g.seeded, true);
    assert.equal(g.open, false);
    assert.equal(g.allows(), false);
    assert.match(g.log.at(-1)!.why, /stopped buying them/);
    // skipped setups are watched: one per market and side, scored when the window's result is known
    let i = 100;
    const results = new Map<string, "yes" | "no">();
    const play = (won: boolean) => {
      const s = setup(i++, { bought: false });
      g.note(s);
      g.note({ ...s, at: s.at + 1000 }); // the same market a second later: not counted twice
      assert.equal(g.skippedHere(s.ticker, "NO"), true);
      results.set(s.ticker, won ? "no" : "yes");
      now = s.closeMs + 1000;
      g.tick(now, (t) => results.get(t) ?? null);
    };
    for (let k = 0; k < 20; k++) play(true);
    assert.equal(g.open, false); // 20 straight wins, but the old losses are still in the last 30
    for (let k = 0; k < 10; k++) play(true);
    assert.equal(g.record.length, 30);
    assert.equal(g.record.every((r) => r.won && r.source === "live" && !r.bought), true);
    assert.equal(g.open, true); // 30 of 30 at 96¢: more than 60% sure it pays, so it buys them again
    assert.match(g.log.at(-1)!.why, /buying them again/);
    // and it is saved
    const again = new WarnGate(file, () => now);
    assert.equal(again.open, true);
    assert.equal(again.seeded, true);
    assert.equal(again.record.length, 30);
    // two losses in a row close it again
    play(false);
    assert.equal(g.open, true); // one loss in 30 at 96¢: 29/30 is under the ~96.3% needed, but not yet 75% sure it loses
    play(false);
    assert.equal(g.open, false);
    // a setup whose result never comes is dropped after an hour
    const lost = setup(999, { bought: false });
    g.note(lost);
    now = lost.closeMs + 3_700_000;
    g.tick(now, () => null);
    assert.equal(g.pending.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("with no past setups the gate starts open, and fewer than 8 results never change it", () => {
  const g = new WarnGate(null, () => T0);
  g.seed([]);
  assert.equal(g.allows(), true);
  for (let k = 0; k < 7; k++) {
    g.note(setup(k));
    g.tick(T0 + k * 900_000 + 200_000, () => "yes"); // every NO call wrong
  }
  assert.equal(g.record.length, 7);
  assert.equal(g.open, true);
  g.note(setup(7));
  g.tick(T0 + 7 * 900_000 + 200_000, () => "yes");
  assert.equal(g.open, false); // the 8th result: now it can decide
});

test("Trader: a late 95¢ buy right after a market-wide drop is skipped while its gate is closed, bought while it is open, and left alone for the rest of the window", () => {
  // SYNTHETIC 1-second feeds: a gentle wiggle, then every coin drops hard over the 5 minutes before `now`
  const now = T0 + 3_000_000;
  const mkSeries = (base: number, drops: boolean) => {
    const pts: { t: number; v: number }[] = [];
    for (let t = now - 2_400_000; t <= now; t += 1000) pts.push({ t, v: base + Math.sin(t / 37_000) * base * 0.0004 - (drops && t > now - 300_000 ? base * 0.004 * ((t - (now - 300_000)) / 300_000) : 0) });
    return { lastT: now, slice: (a: number, b: number) => pts.filter((p) => p.t >= a && p.t <= b) };
  };
  const coins: Record<string, any> = {};
  for (const [sym, base] of [["BTC", 78_000], ["ETH", 2_250], ["SOL", 140], ["XRP", 2.4], ["DOGE", 0.2]] as [string, number][]) coins[sym] = { collector: { series: mkSeries(base, true), bookFor: () => null } };
  const tr = new Trader({ getAsset: (s) => coins[s], listAssets: () => Object.keys(coins), env: "demo", logPath: join(tmpdir(), "gate-trader-" + T0 + ".jsonl"), now: () => now });
  tr.gate.seed(Array.from({ length: 30 }, (_, i) => rec(i, i % 6 !== 0)));
  const v = (tr as any).gateVerdict("BTC", "T-BTC", "NO", 0.95, 150, now + 150_000, "paper");
  assert.match(v.block, /warning sign .*SD its way.*other coins moved the same way.*skipped/);
  assert.equal(tr.gate.pending.length, 1);
  assert.equal(tr.gate.pending[0].bought, false);
  // the same market later in the window: still left alone, even though the sign is not looked at again
  assert.match((tr as any).gateVerdict("BTC", "T-BTC", "NO", 0.95, 100, now + 150_000, "paper").block, /earlier in this window/);
  // the other side of the same coin, or an early or cheaper buy, is not touched by the gate
  assert.equal((tr as any).gateVerdict("BTC", "T-BTC", "YES", 0.95, 150, now + 150_000, "paper").block, null);
  assert.equal((tr as any).gateVerdict("ETH", "T-ETH", "NO", 0.95, 400, now + 400_000, "paper").block, null);
  assert.equal((tr as any).gateVerdict("ETH", "T-ETH", "NO", 0.8, 150, now + 150_000, "paper").block, null);
  // with the gate open it buys, and says why
  tr.gate.open = true;
  const ok = (tr as any).gateVerdict("SOL", "T-SOL", "NO", 0.95, 150, now + 150_000, "paper");
  assert.equal(ok.block, null);
  assert.match(ok.note, /buying anyway/);
  assert.equal(tr.gate.pending.find((p: GateSetup) => p.ticker === "T-SOL")!.bought, true);
  // while OFF nothing is recorded
  const before = tr.gate.pending.length;
  (tr as any).gateVerdict("XRP", "T-XRP", "NO", 0.95, 150, now + 150_000, "off");
  assert.equal(tr.gate.pending.length, before);
});
