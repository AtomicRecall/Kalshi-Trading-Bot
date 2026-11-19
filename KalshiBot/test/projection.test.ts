import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGrid } from "../src/analysis/prep.ts";
import { buildAnalogIndex } from "../src/analysis/analogs.ts";
import { project } from "../src/analysis/projection.ts";
import { rng, gauss } from "./fixtures.ts";

/** n one-second prices that wander, with a drifting stretch now and then. */
function secondsGrid(n: number, wildFrom = n) {
  const r = rng(11);
  let p = 80000;
  const t0 = 1_700_000_000_000;
  const t = new Float64Array(n);
  const v = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    p *= 1 + 4e-5 * gauss(r) + (k % 100 >= 60 && k % 100 < 80 ? 4e-5 : 0) + (k >= wildFrom ? (k % 2 ? 1 : -1) * 3e-4 : 0);
    t[k] = t0 + k * 1000;
    v[k] = p;
  }
  return { g: buildGrid(t, v) };
}

test("projection carries extreme-volatility edges on both sides: always outside the middle-half band, at least a normal tail wide, and wider when the last minute is wilder", () => {
  const mg = secondsGrid(4000);
  const idx = buildAnalogIndex(mg.g, 30, 60, 2, mg.g.n - 1);
  const pr = project(mg.g, idx, mg.g.n - 1, 60, 1);
  assert.equal(pr.insufficient, false);
  assert.ok(pr.pts.length > 5);
  assert.ok(typeof pr.stress === "number" && pr.stress >= 1 && pr.stress <= 2);
  for (const q of pr.pts) {
    assert.ok(q.xlo <= q.lo + 1e-9 && q.lo <= q.med + 1e-9 && q.med <= q.hi + 1e-9 && q.hi <= q.xhi + 1e-9, `s=${q.s}`);
    if (q.s > 0) {
      assert.ok(q.xhi - q.med >= 2.44 * (q.hi - q.med) - 1e-6); // never narrower than the normal-tail equivalent
      assert.ok(q.med - q.xlo >= 2.44 * (q.med - q.lo) - 1e-6);
    }
  }
  // a sudden burst of volatility in the last minutes widens the edges
  const mg2 = secondsGrid(4000, 3940);
  const idx2 = buildAnalogIndex(mg2.g, 30, 60, 2, mg2.g.n - 1);
  const pr2 = project(mg2.g, idx2, mg2.g.n - 1, 60, 1);
  if (!pr2.insufficient) assert.ok((pr2.stress ?? 1) >= (pr.stress ?? 1));
});
