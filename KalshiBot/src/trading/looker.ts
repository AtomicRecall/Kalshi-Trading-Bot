import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";
import { binomCdf } from "./warngate.ts";
import { minuteMove, signAt, valueAt, type Slicer, type Snapshot } from "../analysis/snapshots.ts";

/**
 * THE LOOKER: a window whose finish looks settled (one side a clear favorite) but where the coin has already started to snap back toward the line.
 * Those are the "unlucky" losses of the other traders: they buy the favorite, and the coin turns right after. The Looker bets on the turn: it buys the
 * cheap side.
 *
 * It does not trust a fixed rule. Each sign of a turn keeps a scorecard of every setup it fired on (bought or only watched): how often the window
 * really flipped, against the win rate the cheap side's price needs. A sign is bet on only while its scorecard says betting the flip pays (more than
 * 60% sure, after at least 15 setups); it stops below 30%. The scorecards start from the chart snapshots of every past buy of the other traders and
 * keep learning from every window it watches.
 *
 * All distances are in the coin's own "one-minute moves" (its typical change over a minute), the same units as the chart snapshots.
 */

/** It looks during the last 10 minutes of a window, not in the last 10 seconds (an order would not arrive in time). */
export const LOOK_SECS = 600;
export const MIN_SECS = 10;
/** A clear favorite: one side priced 70-97¢. */
export const FAV_MIN = 0.7;
export const FAV_MAX = 0.97;
/** The side it buys must be cheap: at most 35¢. */
export const OPP_MAX = 0.35;
export const REC_WINDOW = 80;
export const REC_MIN = 15;
export const OPEN_ABOVE = 0.6;
export const CLOSE_BELOW = 0.3;
const STEP = 10_000;

/** What it measures at a moment, seen from the favorite's side (positive = toward the favorite). */
export interface LookFeatures {
  /** Distance from the line toward the favorite, in one-minute moves. */
  favNow: number | null;
  /** How far it moved toward the favorite over the last 30 / 60 seconds (negative = turning back toward the line). */
  m30: number | null;
  m60: number | null;
  /** Its move over the last 5 minutes toward the favorite, in standard deviations of a 5-minute move. */
  own5m: number | null;
  /** How many other coins moved 1.5+ SD toward the same side over those 5 minutes, out of how many known. */
  broad: number;
  broadOf: number;
}

export type SignId = "snapback" | "with-market" | "run-turn";
export interface LookSign {
  id: SignId;
  name: string;
  test: (f: LookFeatures) => boolean;
  words: (f: LookFeatures) => string;
}
const n1 = (x: number | null) => (x === null ? "?" : Math.abs(x).toFixed(1));
export const SIGNS: LookSign[] = [
  { id: "snapback", name: "snapping back", test: (f) => f.m60 !== null && f.m60 <= -1.5, words: (f) => `it turned back ${n1(f.m60)} one-minute moves toward the line in the last 60 s` },
  { id: "with-market", name: "turning with the other coins", test: (f) => f.m30 !== null && f.m30 <= -0.5 && f.broad >= 1, words: (f) => `it turned back ${n1(f.m30)} one-minute moves in the last 30 s while ${f.broad} other coin${f.broad === 1 ? "" : "s"} had run the same way` },
  { id: "run-turn", name: "turning after a run", test: (f) => f.m30 !== null && f.m30 <= -0.5 && (f.own5m ?? 0) >= 1, words: (f) => `after running ${n1(f.own5m)} SD its way in 5 minutes it turned back ${n1(f.m30)} one-minute moves in the last 30 s` },
];
export const signById = (id: string) => SIGNS.find((s) => s.id === id);

export interface SignRecord {
  at: number;
  asset: string;
  ticker: string;
  /** The favorite's side (the one that looked safe). */
  side: "YES" | "NO";
  /** What the cheap side cost. */
  opp: number;
  /** Whether the window ended on the cheap side (the turn came). */
  flipped: boolean;
  source: "history" | "live";
}
export interface Watch {
  at: number;
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  opp: number;
  closeMs: number;
  signs: SignId[];
  bought: boolean;
}
interface Saved {
  version: 1;
  seeded: boolean;
  open: Record<string, boolean>;
  records: Record<string, SignRecord[]>;
  watching: Watch[];
  log: { at: number; sign: string; open: boolean; why: string }[];
}

/** Kalshi's fee per contract (before its rounding up to the cent per order). */
const feeOf = (p: number) => 0.07 * p * (1 - p);
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** A sign's scorecard: how often the window flipped, the rate the cheap side's prices need, how sure it is that betting the flip pays, and the result per contract. */
export function judgeFlips(rec: SignRecord[]) {
  const n = rec.length;
  const flips = rec.filter((r) => r.flipped).length;
  if (!n) return { n, flips, rate: null as number | null, needs: null as number | null, pGood: null as number | null, perContract: null as number | null };
  const needs = rec.reduce((a, r) => a + r.opp + feeOf(r.opp), 0) / n;
  // Beta(flips + 1, rest + 1) posterior: P(flip rate > needs) = P(Binomial(n + 1, needs) <= flips)
  const pGood = binomCdf(flips, n + 1, needs);
  const perContract = rec.reduce((a, r) => a + (r.flipped ? 1 - r.opp : -r.opp) - feeOf(r.opp), 0) / n;
  return { n, flips, rate: flips / n, needs, pGood, perContract };
}

/** The measurements at a past buy, from its chart snapshot (the buy's side is the favorite). */
export function featuresFromSnapshot(s: Snapshot): LookFeatures {
  const dir = s.side === "YES" ? 1 : -1;
  const i = Math.min(s.path.length - 1, Math.max(0, Math.floor((s.at - s.openMs) / STEP)));
  const at = (j: number) => (j >= 0 && s.path[j] != null ? (s.path[j] as number) * dir : null);
  const now = at(i);
  const back = (k: number) => {
    const b = at(i - k);
    return now !== null && b !== null ? now - b : null;
  };
  return { favNow: s.f.favNow, m30: back(3), m60: back(6), own5m: s.f.own5m, broad: s.f.broad, broadOf: s.f.broadOf };
}

/** The same measurements live, from the price feeds (each coin read at its latest observation, as the snapshots are built). */
export function lookerFeatures(sliceOf: (asset: string) => Slicer | null, assets: string[], asset: string, side: "YES" | "NO", now: number, openMs: number): LookFeatures | null {
  const s = sliceOf(asset);
  if (!s) return null;
  const tail = s(now - 30_000, now);
  if (!tail.length) return null;
  const t = tail[tail.length - 1].t;
  const open = s(openMs - 59_000, openMs);
  if (open.length < 30) return null;
  const target = open.reduce((a, o) => a + o.v, 0) / open.length;
  const unit = minuteMove(s, t);
  if (!unit) return null;
  const dir = side === "YES" ? 1 : -1;
  const all = s(openMs - 60_000, t + 1);
  const i = Math.floor((t - openMs) / STEP);
  const g = (j: number) => {
    if (j < 0) return null;
    const v = valueAt(all, openMs + j * STEP);
    return v === null ? null : (dir * (v - target)) / unit;
  };
  const vNow = valueAt(all, t);
  const gi = g(i);
  const back = (k: number) => {
    const b = g(i - k);
    return gi !== null && b !== null ? gi - b : null;
  };
  const sg = signAt(sliceOf, assets, asset, side, now);
  return { favNow: vNow === null ? null : (dir * (vNow - target)) / unit, m30: back(3), m60: back(6), own5m: sg?.own5m ?? null, broad: sg?.broad ?? 0, broadOf: sg?.broadOf ?? 0 };
}

export class LookerBrain {
  seeded = false;
  open: Record<string, boolean> = {};
  records: Record<string, SignRecord[]> = {};
  watching: Watch[] = [];
  log: Saved["log"] = [];
  private file: string | null;
  private now: () => number;

  constructor(file: string | null, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    for (const s of SIGNS) {
      this.open[s.id] = false;
      this.records[s.id] = [];
    }
    if (!file) return;
    const r = readJsonSafe<Saved>(file);
    if (!r || r.value?.version !== 1) return;
    this.seeded = !!r.value.seeded;
    for (const s of SIGNS) {
      this.open[s.id] = !!r.value.open?.[s.id];
      this.records[s.id] = r.value.records?.[s.id] ?? [];
    }
    this.watching = r.value.watching ?? [];
    this.log = r.value.log ?? [];
  }

  save() {
    if (!this.file) return;
    try {
      const records: Record<string, SignRecord[]> = {};
      for (const s of SIGNS) records[s.id] = this.records[s.id].slice(-REC_WINDOW);
      writeAtomic(this.file, JSON.stringify({ version: 1, seeded: this.seeded, open: this.open, records, watching: this.watching.slice(-300), log: this.log.slice(-60) } satisfies Saved));
    } catch {}
  }

  /** Start every sign's scorecard from the past buys of the other traders (their chart snapshots): one per window side per 30 s. Done once. */
  seed(snaps: Snapshot[]) {
    if (this.seeded) return;
    const seen = new Set<string>();
    const add: Record<string, SignRecord[]> = {};
    for (const s of SIGNS) add[s.id] = [];
    for (const s of [...snaps].sort((a, b) => a.at - b.at)) {
      if (s.won === null || s.result === null || !(s.price >= FAV_MIN && s.price <= FAV_MAX)) continue;
      const secs = s.secsLeft;
      if (!(secs >= MIN_SECS && secs <= LOOK_SECS)) continue;
      const k = s.ticker + s.side + Math.floor(s.at / 30_000);
      if (seen.has(k)) continue;
      seen.add(k);
      const f = featuresFromSnapshot(s);
      const opp = Math.min(0.99, Math.round((1 - s.price + 0.01) * 100) / 100); // the cheap side's ask, about a cent of spread over the favorite's price
      if (opp > OPP_MAX) continue;
      for (const sg of SIGNS) if (sg.test(f)) add[sg.id].push({ at: s.at, asset: s.asset, ticker: s.ticker, side: s.side, opp, flipped: !s.won, source: "history" });
    }
    for (const sg of SIGNS) {
      this.records[sg.id] = [...add[sg.id], ...this.records[sg.id]].sort((a, b) => a.at - b.at).slice(-REC_WINDOW);
      this.decide(sg.id, `read ${this.records[sg.id].length} past setups from the other traders' buys`, true);
    }
    this.seeded = true;
    this.save();
  }

  /** May this sign be bet on right now? */
  isOpen(id: SignId) {
    return this.seeded && !!this.open[id];
  }

  /** A setup it saw (bought or only watched): scored once its window's result is known. One per market and side. */
  note(w: Watch) {
    if (this.watching.some((x) => x.ticker === w.ticker && x.side === w.side)) return;
    this.watching.push(w);
    this.save();
  }

  /** Score every watched setup whose window has closed and whose result is known (dropped after an hour without one), then decide again. */
  tick(now: number, resultOf: (ticker: string) => "yes" | "no" | null) {
    let changed = false;
    const keep: Watch[] = [];
    const touched = new Set<SignId>();
    for (const w of this.watching) {
      if (now < w.closeMs) {
        keep.push(w);
        continue;
      }
      const res = resultOf(w.ticker);
      if (res) {
        const flipped = (res === "yes") !== (w.side === "YES");
        for (const id of w.signs) {
          (this.records[id] ??= []).push({ at: w.at, asset: w.asset, ticker: w.ticker, side: w.side, opp: w.opp, flipped, source: "live" });
          this.records[id] = this.records[id].slice(-REC_WINDOW);
          touched.add(id);
        }
        changed = true;
      } else if (now < w.closeMs + 3600_000) keep.push(w);
      else changed = true;
    }
    if (!changed) return;
    this.watching = keep;
    for (const id of touched) {
      const last = this.records[id][this.records[id].length - 1];
      this.decide(id, `${last.asset}: ${last.flipped ? "the turn came" : "no turn, the favorite held"} (the cheap side cost ${Math.round(last.opp * 100)}¢)`, false);
    }
    this.save();
  }

  /** Its best guess of the chance of a turn when these signs fire: the highest scorecard rate (smoothed, so a short record does not look certain). */
  chance(ids: SignId[]) {
    let best = 0;
    for (const id of ids) {
      const j = judgeFlips(this.records[id] ?? []);
      best = Math.max(best, (j.flips + 1) / (j.n + 2));
    }
    return best;
  }

  /** One sign's scorecard in words. */
  words(id: SignId) {
    const j = judgeFlips(this.records[id] ?? []);
    if (!j.n || j.rate === null || j.needs === null || j.pGood === null || j.perContract === null) return "no setups scored yet";
    return `${j.flips} of the last ${j.n} turned (${pct(j.rate)}); the cheap side's prices need ${(j.needs * 100).toFixed(1)}%, so it is ${j.pGood > 0 && j.pGood < 0.005 ? "under 1%" : pct(j.pGood)} sure betting the turn pays (${j.perContract >= 0 ? "+" : ""}${(j.perContract * 100).toFixed(1)}¢ a contract on average)`;
  }

  private decide(id: SignId, cause: string, first: boolean) {
    const j = judgeFlips(this.records[id] ?? []);
    const name = signById(id)?.name ?? id;
    if (j.n < REC_MIN || j.pGood === null) {
      if (first) this.log.push({ at: this.now(), sign: id, open: !!this.open[id], why: `${name}: ${cause}; fewer than ${REC_MIN} so far, so it only watches` });
      if (j.n < REC_MIN) this.open[id] = false;
      return;
    }
    if (!this.open[id] && j.pGood > OPEN_ABOVE) {
      this.open[id] = true;
      this.log.push({ at: this.now(), sign: id, open: true, why: `${name}: now betting the turn: ${this.words(id)} (${cause})` });
    } else if (this.open[id] && j.pGood < CLOSE_BELOW) {
      this.open[id] = false;
      this.log.push({ at: this.now(), sign: id, open: false, why: `${name}: stopped betting the turn, only watching: ${this.words(id)} (${cause})` });
    } else if (first) this.log.push({ at: this.now(), sign: id, open: !!this.open[id], why: `${name}: ${this.open[id] ? "betting the turn" : "only watching"}: ${this.words(id)} (${cause})` });
  }

  status() {
    return {
      seeded: this.seeded,
      rule: { lookSecs: LOOK_SECS, minSecs: MIN_SECS, favMin: FAV_MIN, favMax: FAV_MAX, oppMax: OPP_MAX, window: REC_WINDOW, min: REC_MIN, openAbove: OPEN_ABOVE, closeBelow: CLOSE_BELOW },
      signs: SIGNS.map((s) => ({ id: s.id, name: s.name, open: this.isOpen(s.id), ...judgeFlips(this.records[s.id] ?? []), words: this.words(s.id) })),
      watching: this.watching.length,
      log: this.log.slice(-10).reverse(),
    };
  }
}
