// Pure decision logic for incremental chart updates (unit-tested in test/chartstate.test.ts).
// The chart is only ever *appended to*; a full reload (setData) happens only when appending is unsafe.

export const RELOAD_BATCH = 150;

/**
 * @param {number} lastSec  time (s) of the last point currently on the chart (0 if empty)
 * @param {{t:number,v:number}[]} batch  new observations (ms, price) from the server
 * @returns {{kind:'append', points:{time:number,value:number}[]} | {kind:'reload', reason:string}}
 */
export function planUpdate(lastSec, batch) {
  if (batch.length > RELOAD_BATCH) return { kind: "reload", reason: "large batch (reconnect / backfill)" };
  const sorted = batch.slice().sort((a, b) => a.t - b.t);
  const points = [];
  let cur = lastSec;
  for (const o of sorted) {
    const time = Math.floor(o.t / 1000);
    if (time < cur) return { kind: "reload", reason: "observation older than the last drawn point" };
    // Same-second revisions replace the point (chart time resolution is 1s); never duplicates a bar.
    if (points.length && points[points.length - 1].time === time) points[points.length - 1] = { time, value: o.v };
    else points.push({ time, value: o.v });
    cur = time;
  }
  return { kind: "append", points };
}

/** Collapse server points ([ms, value]) onto 1-second chart times, keeping the first value per second. */
export function toChartPoints(pairs) {
  const seen = new Set();
  const out = [];
  for (const [t, v] of pairs) {
    const time = Math.floor(t / 1000);
    if (seen.has(time)) continue;
    seen.add(time);
    out.push({ time, value: v });
  }
  return out;
}
