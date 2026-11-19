import { test } from "node:test";
import assert from "node:assert/strict";
import { PriceSeries } from "../src/data/series.ts";
import { ObsLog } from "../src/data/persist.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { synthetic, T0 } from "./fixtures.ts";

test("initial history load preserves order and exact timestamp/price alignment", () => {
  const s = new PriceSeries();
  const obs = synthetic(3601);
  const r = s.merge(obs);
  assert.equal(r.added, 3601);
  assert.equal(s.length, 3601);
  assert.equal(s.firstT, T0);
  assert.equal(s.lastT, T0 + 3600_000);
  for (const i of [0, 1800, 3600]) {
    assert.equal(s.t[i], obs[i].t);
    assert.equal(s.v[i], obs[i].v);
  }
});

test("incremental updates append only new observations", () => {
  const s = new PriceSeries();
  const obs = synthetic(100);
  s.merge(obs.slice(0, 60));
  const r = s.merge(obs.slice(40, 100)); // overlaps 20 already stored
  assert.equal(r.added, 40);
  assert.equal(r.duplicates, 20);
  assert.deepEqual(r.accepted.map((o) => o.t), obs.slice(60).map((o) => o.t));
  assert.equal(s.length, 100);
});

test("duplicate timestamps are never appended twice; float noise is not a conflict, real revisions are", () => {
  const s = new PriceSeries();
  s.merge([{ t: 1000, v: 100 }]);
  const noise = s.merge([{ t: 1000, v: 100 + 1e-11 }]);
  assert.equal(noise.added, 0);
  assert.equal(noise.conflicts, 0);
  const rev = s.merge([{ t: 1000, v: 105 }]);
  assert.equal(rev.added, 0);
  assert.equal(rev.conflicts, 1);
  assert.equal(s.v[0], 100); // first-seen value kept
  assert.equal(s.length, 1);
});

test("delayed (out-of-order) observations are merged into place", () => {
  const s = new PriceSeries();
  s.merge([{ t: 1000, v: 1 }, { t: 3000, v: 3 }]);
  const r = s.merge([{ t: 2000, v: 2 }]);
  assert.equal(r.outOfOrder, true);
  assert.deepEqual(s.t, [1000, 2000, 3000]);
  assert.deepEqual(s.v, [1, 2, 3]);
});

test("missing observations are reported as gaps, not filled", () => {
  const s = new PriceSeries();
  const obs = synthetic(120);
  s.merge(obs.filter((o) => o.t < T0 + 50_000 || o.t >= T0 + 80_000));
  const g = s.gaps(2500);
  assert.equal(g.length, 1);
  assert.equal(g[0].seconds, 31);
  assert.equal(s.length, 120 - 30); // nothing manufactured
});

test("trim bounds the rolling cache and keeps dedupe state consistent", () => {
  const s = new PriceSeries();
  s.merge(synthetic(1000));
  s.trim(500_000);
  assert.ok(s.length <= 501);
  const r = s.merge([{ t: T0, v: 1 }]); // trimmed timestamp may be re-added; kept ones may not
  assert.equal(r.added, 1);
});

test("persisted log round-trips so history survives a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "obs-"));
  try {
    const log = new ObsLog(join(dir, "o.jsonl"));
    const obs = synthetic(50);
    log.append(obs.slice(0, 25));
    log.append(obs.slice(25));
    const loaded = new ObsLog(join(dir, "o.jsonl")).load();
    assert.equal(loaded.length, 50);
    assert.equal(loaded[49].t, obs[49].t);
    assert.equal(loaded[49].v, obs[49].v);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
