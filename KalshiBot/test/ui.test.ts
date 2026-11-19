import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore plain browser module shared with the dashboard
import { planUpdate, toChartPoints, RELOAD_BATCH } from "../public/chartstate.js";
import { downsample } from "../src/server/api.ts";
import { synthetic } from "./fixtures.ts";

test("new observations are appended incrementally: no reload, so zoom/history are never reset", () => {
  const plan = planUpdate(100, [{ t: 101_000, v: 5 }, { t: 102_000, v: 6 }]);
  assert.equal(plan.kind, "append");
  assert.deepEqual(plan.points, [{ time: 101, value: 5 }, { time: 102, value: 6 }]);
});

test("same-second revisions replace rather than duplicate; repeat of the last point is idempotent", () => {
  const plan = planUpdate(100, [{ t: 100_000, v: 5 }, { t: 100_400, v: 6 }]);
  assert.equal(plan.kind, "append");
  assert.deepEqual(plan.points, [{ time: 100, value: 6 }]);
});

test("a stale/older observation or a huge reconnect batch triggers a controlled reload instead of corrupting the chart", () => {
  assert.equal(planUpdate(100, [{ t: 50_000, v: 1 }]).kind, "reload");
  const big = Array.from({ length: RELOAD_BATCH + 1 }, (_, i) => ({ t: (200 + i) * 1000, v: i }));
  assert.equal(planUpdate(100, big).kind, "reload");
});

test("chart points collapse duplicate seconds and keep order", () => {
  const pts = toChartPoints([[1000, 1], [1500, 2], [2000, 3]]);
  assert.deepEqual(pts, [{ time: 1, value: 1 }, { time: 2, value: 3 }]);
});

test("range changes use bucketed downsampling of real observations only (history is never discarded or invented)", () => {
  const obs = synthetic(20000);
  const d = downsample(obs, 1000);
  assert.ok(d.length <= 1001);
  const real = new Map(obs.map((o) => [o.t, o.v]));
  for (const [t, v] of d) assert.equal(real.get(t), v); // every drawn point is a real observation
  assert.equal(d[d.length - 1][0], obs[obs.length - 1].t); // latest observation is kept
  assert.equal(downsample(obs.slice(0, 50), 1000).length, 50);
});
