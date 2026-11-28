import { test } from "node:test";
import assert from "node:assert/strict";
import { KalshiClient } from "../src/kalshi/client.ts";
import { Collector, POLL_HUNG_MS } from "../src/data/collector.ts";
import { liveDataPayload } from "./fixtures.ts";

const cfg = { pollMs: 10_000, marketPollMs: 10_000, staleAfterMs: 20_000, backfillHours: 0, keepHours: 24 };
const realNow = Date.now;

test("a price request that never comes back does not stop the coin's feed for good (it used to stay STALE until a restart)", async () => {
  let hang = true;
  let calls = 0;
  const f = (async () => {
    calls++;
    if (hang) return new Promise(() => {}); // a request that never answers
    const t = Date.now();
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => liveDataPayload([{ t: t - 1000, v: 1 }, { t, v: 2 }]) };
  }) as unknown as typeof fetch;
  const c = new Collector(new KalshiClient({ fetchImpl: f }), cfg);
  try {
    void c.pollOnce(); // hangs
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await c.pollOnce(), 0); // still in flight: not polled twice at once
    assert.equal(calls, 1);
    // 31 s later the stuck poll is given up and the feed polls again
    hang = false;
    const t0 = realNow();
    Date.now = () => t0 + POLL_HUNG_MS + 1000;
    const added = await c.pollOnce();
    assert.equal(calls, 2);
    assert.ok(added > 0);
    assert.match(c.errors.at(-1)!.msg, /hung/);
  } finally {
    Date.now = realNow;
    c.stop();
  }
});

test("a Kalshi reply that starts but never finishes is given up after the request's time limit, so the next poll can run", async () => {
  let calls = 0;
  const f = (async () => {
    calls++;
    // the headers arrive, the body never does
    return { ok: true, status: 200, headers: { get: () => null }, json: () => new Promise(() => {}) };
  }) as unknown as typeof fetch;
  const client = new KalshiClient({ fetchImpl: f, timeoutMs: 50 });
  const t0 = realNow();
  await assert.rejects(client.liveData("KXBTC15M-X"), /did not answer within/);
  assert.ok(realNow() - t0 < 1000);
  // in the feed: the poll fails (it does not hang), and the next poll goes out
  const c = new Collector(client, cfg);
  try {
    assert.equal(await c.pollOnce(), 0);
    assert.equal(c.state, "disconnected");
    await c.pollOnce();
    assert.equal(calls, 3);
  } finally { c.stop(); }
});
