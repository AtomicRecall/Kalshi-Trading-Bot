import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { score, sigmoid, logit, fitLogistic, predictLogistic, type LogisticModel } from "../analysis/logistic.ts";
import { applyRules, buildReview, retireReason, ruleSignature, type Applied, type Cand, type EntryNote, type FeedStats, type PatternNote, type Review, type Rule } from "./playbook.ts";

import type { LocalResolution } from "./localResolve.ts";

export interface WindowInfo {
  asset: string;
  ticker: string;
  openMs: number;
  closeMs: number;
  /** Kalshi's published target for the window. */
  strikeOfficial: number | null;
}

export type { EntryNote, FeedStats, PatternNote, Review, Rule } from "./playbook.ts";

/**
 * Self-correction from real outcomes. Two things are learned, both from Kalshi's actual settlement of every 15-minute window:
 *  1. Calibration: when the model said 70%, how often did YES really happen? The signal probability is bent to match reality.
 *  2. Lessons: situations (price band, time left, edge or no edge, ...) where buying lost money, with statistical evidence. Those are skipped.
 * Every window is a lesson (not only the ones traded): a snapshot of the call is saved at checkpoints and later scored against the result.
 */

export type Side = "YES" | "NO";
export const CHECKPOINTS = [600, 300, 180, 90] as const;

export interface Snap {
  id: string;
  at: number;
  asset: string;
  ticker: string;
  closeMs: number;
  /** Seconds to close at the moment of the snapshot (one of CHECKPOINTS). */
  secs: number;
  /** The model's P(YES) before learned calibration. */
  rawP: number;
  /** The market's own P(YES) at that moment when its quotes were tight (the mid of a narrow bid/ask), else null. */
  mid?: number | null;
  side: Side | null;
  /** Average fill price of the leaned side at that moment, if it could be bought. */
  price: number | null;
  edgeClear: boolean;
  /** Distance of the price from the target in model standard deviations, positive = on the side the call leans to. */
  favSigma: number | null;
  /** How many of the four horizon models agree with the call (0-4). */
  agree: number;
  outcome?: "yes" | "no";
  /** official = Kalshi's result; local = our own reading of the feed, still waiting for Kalshi to confirm. */
  outcomeSource?: "official" | "local";
}

export interface TradeRec {
  id: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  closeMs: number;
  side: Side;
  contracts: number;
  avgPrice: number;
  feeUsd: number;
  tier: "confident" | "super" | "no-edge";
  winRaw: number;
  winCal: number;
  secs: number;
  favSigma: number | null;
  agree: number;
  /** Feed price at entry and the model's standard deviation of the final average, for judging how far it moved afterwards. */
  price0: number;
  sd: number;
  strikeGap: number | null;
  /** The order as planned, to compare with what really happened. */
  requested: number;
  limitPrice: number;
  plannedAvg: number;
  /** What it did, why, and the patterns it saw: written at the moment of the trade. */
  entry?: EntryNote;
  settled?: { result: "yes" | "no"; won: boolean; pnlUsd: number; finalFeed: number | null; moveSigma: number | null; source: "official" | "local"; confirmed: boolean; corrected?: boolean; localNote?: string };
  /** Written when the window settles: what happened, what did not go as planned, why, what to do next (and what was applied). */
  review?: Review;
}

export interface Shadow {
  ruleId: string;
  ticker: string;
  asset: string;
  side: Side;
  price: number;
  closeMs: number;
  done?: boolean;
}

type Event =
  | { k: "snap"; v: Snap }
  | { k: "trade"; v: TradeRec }
  | { k: "outcome"; ticker: string; result: "yes" | "no"; feed: FeedStats | null; at: number; finalFeed?: number | null; source?: "official" | "local"; note?: string }
  | { k: "window"; v: WindowInfo }
  | { k: "review"; id: string; review: Review }
  | { k: "rule"; v: Rule }
  | { k: "shadow"; v: Shadow }
  | { k: "shadowDone"; ruleId: string; ticker: string };

/**
 * Calibration map around the centre of the data: P = sigmoid(a * (logit(p) - m) + c).
 * Fitted by Newton's method with a ridge pulling the slope toward 1 (no change), then shrunk toward "no change" by how little data there is.
 * Centering keeps slope and intercept from fighting each other when the model's outputs sit in a narrow range.
 */
export interface CalMap {
  a: number;
  m: number;
  c: number;
  n: number;
}

function fitCal(ps: number[], ys: number[], ridge = 8): CalMap {
  const x = ps.map((p) => logit(Math.min(0.999, Math.max(0.001, p))));
  const n = x.length;
  const m = n ? x.reduce((a, b) => a + b, 0) / n : 0;
  let a = 1;
  let c = m;
  for (let it = 0; it < 30; it++) {
    let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (let i = 0; i < n; i++) {
      const xc = x[i] - m;
      const p = sigmoid(a * xc + c);
      const r = p - ys[i];
      const w = Math.max(p * (1 - p), 1e-6);
      g0 += r * xc;
      g1 += r;
      h00 += w * xc * xc;
      h01 += w * xc;
      h11 += w;
    }
    g0 += ridge * (a - 1);
    h00 += ridge;
    const det = h00 * h11 - h01 * h01 || 1e-12;
    const da = (g0 * h11 - g1 * h01) / det;
    const dc = (h00 * g1 - h01 * g0) / det;
    a -= da;
    c -= dc;
    if (Math.abs(da) + Math.abs(dc) < 1e-7) break;
  }
  const w = n / (n + 80);
  a = Math.max(0, Math.min(2, a));
  c = Math.max(-6, Math.min(6, c));
  return { a: 1 + (a - 1) * w, m, c: m + (c - m) * w, n };
}

const applyCal = (k: CalMap, p: number) => sigmoid(k.a * (logit(Math.min(0.999, Math.max(0.001, p))) - k.m) + k.c);

export interface Bucket {
  key: string;
  label: string;
  n: number;
  nEff: number;
  meanPnl: number;
  t: number;
  winRate: number;
  veto: boolean;
}

export interface LearnerOptions {
  path: string | null;
  now?: () => number;
  halfLifeMs?: number;
  minN?: number;
  vetoMean?: number;
  vetoT?: number;
}

const DAY = 86_400_000;
import { feePerContract } from "../kalshi/fees.ts";
import { settlementPrice, tradeProfit } from "../ledger/profit.ts";
export { feePerContract };

interface Row {
  at: number;
  asset: string;
  tier: "edge" | "no-edge";
  price: number;
  secs: number;
  fav: number | null;
  agree: number;
  pnl: number;
  w: number;
}

const bandPrice = (p: number) => (p < 0.5 ? "<50" : p < 0.7 ? "50-70" : p < 0.85 ? "70-85" : p < 0.95 ? "85-95" : "95+");
const bandSecs = (s: number) => (s >= 450 ? "10m" : s >= 240 ? "5m" : s >= 135 ? "3m" : "90s");
const bandFav = (f: number | null) => (f === null ? "?" : f < 0 ? "wrong-side" : f < 0.5 ? "close" : f < 1.5 ? "clear" : "far");
const bandAgree = (a: number) => (a <= 1 ? "split" : a === 2 ? "half" : "agree");

const LABELS: Record<string, string> = {
  "tier:edge": "buying when there was a clear price edge",
  "tier:no-edge": "buying with no price edge",
  "price:<50": "paying under 50¢",
  "price:50-70": "paying 50–70¢",
  "price:70-85": "paying 70–85¢",
  "price:85-95": "paying 85–95¢",
  "price:95+": "paying 95¢ or more",
  "secs:10m": "about 10 minutes before close",
  "secs:5m": "about 5 minutes before close",
  "secs:3m": "about 3 minutes before close",
  "secs:90s": "about 90 seconds before close",
  "fav:wrong-side": "when the price was on the wrong side of the target",
  "fav:close": "when the price was only just on the right side of the target",
  "fav:clear": "when the price was clearly on the right side of the target",
  "fav:far": "when the price was far on the right side of the target",
  "agree:split": "when the short-horizon models disagreed",
  "agree:half": "when the short-horizon models were split",
  "agree:agree": "when the short-horizon models agreed",
};

export interface CheckInput {
  asset: string;
  tier: "edge" | "no-edge";
  price: number;
  secs: number;
  favSigma: number | null;
  agree: number;
}

function keysFor(r: { asset: string; tier: "edge" | "no-edge"; price: number; secs: number; fav: number | null; agree: number }): string[] {
  const tier = r.tier;
  const price = bandPrice(r.price);
  return [`tier:${tier}`, `price:${price}`, `secs:${bandSecs(r.secs)}`, `fav:${bandFav(r.fav)}`, `agree:${bandAgree(r.agree)}`, `asset:${r.asset}`, `combo:${tier}|${price}`];
}

function labelFor(key: string): string {
  if (LABELS[key]) return LABELS[key];
  if (key.startsWith("asset:")) return `trading ${key.slice(6)}`;
  if (key.startsWith("combo:")) {
    const [tier, price] = key.slice(6).split("|");
    return `${LABELS["tier:" + tier]} while ${LABELS["price:" + price]}`;
  }
  return key;
}

export class Learner {
  snaps: Snap[] = [];
  trades: TradeRec[] = [];
  private opt: Required<Omit<LearnerOptions, "path">> & { path: string | null };
  private seen = new Set<string>();
  private cal = new Map<string, CalMap>();
  private pooled: CalMap = { a: 1, m: 0, c: 0, n: 0 };
  private buckets: Bucket[] = [];
  private dirty = true;
  private resolving = false;
  private lastTry = new Map<string, number>();
  rules: Rule[] = [];
  /** Windows we know the open/close times and target of (needed to settle them from our own feed). */
  windows = new Map<string, WindowInfo>();
  /** Tickers settled from our own reading that Kalshi has not yet confirmed. */
  private localOnly = new Set<string>();
  localChecks = { n: 0, agree: 0 };
  private shadows: Shadow[] = [];
  private ruleSeq = 0;
  private replaying = false;
  quality: { n: number; brierRaw: number; brierCal: number } | null = null;
  /** Model + market-price blend, learned from tight-market windows; used only if it beats the calibrated model on unseen windows. */
  private blend: { m: LogisticModel; w: number; n: number } | null = null;
  blendQuality: { n: number; brierCal: number; brierBlend: number; applied: boolean } | null = null;

  constructor(o: LearnerOptions) {
    this.opt = { path: o.path, now: o.now ?? Date.now, halfLifeMs: o.halfLifeMs ?? 3 * DAY, minN: o.minN ?? 12, vetoMean: o.vetoMean ?? -0.04, vetoT: o.vetoT ?? -2 };
    if (o.path) this.load();
  }

  private persist(e: Event) {
    if (!this.opt.path) return;
    try {
      mkdirSync(dirname(this.opt.path), { recursive: true });
      appendFileSync(this.opt.path, JSON.stringify(e) + "\n");
    } catch {}
  }

  /** What was read back from disk at start-up (so the page can show that nothing was lost). */
  loaded = { events: 0, bad: 0, rules: 0, trades: 0 };

  private load() {
    const p = this.opt.path!;
    if (!existsSync(p)) return;
    this.replaying = true;
    const reviews = new Map<string, Review>();
    const done = new Set<string>();
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Event;
        this.loaded.events++;
        if (e.k === "snap") {
          this.snaps.push(e.v);
          this.seen.add(e.v.id);
        } else if (e.k === "trade") this.trades.push(e.v);
        else if (e.k === "outcome") this.applyOutcome(e.ticker, e.result, e.feed ?? (e.finalFeed !== undefined ? { final: e.finalFeed, low: null, high: null } : null), false, false, e.source ?? "official", e.note);
        else if (e.k === "window") this.windows.set(e.v.ticker, e.v);
        else if (e.k === "review") reviews.set(e.id, e.review);
        else if (e.k === "rule") {
          const i = this.rules.findIndex((r) => r.id === e.v.id);
          if (i >= 0) this.rules[i] = e.v;
          else this.rules.push(e.v);
          this.ruleSeq = Math.max(this.ruleSeq, Number(e.v.id.replace(/\D/g, "")) || 0);
        } else if (e.k === "shadow") this.shadows.push(e.v);
        else if (e.k === "shadowDone") done.add(e.ruleId + "@" + e.ticker);
      } catch {
        this.loaded.bad++;
      }
    }
    this.loaded.rules = this.rules.length;
    this.loaded.trades = this.trades.length;
    for (const t of this.trades) if (reviews.has(t.id)) t.review = reviews.get(t.id);
    for (const sh of this.shadows) if (done.has(sh.ruleId + "@" + sh.ticker)) sh.done = true;
    this.replaying = false;
    const cut = this.opt.now() - 21 * DAY;
    this.snaps = this.snaps.filter((s) => s.at >= cut);
    this.trades = this.trades.filter((t) => t.at >= cut);
    this.shadows = this.shadows.filter((x) => x.closeMs >= cut);
    this.dirty = true;
  }

  recordSnap(s: Omit<Snap, "id" | "outcome">): boolean {
    const id = `${s.ticker}@${s.secs}`;
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    const v: Snap = { ...s, id };
    this.snaps.push(v);
    this.persist({ k: "snap", v });
    return true;
  }

  recordTrade(t: Omit<TradeRec, "id" | "requested" | "limitPrice" | "plannedAvg"> & Partial<Pick<TradeRec, "requested" | "limitPrice" | "plannedAvg">>): TradeRec {
    const v: TradeRec = { ...t, requested: t.requested ?? t.contracts, limitPrice: t.limitPrice ?? t.avgPrice, plannedAvg: t.plannedAvg ?? t.avgPrice, id: `${t.mode}:${t.ticker}:${t.at}` };
    this.trades.push(v);
    this.persist({ k: "trade", v });
    return v;
  }

  // ------------------------------------------------------------------ the playbook (rules that change later decisions)
  /**
   * Consult the playbook for a candidate buy. A rule that blocks or shrinks a trade is remembered as a "shadow": once the window
   * settles, the trade it prevented is scored, so a rule that keeps blocking winners gets retired.
   */
  consult(c: Cand & { ticker: string; closeMs: number }): Applied {
    const a = applyRules(this.rules, c);
    for (const r of a.rules) {
      if (this.shadows.some((x) => x.ruleId === r.id && x.ticker === c.ticker)) continue;
      const sh: Shadow = { ruleId: r.id, ticker: c.ticker, asset: c.asset, side: c.side, price: c.price, closeMs: c.closeMs };
      this.shadows.push(sh);
      r.stats.applied++;
      this.persist({ k: "shadow", v: sh });
      this.persist({ k: "rule", v: r });
    }
    return a;
  }

  /**
   * The same answer as consult, without remembering anything: for a trader that follows these lessons without teaching them (Default Gambler), so its
   * bets never change how the rules are scored.
   */
  peek(c: Cand): Applied {
    return applyRules(this.rules, c);
  }

  private upsertRule(t: TradeRec, draft: Omit<Rule, "id">): { rule: Rule; reinforced: boolean } {
    const sigNew = ruleSignature(draft);
    const existing = this.rules.find((r) => r.active && ruleSignature(r) === sigNew);
    if (existing) {
      existing.strikes++;
      this.persist({ k: "rule", v: existing });
      return { rule: existing, reinforced: true };
    }
    const rule: Rule = { ...draft, id: `R${++this.ruleSeq}` };
    this.rules.push(rule);
    this.persist({ k: "rule", v: rule });
    return { rule, reinforced: false };
  }

  /** Remember when a window opened/closed and its target, so it can be settled from our own feed. */
  registerWindow(w: WindowInfo) {
    if (this.windows.has(w.ticker)) return;
    this.windows.set(w.ticker, w);
    this.persist({ k: "window", v: w });
  }

  /** Tickers that have closed but have no result yet. */
  pending(now = this.opt.now()): { asset: string; ticker: string; closeMs: number; fromMs: number }[] {
    const m = new Map<string, { asset: string; ticker: string; closeMs: number; fromMs: number }>();
    for (const s of this.snaps) if (!s.outcome && now > s.closeMs + 30_000) m.set(s.ticker, { asset: s.asset, ticker: s.ticker, closeMs: s.closeMs, fromMs: s.closeMs - 900_000 });
    for (const t of this.trades) if (!t.settled && now > t.closeMs + 30_000) m.set(t.ticker, { asset: t.asset, ticker: t.ticker, closeMs: t.closeMs, fromMs: Math.min(t.at, m.get(t.ticker)?.fromMs ?? t.at) });
    for (const x of this.shadows) if (!x.done && now > x.closeMs + 30_000 && !m.has(x.ticker)) m.set(x.ticker, { asset: x.asset, ticker: x.ticker, closeMs: x.closeMs, fromMs: x.closeMs - 900_000 });
    // settled by our own reading: keep asking Kalshi so the result can be confirmed (or corrected)
    for (const tk of this.localOnly) {
      const w = this.windows.get(tk);
      if (w && !m.has(tk) && now < w.closeMs + 3 * 3600_000) m.set(tk, { asset: w.asset, ticker: tk, closeMs: w.closeMs, fromMs: w.closeMs - 900_000 });
    }
    return [...m.values()];
  }

  /** Look up results for closed windows (a few per call), learn from them. */
  async resolve(fetchResult: (asset: string, ticker: string) => Promise<"yes" | "no" | null>, feedFor: (asset: string, fromMs: number, closeMs: number) => FeedStats | number | null, maxPerCall = 3, localFor?: (w: WindowInfo) => LocalResolution | null): Promise<number> {
    if (this.resolving) return 0;
    this.resolving = true;
    let done = 0;
    try {
      const now = this.opt.now();
      for (const p of this.pending(now)) {
        if (done >= maxPerCall) break;
        if (now - (this.lastTry.get(p.ticker) ?? 0) < 20_000) continue;
        this.lastTry.set(p.ticker, now);
        let result: "yes" | "no" | null = null;
        try {
          result = await fetchResult(p.asset, p.ticker);
        } catch {}
        const raw = feedFor(p.asset, p.fromMs, p.closeMs);
        const feed: FeedStats | null = raw === null ? null : typeof raw === "number" ? { final: raw, low: null, high: null } : raw;
        if (result) {
          this.applyOutcome(p.ticker, result, feed, true, false, "official");
          done++;
          continue;
        }
        // Kalshi has not published yet: settle it ourselves from the same price feed when the margin is clear.
        const w = this.windows.get(p.ticker);
        if (localFor && w && !this.localOnly.has(p.ticker) && now > p.closeMs + 45_000) {
          const loc = localFor(w);
          if (loc && loc.confident) {
            this.applyOutcome(p.ticker, loc.result, feed ?? { final: loc.finalAvg, low: null, high: null }, true, false, "local", loc.note);
            done++;
            continue;
          }
        }
        if (now > p.closeMs + 3 * 3600_000 && !this.localOnly.has(p.ticker)) this.applyOutcome(p.ticker, "no", null, false, true); // never settled: drop it from the queue without learning
      }
    } finally {
      this.resolving = false;
    }
    return done;
  }

  private applyOutcome(ticker: string, result: "yes" | "no", feed: FeedStats | null, persist: boolean, discard = false, source: "official" | "local" = "official", note?: string) {
    let corrected = false;
    for (const sn of this.snaps) {
      if (sn.ticker !== ticker) continue;
      if (!sn.outcome) {
        sn.outcome = discard ? undefined : result;
        if (!discard) sn.outcomeSource = source;
      } else if (sn.outcomeSource === "local" && source === "official") {
        if (sn.outcome !== result) corrected = true;
        sn.outcome = result;
        sn.outcomeSource = "official";
      }
    }
    if (discard) {
      this.snaps = this.snaps.filter((x) => x.ticker !== ticker || x.outcome);
      for (const x of this.shadows) if (x.ticker === ticker) x.done = true;
      return;
    }
    if (source === "local") this.localOnly.add(ticker);
    const finalFeed = feed?.final ?? null;
    for (const t of this.trades) {
      if (t.ticker !== ticker) continue;
      const won = (t.side === "YES") === (result === "yes");
      const dir = t.side === "YES" ? 1 : -1;
      const settledNow = { result, won, pnlUsd: tradeProfit({ contracts: t.contracts, buyPrice: t.avgPrice, endPrice: settlementPrice(t.side, result), buyFee: t.feeUsd * t.contracts }).netUsd, finalFeed, moveSigma: finalFeed !== null && t.sd > 0 ? (dir * (finalFeed - t.price0)) / t.sd : null };
      if (t.settled) {
        // Kalshi's number arrives for a window we settled ourselves: confirm it, or correct our own mistake.
        if (t.settled.source === "local" && source === "official") {
          const same = t.settled.result === result;
          if (!this.replaying) {
            this.localChecks.n++;
            if (same) this.localChecks.agree++;
          }
          if (same) t.settled = { ...t.settled, source: "official", confirmed: true };
          else {
            const wasLoss = !t.settled.won;
            t.settled = { ...settledNow, source: "official", confirmed: true, corrected: true };
            corrected = true;
            if (!this.replaying) {
              if (wasLoss) for (const r of this.rules) if (r.fromTrade === t.id && r.strikes <= 1 && r.active) { r.active = false; r.retiredReason = "it was written from a result our own reading got wrong; Kalshi's official result differed"; this.persist({ k: "rule", v: r }); }
              this.rebuildReview(t, feed, true);
            }
          }
        }
        continue;
      }
      t.settled = { ...settledNow, source, confirmed: source === "official", ...(note ? { localNote: note } : {}) };
      if (this.replaying) continue; // the stored review and rules are loaded from the file instead
      this.rebuildReview(t, feed, false);
    }
    if (source === "official") this.localOnly.delete(ticker);
    if (!this.replaying) {
      const win = (price: number, side: Side) => ((side === "YES") === (result === "yes") ? 1 - price : -price) - feePerContract(price);
      for (const sh of this.shadows) {
        if (sh.ticker !== ticker || sh.done) continue;
        sh.done = true;
        const r = this.rules.find((x) => x.id === sh.ruleId);
        if (r) {
          const pnl = win(sh.price, sh.side);
          r.stats.shadowN++;
          r.stats.shadowPnl += pnl;
          if (pnl > 0) r.stats.shadowWins++;
          const why = retireReason(r);
          if (why) {
            r.active = false;
            r.retiredReason = why;
          }
          this.persist({ k: "rule", v: r });
        }
        this.persist({ k: "shadowDone", ruleId: sh.ruleId, ticker });
      }
    }
    this.dirty = true;
    void corrected;
    if (persist) this.persist({ k: "outcome", ticker, result, feed, at: this.opt.now(), source, ...(note ? { note } : {}) });
  }

  private rebuildReview(t: TradeRec, feed: FeedStats | null, wasCorrected: boolean) {
    const st = t.settled!;
    const { review, newRules } = buildReview({ id: t.id, at: t.at, asset: t.asset, side: t.side, contracts: t.contracts, requested: t.requested, avgPrice: t.avgPrice, plannedAvg: t.plannedAvg, limitPrice: t.limitPrice, tier: t.tier, winRaw: t.winRaw, winCal: t.winCal, secs: t.secs, favSigma: t.favSigma, agree: t.agree, price0: t.price0, sd: t.sd, strikeGap: t.strikeGap, patterns: t.entry?.patterns ?? [], won: st.won, pnlUsd: st.pnlUsd, result: st.result, feed });
    const applied = newRules.map((d) => {
      const { rule, reinforced } = this.upsertRule(t, d);
      return { ruleId: rule.id, text: rule.text, reinforced };
    });
    const extra: string[] = [];
    if (st.source === "local" && !st.confirmed) extra.push("This is OUR OWN reading of the result from the same price feed; Kalshi has not published its number yet. It will be checked and corrected if Kalshi differs.");
    if (wasCorrected) extra.push("Our own early reading of this window was WRONG; Kalshi's official result differed, and this review replaces the earlier one.");
    t.review = { ...review, happened: [...extra, ...review.happened], applied };
    this.persist({ k: "review", id: t.id, review: t.review });
  }

  // ------------------------------------------------------------------ calibration
  private refit() {
    const done = this.snaps.filter((s) => s.outcome);
    const byAsset = new Map<string, Snap[]>();
    for (const s of done) (byAsset.get(s.asset) ?? byAsset.set(s.asset, []).get(s.asset)!).push(s);
    const fit = (rows: Snap[]): CalMap => (rows.length < 20 ? { a: 1, m: 0, c: 0, n: rows.length } : fitCal(rows.map((r) => r.rawP), rows.map((r) => (r.outcome === "yes" ? 1 : 0))));
    this.pooled = fit(done);
    this.cal.clear();
    for (const [asset, rows] of byAsset) this.cal.set(asset, fit(rows));
    // honest quality check: fit on the older 70%, score the newest 30%
    this.quality = null;
    const ord = done.slice().sort((x, y) => x.at - y.at);
    if (ord.length >= 60) {
      const k = Math.floor(ord.length * 0.7);
      const train = ord.slice(0, k);
      const test = ord.slice(k);
      const cm = fitCal(train.map((r) => r.rawP), train.map((r) => (r.outcome === "yes" ? 1 : 0)));
      const y = test.map((r) => (r.outcome === "yes" ? 1 : 0));
      this.quality = { n: test.length, brierRaw: score(test.map((r) => r.rawP), y).brier, brierCal: score(test.map((r) => applyCal(cm, r.rawP)), y).brier };
    }
    this.refitBlend(done);
  }

  /**
   * Tight, liquid markets are usually priced well, so the market's own mid price carries information the model lacks. Learn how much to
   * trust the model versus the market from the windows where a tight mid was recorded; adopt the blend only if it beats the plain calibrated
   * model on windows it was not fitted on. Where the model is just noise next to the market, this pulls it toward the market and stops
   * it "finding" profits that are not there.
   */
  private refitBlend(done: Snap[]) {
    this.blend = null;
    this.blendQuality = null;
    const rows = done.filter((r) => r.mid != null && r.mid > 0.02 && r.mid < 0.98).sort((a, b) => a.at - b.at);
    if (rows.length < 60) return;
    const feats = (r: Snap) => [logit(Math.min(0.999, Math.max(0.001, r.rawP))), logit(r.mid as number)];
    const label = (r: Snap) => (r.outcome === "yes" ? 1 : 0);
    const k = Math.floor(rows.length * 0.7);
    const train = rows.slice(0, k);
    const test = rows.slice(k);
    const fitOn = (rs: Snap[]) => {
      const cm = fitCal(rs.map((r) => r.rawP), rs.map(label));
      const lm = fitLogistic(rs.map(feats), rs.map(label), Math.max(20, 0.3 * rs.length));
      const w = rs.length / (rs.length + 150);
      return { cm, lm, w };
    };
    const predict = (f: ReturnType<typeof fitOn>, r: Snap) => (1 - f.w) * applyCal(f.cm, r.rawP) + f.w * predictLogistic(f.lm, feats(r));
    const f1 = fitOn(train);
    const y = test.map(label);
    const brierCal = score(test.map((r) => applyCal(f1.cm, r.rawP)), y).brier;
    const brierBlend = score(test.map((r) => predict(f1, r)), y).brier;
    const applied = brierBlend < brierCal - 0.001;
    this.blendQuality = { n: test.length, brierCal, brierBlend, applied };
    if (applied) {
      const all = fitOn(rows);
      this.blend = { m: all.lm, w: all.w, n: rows.length };
    }
  }

  /** Learned correction of the model's P(YES). Identity until there is evidence. */
  calibrate(asset: string, p: number, mid: number | null = null): number {
    this.ensure();
    const own = this.cal.get(asset);
    const c = own && own.n >= 40 ? own : this.pooled;
    const base = c.n < 20 ? p : applyCal(c, p);
    if (this.blend && mid !== null && mid > 0.02 && mid < 0.98) {
      const q = (1 - this.blend.w) * base + this.blend.w * predictLogistic(this.blend.m, [logit(Math.min(0.999, Math.max(0.001, p))), logit(mid)]);
      return Math.min(0.98, Math.max(0.02, q));
    }
    return Math.min(0.98, Math.max(0.02, base));
  }

  // ------------------------------------------------------------------ lessons
  private rebuildBuckets() {
    const now = this.opt.now();
    const rows: Row[] = [];
    const w = (at: number) => Math.pow(0.5, (now - at) / this.opt.halfLifeMs);
    for (const s of this.snaps) {
      if (!s.outcome || !s.side || s.price === null) continue;
      const won = (s.side === "YES") === (s.outcome === "yes");
      rows.push({ at: s.at, asset: s.asset, tier: s.edgeClear ? "edge" : "no-edge", price: s.price, secs: s.secs, fav: s.favSigma, agree: s.agree, pnl: (won ? 1 - s.price : -s.price) - feePerContract(s.price), w: w(s.at) });
    }
    for (const t of this.trades) {
      if (!t.settled) continue;
      rows.push({ at: t.at, asset: t.asset, tier: t.tier === "no-edge" ? "no-edge" : "edge", price: t.avgPrice, secs: t.secs, fav: t.favSigma, agree: t.agree, pnl: t.settled.pnlUsd / Math.max(1, t.contracts), w: w(t.at) });
    }
    const acc = new Map<string, { n: number; sw: number; swx: number; swxx: number; wins: number }>();
    for (const r of rows) {
      for (const k of keysFor(r)) {
        const a = acc.get(k) ?? { n: 0, sw: 0, swx: 0, swxx: 0, wins: 0 };
        a.n++;
        a.sw += r.w;
        a.swx += r.w * r.pnl;
        a.swxx += r.w * r.pnl * r.pnl;
        if (r.pnl > 0) a.wins++;
        acc.set(k, a);
      }
    }
    this.buckets = [...acc.entries()]
      .filter(([, a]) => a.n >= 6)
      .map(([key, a]) => {
        const mean = a.swx / a.sw;
        const varr = Math.max(1e-9, a.swxx / a.sw - mean * mean);
        // effective sample size shrinks because several checkpoints of one window are the same bet seen at different times
        const nEff = Math.max(1, (a.sw * a.sw) / Math.max(1e-9, a.sw) / 2);
        const se = Math.sqrt(varr / nEff);
        const t = mean / se;
        return { key, label: labelFor(key), n: a.n, nEff, meanPnl: mean, t, winRate: a.wins / a.n, veto: nEff >= this.opt.minN && mean <= this.opt.vetoMean && t <= this.opt.vetoT };
      })
      .sort((x, y) => x.meanPnl - y.meanPnl);
  }

  private ensure() {
    if (!this.dirty) return;
    this.dirty = false;
    this.refit();
    this.rebuildBuckets();
  }

  /** Would buying in this situation repeat a mistake it has statistically learned? */
  check(f: CheckInput): { veto: boolean; reasons: string[] } {
    this.ensure();
    const keys = new Set(keysFor({ asset: f.asset, tier: f.tier, price: f.price, secs: f.secs, fav: f.favSigma, agree: f.agree }));
    const hit = this.buckets.filter((b) => b.veto && keys.has(b.key));
    return { veto: hit.length > 0, reasons: hit.map((b) => `learned lesson: ${b.label} has lost ${(-b.meanPnl).toFixed(2)} per contract on average over ${b.n} past cases (${(b.winRate * 100).toFixed(0)}% won)`) };
  }

  /** `n`: how many of the newest trades the journal part carries (40 unless asked for more). */
  summary(n = 40) {
    this.ensure();
    const settledTrades = this.trades.filter((t) => t.settled);
    const lost = settledTrades.filter((t) => !t.settled!.won);
    const snapsDone = this.snaps.filter((s) => s.outcome);
    const calRows = [...this.cal.entries()].map(([asset, c]) => ({ asset, n: c.n, slope: c.a, at70: applyCal(c, 0.7), at90: applyCal(c, 0.9), applied: c.n >= 40 }));
    // reliability: raw P(YES) vs what actually happened
    const bins = Array.from({ length: 5 }, () => ({ n: 0, p: 0, y: 0 }));
    for (const s of snapsDone) {
      const k = Math.min(4, Math.floor(s.rawP * 5));
      bins[k].n++;
      bins[k].p += s.rawP;
      bins[k].y += s.outcome === "yes" ? 1 : 0;
    }
    return {
      windowsLearned: new Set(snapsDone.map((s) => s.ticker)).size,
      snapshots: snapsDone.length,
      pendingWindows: this.pending(this.opt.now() + 3600_000 * 0).length,
      trades: { settled: settledTrades.length, wins: settledTrades.length - lost.length, losses: lost.length, pnlUsd: settledTrades.reduce((a, t) => a + t.settled!.pnlUsd, 0), open: this.trades.length - settledTrades.length },
      blend: this.blendQuality,
      calibration: { pooled: { n: this.pooled.n, slope: this.pooled.a, at70: this.pooled.n >= 20 ? applyCal(this.pooled, 0.7) : 0.7, at90: this.pooled.n >= 20 ? applyCal(this.pooled, 0.9) : 0.9 }, perAsset: calRows, quality: this.quality, reliability: bins.filter((b) => b.n > 0).map((b) => ({ n: b.n, predicted: b.p / b.n, actual: b.y / b.n })) },
      lessons: this.buckets.filter((b) => b.veto),
      watching: this.buckets.filter((b) => !b.veto && b.n >= 8 && b.meanPnl < 0).slice(0, 6),
      bestSituations: this.buckets.filter((b) => b.meanPnl > 0 && b.n >= 8).slice(-4).reverse(),
      localResolution: { ...this.localChecks, waiting: this.localOnly.size },
      journal: this.trades.slice(-Math.max(1, Math.min(3000, n))).reverse().map((t) => ({ id: t.id, at: t.at, mode: t.mode, asset: t.asset, ticker: t.ticker, side: t.side, contracts: t.contracts, requested: t.requested, avgPrice: t.avgPrice, feeUsd: t.feeUsd * t.contracts, limitPrice: t.limitPrice, tier: t.tier, winCal: t.winCal, secs: t.secs, entry: t.entry ?? null, settled: t.settled ?? null, review: t.review ?? null })),
      rules: this.rules.slice().reverse().map((r) => ({ id: r.id, text: r.text, because: r.because, action: r.action, when: r.when, strikes: r.strikes, active: r.active, retiredReason: r.retiredReason ?? null, createdAt: r.createdAt, stats: r.stats })),
    };
  }
}

