/**
 * Per-trade memory: what it did and why (written at the moment of the trade), and a review once the window settles:
 * what happened, what did not go as planned, why, and what to do next. "What to do next" is turned into RULES that the
 * trader consults before every later buy, so a lesson from one trade changes later behaviour. Rules have to earn their keep:
 * every time one blocks or shrinks a trade, the blocked trade is scored against the real result, and a rule that turns out
 * to be blocking winners is retired.
 */

export type Side = "YES" | "NO";

export interface PatternNote {
  /** Prediction horizon in minutes whose chart showed it. */
  horizon: number;
  name: string;
  dir: -1 | 0 | 1;
  strength: number;
  status: string;
}

export interface EntryNote {
  /** One line: what it did. */
  did: string;
  /** Why it did it. */
  why: string[];
  /** What the charts looked like. */
  patterns: PatternNote[];
  /** Other context worth remembering: analogs, horizon calls, projection. */
  context: string[];
}

export interface FeedStats {
  /** Average of the chart feed over the last 60 seconds before close. */
  final: number | null;
  /** Lowest and highest feed price between entry and close. */
  low: number | null;
  high: number | null;
}

export interface Review {
  verdict: "win" | "loss";
  happened: string[];
  notAsPlanned: string[];
  why: string[];
  next: string[];
  /** Rules created or reinforced by this review (these are APPLIED to later trades). */
  applied: { ruleId: string; text: string; reinforced: boolean }[];
}

export interface RuleWhen {
  asset?: string;
  side?: Side;
  tier?: "edge" | "no-edge";
  priceMin?: number;
  priceMax?: number;
  secsMax?: number;
  favMax?: number;
  agreeMax?: number;
  /** Matches when the candidate shows any of these pattern names. */
  patternAny?: string[];
}

export type RuleAction = { type: "skip" } | { type: "reduce"; factor: number } | { type: "require-fav"; minFav: number };

export interface Rule {
  id: string;
  createdAt: number;
  fromTrade: string;
  /** The reason it was wrong, kept verbatim for next time. */
  because: string;
  /** The rule in plain English. */
  text: string;
  when: RuleWhen;
  action: RuleAction;
  strikes: number;
  stats: { applied: number; shadowN: number; shadowWins: number; shadowPnl: number };
  active: boolean;
  retiredReason?: string;
}

export interface TradeFacts {
  id: string;
  at: number;
  asset: string;
  side: Side;
  contracts: number;
  requested: number;
  avgPrice: number;
  plannedAvg: number;
  limitPrice: number;
  tier: "confident" | "super" | "no-edge";
  winRaw: number;
  winCal: number;
  secs: number;
  favSigma: number | null;
  agree: number;
  price0: number;
  sd: number;
  strikeGap: number | null;
  patterns: PatternNote[];
  won: boolean;
  pnlUsd: number;
  result: "yes" | "no";
  feed: FeedStats | null;
}

export interface Cand {
  asset: string;
  side: Side;
  tier: "edge" | "no-edge";
  price: number;
  secs: number;
  favSigma: number | null;
  agree: number;
  patterns: string[];
}

const usd = (x: number) => (x < 0 ? "-$" : "$") + Math.abs(x).toFixed(2);
const pc = (x: number) => `${Math.round(x * 100)}%`;
const c2 = (x: number) => `${Math.round(x * 100)}¢`;

export function matchRule(r: Rule, c: Cand): boolean {
  const w = r.when;
  if (w.asset && w.asset !== c.asset) return false;
  if (w.side && w.side !== c.side) return false;
  if (w.tier && w.tier !== c.tier) return false;
  if (w.priceMin !== undefined && c.price < w.priceMin) return false;
  if (w.priceMax !== undefined && c.price > w.priceMax) return false;
  if (w.secsMax !== undefined && c.secs > w.secsMax) return false;
  if (w.favMax !== undefined && !(c.favSigma !== null && c.favSigma <= w.favMax)) return false;
  if (w.agreeMax !== undefined && c.agree > w.agreeMax) return false;
  if (w.patternAny && !w.patternAny.some((p) => c.patterns.includes(p))) return false;
  return true;
}

export interface Applied {
  skip: Rule | null;
  factor: number;
  /** Rules that changed this decision. */
  rules: Rule[];
}

/** Consult the playbook for a candidate buy. Pure: counting and shadow-scoring are done by the caller. */
export function applyRules(rules: Rule[], c: Cand): Applied {
  let factor = 1;
  const hit: Rule[] = [];
  let skip: Rule | null = null;
  for (const r of rules) {
    if (!r.active || !matchRule(r, c)) continue;
    if (r.action.type === "skip") {
      skip = skip ?? r;
      hit.push(r);
    } else if (r.action.type === "reduce") {
      factor = Math.min(factor, r.action.factor);
      hit.push(r);
    } else if (r.action.type === "require-fav") {
      if (!(c.favSigma !== null && c.favSigma >= r.action.minFav)) {
        skip = skip ?? r;
        hit.push(r);
      }
    }
  }
  return { skip, factor, rules: hit };
}

/** A rule that blocked at least 8 trades which would, on average, have made money was too cautious: stop using it. */
export function retireReason(r: Rule): string | null {
  const s = r.stats;
  if (!r.active) return null;
  if (s.shadowN >= 8 && s.shadowPnl / s.shadowN > 0.03) return `it blocked ${s.shadowN} trades that would have averaged +${(s.shadowPnl / s.shadowN).toFixed(2)} per contract, so it was too cautious`;
  return null;
}

const sig = (w: RuleWhen, a: RuleAction) => JSON.stringify([w, a.type, (a as any).minFav?.toFixed?.(1)]);

function mk(t: TradeFacts, because: string, text: string, when: RuleWhen, action: RuleAction): Omit<Rule, "id"> {
  return { createdAt: t.at, fromTrade: t.id, because, text, when, action, strikes: 1, stats: { applied: 0, shadowN: 0, shadowWins: 0, shadowPnl: 0 }, active: true };
}

/** Rules a lost trade teaches. Each one carries the reason it was wrong and the situation in which to apply it. */
export function rulesFromLoss(t: TradeFacts): Omit<Rule, "id">[] {
  const out: Omit<Rule, "id">[] = [];
  const sd = t.sd > 0 ? t.sd : 1;
  const move = t.feed?.final != null && t.sd > 0 ? ((t.side === "YES" ? 1 : -1) * (t.feed.final - t.price0)) / sd : null;
  if (t.tier === "no-edge" && t.avgPrice > t.winRaw - 0.02) {
    const lo = Math.max(0.5, Math.floor((t.avgPrice - 0.03) * 20) / 20);
    out.push(mk(t, `paid ${c2(t.avgPrice)} for something rated ${pc(t.winRaw)}: negative expected value`, `Do not buy without a price edge when the price is ${c2(lo)} or more.`, { tier: "no-edge", priceMin: lo }, { type: "skip" }));
  }
  if (t.secs <= 150 && t.favSigma !== null && t.favSigma < 1) {
    out.push(mk(t, `bought ${Math.round(t.secs)}s before close only ${Math.max(0, t.favSigma).toFixed(1)} standard deviations from the target`, "Do not buy in the last 2.5 minutes unless the price is more than 1 standard deviation from the target.", { secsMax: 180, favMax: 1 }, { type: "skip" }));
  }
  if (t.agree <= 1) {
    out.push(mk(t, `only ${t.agree} of the four short-horizon models agreed`, "When the short-horizon models disagree, buy half as much.", { agreeMax: 1 }, { type: "reduce", factor: 0.5 }));
  }
  if (move !== null && move < -1) {
    const need = Math.min(3, Math.max(1.2, (t.favSigma ?? 0) + 0.5));
    out.push(mk(t, `the price moved ${Math.abs(move).toFixed(1)} model standard deviations against it, more than the ${t.asset} volatility estimate allowed`, `For ${t.asset}, only buy when the price is at least ${need.toFixed(1)} standard deviations on the right side of the target.`, { asset: t.asset }, { type: "require-fav", minFav: need }));
  }
  if (t.strikeGap !== null && Math.abs(t.strikeGap) > 0.25 * sd) {
    const need = Math.min(3, 0.5 + Math.abs(t.strikeGap) / sd);
    out.push(mk(t, `Kalshi's official target differs from the chart's own by about $${Math.abs(t.strikeGap).toFixed(2)}, large next to the expected move`, `For ${t.asset}, when the chart and official targets differ this much, only buy at least ${need.toFixed(1)} standard deviations clear of the target.`, { asset: t.asset }, { type: "require-fav", minFav: need }));
  }
  if (!out.length && t.patterns.length) {
    const top = t.patterns.slice().sort((a, b) => b.strength - a.strength)[0];
    out.push(mk(t, `a ${top.name} pattern (${top.horizon}m) led to a loss buying ${t.side} with no other obvious flaw`, `After a ${top.name} pattern, buy ${t.side} at 60% of the usual size for ${t.asset}.`, { asset: t.asset, side: t.side, patternAny: [top.name] }, { type: "reduce", factor: 0.6 }));
  }
  return out;
}

/**
 * Review of one finished trade, win or lose: what happened, what did not go as planned, why, what to do next.
 * Returns the rules to create (losses and rule-worthy problems) so the caller can store and apply them.
 */
export function buildReview(t: TradeFacts): { review: Omit<Review, "applied">; newRules: Omit<Rule, "id">[] } {
  const dir = t.side === "YES" ? 1 : -1;
  const sd = t.sd > 0 ? t.sd : null;
  const final = t.feed?.final ?? null;
  const move = final !== null && sd ? (dir * (final - t.price0)) / sd : null;
  const extreme = t.feed ? (dir === 1 ? t.feed.low : t.feed.high) : null;
  const worst = extreme !== null && sd ? (dir * (extreme - t.price0)) / sd : null; // most negative = deepest against the trade
  const happened: string[] = [`The window settled ${t.result.toUpperCase()}. Your ${t.side} position ${t.won ? "won" : "lost"}: ${usd(t.pnlUsd)} on ${t.contracts} contracts bought at an average of ${c2(t.avgPrice)}.`];
  if (final !== null) happened.push(`The chart price was ${t.price0.toFixed(t.price0 < 10 ? 4 : 2)} when it bought and averaged ${final.toFixed(final < 10 ? 4 : 2)} over the last minute${move !== null ? `, a move of ${move >= 0 ? "+" : ""}${move.toFixed(1)} model standard deviations ${move >= 0 ? "in its favour" : "against it"}` : ""}.`);
  if (worst !== null && worst < -0.5) happened.push(`At its worst the price was ${Math.abs(worst).toFixed(1)} standard deviations against the trade before close.`);

  const notAsPlanned: string[] = [];
  if (t.contracts < t.requested) notAsPlanned.push(`Only ${t.contracts} of the planned ${t.requested} contracts filled.`);
  if (t.avgPrice > t.plannedAvg + 0.01) notAsPlanned.push(`It paid ${c2(t.avgPrice)} instead of the planned ${c2(t.plannedAvg)}: the book moved before the order landed.`);
  if (!t.won) notAsPlanned.push(`It expected to win with ${pc(t.winCal)} probability and lost${t.winCal >= 0.75 ? ", which a model that confident should rarely do" : ""}.`);
  if (move !== null && move < 0) notAsPlanned.push(`The price drifted ${Math.abs(move).toFixed(1)} model standard deviations the wrong way after entry.`);
  if (t.won && worst !== null && worst < -1) notAsPlanned.push(`It won, but was ${Math.abs(worst).toFixed(1)} standard deviations underwater at one point, so some luck was involved.`);
  if (t.won && move !== null && move < 0.3) notAsPlanned.push("It won only narrowly: the final average finished just past the target.");
  if (!notAsPlanned.length) notAsPlanned.push("Nothing material: it filled as planned and the window behaved the way the model expected.");

  const why: string[] = [];
  if (!t.won) {
    if (t.tier === "no-edge") why.push("It was a buy without a price edge: it paid at least what the model thought the chance was, so it loses on average.");
    if (t.avgPrice > t.winRaw) why.push(`It paid ${c2(t.avgPrice)} for something it only rated ${pc(t.winRaw)} likely.`);
    else if (t.winRaw >= 0.75) why.push(`The model was ${pc(t.winRaw)} sure and was wrong; its confidence for calls like this is being pulled down.`);
    if (t.favSigma !== null && t.favSigma < 0.5) why.push(`The price was only ${Math.max(0, t.favSigma).toFixed(1)} standard deviations from the target at entry, so a small move could flip it.`);
    if (t.secs <= 150 && t.favSigma !== null && t.favSigma < 1) why.push(`It bought with only ${Math.round(t.secs)}s left while the price was near the target.`);
    if (t.agree <= 1) why.push(`Only ${t.agree} of the four short-horizon models agreed with the call.`);
    if (move !== null && move < -1) why.push(`The price moved against it by more than the volatility estimate allowed for.`);
    if (t.strikeGap !== null && sd && Math.abs(t.strikeGap) > 0.25 * sd) why.push(`The chart feed and Kalshi's official target differ by about $${Math.abs(t.strikeGap).toFixed(2)}, which is large next to the expected move.`);
    if (t.patterns.length) {
      const top = t.patterns.slice().sort((a, b) => b.strength - a.strength)[0];
      why.push(`The pattern it relied on (${top.name}, ${top.horizon}m, strength ${Math.round(top.strength * 100)}%) did not play out this time.`);
    }
    if (!why.length) why.push("No clear flaw: the call was reasonable and the window simply went the other way.");
  } else {
    if (move !== null && move >= 0.3) why.push(`The price stayed on the right side of the target (${move.toFixed(1)} standard deviations in its favour).`);
    if (t.agree >= 3) why.push(`${t.agree} of the four short-horizon models agreed with the call.`);
    if (t.tier !== "no-edge") why.push(`It paid ${c2(t.avgPrice)} against a modelled ${pc(t.winCal)} chance, a real price edge.`);
    if (!why.length) why.push("The call was right; the evidence is too thin to say more.");
  }

  const newRules = t.won ? [] : rulesFromLoss(t);
  const next: string[] = t.won ? [t.won && notAsPlanned[0].startsWith("Nothing") ? "No change: keep doing this." : "Keep the approach, but treat the narrow margin or the underwater moment as a warning sign (no rule added)."] : newRules.map((r) => r.text);
  if (!t.won && !next.length) next.push("No rule could be drawn from this loss; it is kept as one more data point.");
  return { review: { verdict: t.won ? "win" : "loss", happened, notAsPlanned, why, next }, newRules };
}

export const ruleSignature = (r: Pick<Rule, "when" | "action">) => sig(r.when, r.action);
