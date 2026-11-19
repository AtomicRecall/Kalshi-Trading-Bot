import type { Obs } from "../types.ts";

/** Bucketed downsampling for long chart ranges: keeps the last real observation of each time bucket (never interpolates). */
export function downsample(pts: Obs[], max: number): [number, number][] {
  if (pts.length <= max) return pts.map((p) => [p.t, p.v]);
  const t0 = pts[0].t;
  const span = pts[pts.length - 1].t - t0 + 1;
  const bucket = span / max;
  const out: [number, number][] = [];
  let cur = -1;
  for (const p of pts) {
    const b = Math.floor((p.t - t0) / bucket);
    if (b !== cur) {
      out.push([p.t, p.v]);
      cur = b;
    } else out[out.length - 1] = [p.t, p.v];
  }
  return out;
}
