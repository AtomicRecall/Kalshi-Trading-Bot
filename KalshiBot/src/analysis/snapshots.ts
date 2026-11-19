import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Obs } from "../types.ts";

/**
 * Chart snapshots of finished trades, kept so trades can be looked at again and laid side by side.
 *
 * Every snapshot is in the same units whatever the coin: the distance from the line is measured in the coin's own "one-minute moves" (the typical
 * change of the chart feed over a minute, measured over the 25 minutes that end 5 minutes before the buy). So a BTC chart and a HYPE chart can be
 * compared directly, and so can a quiet hour and a wild one. The feed itself is Kalshi's smoothed 60-second average; the line is its opening-minute
 * average, and the window settles on its last-minute average (the same rule the bot uses to settle windows itself).
 */
export type Slicer = (fromT: number, toT: number) => Obs[];
export type Who = "paper" | "sniper" | "sniper2" | "spicy" | "market" | "amalgam";

export interface Snapshot {
  /** `${who}:${mode}:${ticker}:${at}` */
  id: string;
  who: Who;
  mode: "paper" | "live";
  at: number;
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  price: number;
  contracts: number;
  secsLeft: number;
  openMs: number;
  closeMs: number;
  /** The line: the chart feed's opening-minute average. */
  target: number;
  /** One "one-minute move" of this coin, in its own price. */
  unit: number;
  /** Every 10 seconds from the open to the close: (price - line) / unit. Positive = above the line (YES side). */
  path: (number | null)[];
  /** The other coins' average move over the same seconds (each in its own one-minute moves), lined up with `path` at the moment of the buy. */
  market: (number | null)[];
  sale: { at: number; price: number; kind: "stop-loss" | "take-profit" | "sold" } | null;
  result: "yes" | "no" | null;
  /** Whether the call (its side) matched the window's result. */
  won: boolean | null;
  /** What the buy actually made, a sale counted at its sale price. */
  pnlUsd: number | null;
  /** What it would have made held to the end. */
  holdUsd: number | null;
  f: {
    /** Distance from the line at the buy, toward its own side, in one-minute moves. */
    favNow: number | null;
    /** The coin's move over the 5 minutes before the buy, toward its side, in standard deviations of a 5-minute move. */
    own5m: number | null;
    /** How many of the other coins made a move of 1.5+ standard deviations the same way over those 5 minutes, out of how many were known. */
    broad: number;
    broadOf: number;
    agree: number | null;
    /** The 3-minute pattern model's chance for its side, when recorded. */
    patModel: number | null;
  };
}

export interface SnapInput {
  who: Who;
  mode: "paper" | "live";
  at: number;
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  price: number;
  contracts: number;
  secsLeft: number;
  openMs: number;
  closeMs: number;
  result: "yes" | "no" | null;
  pnlUsd: number | null;
  holdUsd: number | null;
  sale: Snapshot["sale"];
  agree: number | null;
  patModel: number | null;
}

const STEP = 10_000;
/** A sharp move its way: the coin moved 1.5+ standard deviations toward its side in the 5 minutes before the buy. */
export const SHARP_SD = 1.5;
/** A market-wide move: 3+ other coins made such a move the same way at the same time. */
export const BROAD_MIN = 3;
const r2 = (x: number) => Math.round(x * 100) / 100;

/** The value at (or just before) t, from observations sorted by time; null if the nearest one is more than 5 s older. */
function valueAt(obs: Obs[], t: number): number | null {
  let lo = 0, hi = obs.length - 1;
  if (hi < 0 || obs[0].t > t) return null;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (obs[m].t <= t) lo = m;
    else hi = m - 1;
  }
  return t - obs[lo].t > 5000 ? null : obs[lo].v;
}

/** The coin's typical one-minute move before `t`: the RMS of 60-second changes over the 25 minutes that end 5 minutes before it. */
export function minuteMove(slice: Slicer, t: number): number | null {
  const obs = slice(t - 1_800_000, t - 300_000);
  if (obs.length < 300) return null;
  let n = 0, sq = 0;
  for (let u = t - 1_740_000; u <= t - 300_000; u += 10_000) {
    const a = valueAt(obs, u - 60_000), b = valueAt(obs, u);
    if (a === null || b === null) continue;
    n++;
    sq += (b - a) ** 2;
  }
  return n > 20 && sq > 0 ? Math.sqrt(sq / n) : null;
}

/** The move over the 5 minutes before `t`, in standard deviations of a 5-minute move (positive = up). */
function move5(slice: Slicer, t: number, unit: number): number | null {
  const obs = slice(t - 310_000, t + 1);
  const a = valueAt(obs, t - 300_000), b = valueAt(obs, t);
  return a === null || b === null ? null : (b - a) / (unit * Math.sqrt(5));
}

/**
 * The whole saved feed of one coin (its obs-<coin>.jsonl file) as a slicer, for trades older than the 72 hours kept in memory. Read once, held in
 * two number arrays (sorted by time if the file is not), and dropped when the caller lets go of it.
 */
export async function diskSlicer(path: string): Promise<Slicer | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  let T = new Float64Array(lines.length);
  let V = new Float64Array(lines.length);
  let n = 0, sorted = true;
  for (const line of lines) {
    const i = line.indexOf(",");
    if (i < 0) continue;
    const t = Number(line.slice(0, i)), v = Number(line.slice(i + 1));
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    if (n && t < T[n - 1]) sorted = false;
    T[n] = t;
    V[n] = v;
    n++;
  }
  if (!sorted) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => T[a] - T[b]);
    const T2 = new Float64Array(n), V2 = new Float64Array(n);
    order.forEach((j, i) => { T2[i] = T[j]; V2[i] = V[j]; });
    T = T2;
    V = V2;
  }
  const lower = (x: number) => {
    let lo = 0, hi = n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (T[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  return (from, to) => {
    const out: Obs[] = [];
    for (let i = lower(from); i < n && T[i] <= to; i++) out.push({ t: T[i], v: V[i] });
    return out;
  };
}

/**
 * The warning sign right now, for a buy of `side` on `asset`: the coin's move over the last 5 minutes toward that side (in standard deviations of a
 * 5-minute move) and how many other coins made a move of 1.5+ the same way. Each coin is read at its own latest observation (the feed lags a little).
 */
export function signAt(sliceOf: (asset: string) => Slicer | null, assets: string[], asset: string, side: "YES" | "NO", at: number) {
  const latest = (sl: Slicer) => {
    const tail = sl(at - 30_000, at);
    return tail.length ? tail[tail.length - 1].t : null;
  };
  const s = sliceOf(asset);
  if (!s) return null;
  const t = latest(s);
  const unit = t === null ? null : minuteMove(s, t);
  if (t === null || !unit) return null;
  const dir = side === "YES" ? 1 : -1;
  const m = move5(s, t, unit);
  let broad = 0, broadOf = 0;
  for (const a of assets) {
    if (a === asset) continue;
    const sa = sliceOf(a);
    if (!sa) continue;
    const ta = latest(sa);
    const ua = ta === null ? null : minuteMove(sa, ta);
    if (ta === null || !ua) continue;
    const ma = move5(sa, ta, ua);
    if (ma === null) continue;
    broadOf++;
    if (dir * ma >= SHARP_SD) broad++;
  }
  const own5m = m === null ? null : Math.round(dir * m * 100) / 100;
  return { own5m, broad, broadOf, sign: (own5m ?? 0) >= SHARP_SD || broad >= BROAD_MIN };
}

export const snapId = (who: Who, mode: string, ticker: string, at: number) => `${who}:${mode}:${ticker}:${at}`;
export const isSharp = (s: Pick<Snapshot, "f">) => (s.f.own5m ?? 0) >= SHARP_SD;
export const isBroad = (s: Pick<Snapshot, "f">) => s.f.broad >= BROAD_MIN;
export const isSignature = (s: Pick<Snapshot, "f">) => isSharp(s) || isBroad(s);

/** Build the snapshot of one finished buy from the price feeds. Null if the feed does not cover its window. */
export function buildSnapshot(inp: SnapInput, sliceOf: (asset: string) => Slicer | null, assets: string[]): Snapshot | null {
  const s = sliceOf(inp.asset);
  if (!s) return null;
  const open = s(inp.openMs - 59_000, inp.openMs);
  if (open.length < 30) return null;
  const target = open.reduce((a, o) => a + o.v, 0) / open.length;
  const unit = minuteMove(s, inp.at);
  if (!unit) return null;
  const all = s(inp.openMs - 60_000, inp.closeMs + 1000);
  const n = Math.round((inp.closeMs - inp.openMs) / STEP);
  const path: (number | null)[] = [];
  for (let i = 0; i <= n; i++) {
    const v = valueAt(all, inp.openMs + i * STEP);
    path.push(v === null ? null : r2((v - target) / unit));
  }
  if (path.filter((x) => x !== null).length < n * 0.6) return null;
  const dir = inp.side === "YES" ? 1 : -1;
  const pBuy = valueAt(all, inp.at);
  const own = move5(s, inp.at, unit);
  const at0 = pBuy === null ? null : (pBuy - target) / unit;
  // the rest of the market, lined up with this coin at the buy
  const acc = new Array<number>(n + 1).fill(0);
  const cnt = new Array<number>(n + 1).fill(0);
  let broad = 0, broadOf = 0;
  for (const a of assets) {
    if (a === inp.asset) continue;
    const sa = sliceOf(a);
    if (!sa) continue;
    const ua = minuteMove(sa, inp.at);
    if (!ua) continue;
    const m = move5(sa, inp.at, ua);
    if (m !== null) {
      broadOf++;
      if (dir * m >= SHARP_SD) broad++;
    }
    const arr = sa(inp.openMs - 1000, inp.closeMs + 1000);
    const pa = valueAt(arr, inp.at);
    if (pa === null) continue;
    for (let i = 0; i <= n; i++) {
      const v = valueAt(arr, inp.openMs + i * STEP);
      if (v === null) continue;
      acc[i] += (v - pa) / ua;
      cnt[i]++;
    }
  }
  const market = acc.map((x, i) => (cnt[i] && at0 !== null ? r2(at0 + x / cnt[i]) : null));
  return {
    id: snapId(inp.who, inp.mode, inp.ticker, inp.at),
    who: inp.who,
    mode: inp.mode,
    at: inp.at,
    asset: inp.asset,
    ticker: inp.ticker,
    side: inp.side,
    price: inp.price,
    contracts: inp.contracts,
    secsLeft: inp.secsLeft,
    openMs: inp.openMs,
    closeMs: inp.closeMs,
    target,
    unit,
    path,
    market,
    sale: inp.sale,
    result: inp.result,
    won: inp.result ? (inp.result === "yes") === (inp.side === "YES") : null,
    pnlUsd: inp.pnlUsd,
    holdUsd: inp.holdUsd,
    f: { favNow: at0 === null ? null : r2(dir * at0), own5m: own === null ? null : r2(dir * own), broad, broadOf, agree: inp.agree, patModel: inp.patModel },
  };
}

const buyIdx = (s: Snapshot) => Math.max(0, Math.min(s.path.length - 1, Math.round((s.at - s.openMs) / STEP)));
/** The 5 minutes before the buy, seen from its own side and measured from where it bought (so a YES and a NO can be compared). */
function shape(s: Snapshot): number[] {
  const dir = s.side === "YES" ? 1 : -1;
  const b = buyIdx(s);
  const base = s.path[b];
  const out: number[] = [];
  for (let j = 30; j >= 1; j--) {
    const v = s.path[b - j];
    out.push(v == null || base == null ? 0 : dir * (v - base));
  }
  return out;
}
/** How different two buys looked when they were made (0 = identical): time left, price, distance from the line, the last 5 minutes, the rest of the market. */
function distance(a: Snapshot, b: Snapshot): number {
  const sa = shape(a), sb = shape(b);
  let sq = 0;
  for (let i = 0; i < sa.length; i++) sq += (sa[i] - sb[i]) ** 2;
  const frac = (s: Snapshot) => (s.f.broadOf ? s.f.broad / s.f.broadOf : 0);
  return Math.abs(a.secsLeft - b.secsLeft) / 120 + Math.abs(a.price - b.price) * 25 + Math.abs((a.f.favNow ?? 0) - (b.f.favNow ?? 0)) / 2 + Math.abs((a.f.own5m ?? 0) - (b.f.own5m ?? 0)) / 1.5 + Math.abs(frac(a) - frac(b)) * 2 + Math.sqrt(sq / sa.length) / 2;
}

const posKey = (s: Snapshot) => `${s.who}:${s.mode}:${s.ticker}:${s.side}`;
/** Win rate a price needs to break even, Kalshi's fee included (about 0.4¢ a contract near these prices). */
const needs = (price: number) => Math.min(1, price + 0.004);

export interface Tally {
  n: number;
  won: number;
  winRate: number | null;
  /** The win rate the prices paid need to break even. */
  needs: number | null;
  pnlUsd: number;
  /** How many were sold early by their stop-loss (the call can be right and the trade still lose). */
  stopped: number;
}

export class SnapshotStore {
  private map = new Map<string, Snapshot>();
  private failed = new Map<string, number>();
  private file: string | null;

  constructor(file: string | null) {
    this.file = file;
    if (!file || !existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line) as Snapshot;
        if (s?.id) this.map.set(s.id, s);
      } catch {}
    }
  }

  get size() {
    return this.map.size;
  }
  has(id: string) {
    return this.map.has(id);
  }
  get(id: string) {
    return this.map.get(id);
  }
  all(): Snapshot[] {
    return [...this.map.values()];
  }
  /** Snapshots taken while some coins' feeds were still loading saw too few other coins: forget them so they are taken again. */
  dropIncomplete(minOthers: number): number {
    let n = 0;
    for (const [id, s] of this.map) {
      if (s.f.broadOf >= minOthers) continue;
      this.map.delete(id);
      n++;
    }
    return n;
  }

  /** A buy whose feed did not cover its window is tried again only every 10 minutes. */
  shouldTry(id: string, now: number) {
    const f = this.failed.get(id);
    return f === undefined || now - f > 600_000;
  }
  markFailed(id: string, now: number) {
    this.failed.set(id, now);
  }

  add(s: Snapshot) {
    this.map.set(s.id, s);
    this.failed.delete(s.id);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, JSON.stringify(s) + "\n");
    } catch {}
  }

  /** One row per position (top-ups of the same market and side merged into the first buy, their profit added up). */
  private positions(list: Snapshot[]): { s: Snapshot; pnl: number }[] {
    const by = new Map<string, { s: Snapshot; pnl: number }>();
    for (const s of [...list].sort((a, b) => a.at - b.at)) {
      const k = posKey(s);
      const p = by.get(k);
      const v = s.pnlUsd ?? s.holdUsd ?? 0;
      if (p) p.pnl += v;
      else by.set(k, { s, pnl: v });
    }
    return [...by.values()];
  }

  private tally(rows: { s: Snapshot; pnl: number }[]): Tally {
    const n = rows.length;
    const won = rows.filter((r) => r.s.won).length;
    return { n, won, winRate: n ? won / n : null, needs: n ? rows.reduce((a, r) => a + needs(r.s.price), 0) / n : null, pnlUsd: rows.reduce((a, r) => a + r.pnl, 0), stopped: rows.filter((r) => r.s.sale?.kind === "stop-loss").length };
  }

  /** A trader's past late, high-price setups that showed the warning sign (first buy of each position, oldest first): the start of its gate's record. */
  gateHistory(who: Who, lateSecs = 180, highPrice = 0.88) {
    const first = new Map<string, Snapshot>();
    for (const s of [...this.map.values()].sort((a, b) => a.at - b.at)) {
      if (s.who !== who || s.won === null) continue;
      const k = posKey(s);
      if (!first.has(k)) first.set(k, s);
    }
    return [...first.values()]
      .filter((s) => s.secsLeft <= lateSecs && s.price >= highPrice && isSignature(s))
      .map((s) => ({ at: s.at, asset: s.asset, ticker: s.ticker, side: s.side, price: s.price, closeMs: s.closeMs, own5m: s.f.own5m, broad: s.f.broad, broadOf: s.f.broadOf, bought: true, won: !!s.won, source: "history" as const }));
  }

  /** The past buys that looked most like this one when they were made (other windows only, one per position), and how they turned out. */
  similar(id: string, k = 12) {
    const base = this.map.get(id);
    if (!base) return null;
    const best = new Map<string, { s: Snapshot; d: number }>();
    for (const s of this.map.values()) {
      if (s.id === id || s.won === null || (s.closeMs === base.closeMs && s.asset === base.asset)) continue;
      const d = distance(base, s);
      const key = posKey(s);
      const cur = best.get(key);
      if (!cur || d < cur.d) best.set(key, { s, d });
    }
    const top = [...best.values()].sort((a, b) => a.d - b.d).slice(0, k);
    return { base, similar: top.map((x) => ({ ...x.s, distance: Math.round(x.d * 100) / 100 })), summary: this.tally(top.map((x) => ({ s: x.s, pnl: x.s.pnlUsd ?? x.s.holdUsd ?? 0 }))) };
  }

  /** The late, high-price buys (last 3 minutes, 88¢+): how they did, with and without the warning sign, over all the data and over the last two days. */
  study(now: number) {
    const late = this.positions(this.all().filter((s) => s.won !== null && s.secsLeft <= 180 && s.price >= 0.88));
    const split = (rows: typeof late) => ({ all: this.tally(rows), sharp: this.tally(rows.filter((r) => isSignature(r.s))), rest: this.tally(rows.filter((r) => !isSignature(r.s))) });
    const recent = late.filter((r) => r.s.at >= now - 48 * 3600_000);
    return {
      rule: { sharpSd: SHARP_SD, broadMin: BROAD_MIN },
      overall: split(late),
      recent: split(recent),
      earlier: split(late.filter((r) => r.s.at < now - 48 * 3600_000)),
      losses: late.filter((r) => !r.s.won).sort((a, b) => b.s.at - a.s.at).slice(0, 30).map((r) => r.s),
      sharpLosses: late.filter((r) => !r.s.won && isSignature(r.s)).length,
      totalSnapshots: this.map.size,
    };
  }
}
