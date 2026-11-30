import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";
import type { Snapshot } from "../analysis/snapshots.ts";

/**
 * More ways for a trader to learn from its own bets (one Insights per trader, kept in insights-<trader>.json):
 *
 *  6. FROM THE OTHER TRADERS. Every buy remembers what each other trader thought of the same market at that moment: would it buy it too, would it
 *     buy the other side, or would it refuse it, and at which of its checks. Once the bet is settled, each "refusal" is scored: a refusal before a
 *     loss would have saved money, one before a win would have cost it. A refusal that has clearly been saving money on THIS trader's bets is
 *     borrowed: from then on this trader does not buy what that trader refuses for that reason. A borrowed check keeps being scored on the bets
 *     it blocks, and is dropped again if those bets would have paid.
 *  1. FROM THE BETS IT DID NOT MAKE. Every market one of its own checks refused (with a side and a price) is scored as if it had been bought. A
 *     check that keeps refusing winners is loosened where it has a setting (the Snipers' required chance and distance); every check's record is
 *     shown either way.
 *  2. ITS OWN MODEL. A small logistic model, fitted only on this trader's own settled bets (the model's chance, the price, time left, distance
 *     from the line, agreement, hour of day), says how often bets like the one at hand have really won. Once it predicts better than a flat rate
 *     on bets it was not fitted on, a bet it gives less than the price needs is skipped.
 *  3. WHEN TO ENTER. From the chart of each past buy (its snapshot), it replays waiting 30, 60 or 120 seconds before buying: would the setup still
 *     have been there, and would that have paid more? Where waiting clearly paid, a new setup must hold that long before it buys.
 *  5. HOW MUCH TO BET. Its record by how sure it was: where bets at a confidence have been losing money, the stake there shrinks (down to a
 *     quarter); where they have been paying, it grows a little (up to 1.5x). A short record barely moves it.
 */
export type Side = "YES" | "NO";
export interface Feats {
  /** The chance the trader gave its side. */
  p: number;
  price: number;
  secs: number;
  /** Distance from the line toward its side, in model standard deviations (null when unknown). */
  fav: number | null;
  /** How many of the four short-horizon models agreed (null when unknown). */
  agree: number | null;
  /** Hour of day, New York time (0-23). */
  hour: number;
}
export interface PeerView {
  peer: string;
  /** It would buy (or already holds) the same side. */
  agree: boolean;
  /** It would buy (or holds) the other side. */
  opposite: boolean;
  /** Where its decision stopped when it refused (null when unknown). */
  step: string | null;
  reason: string;
}
export interface BuyRec {
  id: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: Side;
  price: number;
  contracts: number;
  closeMs: number;
  feats: Feats;
  peers: PeerView[];
  won?: boolean;
  source: "history" | "live";
}
export interface BlockRec {
  at: number;
  asset: string;
  ticker: string;
  side: Side;
  price: number;
  step: string;
  closeMs: number;
  won?: boolean;
  source: "live";
}
interface LogLine {
  at: number;
  kind: "borrow" | "drop" | "loosen" | "model" | "stake" | "delay" | "seed";
  text: string;
}
interface Saved {
  version: 1;
  seeded: boolean;
  buys: BuyRec[];
  blocks: BlockRec[];
  borrowed: string[];
  loosenedAt: Record<string, number>;
  delays: Record<string, { d: number; n: number; gain: number }>;
  log: LogLine[];
}

const BUYS_MAX = 3000;
const BLOCKS_MAX = 4000;
/** Steps that are about the situation, not a judgment about the bet: never borrowed, never loosened. */
export const STRUCTURAL = new Set(["data", "clock", "book", "done", "holding", "cash", "fresh", "dip", "time-left", "chart", "confirm", "brain"]);
export const PEER_MIN = 12;
export const PEER_T_BORROW = 1.5;
export const PEER_T_DROP = 0.5;
export const PEER_MAX_COVER = 0.6;
export const CHECK_MIN = 15;
export const MODEL_MIN = 150;
export const STAKE_MIN = 15;
export const STAKE_BUCKETS: [number, number][] = [[0, 0.8], [0.8, 0.9], [0.9, 0.95], [0.95, 0.98], [0.98, 1.01]];
export const DELAYS = [0, 30, 60, 120];

/** Kalshi's fee per contract near a price (before its rounding up per order). */
export const feeOf = (p: number) => 0.07 * p * (1 - p);
/** Return on the money put in (price + fee) of a bet held to the end. */
export const roiOf = (won: boolean, price: number) => ((won ? 1 : 0) - price - feeOf(price)) / Math.max(0.01, price + feeOf(price));
/** What one contract would have made, held to the end. */
export const perContract = (won: boolean, price: number) => (won ? 1 - price : -price) - feeOf(price);

function meanSd(v: number[]) {
  const n = v.length;
  if (!n) return { n, mean: 0, sd: 0, t: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? mean / (sd / Math.sqrt(n)) : mean > 0 ? 9 : mean < 0 ? -9 : 0;
  return { n, mean, sd, t };
}
const pct = (x: number) => `${Math.round(x * 100)}%`;
const cents = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}¢`;

// ---- 2: its own logistic model
const FEATURE_NAMES = ["bias", "the model's chance (log-odds)", "price paid", "time left", "distance from the line", "distance unknown", "models agreeing", "hour (sin)", "hour (cos)"];
function vec(f: Feats): number[] {
  const p = Math.min(0.99, Math.max(0.01, f.p));
  const h = (2 * Math.PI * f.hour) / 24;
  return [1, Math.log(p / (1 - p)) / 4, f.price, Math.min(900, f.secs) / 900, f.fav === null ? 0 : Math.max(-6, Math.min(6, f.fav)) / 6, f.fav === null ? 1 : 0, f.agree === null ? 0.5 : f.agree / 4, Math.sin(h), Math.cos(h)];
}
const sig = (z: number) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
/** Solve A x = b (small, symmetric positive definite) by Gaussian elimination with partial pivoting. */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}
/** Ridge logistic regression by Newton steps (exact for a handful of features; a small penalty keeps it from running away on separable data). */
function fit(rows: { x: number[]; y: number }[], iters = 25, l2 = 0.5): number[] {
  const k = rows[0]?.x.length ?? 0;
  let w = new Array<number>(k).fill(0);
  if (!rows.length) return w;
  for (let it = 0; it < iters; it++) {
    const g = new Array<number>(k).fill(0);
    const H = Array.from({ length: k }, () => new Array<number>(k).fill(0));
    for (const r of rows) {
      const p = sig(r.x.reduce((a, xi, i) => a + xi * w[i], 0));
      const e = r.y - p;
      const v = p * (1 - p);
      for (let i = 0; i < k; i++) {
        g[i] += e * r.x[i];
        for (let j = i; j < k; j++) H[i][j] += v * r.x[i] * r.x[j];
      }
    }
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < i; j++) H[i][j] = H[j][i];
      if (i) {
        H[i][i] += l2;
        g[i] -= l2 * w[i];
      }
    }
    const step = solve(H, g);
    if (!step) break;
    w = w.map((wi, i) => wi + step[i]);
    if (Math.max(...step.map(Math.abs)) < 1e-6) break;
  }
  return w;
}
const logloss = (rows: { x: number[]; y: number }[], pr: (x: number[]) => number) =>
  rows.reduce((a, r) => {
    const p = Math.min(0.999, Math.max(0.001, pr(r.x)));
    return a - (r.y ? Math.log(p) : Math.log(1 - p));
  }, 0) / Math.max(1, rows.length);

export class Insights {
  readonly name: string;
  seeded = false;
  buys: BuyRec[] = [];
  blocks: BlockRec[] = [];
  borrowed = new Set<string>();
  loosenedAt: Record<string, number> = {};
  delays: Record<string, { d: number; n: number; gain: number }> = {};
  log: LogLine[] = [];
  model: { active: boolean; n: number; w: number[]; trainedAt: number; ll: number | null; base: number | null; rate: number | null; settled: number; vetoTest: { n: number; usd: number } | null } = { active: false, n: 0, w: [], trainedAt: 0, ll: null, base: null, rate: null, settled: -1, vetoTest: null };
  /** The trader's own knob for a check (the Snipers' required chance and distance): returns what changed, or null when it is at its limit or has none. */
  loosen: ((step: string) => string | null) | null = null;
  /** Names of the other traders, for the words. */
  names: Record<string, string> = {};
  private file: string | null;
  private now: () => number;
  private dirty = false;

  constructor(file: string | null, name: string, now: () => number = Date.now) {
    this.file = file;
    this.name = name;
    this.now = now;
    if (!file) return;
    const r = readJsonSafe<Saved>(file);
    if (!r || r.value?.version !== 1) return;
    const v = r.value;
    this.seeded = !!v.seeded;
    this.buys = v.buys ?? [];
    this.blocks = v.blocks ?? [];
    this.borrowed = new Set(v.borrowed ?? []);
    this.loosenedAt = v.loosenedAt ?? {};
    this.delays = v.delays ?? {};
    this.log = v.log ?? [];
    // the model is not saved: fit it again from the saved bets
    if (this.seeded) this.train(true);
  }

  save() {
    this.dirty = false;
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ version: 1, seeded: this.seeded, buys: this.buys.slice(-BUYS_MAX), blocks: this.blocks.slice(-BLOCKS_MAX), borrowed: [...this.borrowed], loosenedAt: this.loosenedAt, delays: this.delays, log: this.log.slice(-80) } satisfies Saved));
    } catch {}
  }
  private note(kind: LogLine["kind"], text: string) {
    this.log.push({ at: this.now(), kind, text });
    if (this.log.length > 120) this.log.splice(0, this.log.length - 80);
  }
  peerName(p: string) {
    return this.names[p] ?? p;
  }

  /** Start from the trader's settled past bets (oldest first), with what the other traders bought in the same windows. Done once. */
  seed(buys: BuyRec[]) {
    if (this.seeded) return;
    const have = new Set(this.buys.map((b) => b.id));
    this.buys = [...buys.filter((b) => !have.has(b.id)), ...this.buys].sort((a, b) => a.at - b.at).slice(-BUYS_MAX);
    this.seeded = true;
    this.note("seed", `read ${buys.length} of its past bets (with what the other traders bought in the same windows)`);
    this.learn(true);
    this.save();
  }

  addBuy(b: BuyRec) {
    if (this.buys.some((x) => x.id === b.id)) return;
    this.buys.push(b);
    if (this.buys.length > BUYS_MAX + 200) this.buys.splice(0, this.buys.length - BUYS_MAX);
    this.save();
  }
  /** A market one of its checks refused (one per market, side and check): scored once its window has a result. */
  addBlock(b: BlockRec) {
    if (!(b.price > 0 && b.price < 1)) return;
    if (this.blocks.some((x) => x.ticker === b.ticker && x.side === b.side && x.step === b.step)) return;
    this.blocks.push(b);
    if (this.blocks.length > BLOCKS_MAX + 300) this.blocks.splice(0, this.blocks.length - BLOCKS_MAX);
    this.dirty = true;
  }

  /** Score what has a result now, then learn again (the model at most every 10 minutes). */
  tick(now: number, resultOf: (ticker: string) => "yes" | "no" | null) {
    let changed = false;
    for (const b of this.buys) {
      if (b.won !== undefined || now < b.closeMs) continue;
      const r = resultOf(b.ticker);
      if (r) {
        b.won = (r === "yes") === (b.side === "YES");
        changed = true;
      }
    }
    for (const b of this.blocks) {
      if (b.won !== undefined || now < b.closeMs) continue;
      const r = resultOf(b.ticker);
      if (r) {
        b.won = (r === "yes") === (b.side === "YES");
        changed = true;
      }
    }
    // unscored ones whose result never came are dropped after a day
    const old = now - 86_400_000;
    const nb = this.blocks.length;
    this.blocks = this.blocks.filter((b) => b.won !== undefined || b.closeMs > old);
    if (this.blocks.length !== nb) changed = true;
    if (changed) this.learn(false);
    if (changed || this.dirty) this.save();
  }

  private learn(first: boolean) {
    this.decidePeers(first);
    this.decideChecks();
    const settled = this.buys.filter((b) => b.won !== undefined).length;
    if (settled !== this.model.settled && (first || this.now() - this.model.trainedAt > 600_000)) this.train();
  }

  // ---- 6: the other traders' checks, scored on this trader's own bets
  peerUnits() {
    const settled = this.buys.filter((b) => b.won !== undefined && b.peers.length);
    const total = settled.length;
    const vals = new Map<string, number[]>();
    for (const b of settled) {
      const v = -roiOf(b.won!, b.price); // positive: refusing it would have saved money
      for (const pv of b.peers) {
        const units: string[] = [];
        if (!pv.agree) units.push(`${pv.peer}:any`);
        if (!pv.agree && pv.step && !STRUCTURAL.has(pv.step)) units.push(`${pv.peer}:${pv.step}`);
        if (pv.opposite) units.push(`${pv.peer}:opposite`);
        for (const u of units) (vals.get(u) ?? vals.set(u, []).get(u)!).push(v);
      }
    }
    // a borrowed check keeps being scored on the bets it blocks (positive mean there = it blocked winners)
    return [...vals.entries()].map(([unit, v]) => {
      const s = meanSd(v);
      const blocked = this.blocks.filter((b) => b.step === "peer:" + unit && b.won !== undefined).map((b) => perContract(b.won!, b.price));
      return { unit, ...s, cover: total ? v.length / total : 0, blocked: meanSd(blocked) };
    });
  }
  unitWords(unit: string) {
    const [peer, step] = unit.split(":");
    const who = this.peerName(peer);
    return step === "any" ? `only buy what ${who} would buy too` : step === "opposite" ? `do not buy what ${who} bets the other way` : `do not buy what ${who} refuses at its "${step}" check`;
  }
  private decidePeers(first: boolean) {
    for (const u of this.peerUnits()) {
      const words = this.unitWords(u.unit);
      const facts = `${u.n} of its bets, ${pct(u.cover)} of them; refusing them would have made ${cents(u.mean)} per dollar on average`;
      if (!this.borrowed.has(u.unit) && u.n >= PEER_MIN && u.mean > 0 && u.t > PEER_T_BORROW && u.cover <= PEER_MAX_COVER) {
        this.borrowed.add(u.unit);
        this.note("borrow", `borrowed: ${words} (${facts})`);
      } else if (this.borrowed.has(u.unit)) {
        const blockedWinners = u.blocked.n >= PEER_MIN && u.blocked.mean > 0 && u.blocked.t > PEER_T_BORROW;
        if (blockedWinners || u.t < PEER_T_DROP || u.cover > 0.75) {
          this.borrowed.delete(u.unit);
          this.note("drop", `dropped: ${words} (${blockedWinners ? `the ${u.blocked.n} bets it blocked would have made ${cents(u.blocked.mean)} a contract` : facts})`);
        }
      }
    }
    if (first) for (const u of this.borrowed) if (!this.peerUnits().some((x) => x.unit === u)) this.borrowed.delete(u);
  }

  // ---- 1: its own checks, scored on the bets they refused
  checkCards() {
    const by = new Map<string, number[]>();
    for (const b of this.blocks) if (b.won !== undefined) (by.get(b.step) ?? by.set(b.step, []).get(b.step)!).push(perContract(b.won, b.price));
    return [...by.entries()].map(([step, v]) => ({ step, ...meanSd(v) })).sort((a, b) => b.n - a.n);
  }
  private decideChecks() {
    if (!this.loosen) return;
    for (const c of this.checkCards()) {
      if (c.step.startsWith("peer:") || c.step === "model") continue;
      const since = c.n - (this.loosenedAt[c.step] ?? 0);
      if (since < CHECK_MIN || !(c.mean > 0 && c.t > PEER_T_BORROW)) continue;
      const what = this.loosen(c.step);
      this.loosenedAt[c.step] = c.n;
      if (what) this.note("loosen", `its "${c.step}" check refused ${c.n} bets that would have made ${cents(c.mean)} a contract on average: ${what}`);
    }
  }

  // ---- 2: its own model
  private train(quiet = false) {
    const rows = this.buys.filter((b) => b.won !== undefined).map((b) => ({ x: vec(b.feats), y: b.won ? 1 : 0, at: b.at, price: b.price }));
    rows.sort((a, b) => a.at - b.at);
    const n = rows.length;
    const was = this.model.active;
    this.model = { ...this.model, n, settled: n, trainedAt: this.now() };
    if (n < MODEL_MIN) {
      this.model.active = false;
      return;
    }
    // judged on the last quarter, fitted on the rest; then refitted on everything for use
    const cut = Math.floor(n * 0.75);
    const tr = rows.slice(0, cut), te = rows.slice(cut);
    const w0 = fit(tr);
    const rate = tr.reduce((a, r) => a + r.y, 0) / tr.length;
    const ll = logloss(te, (x) => sig(x.reduce((a, xi, i) => a + xi * w0[i], 0)));
    const base = logloss(te, () => rate);
    // and it must pay: on those same unseen bets, the ones it would have vetoed must have lost money, and there must be a few of them
    const vetoed = te.filter((r) => sig(r.x.reduce((a, xi, i) => a + xi * w0[i], 0)) < r.price + feeOf(r.price) - 0.02);
    const vetoUsd = vetoed.reduce((a, r) => a + perContract(r.y === 1, r.price), 0);
    const active = ll < base * 0.99 && vetoed.length >= 5 && vetoUsd < 0;
    this.model = { active, n, w: fit(rows), trainedAt: this.now(), ll, base, rate: rows.reduce((a, r) => a + r.y, 0) / n, settled: n, vetoTest: { n: vetoed.length, usd: vetoUsd } };
    if (active !== was && !quiet) this.note("model", active ? `its own model now predicts its bets better than a flat win rate (on bets it was not fitted on: ${ll.toFixed(3)} vs ${base.toFixed(3)}), and the ${vetoed.length} of those it would have skipped lost ${cents(vetoUsd)} a contract in all; it skips bets it gives less than the price needs` : `its own model no longer beats a flat win rate (${ll.toFixed(3)} vs ${base.toFixed(3)}): it does not veto bets`);
  }
  predict(f: Feats): number | null {
    if (!this.model.w.length) return null;
    const x = vec(f);
    return sig(x.reduce((a, xi, i) => a + xi * this.model.w[i], 0));
  }
  /** Skip this bet? Only while the model beats a flat rate, and only when it gives the bet clearly less than the price needs. */
  modelVeto(f: Feats, price: number): { p: number; need: number } | null {
    if (!this.model.active) return null;
    const p = this.predict(f);
    const need = price + feeOf(price);
    return p !== null && p < need - 0.02 ? { p, need } : null;
  }

  // ---- 5: how much to bet, by how sure it was
  stakeCards() {
    const settled = this.buys.filter((b) => b.won !== undefined);
    return STAKE_BUCKETS.map(([lo, hi]) => {
      const v = settled.filter((b) => b.feats.p >= lo && b.feats.p < hi).map((b) => roiOf(b.won!, b.price));
      const s = meanSd(v);
      const raw = Math.min(1.5, Math.max(0.25, 1 + 4 * s.mean));
      const m = s.n >= STAKE_MIN ? Math.round((1 + ((raw - 1) * s.n) / (s.n + 30)) * 100) / 100 : 1;
      return { lo, hi, ...s, m };
    });
  }
  stakeMult(p: number) {
    const c = this.stakeCards().find((b) => p >= b.lo && p < b.hi);
    return c ?? { lo: 0, hi: 1, n: 0, mean: 0, sd: 0, t: 0, m: 1 };
  }

  // ---- 3: when to enter, from the charts of its past buys
  static bucketOf(favNow: number | null, own5m: number | null) {
    return (own5m ?? 0) >= 1.5 ? "sharp" : favNow !== null && favNow < 1.5 ? "close" : "clear";
  }
  learnDelays(snaps: Snapshot[]) {
    const by: Record<string, number[][]> = { sharp: [], close: [], clear: [] };
    for (const s of snaps) {
      if (s.won === null || s.sale || !(s.price > 0 && s.price < 1)) continue;
      const dir = s.side === "YES" ? 1 : -1;
      const b = Math.max(0, Math.min(s.path.length - 1, Math.floor((s.at - s.openMs) / 10_000)));
      const held = perContract(s.won, s.price);
      const row = DELAYS.map((d) => {
        if (!d) return held;
        const j = b + d / 10;
        const v = j < s.path.length - 1 ? s.path[j] : null;
        return v !== null && v !== undefined && dir * v > 0 ? held : 0; // still on its side after waiting: same bet; otherwise not bought
      });
      by[Insights.bucketOf(s.f.favNow, s.f.own5m)].push(row);
    }
    const before = JSON.stringify(this.delays);
    for (const [k, rows] of Object.entries(by)) {
      const n = rows.length;
      if (n < 20) continue;
      const avg = DELAYS.map((_, i) => rows.reduce((a, r) => a + r[i], 0) / n);
      let best = 0;
      for (let i = 1; i < DELAYS.length; i++) if (avg[i] > avg[best]) best = i;
      const gain = avg[best] - avg[0];
      const d = gain >= 0.01 ? DELAYS[best] : 0;
      const prev = this.delays[k]?.d ?? 0;
      this.delays[k] = { d, n, gain: d ? gain : 0 };
      if (d !== prev) this.note("delay", d ? `${k === "sharp" ? "after a sharp move its way" : k === "close" ? "close to the line" : "clear of the line"}: a new setup must hold ${d} s before it buys (waiting would have made ${cents(gain)} a contract more over ${n} past buys)` : `${k}: it no longer waits before buying`);
    }
    if (JSON.stringify(this.delays) !== before) this.save();
  }
  delayFor(bucket: string) {
    return this.delays[bucket]?.d ?? 0;
  }

  status() {
    const peers = this.peerUnits()
      .map((u) => ({ unit: u.unit, peer: this.peerName(u.unit.split(":")[0]), step: u.unit.split(":")[1], n: u.n, mean: u.mean, t: u.t, cover: u.cover, borrowed: this.borrowed.has(u.unit), words: this.unitWords(u.unit), blocked: { n: u.blocked.n, mean: u.blocked.mean } }))
      .sort((a, b) => Number(b.borrowed) - Number(a.borrowed) || b.t - a.t);
    const settled = this.buys.filter((b) => b.won !== undefined).length;
    return {
      name: this.name,
      seeded: this.seeded,
      bets: { total: this.buys.length, settled, withPeers: this.buys.filter((b) => b.peers.length).length },
      peers,
      checks: this.checkCards(),
      model: { active: this.model.active, n: this.model.n, ll: this.model.ll, base: this.model.base, rate: this.model.rate, min: MODEL_MIN, vetoTest: this.model.vetoTest, weights: this.model.w.map((w, i) => ({ name: FEATURE_NAMES[i], w })) },
      stake: this.stakeCards(),
      delays: this.delays,
      rules: { peerMin: PEER_MIN, peerT: PEER_T_BORROW, peerCover: PEER_MAX_COVER, checkMin: CHECK_MIN, modelMin: MODEL_MIN, stakeMin: STAKE_MIN },
      log: this.log.slice(-20).reverse(),
    };
  }
}
