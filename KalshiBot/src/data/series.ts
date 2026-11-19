import type { Obs } from "../types.ts";

export interface MergeResult {
  added: number;
  duplicates: number;
  /** Same timestamp, different value: the first-seen value is kept and the conflict counted. */
  conflicts: number;
  /** Observations accepted: always the newly added ones, in time order. */
  accepted: Obs[];
  /** True when any accepted observation was older than the previous latest (out-of-order / backfill). */
  outOfOrder: boolean;
}

/** In-memory, time-ordered, timestamp-deduplicated price history. */
export class PriceSeries {
  t: number[] = [];
  v: number[] = [];
  private seen = new Map<number, number>();

  get length(): number {
    return this.t.length;
  }
  get lastT(): number | null {
    return this.t.length ? this.t[this.t.length - 1] : null;
  }
  get firstT(): number | null {
    return this.t.length ? this.t[0] : null;
  }
  get lastV(): number | null {
    return this.v.length ? this.v[this.v.length - 1] : null;
  }

  merge(incoming: Obs[]): MergeResult {
    const res: MergeResult = { added: 0, duplicates: 0, conflicts: 0, accepted: [], outOfOrder: false };
    const fresh: Obs[] = [];
    for (const o of incoming) {
      if (!Number.isFinite(o.t) || !Number.isFinite(o.v)) continue;
      const prev = this.seen.get(o.t);
      if (prev !== undefined) {
        res.duplicates++;
        if (Math.abs(prev - o.v) > 0.005) res.conflicts++; // ignore float noise from re-published windows
        continue;
      }
      this.seen.set(o.t, o.v);
      fresh.push(o);
    }
    if (!fresh.length) return res;
    fresh.sort((a, b) => a.t - b.t);
    const last = this.lastT;
    if (last === null || fresh[0].t > last) {
      for (const o of fresh) {
        this.t.push(o.t);
        this.v.push(o.v);
      }
    } else {
      res.outOfOrder = true;
      const merged: Obs[] = this.t.map((t, i) => ({ t, v: this.v[i] }));
      merged.push(...fresh);
      merged.sort((a, b) => a.t - b.t);
      this.t = merged.map((o) => o.t);
      this.v = merged.map((o) => o.v);
    }
    res.added = fresh.length;
    res.accepted = fresh;
    return res;
  }

  /** Gaps larger than `minGapMs` between consecutive observations. */
  gaps(minGapMs = 2500, sinceT = 0): { from: number; to: number; seconds: number }[] {
    const out: { from: number; to: number; seconds: number }[] = [];
    for (let i = 1; i < this.t.length; i++) {
      if (this.t[i] < sinceT) continue;
      const d = this.t[i] - this.t[i - 1];
      if (d > minGapMs) out.push({ from: this.t[i - 1], to: this.t[i], seconds: Math.round(d / 1000) });
    }
    return out;
  }

  /** Index of the last observation with time <= t, or -1. */
  indexAtOrBefore(t: number): number {
    let lo = 0;
    let hi = this.t.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.t[mid] <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  slice(fromT: number, toT = Infinity): Obs[] {
    const out: Obs[] = [];
    let i = this.indexAtOrBefore(fromT - 1) + 1;
    for (; i < this.t.length && this.t[i] <= toT; i++) out.push({ t: this.t[i], v: this.v[i] });
    return out;
  }

  /** Drop observations older than `keepMs` before the latest (rolling cache bound). */
  trim(keepMs: number): void {
    const last = this.lastT;
    if (last === null) return;
    const cut = this.indexAtOrBefore(last - keepMs - 1) + 1;
    if (cut <= 0) return;
    for (let i = 0; i < cut; i++) this.seen.delete(this.t[i]);
    this.t = this.t.slice(cut);
    this.v = this.v.slice(cut);
  }
}
