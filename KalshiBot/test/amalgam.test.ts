import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { AM, Council, heldPerContract, shareOf } from "../src/trading/amalgamation.ts";
import type { OrderBook } from "../src/types.ts";

const T0 = 1_700_000_000_000;
const book = (yes: [number, number][], no: [number, number][]): OrderBook => ({ yesBids: yes.map(([price, size]) => ({ price, size })), noBids: no.map(([price, size]) => ({ price, size })), fetchedAt: 0 });
const bidAt = (b: number) => book([[b, 5000]], [[Math.max(0.01, Math.round((0.98 - b) * 100) / 100), 5000]]); // YES bid b, YES ask b + 2¢
// SYNTHETIC chart feed: 31 minutes of a gentle wiggle, flat for the last 90 s (no trend)
function chart(lastT: number) {
  const wig = (t: number) => 100.5 + 0.2 * Math.sin(t / 47_000);
  const flat = wig(lastT - 90_000);
  const pts: { t: number; v: number }[] = [];
  for (let t = lastT - 31 * 60_000; t <= lastT; t += 1000) pts.push({ t, v: t < lastT - 90_000 ? wig(t) : flat });
  return { lastT, slice: (a: number, b = Infinity) => pts.filter((p) => p.t >= a && p.t <= b) };
}

// one market, 400 s before its close: the model says YES at 72%, YES costs 60¢, the price is above the line
function world() {
  const dir = mkdtempSync(join(tmpdir(), "am-"));
  const st = { now: T0, result: null as "yes" | "no" | null };
  const a = {
    engine: {
      signal: { lean: "UP", side: "YES", p: 0.72, headline: "x", detail: [], secondsToClose: 400, edge: null, edgeNote: "", favSigma: 1.4, sd: 0.1, price0: 100.5 },
      projection: { insufficient: false, price0: 100.5, pts: [{ s: 0, med: 100.5, lo: 100.4, hi: 100.6, xlo: 100.3, xhi: 100.7 }, { s: 400, med: 100.6, lo: 100.5, hi: 100.7, xlo: 100.4, xhi: 100.8 }] },
      contract: { strikeGraph: 100, market: { ticker: "T-AM", closeTime: new Date(T0 + 400_000).toISOString(), openTime: new Date(T0 - 500_000).toISOString(), strike: 100 }, model: { sigmaPerSec: 0.0002, varianceRatio: 1 } },
    },
    collector: { bookFor: () => bidAt(0.58), series: chart(T0) },
  } as any;
  const base = { getAsset: () => a, listAssets: () => ["BTC"], env: "demo", officialResult: () => st.result, now: () => st.now };
  return { dir, st, a, base, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const stub = (key: string, name: string, good: boolean) => ({ key, name, trader: { opinion: () => ({ good, why: good ? "it likes it" : "it does not like it" }) } as any });
const amalgam = (w: ReturnType<typeof world>, votes: boolean[]) =>
  new Trader({ ...w.base, logPath: join(w.dir, "am.jsonl"), sniperJournalPath: join(w.dir, "amj.json"), councilPath: join(w.dir, "am.json"), sniper: "amalgam", advisers: () => [stub("paper", "Paper", votes[0]), stub("sniper", "Sniper", votes[1]), stub("sniper2", "Sniper 2", votes[2]), stub("spicy", "Spicy Sniper", votes[3]), stub("market", "Market Player", votes[4])] });

test("the trusted share is the trust of the traders that said good trade over the trust of all of them", () => {
  assert.equal(shareOf([{ good: true, trust: 0.5 }, { good: false, trust: 0.5 }, { good: true, trust: 0.5 }, { good: false, trust: 0.5 }, { good: true, trust: 0.5 }]), 0.6);
  // a trusted trader's yes outweighs two distrusted noes
  assert.ok(shareOf([{ good: true, trust: 0.9 }, { good: false, trust: 0.2 }, { good: false, trust: 0.2 }]) > 0.5);
  assert.equal(shareOf([]), 0);
  const c = new Council(null, () => T0);
  const w = c.weigh([{ key: "paper", name: "Paper", good: true, why: "" }, { key: "sniper", name: "Sniper", good: false, why: "" }]);
  assert.equal(w.votes[0].trust, 0.5); // everyone starts at 50%
  assert.equal(w.share, 0.5);
  assert.equal(w.need, AM.needStart);
  assert.equal(w.pass, true); // half the trust is "most of them" to start with
});

test("Amalgamation buys its own call when most of the other traders call it a good trade, and writes down who said what", async () => {
  const w = world();
  try {
    const tr = amalgam(w, [true, false, true, false, true]); // 3 of 5
    tr.setMode("paper");
    await tr.tick();
    const buy = tr.log.at(-1)!;
    assert.equal(buy.side, "YES");
    assert.ok(buy.filled > 0);
    assert.match(buy.note ?? "", /AMALGAMATION: 400s left, YES at 60¢\. Its own mind says YES at 72%/);
    assert.match(buy.note ?? "", /Good trade: Paper \(50%\), Sniper 2 \(50%\), Market Player \(50%\)\. Not a good trade: Sniper \(50%\), Spicy Sniper \(50%\)\. That is 60% of the trust; it needs 50%: buying/);
    assert.equal(tr.guards.size, 1); // held under the usual stop-loss
    const c = tr.council!.cases[0];
    assert.equal(c.bought, true);
    assert.equal(c.share, 0.6);
    const e = tr.snj.entries[0];
    assert.equal(e.checks.filter((k) => / trade$/.test(k.name)).length, 5);
    assert.equal(e.checks.find((k) => k.name.startsWith("Sniper (trusted"))!.ok, false);
    await tr.tick();
    assert.equal(tr.log.filter((x) => x.filled > 0).length, 1); // one buy a window
  } finally { w.done(); }
});

test("when too few of them agree it does not buy, but it remembers the call; the result then moves each trader's trust", async () => {
  const w = world();
  try {
    const tr = amalgam(w, [true, false, false, false, true]); // 2 of 5
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.filter((x) => x.filled > 0).length, 0);
    const row = tr.plan.find((r) => r.asset === "BTC")!;
    assert.equal(row.state, "blocked");
    assert.match(row.reason, /That is 40% of the trust; it needs 50%: not buying/);
    assert.equal(tr.council!.cases.length, 1);
    assert.equal(tr.council!.cases[0].bought, false);
    // the window ends YES: skipping was a mistake; the two that said good trade were right, the three that said no were wrong
    w.st.now = T0 + 500_000;
    w.st.result = "yes";
    await tr.tick();
    const c = tr.council!.cases[0];
    assert.equal(c.result!.verdict, "bad-skip");
    assert.match(c.result!.lines[1], /Not buying was a mistake/);
    assert.equal(tr.council!.trust("paper").trust, 0.6); // (1 right + 2) / (1 + 4)
    assert.equal(tr.council!.trust("sniper").trust, 0.4); // (0 right + 2) / (1 + 4)
    // the same answers now carry more weight: 2 trusted yeses against 3 distrusted noes is exactly half
    const again = tr.council!.weigh([true, false, false, false, true].map((good, i) => ({ key: ["paper", "sniper", "sniper2", "spicy", "market"][i], name: "x", good, why: "" })));
    assert.equal(Math.round(again.share * 1000) / 1000, 0.5);
    assert.equal(again.pass, true);
    // and it is all still there after a restart
    const back = new Council(join(w.dir, "am.json"), () => w.st.now);
    assert.equal(back.trust("paper").trust, 0.6);
    assert.equal(back.cases.length, 1);
  } finally { w.done(); }
});

test("a buy that loses costs the traders that approved it their trust, and the journal says what the council learned", async () => {
  const w = world();
  try {
    const tr = amalgam(w, [true, true, true, false, false]);
    tr.setStopLoss(false); // held to the end, so the result is the window's
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.filter((x) => x.filled > 0).length, 1);
    w.st.now = T0 + 500_000;
    w.st.result = "no";
    await tr.tick();
    const c = tr.council!.cases[0];
    assert.equal(c.result!.verdict, "bad-buy");
    assert.equal(tr.council!.trust("paper").trust, 0.4);
    assert.equal(tr.council!.trust("market").trust, 0.6);
    assert.match(c.result!.lines.at(-1)!, /Trust: Paper was wrong \(50% → 40%\); Sniper was wrong \(50% → 40%\); Sniper 2 was wrong \(50% → 40%\); Spicy Sniper was right \(50% → 60%\); Market Player was right \(50% → 60%\)\./);
    const e = tr.snj.entries[0];
    assert.equal(e.result!.verdict, "bad");
    assert.match(e.result!.call!.at(-1)!, /The traders that called it a good trade \(Paper, Sniper, Sniper 2\) lose trust/);
    assert.deepEqual(tr.council!.lessonFor("T-AM"), c.result!.lines);
    assert.deepEqual(tr.snj.params, tr.snj.defaults); // nothing of Sniper's is touched
  } finally { w.done(); }
});

// 12 finished calls for the learning of the needed share: `share` of the trust said good trade, the side `won` or not
function fed(cases: { share: number; won: boolean }[]) {
  let now = T0;
  const c = new Council(null, () => now);
  cases.forEach((x, i) => {
    c.note({ asset: "BTC", ticker: `T${i}`, side: "YES", ask: 0.6, secsLeft: 300, closeMs: now + 300_000, pOwn: 0.7, votes: [], share: x.share, need: c.need, final: x.share >= c.need });
    if (x.share >= c.need) c.bought(`T${i}`);
    now += 400_000;
    c.tick(now, () => (x.won ? "yes" : "no"));
  });
  return c;
}

test("after approving losers it asks for more agreement; after skipping winners it asks for less; one step at a time", () => {
  // calls that barely passed (55%) lost, calls with wide agreement (80%) won: asking for more would have kept only the winners
  const up = fed(Array.from({ length: 12 }, (_, i) => ({ share: i % 2 ? 0.8 : 0.55, won: !!(i % 2) })));
  assert.equal(up.learnedNeed, 0.55);
  assert.match(up.log[0].why, /it approved too many losers, so it asks for more agreement/);
  assert.match(up.cases.at(-1)!.result!.change ?? "", /needed share 50% → 55%/);
  // calls with only 40% agreement kept winning while it skipped them
  const down = fed(Array.from({ length: 12 }, () => ({ share: 0.4, won: true })));
  assert.equal(down.learnedNeed, 0.45);
  assert.match(down.log[0].why, /it skipped too many winners, so it asks for less agreement/);
  // nothing moves on fewer than 12 finished calls
  assert.equal(fed(Array.from({ length: 11 }, () => ({ share: 0.4, won: true }))).learnedNeed, AM.needStart);
  // your own share is used while learning is not applied
  down.set({ auto: false, manualNeed: 0.75 });
  assert.equal(down.need, 0.75);
  assert.throws(() => down.set({ manualNeed: 2 }), /between 5% and 100%/);
  assert.ok(Math.abs(heldPerContract(0.6, true) - (0.4 - 0.0168)) < 1e-9);
});

test("each trader answers 'is this a good trade?' by its own way of thinking", () => {
  const w = world();
  try {
    const mk = (sniper?: "sniper" | "sniper2" | "spicy" | "market") => new Trader({ ...w.base, logPath: join(w.dir, `${sniper ?? "paper"}.jsonl`), ...(sniper ? { sniper, sniperJournalPath: join(w.dir, `${sniper}j.json`) } : {}) });
    // Paper: 72% is worth more than 60¢ plus the fee for YES; NO at 28% is not
    assert.equal(mk().opinion("BTC", "YES").good, true);
    assert.match(mk().opinion("BTC", "YES").why, /more than the 60¢ price plus the fee/);
    assert.equal(mk().opinion("BTC", "NO").good, false);
    // Sniper 2: the price is on the YES side of the line and 72% reaches its 60%
    assert.equal(mk("sniper2").opinion("BTC", "YES").good, true);
    assert.match(mk("sniper2").opinion("BTC", "NO").why, /wrong side of the line/);
    // Sniper: every line is on the YES side, but the model is nowhere near as sure as it asks for
    const sn = mk("sniper").opinion("BTC", "YES");
    assert.equal(sn.good, false);
    assert.match(sn.why, /model is 72\.0% sure and it wants/);
    assert.match(mk("sniper").opinion("BTC", "NO").why, /do not all stay on the NO side/);
    // Market Player: the chart is flat, so there is no trend toward either side
    assert.match(mk("market").opinion("BTC", "YES").why, /no trend toward YES/);
    // with the model at 99.6% Sniper and Spicy Sniper agree too
    w.a.engine.signal.p = 0.996;
    assert.equal(mk("sniper").opinion("BTC", "YES").good, true);
    assert.equal(mk("spicy").opinion("BTC", "YES").good, true);
  } finally { w.done(); }
});

test("its own mind has to be sure enough before it asks anyone", async () => {
  const w = world();
  try {
    w.a.engine.signal.p = 0.55;
    const tr = amalgam(w, [true, true, true, true, true]);
    tr.setMode("paper");
    await tr.tick();
    assert.equal(tr.log.filter((x) => x.filled > 0).length, 0);
    assert.match(tr.plan[0].reason, /Its own mind says YES at 55%.*it needs 58% before it asks the other traders/);
    assert.equal(tr.council!.cases.length, 0);
  } finally { w.done(); }
});
