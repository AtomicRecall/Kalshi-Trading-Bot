import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Trader } from "../src/trading/trader.ts";
import { Runtime } from "../src/server/runtime.ts";

const acct = (realizedUsd: number, atWorkUsd: number) => ({ realizedUsd, atWorkUsd, open: atWorkUsd > 0 ? 1 : 0, pending: 0 });

test("real money: a trader with its own balance sizes from that amount, and goes back to the paper starting amount when shared", () => {
  const dir = mkdtempSync(join(tmpdir(), "ownbal-"));
  try {
    const deps = { getAsset: () => null, listAssets: () => [], env: "demo" as const, logPath: join(dir, "t.jsonl"), settingsPath: join(dir, "s.json"), paperStartUsd: () => 1000, liveAccount: () => acct(2, 1.5) } as any;
    const tr = new Trader(deps);
    // shared (the default): the paper starting amount plus its own real P&L
    let v = tr.accountViewFor("live", true)!;
    assert.equal(v.equityUsd, 1002);
    // its own $10: $10 + $2 made, $1.50 at work -> $10.50 left to bet
    tr.setOwnBalance(10);
    v = tr.accountViewFor("live", true)!;
    assert.equal(v.equityUsd, 12);
    assert.equal(v.cashUsd, 10.5);
    assert.equal((tr.summary() as any).ownAccount!.cashUsd, 10.5);
    // it is kept across restarts, per trader
    const again = new Trader(deps);
    assert.equal(again.savedCfg.ownBalanceUsd, 10);
    assert.equal(again.accountViewFor("live", true)!.cashUsd, 10.5);
    // used up: nothing left to bet, whatever the paper starting amount is
    const spent = new Trader({ ...deps, liveAccount: () => acct(-4, 6) });
    assert.equal(spent.accountViewFor("live", true)!.cashUsd, 0);
    // back to sharing the account
    tr.setOwnBalance(null);
    assert.equal(tr.accountViewFor("live", true)!.equityUsd, 1002);
    assert.equal((tr.summary() as any).ownAccount, null);
    assert.throws(() => tr.setOwnBalance(0));
    assert.throws(() => tr.setOwnBalance(Number.NaN));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper: with the shared balance on, every trader's paper account is all the traders' paper trades together", () => {
  const led = (a: ReturnType<typeof acct>) => ({ account: (m: string) => (m === "paper" ? a : acct(0, 0)) });
  const self: any = { paperStart: { usd: 1000, shared: false }, ledger: led(acct(5, 2)), sniperLedger: led(acct(-1, 0)), sniper2Ledger: led(acct(0, 3)), spicyLedger: led(acct(2, 0)), gamblerLedger: led(acct(-3, 1)) };
  const paperAcct = (Runtime.prototype as any).paperAcct;
  // off: its own trades only
  assert.deepEqual(paperAcct.call(self, self.sniperLedger), acct(-1, 0));
  // on: all of them
  self.paperStart.shared = true;
  const all = paperAcct.call(self, self.sniperLedger);
  assert.equal(all.realizedUsd, 3);
  assert.equal(all.atWorkUsd, 6);
  assert.equal(all.open, 3);
});

test("paper starting balance: setting it changes only the picked trader's; while shared, it is the one shared amount", () => {
  const dir = mkdtempSync(join(tmpdir(), "perstart-"));
  try {
    const self: any = { paperStart: { usd: 1000, shared: false, per: {} }, paperStartFile: join(dir, "paper-start.json"), algo: (n: string) => (["paper", "sniper", "spicy"].includes(n) ? {} : null) };
    const set = (Runtime.prototype as any).setPaperStart.bind(self);
    const startFor = (Runtime.prototype as any).startFor.bind(self);
    set(250, "sniper");
    assert.equal(startFor("sniper"), 250);
    assert.equal(startFor("paper"), 1000); // the others keep theirs
    assert.equal(startFor("spicy"), 1000);
    set(400, "paper");
    assert.equal(startFor("paper"), 400);
    assert.equal(startFor("sniper"), 250);
    assert.throws(() => set(100, "nobody"));
    // shared: one amount for all; setting it with a trader picked changes the shared amount, not that trader's own
    self.paperStart.shared = true;
    set(5000, "sniper");
    assert.equal(startFor("sniper"), 5000);
    assert.equal(startFor("paper"), 5000);
    self.paperStart.shared = false;
    assert.equal(startFor("sniper"), 250); // back to their own
    assert.equal(startFor("paper"), 400);
    assert.equal(startFor("spicy"), 5000); // no amount of its own: the shared one
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paper: a trader kept out of the shared balance trades on its own paper account, and the others share without it", () => {
  const dir = mkdtempSync(join(tmpdir(), "solo-"));
  try {
    const led = (a: ReturnType<typeof acct>) => ({ account: (m: string) => (m === "paper" ? a : acct(0, 0)) });
    const self: any = { paperStart: { usd: 1000, shared: true, per: { sniper2: 50 }, solo: [] }, paperStartFile: join(dir, "paper-start.json"), ledger: led(acct(5, 2)), sniperLedger: led(acct(-1, 0)), sniper2Ledger: led(acct(0, 3)), spicyLedger: led(acct(2, 0)), gamblerLedger: led(acct(-3, 1)) };
    const P = Runtime.prototype as any;
    const paperAcct = (l: unknown) => P.paperAcct.call(self, l);
    const startFor = P.startFor.bind(self);
    const solo = P.setPaperSolo.bind(self);
    // everyone shares: all of them together
    assert.equal(paperAcct(self.sniperLedger).realizedUsd, 3);
    // Sniper 2 kept out: its own trades and its own amount; the rest share without it
    solo("sniper2", true);
    assert.deepEqual(paperAcct(self.sniper2Ledger), acct(0, 3));
    assert.equal(startFor("sniper2"), 50);
    assert.equal(startFor("sniper"), 1000);
    const rest = paperAcct(self.sniperLedger);
    assert.equal(rest.realizedUsd, 3);
    assert.equal(rest.atWorkUsd, 3);
    // its amount is set on its own, the shared one is left alone
    P.setPaperStart.call(Object.assign(self, { algo: () => ({}) }), 75, "sniper2");
    assert.equal(startFor("sniper2"), 75);
    assert.equal(self.paperStart.usd, 1000);
    // kept across restarts (it is saved with the rest)
    assert.deepEqual(JSON.parse(readFileSync(self.paperStartFile, "utf8")).solo, ["sniper2"]);
    // back in: it shares again
    solo("sniper2", false);
    assert.equal(paperAcct(self.sniper2Ledger).realizedUsd, 3);
    assert.equal(startFor("sniper2"), 1000);
    assert.throws(() => solo("nobody", true));
    // the shared balance off: everyone has their own, whatever the list says
    solo("spicy", true);
    self.paperStart.shared = false;
    assert.deepEqual(paperAcct(self.sniperLedger), acct(-1, 0));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
