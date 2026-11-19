import { test } from "node:test";
import assert from "node:assert/strict";
import { KalshiClient } from "../src/kalshi/client.ts";
import { Collector } from "../src/data/collector.ts";
import { liveDataPayload } from "./fixtures.ts";
import type { Obs } from "../src/types.ts";

const marketJson = {
  ticker: "KXBTC15M-TEST-00",
  event_ticker: "KXBTC15M-TEST",
  status: "active",
  floor_strike: 100,
  open_time: new Date(Date.now() - 60_000).toISOString(),
  close_time: new Date(Date.now() + 600_000).toISOString(),
  yes_bid_dollars: "0.50",
  yes_ask_dollars: "0.55",
  no_bid_dollars: "0.45",
  no_ask_dollars: "0.50",
};

/** Scriptable fake of the Kalshi endpoints. `window()` decides which observations the live feed returns. */
function fakeApi(opts: { window: () => Obs[]; fail?: () => boolean; delayMs?: number }) {
  const calls = { live: 0, market: 0, concurrent: 0, maxConcurrent: 0 };
  const f = async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/trade-api/v2/markets")) {
      calls.market++;
      return new Response(JSON.stringify({ markets: [marketJson] }));
    }
    calls.live++;
    calls.concurrent++;
    calls.maxConcurrent = Math.max(calls.maxConcurrent, calls.concurrent);
    try {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.fail?.()) return new Response("boom", { status: 503 });
      return new Response(JSON.stringify(liveDataPayload(opts.window())));
    } finally {
      calls.concurrent--;
    }
  };
  return { f: f as unknown as typeof fetch, calls };
}

const seq = (from: number, to: number, base = 100): Obs[] => Array.from({ length: to - from }, (_, i) => ({ t: (from + i) * 1000, v: base + (from + i) * 0.01 }));
const cfg = { pollMs: 10_000, marketPollMs: 10_000, staleAfterMs: 20_000, backfillHours: 0, keepHours: 24 };

test("startup loads history once, then each poll appends only newer observations", async () => {
  let end = 3600;
  const api = fakeApi({ window: () => seq(end - 3600, end) });
  const c = new Collector(new KalshiClient({ fetchImpl: api.f }), cfg);
  await c.refreshMarket();
  assert.equal(await c.pollOnce(), 3600); // initial history
  end += 3;
  assert.equal(await c.pollOnce(), 3); // only the 3 new points
  assert.equal(await c.pollOnce(), 0); // nothing new -> nothing appended
  assert.equal(c.series.length, 3603);
  assert.equal(c.stats.accepted, 3603);
  // timestamps and prices stay aligned
  const i = c.series.indexAtOrBefore(3602_000);
  assert.equal(c.series.v[i], 100 + 3602 * 0.01);
  c.stop();
});

test("a failing source flips to disconnected and recovery restores live with no data lost or duplicated", async () => {
  let end = 3600;
  let failing = false;
  const api = fakeApi({ window: () => seq(end - 3600, end), fail: () => failing });
  const c = new Collector(new KalshiClient({ fetchImpl: api.f }), cfg);
  await c.pollOnce();
  assert.equal(c.state, "live");
  failing = true;
  end += 20; // data keeps flowing at the source while we are disconnected
  assert.equal(await c.pollOnce(), 0);
  assert.equal(c.state, "disconnected");
  assert.ok(c.errors.length >= 1);
  failing = false;
  assert.equal(await c.pollOnce(), 20); // gap is filled from the rolling hour window
  assert.equal(c.state, "live");
  assert.equal(c.series.length, 3620);
  assert.deepEqual(c.series.gaps(2500), []);
  assert.ok(c.events.some((e) => e.kind === "disconnected"));
  assert.ok(c.events.some((e) => e.kind === "recovered"));
  c.stop();
});

test("never reports live when observations stop arriving (stale detection)", async () => {
  const end = 3600;
  const api = fakeApi({ window: () => seq(end - 3600, end) });
  const c = new Collector(new KalshiClient({ fetchImpl: api.f }), { ...cfg, staleAfterMs: 5000 });
  await c.pollOnce();
  assert.equal(c.state, "live");
  c.checkStale(Date.now() + 1000);
  assert.equal(c.state, "live");
  c.checkStale(Date.now() + 6000);
  assert.equal(c.state, "stale");
  c.stop();
});

test("overlapping polls are prevented", async () => {
  const api = fakeApi({ window: () => seq(0, 100), delayMs: 40 });
  const c = new Collector(new KalshiClient({ fetchImpl: api.f }), cfg);
  const [a, b] = await Promise.all([c.pollOnce(), c.pollOnce()]);
  assert.equal(api.calls.maxConcurrent, 1);
  assert.equal(a + b, 100);
  c.stop();
});

test("observations from a wrong/future event are rejected", async () => {
  const api = fakeApi({ window: () => [{ t: Date.now() + 3600_000, v: 5 }, { t: Date.now() - 1000, v: 6 }] });
  const c = new Collector(new KalshiClient({ fetchImpl: api.f }), cfg);
  await c.pollOnce();
  assert.equal(c.series.length, 1);
  assert.equal(c.series.lastV, 6);
  c.stop();
});

test("between windows the live event is derived from the newest observation, so the feed does not go stale at rollover", async () => {
  const requested: string[] = [];
  const closeMs = Date.UTC(2026, 9, 26, 15, 0);
  const f = (async (url: string) => {
    const u = String(url);
    if (u.includes("/trade-api/v2/markets")) return new Response(JSON.stringify({ markets: [] }));
    requested.push(decodeURIComponent(u.split("/").pop()!));
    return new Response(JSON.stringify(liveDataPayload([{ t: closeMs + 5_000, v: 1 }])));
  }) as unknown as typeof fetch;
  const c = new Collector(new KalshiClient({ fetchImpl: f }), cfg);
  c.series.merge([{ t: closeMs + 2_000, v: 1 }]); // newest observation is already past the 11:00 ET close
  c.market = { ...(await new KalshiClient({ fetchImpl: (async () => new Response(JSON.stringify({ market: marketJson }))) as any }).market("x")), eventTicker: "KXBTC15M-26OCT261100", closeTime: new Date(closeMs).toISOString() };
  await c.pollOnce();
  assert.equal(requested[0], "KXBTC15M-26OCT261115"); // next window, not the closed 11:00 event
  c.stop();
});
