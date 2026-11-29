import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";

/** Until real orders have been timed, a paper order waits this long: a typical round trip of a signed order to Kalshi and back. */
export const DEFAULT_ORDER_MS = 350;
const KEEP = 40;

/**
 * How long a real order takes from sending it to Kalshi's answer, from the last real orders of every trader. Paper buys wait this long and then fill
 * only against what is for sale at that moment, so they are late (and miss) exactly as a real order is.
 */
export class OrderLatency {
  private samples: number[] = [];
  private path: string | null;
  constructor(path: string | null = null) {
    this.path = path;
    const r = path ? readJsonSafe<{ samples?: number[] }>(path) : null;
    if (r && Array.isArray(r.value.samples)) this.samples = r.value.samples.filter((x) => Number.isFinite(x) && x > 0).slice(-KEEP);
  }

  /** A real order took `ms` from sending to the answer. */
  note(ms: number) {
    if (!(Number.isFinite(ms) && ms >= 5 && ms <= 15_000)) return;
    this.samples.push(Math.round(ms));
    if (this.samples.length > KEEP) this.samples.shift();
    if (this.path) {
      try {
        writeAtomic(this.path, JSON.stringify({ samples: this.samples }));
      } catch {}
    }
  }

  /** The typical (median) time of the recent real orders, or the default when none were timed yet. */
  typicalMs(): number {
    if (!this.samples.length) return DEFAULT_ORDER_MS;
    const s = [...this.samples].sort((a, b) => a - b);
    return Math.min(5000, Math.max(30, s[Math.floor(s.length / 2)]));
  }

  /** How many real orders the figure comes from. */
  get measured() {
    return this.samples.length;
  }
}
