import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error: a plain-JS page module, it has no type declarations
import { nextStep, whyText, progress, status, simpleHtml } from "../public/bots-simple.js";
import { TREES } from "../src/trading/trees.ts";

const bot = (key: string, mode = "paper") => ({ key, name: key, mode, tree: TREES[key], plan: [], account: null, holding: 0, events: [] });

test("the simple view says in plain words why a coin is not bought now and what has to happen next, from the trader's own reasons", () => {
  assert.equal(nextStep(bot("sniper"), { step: "time", secondsToClose: 425, reason: "not in the last 5 minutes yet (425s left)" }), "Wait 2m 05s: it only buys in the last 5 minutes.");
  assert.equal(nextStep(bot("sniper2"), { step: "time", secondsToClose: 150, reason: "" }), "Wait 30s: it only buys with under 2 minutes left.");
  assert.equal(nextStep(bot("sniper"), { step: "sure", reason: "only 90.0% sure: with 100s left it needs 97.5%" }), "Needs the model more sure: 90.0% now, 97.5% needed.");
  assert.equal(nextStep(bot("sniper2"), { step: "sure", reason: "YES at 86¢, 0.40 SD from the line, but only 70% sure (needs 75%)" }), "Needs the model more sure: 70% now, 75% needed.");
  assert.equal(nextStep(bot("sniper2"), { step: "reach", reason: "waiting for a contract to reach 85¢ (YES 60¢, NO 41¢)" }), "Waits for YES or NO to cost 85¢ or more (now YES 60¢, NO 41¢).");
  assert.match(nextStep(bot("sniper"), { step: "obvious", reason: "YES at 91¢ is 0.80 SD clear of the line, and with 100s left it needs 1.20 for the hovering range: not obvious enough yet" }), /0\.80 of the 1\.20 needed/);
  assert.equal(nextStep(bot("amalgam"), { step: "mind", reason: "Its own mind says NO at 52% (model 55%, the coin moved 0.93 one-minute moves up in 60 s): it needs 58% before it asks the other traders" }), "Its own call is 52% sure: it needs 58% before it asks the other traders.");
  assert.match(nextStep(bot("amalgam"), { step: "council", reason: "x. Good trade: Sniper 2 (50%). That is 25% of the trust; it needs 50%: not buying" }), /25% of the trust agrees, 50% needed/);
  assert.equal(nextStep(bot("paper"), { step: "edge", reason: "cannot buy it: nobody is offering NO contracts" }), "Nobody is selling that side right now: waits for an offer.");
  assert.match(nextStep(bot("paper", "off"), { step: "buy", state: "will-buy", reason: "" }), /if it were running/);
  // Amalgamation's reason without its own call repeated in front
  assert.equal(whyText(bot("amalgam"), { step: "price", reason: "Its own mind says NO at 69% (model 71%, the coin moved 0.47 one-minute moves up in 60 s), but there is no NO price on offer" }), "There is no NO price on offer");
  // every step of every tree has its own next step (none falls through to the generic line)
  for (const [k, t] of Object.entries(TREES)) for (const s of t) assert.notEqual(nextStep(bot(k), { step: s.id, secondsToClose: 400, reason: "" }), "Waits for its next check.", `${k}/${s.id}`);
  // progress and status
  assert.deepEqual(progress(bot("sniper"), { step: "buy" }), { passed: TREES.sniper.length - 1, total: TREES.sniper.length - 1 });
  assert.deepEqual(progress(bot("sniper"), { step: "time" }), { passed: 5, total: TREES.sniper.length - 1 });
  assert.equal(status({ step: "buy", state: "ordering" }).text, "BUYING NOW");
  assert.equal(status({ step: "done", state: "at-target" }).text, "DONE THIS WINDOW");
  // the whole view: closest to buying first
  const b = { ...bot("sniper"), plan: [{ asset: "ETH", step: "time", state: "no-call", reason: "not in the last 5 minutes yet", secondsToClose: 400 }, { asset: "BTC", step: "sure", state: "no-call", reason: "only 90.0% sure: with 100s left it needs 97.5%", secondsToClose: 100, side: "YES" }] };
  const html = simpleHtml({ bots: [b] }, "sniper", { modeBadge: () => "", votesHtml: () => "" });
  assert.ok(html.indexOf(">BTC<") < html.indexOf(">ETH<"));
  assert.match(html, /Next:<\/span> Needs the model more sure: 90\.0% now, 97\.5% needed\./);
});
