import type { OrderBook } from "../types.ts";
import { askLadder, fillCost, type EdgeAssessment, type Side } from "../kalshi/liquidity.ts";
import { expectedProfit, feePerContract, maxProfitablePrice } from "../kalshi/fees.ts";

/**
 * "PUT THE HOUSE DOWN" sizing is automatic: stake sizes come from the account's own cash via fractional Kelly,
 * capped per market and in total so the whole account is never deployed and money is spread across markets.
 */
export type Risk = "cautious" | "balanced" | "aggressive";

export interface RiskPreset {
  /** Fraction of the full-Kelly stake actually used (full Kelly is far too aggressive for an uncertain model). */
  kelly: number;
  /** Max share of account equity in any single market window. */
  perMarket: number;
  /** Max share of account equity deployed across everything at once. */
  deployed: number;
}

export const RISK_PRESETS: Record<Risk, RiskPreset> = {
  cautious: { kelly: 0.15, perMarket: 0.06, deployed: 0.3 },
  balanced: { kelly: 0.25, perMarket: 0.1, deployed: 0.5 },
  aggressive: { kelly: 0.4, perMarket: 0.15, deployed: 0.7 },
};

export interface TradeConfig {
  risk: Risk;
  /** Empty = every market that has an open contract. */
  assets: string[];
  minSecondsLeft: number;
  maxSlippage: number;
  /** Never pay a price whose expected profit per contract, after Kalshi's fee, would be below this. */
  minEdgeAtLimit: number;
  /** Absolute safety valve on a single order. */
  maxContractsPerOrder: number;
  /** Orders smaller than this are not worth the fees and churn. */
  minOrderUsd: number;
  /** Retired option ("only buy when profit is expected"): always off. Kept so older saved settings still load. */
  requireEdge: boolean;
  /** false (default): whole contracts only. true: partial contracts too, down to 0.01 of a contract (Kalshi's fixed-point sizes), so a stake buys exactly what it can afford. */
  partial: boolean;
  /** Real money: when Kalshi refuses an order because its crypto shard is short of cash, move the shortfall over from your other shard and send it again (what the Kalshi app does by itself). Off by default. */
  autoShard: boolean;
  /** Real money: this trader's own balance (null = none: it sizes from the paper starting amount and shares the Kalshi account's cash with the other real-money traders). With one set, it sizes from this amount plus what its own real trades have made or lost, and never has more than that at work. */
  ownBalanceUsd: number | null;
  /** Highest price it will pay per contract when buying without an edge. */
  maxNoEdgePrice: number;
  /** Sell a held contract if its bid collapses (paper and real money; a real one sells only what this bot bought). */
  stopLoss: boolean;
  /** Manual stop: sell when the bid is this many cents below the price paid (null = automatic width for each trader). */
  stopCents: number | null;
  /** Sniper's extra stop: also sell when the price crosses the line to beat. */
  thesisStop: boolean;
  /** How far past the line (in model standard deviations) the price must be before the thesis stop sells. */
  thesisSd: number;
  /** The stop must stay hit this many seconds in a row before it sells (0 = sell at once). */
  stopHoldSec: number;
  /** While a hit stop waits to sell, watch the chart: hold off while it clearly turns back toward the position's side, sell at once while it keeps going against it. */
  stopChart: boolean;
  /** Trend stop: the stop-loss follows the coin's chart instead of the contract's price. It sells when the coin has moved `stopTrendMoves` of its one-minute moves against the position in the last 60 s and is still moving that way in the last 15 s. While it is on, the price stop (bid below the price paid) is not used. */
  stopTrend: boolean;
  stopTrendMoves: number;
}

export const DEFAULT_TRADE_CONFIG: TradeConfig = {
  risk: "balanced",
  assets: [],
  minSecondsLeft: 45,
  maxSlippage: 0.05,
  minEdgeAtLimit: 0.005,
  maxContractsPerOrder: 200,
  minOrderUsd: 2,
  requireEdge: false,
  partial: false,
  autoShard: false,
  ownBalanceUsd: null,
  maxNoEdgePrice: 0.95,
  stopLoss: true,
  stopCents: null,
  thesisStop: true,
  thesisSd: 0.25,
  stopHoldSec: 0,
  stopChart: true,
  stopTrend: false,
  stopTrendMoves: 1.5,
};

/** Fraction of the model's claimed advantage that is trusted when sizing (the model is not proven). */
// The probabilities are already corrected by the learned calibration, so most of the model's edge is trusted.
const TRUST = { confident: 0.8, super: 0.9 } as const;

/**
 * How sure the call is, as a 0..1 share of the biggest bet allowed: 0 at a coin flip, 1 at 95%+. The more confident the call, the bigger the bet
 * (and never the whole account: the caller multiplies this by a cap). Raised to 1.5 so that a barely-better-than-even call gets a token stake and the
 * stake climbs quickly as the call gets surer.
 */
export function confidenceStake(winProb: number): number {
  const c = Math.max(0, Math.min(1, (winProb - 0.5) / 0.45));
  return c ** 1.5;
}

/** Confidence at which the "is the price on the right side of the line right now?" check is waived. */
export const SUPER_CONF = 0.93;
/** Accounts below this are small: the sure bets get a larger share of the account, because a small account only grows by backing what it is sure about. */
export const SMALL_ACCOUNT_USD = 500;

export interface CandidateInput {
  cfg: TradeConfig;
  lean: "UP" | "DOWN" | null;
  edge: EdgeAssessment | null;
  /** Model probability that the leaned side wins. */
  winProb: number;
  secondsToClose: number;
  book: OrderBook | null;
  /** Total account equity (cash + money already at work). */
  equityUsd: number;
  /** Money already at work in THIS market (positions we or you hold). */
  marketExposureUsd: number;
  /** Net direction already held / wanted in this market: "YES", "NO" or null. */
  heldSide: Side | null;
  /** Reason this market must not be touched (e.g. you have a resting order the other way). */
  conflict: string | null;
  /** Contracts the order is likely to be (for the per-order fee); default 10. */
  sizeHint?: number;
}

export type Candidate =
  | { ok: false; reason: string }
  | { ok: true; side: Side; tier: "confident" | "super" | "no-edge"; hasEdge: boolean; price: number; pEff: number; kelly: number; targetUsd: number; wantUsd: number; winProb: number; reason: string };

const cents = (x: number) => Math.round(x * 100) / 100;

/** Is this market worth money right now, and how much would the Kelly stake want in it? Pure. */
export function evaluateCandidate(i: CandidateInput): Candidate {
  const { cfg, edge } = i;
  if (!i.lean || !edge) return { ok: false, reason: "no call right now (too close to call)" };
  if (i.conflict) return { ok: false, reason: i.conflict };
  if (i.secondsToClose < cfg.minSecondsLeft) return { ok: false, reason: `only ${Math.round(i.secondsToClose)}s left (minimum ${cfg.minSecondsLeft}s)` };
  if (!i.book) return { ok: false, reason: "no fresh order book" };
  if (i.heldSide && i.heldSide !== edge.side) return { ok: false, reason: `${i.heldSide} is already held (position or your resting orders) in this market; will not fight it` };
  if (!(i.equityUsd > 0)) return { ok: false, reason: "account equity unknown" };
  if (edge.liquidity.status !== "ok" || edge.price === null) return { ok: false, reason: `cannot buy it: ${edge.liquidity.note}` };
  const p = RISK_PRESETS[cfg.risk];
  const c = edge.price;

  if (edge.clear) {
    const tier = edge.strong ? "super" : "confident";
    const fee = feePerContract(c, i.sizeHint ?? 10);
    const cc = c + fee; // all-in cost of one contract
    const pEff = Math.min(0.995, cc + TRUST[tier] * (i.winProb - cc));
    const kelly = (pEff - cc) / (1 - cc); // growth-optimal fraction of bankroll for a contract paying $1 that costs cc all-in
    if (kelly > 0 || edge.cents! > 0) {
      // any positive expected profit is worth taking: even a thin edge gets at least a small stake
      const small = i.equityUsd < SMALL_ACCOUNT_USD ? 1.5 : 1;
      // bet size follows confidence (more money the surer the call), capped per market and by the Kelly size so an expensive contract is never over-bet
      const frac = Math.min(Math.min(0.2, p.perMarket * small) * confidenceStake(i.winProb), Math.max(kelly, 0));
      const targetUsd = Math.max(frac * i.equityUsd, cfg.minOrderUsd * 1.5);
      const wantUsd = targetUsd - i.marketExposureUsd;
      if (wantUsd < c) return { ok: false, reason: i.marketExposureUsd > 0 ? `already at the target of ${targetUsd.toFixed(2)} dollars here` : `its stake for this market (${targetUsd.toFixed(2)} dollars) is less than one contract costs (${Math.round(c * 100)}¢): the account is too small to buy here` };
      return { ok: true, side: edge.side, tier, hasEdge: true, price: c, pEff, kelly: Math.max(kelly, 0.0005), targetUsd, wantUsd, winProb: i.winProb, reason: `${tier}: model ${(i.winProb * 100).toFixed(1)}% vs ${(c * 100).toFixed(0)}¢ + ${(fee * 100).toFixed(0)}¢ fee = expected profit ${edge.cents!.toFixed(1)}¢ per contract; stake ${(targetUsd / i.equityUsd * 100).toFixed(1)}% of account` };
    }
  }
  // No usable price edge. Default behaviour: still buy the leaned side, with a small stake that scales with conviction.
  if (cfg.requireEdge) return { ok: false, reason: edge.note + " (edge required)" };
  if (c > cfg.maxNoEdgePrice) return { ok: false, reason: `${edge.side} costs ${(c * 100).toFixed(0)}¢, above the ${(cfg.maxNoEdgePrice * 100).toFixed(0)}¢ limit for buys without an edge` };
  const conviction = Math.max(0.2, Math.min(1, (i.winProb - 0.5) / 0.3));
  const frac = p.perMarket * 0.4 * conviction;
  const targetUsd = frac * i.equityUsd;
  const wantUsd = targetUsd - i.marketExposureUsd;
  if (wantUsd < c) return { ok: false, reason: i.marketExposureUsd > 0 ? `already at the target of ${targetUsd.toFixed(2)} dollars here` : `its stake for this market (${targetUsd.toFixed(2)} dollars) is less than one contract costs (${Math.round(c * 100)}¢): the account is too small to buy here` };
  return { ok: true, side: edge.side, tier: "no-edge", hasEdge: false, price: c, pEff: i.winProb, kelly: 0.0001 + conviction * 0.001, targetUsd, wantUsd, winProb: i.winProb, reason: `leans ${edge.side} (${(i.winProb * 100).toFixed(0)}% by the model) at ${(c * 100).toFixed(0)}¢: no price edge, so a small ${(frac * 100).toFixed(1)}%-of-account stake` };
}

/**
 * Default Gambler: Default's decision with a different buy. Instead of only buying when the contract is priced right (an edge, a price ceiling), it
 * bets on the call itself: a big stake on UP or DOWN, at whatever sellers ask, up to 98¢ (at 99¢ even a right call pays nothing after the fee).
 *  - stake: up to twice Default's per-market share of the account (at most 30%), growing with how sure the call is: a quarter of that at a lean,
 *    the whole of it from 80% sure;
 *  - like Default, it tops a market up to that amount over several buys, and the account-wide limit on money at work still applies.
 */
export const GAMBLE = { maxPrice: 0.98, slip: 0.03, sizeMult: 2, maxShare: 0.3, fullAt: 0.8, minStrength: 0.25, maxSlippage: 0.15 };

export function gambleCandidate(i: CandidateInput): Candidate {
  const { cfg, edge } = i;
  if (!i.lean || !edge) return { ok: false, reason: "no call right now (too close to call)" };
  if (i.conflict) return { ok: false, reason: i.conflict };
  if (i.secondsToClose < cfg.minSecondsLeft) return { ok: false, reason: `only ${Math.round(i.secondsToClose)}s left (minimum ${cfg.minSecondsLeft}s)` };
  if (!i.book) return { ok: false, reason: "no fresh order book" };
  if (i.heldSide && i.heldSide !== edge.side) return { ok: false, reason: `${i.heldSide} is already held (position or your resting orders) in this market; will not fight it` };
  if (!(i.equityUsd > 0)) return { ok: false, reason: "account equity unknown" };
  const best = askLadder(i.book, edge.side)[0];
  if (!best) return { ok: false, reason: `nobody is selling ${edge.side} right now` };
  const c = best.price;
  if (c > GAMBLE.maxPrice + 1e-9) return { ok: false, reason: `${edge.side} costs ${Math.round(c * 100)}¢: at 99¢ even a right call pays nothing after the fee` };
  const p = RISK_PRESETS[cfg.risk];
  const cap = Math.min(GAMBLE.maxShare, p.perMarket * GAMBLE.sizeMult);
  const strength = Math.max(GAMBLE.minStrength, Math.min(1, (i.winProb - 0.5) / (GAMBLE.fullAt - 0.5)));
  const targetUsd = Math.max(cap * strength * i.equityUsd, cfg.minOrderUsd * 1.5);
  const wantUsd = targetUsd - i.marketExposureUsd;
  if (wantUsd < c) return { ok: false, reason: i.marketExposureUsd > 0 ? `already at the target of ${targetUsd.toFixed(2)} dollars here` : `its stake for this market (${targetUsd.toFixed(2)} dollars) is less than one contract costs (${Math.round(c * 100)}¢): the account is too small to buy here` };
  const fee = feePerContract(c, i.sizeHint ?? 10);
  const hasEdge = i.winProb - c - fee > 0;
  const dir = i.lean;
  return {
    ok: true,
    side: edge.side,
    tier: hasEdge ? (edge.strong ? "super" : "confident") : "no-edge",
    hasEdge,
    price: c,
    pEff: i.winProb,
    kelly: cap * strength,
    targetUsd,
    wantUsd,
    winProb: i.winProb,
    reason: `bets on ${dir}: the prediction is ${(i.winProb * 100).toFixed(0)}% ${dir}, so ${((targetUsd / i.equityUsd) * 100).toFixed(1)}% of its account goes on ${edge.side} at about ${Math.round(c * 100)}¢ (wins ${Math.round((1 - c) * 100)}¢ a contract if right, loses what it paid if wrong)`,
  };
}

export interface AllocationState {
  cashUsd: number;
  equityUsd: number;
  /** All money currently at work in any market. */
  deployedUsd: number;
  risk: Risk;
}

export interface Allocation<T extends { ok: true; wantUsd: number; kelly: number }> {
  cand: T;
  spendUsd: number;
}

/**
 * Spread the budget: every opportunity asks for its Kelly stake; if together they exceed the room left under the
 * account-wide deployed cap (or the cash), all are scaled down proportionally. Better edges still get more.
 */
export function allocate<T extends { ok: true; wantUsd: number; kelly: number }>(cands: T[], s: AllocationState): Allocation<T>[] {
  const room = Math.max(0, RISK_PRESETS[s.risk].deployed * s.equityUsd - s.deployedUsd);
  const budget = Math.min(room, Math.max(0, s.cashUsd));
  const total = cands.reduce((a, c) => a + c.wantUsd, 0);
  if (budget <= 0 || total <= 0) return [];
  const scale = Math.min(1, budget / total);
  return cands
    .slice()
    .sort((a, b) => b.kelly - a.kelly)
    .map((c) => ({ cand: c, spendUsd: c.wantUsd * scale }));
}

export type BuyPlan =
  | { action: "skip"; reason: string }
  | { action: "buy"; side: Side; contracts: number; limitPrice: number; expectedAvg: number; costUsd: number };

/** The smallest size an order can have: one contract, or 0.01 of one with partial contracts on. */
export const qtyStep = (partial: boolean) => (partial ? 0.01 : 1);
/** Round a number of contracts down to what can be ordered: whole contracts, or hundredths of one with partial contracts on. */
export const roundQty = (x: number, partial: boolean) => (partial ? Math.floor(x * 100 + 1e-6) / 100 : Math.floor(x + 1e-9));

/** Turn a dollar allocation into a concrete immediate-or-cancel buy: contracts and the worst price accepted. */
export function buildBuy(side: Side, winProb: number, spendUsd: number, book: OrderBook, cfg: TradeConfig, hasEdge = true): BuyPlan {
  if (spendUsd < cfg.minOrderUsd) return { action: "skip", reason: `next top-up (${spendUsd.toFixed(2)} dollars) is below the ${cfg.minOrderUsd} dollar minimum order` };
  const ladder = askLadder(book, side);
  if (!ladder.length) return { action: "skip", reason: `nobody is offering ${side}` };
  // With an edge: pay any price that still earns at least the minimum profit AFTER the fee (so 97¢ for a 99% shot is fine).
  const ceiling = hasEdge ? maxProfitablePrice(winProb, cfg.minEdgeAtLimit, 40) : cfg.maxNoEdgePrice;
  const ok = ladder.filter((l) => l.price <= ceiling + 1e-9);
  if (!ok.length) return { action: "skip", reason: `best ${side} ask ${ladder[0].price.toFixed(2)} is above my ceiling ${ceiling.toFixed(2)}` };
  // the biggest size first, then smaller ones: whole contracts one by one; partial contracts in small steps (at most 400 tries), so the stake buys as much as it can
  const top = roundQty(Math.min(cfg.maxContractsPerOrder, spendUsd / ok[0].price), cfg.partial);
  const step = qtyStep(cfg.partial);
  const sizes: number[] = [];
  if (!cfg.partial) for (let n = top; n >= 1; n--) sizes.push(n);
  else for (let k = 0, last = -1; k <= 400; k++) {
    const n = roundQty(top * (1 - k / 400), true);
    if (n < step) break;
    if (n !== last) sizes.push(n);
    last = n;
  }
  for (const n of sizes) {
    const f = fillCost(ok, n);
    if (!f.fully || f.avgPrice === null || f.worstPrice === null) continue;
    if ((f.slippage ?? 0) > cfg.maxSlippage) continue;
    if (n * f.worstPrice > spendUsd + 1e-9) continue;
    // the fee is charged once per order and rounded up: check this exact order still earns its minimum profit
    if (hasEdge && expectedProfit(winProb, f.avgPrice, n) < cfg.minEdgeAtLimit - 1e-9) continue;
    return { action: "buy", side, contracts: n, limitPrice: f.worstPrice, expectedAvg: f.avgPrice, costUsd: n * f.avgPrice };
  }
  return { action: "skip", reason: `${spendUsd.toFixed(2)} dollars cannot buy even ${cfg.partial ? "0.01 of a" : "one"} contract at an acceptable price` };
}
