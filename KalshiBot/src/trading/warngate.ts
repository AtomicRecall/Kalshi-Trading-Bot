import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";

/**
 * The warning-sign gate: a late, high-price buy (88¢+ with 3 minutes or less left) made right after a sharp move its way, or while 3+ other coins made
 * the same move, has been snapping back over the line. Each trader keeps its own record of the last 30 such setups, the ones it bought AND the ones it
 * skipped (a skipped one is scored as if it had been bought and held), and decides from that record whether to buy the next one:
 *
 *  - it stops buying them once it is fairly sure they lose money at the prices paid (less than 25% sure they pay, after at least 8 of them);
 *  - it buys them again once the record says they pay (more than 60% sure, after at least 8).
 *
 * "Sure they pay" is the chance that the setup's real win rate beats the win rate its prices need to break even (the price plus Kalshi's fee), from
 * the record so far (a Beta posterior with a flat prior). The gap between 25% and 60% keeps it from flipping back and forth on every result.
 */
export const LATE_SECS = 180;
export const HIGH_PRICE = 0.88;
export const GATE_WINDOW = 30;
export const GATE_MIN = 8;
export const CLOSE_BELOW = 0.25;
export const OPEN_ABOVE = 0.6;

export interface GateSetup {
  at: number;
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  price: number;
  closeMs: number;
  own5m: number | null;
  broad: number;
  broadOf: number;
  /** Whether it was bought (gate open) or skipped and only watched (gate closed). */
  bought: boolean;
}
export interface GateRecord extends GateSetup {
  won: boolean;
  source: "history" | "live";
}
interface Saved {
  version: 1;
  open: boolean;
  seeded: boolean;
  record: GateRecord[];
  pending: GateSetup[];
  log: { at: number; open: boolean; why: string }[];
}

/** Kalshi's fee per contract near these prices (before its rounding up to the cent per order). */
const feeOf = (p: number) => 0.07 * p * (1 - p);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const sure = (x: number) => (x > 0 && x < 0.005 ? "under 1%" : pct(x));

/** P(X <= k) for X ~ Binomial(n, q). */
export function binomCdf(k: number, n: number, q: number): number {
  if (k >= n) return 1;
  if (k < 0) return 0;
  if (q <= 0) return 1;
  if (q >= 1) return 0;
  let term = Math.pow(1 - q, n);
  let sum = term;
  for (let i = 0; i < k; i++) {
    term *= ((n - i) / (i + 1)) * (q / (1 - q));
    sum += term;
  }
  return Math.min(1, sum);
}

/** What the record says: how often the call was right, the win rate its prices need, how sure it is that the setup pays, and the result per contract. */
export function judge(rec: GateRecord[]) {
  const n = rec.length;
  const won = rec.filter((r) => r.won).length;
  if (!n) return { n, won, winRate: null as number | null, needs: null as number | null, pGood: null as number | null, perContract: null as number | null };
  const needs = rec.reduce((a, r) => a + r.price + feeOf(r.price), 0) / n;
  // Beta(won + 1, lost + 1) posterior: P(win rate > needs) = P(Binomial(n + 1, needs) <= won)
  const pGood = binomCdf(won, n + 1, needs);
  const perContract = rec.reduce((a, r) => a + (r.won ? 1 - r.price : -r.price) - feeOf(r.price), 0) / n;
  return { n, won, winRate: won / n, needs, pGood, perContract };
}

export class WarnGate {
  open = true;
  /** False until the record has been read from the past trades (the chart snapshots); until then a setup with the warning sign is skipped. */
  seeded = false;
  record: GateRecord[] = [];
  pending: GateSetup[] = [];
  log: Saved["log"] = [];
  private file: string | null;
  private now: () => number;

  constructor(file: string | null, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    if (!file) return;
    const r = readJsonSafe<Saved>(file);
    if (!r || r.value?.version !== 1) return;
    this.open = r.value.open !== false;
    this.seeded = !!r.value.seeded;
    this.record = r.value.record ?? [];
    this.pending = r.value.pending ?? [];
    this.log = r.value.log ?? [];
  }

  private save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ version: 1, open: this.open, seeded: this.seeded, record: this.record.slice(-GATE_WINDOW), pending: this.pending.slice(-200), log: this.log.slice(-40) } satisfies Saved));
    } catch {}
  }

  /** May a setup with the warning sign be bought right now? */
  allows(): boolean {
    return this.seeded && this.open;
  }

  /** This market and side was already skipped in its window: keep skipping it for the rest of the window, even if the sign fades. */
  skippedHere(ticker: string, side: "YES" | "NO"): boolean {
    return this.pending.some((p) => p.ticker === ticker && p.side === side && !p.bought);
  }

  /** Start from the trader's past setups (oldest first). Done once. */
  seed(history: GateRecord[]) {
    if (this.seeded) return;
    this.record = [...history, ...this.record].sort((a, b) => a.at - b.at).slice(-GATE_WINDOW);
    this.seeded = true;
    this.decide(`read the last ${this.record.length} such setups from past trades`, true);
    this.save();
  }

  /** A setup with the warning sign that the trader wanted to buy (bought or skipped): scored once its window's result is known. One per market and side. */
  note(s: GateSetup) {
    if (this.pending.some((p) => p.ticker === s.ticker && p.side === s.side) || this.record.some((r) => r.ticker === s.ticker && r.side === s.side)) return;
    this.pending.push(s);
    this.save();
  }

  /** Score every setup whose window has closed and whose result is known (one never reported is dropped after an hour), then decide again. */
  tick(now: number, resultOf: (ticker: string) => "yes" | "no" | null) {
    let changed = false;
    const keep: GateSetup[] = [];
    for (const p of this.pending) {
      if (now < p.closeMs) {
        keep.push(p);
        continue;
      }
      const res = resultOf(p.ticker);
      if (res) {
        this.record.push({ ...p, won: (res === "yes") === (p.side === "YES"), source: "live" });
        changed = true;
      } else if (now < p.closeMs + 3600_000) keep.push(p);
      else changed = true;
    }
    if (!changed) return;
    this.pending = keep;
    this.record = this.record.slice(-GATE_WINDOW);
    const last = this.record[this.record.length - 1];
    this.decide(last ? `${last.asset} ${last.side} ${last.bought ? "bought" : "skipped"} at ${Math.round(last.price * 100)}¢: the call was ${last.won ? "right" : "wrong"}` : "a setup was dropped", false);
    this.save();
  }

  private decide(cause: string, first: boolean) {
    const j = judge(this.record);
    if (j.n < GATE_MIN || j.pGood === null || j.needs === null || j.winRate === null) {
      if (first) this.log.push({ at: this.now(), open: this.open, why: `${cause}; fewer than ${GATE_MIN} so far, so it keeps ${this.open ? "buying" : "skipping"} them` });
      return;
    }
    const facts = `the last ${j.n} were right ${j.won} times (${pct(j.winRate)}); at their prices they need ${(j.needs * 100).toFixed(1)}%, so it is ${sure(j.pGood)} sure they pay`;
    if (this.open && j.pGood < CLOSE_BELOW) {
      this.open = false;
      this.log.push({ at: this.now(), open: false, why: `stopped buying them: ${facts} (${cause})` });
    } else if (!this.open && j.pGood > OPEN_ABOVE) {
      this.open = true;
      this.log.push({ at: this.now(), open: true, why: `buying them again: ${facts} (${cause})` });
    } else if (first) this.log.push({ at: this.now(), open: this.open, why: `${this.open ? "keeps buying" : "keeps skipping"} them: ${facts} (${cause})` });
  }

  status() {
    const j = judge(this.record);
    return {
      open: this.open,
      seeded: this.seeded,
      allows: this.allows(),
      ...j,
      rule: { window: GATE_WINDOW, min: GATE_MIN, closeBelow: CLOSE_BELOW, openAbove: OPEN_ABOVE, lateSecs: LATE_SECS, highPrice: HIGH_PRICE },
      watching: this.pending.length,
      recent: this.record.slice(-12).reverse(),
      log: this.log.slice(-8).reverse(),
    };
  }
}
