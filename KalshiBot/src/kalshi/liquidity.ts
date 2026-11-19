import type { OrderBook, Level } from "../types.ts";
import { feePerContract } from "./fees.ts";

export type Side = "YES" | "NO";
export type LiqStatus = "ok" | "thin" | "none" | "unknown";

export interface Fill {
  requested: number;
  filled: number;
  /** Volume-weighted average price per contract for the filled part. */
  avgPrice: number | null;
  worstPrice: number | null;
  bestAsk: number | null;
  /** avg fill minus best ask. */
  slippage: number | null;
  fully: boolean;
}

export interface Liquidity {
  side: Side;
  status: LiqStatus;
  bestAsk: number | null;
  depthAtBest: number;
  /** Contracts available within 5 cents of the best ask. */
  depthNear: number;
  totalDepth: number;
  fill: Fill;
  note: string;
}

/**
 * Kalshi order books list only bids. Buying YES lifts NO bids (YES ask = 1 - NO bid) and buying NO lifts YES bids,
 * so the asks you can actually hit come from the opposite side's bids, cheapest first.
 */
export function askLadder(book: OrderBook, side: Side): Level[] {
  const opposite = side === "YES" ? book.noBids : book.yesBids;
  return opposite
    .filter((l) => l.size > 0 && l.price > 0 && l.price < 1)
    .map((l) => ({ price: round4(1 - l.price), size: l.size }))
    .sort((a, b) => a.price - b.price);
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;

/** Walk the ladder to buy `qty` contracts. */
export function fillCost(ladder: Level[], qty: number): Fill {
  let need = qty;
  let cost = 0;
  let worst: number | null = null;
  for (const l of ladder) {
    if (need <= 0) break;
    const take = Math.min(need, l.size);
    cost += take * l.price;
    need -= take;
    worst = l.price;
  }
  const filled = qty - need;
  const bestAsk = ladder.length ? ladder[0].price : null;
  const avg = filled > 0 ? cost / filled : null;
  return { requested: qty, filled, avgPrice: avg, worstPrice: worst, bestAsk, slippage: avg !== null && bestAsk !== null ? avg - bestAsk : null, fully: need <= 1e-9 };
}

/**
 * Can a `tradeSize`-contract order actually be bought at a sane price?
 *  - none: nobody is offering this side at all
 *  - thin: offered, but not enough size, or filling it would move the price more than `maxSlippage`
 *  - ok: fully fillable within `maxSlippage` of the best ask
 *  - unknown: no order book available (never treated as buyable)
 */
export function assessLiquidity(book: OrderBook | null, side: Side, tradeSize: number, maxSlippage = 0.05): Liquidity {
  const empty: Fill = { requested: tradeSize, filled: 0, avgPrice: null, worstPrice: null, bestAsk: null, slippage: null, fully: false };
  if (!book) return { side, status: "unknown", bestAsk: null, depthAtBest: 0, depthNear: 0, totalDepth: 0, fill: empty, note: "order book unavailable" };
  const ladder = askLadder(book, side);
  if (!ladder.length) return { side, status: "none", bestAsk: null, depthAtBest: 0, depthNear: 0, totalDepth: 0, fill: empty, note: `nobody is offering ${side} contracts` };
  const best = ladder[0].price;
  const depthNear = ladder.filter((l) => l.price <= best + 0.05 + 1e-9).reduce((a, l) => a + l.size, 0);
  const totalDepth = ladder.reduce((a, l) => a + l.size, 0);
  // Anything offered within maxSlippage of the best ask is usable. If less than tradeSize is offered we still buy what is there
  // (a partial fill at the good prices) instead of refusing: the trader sizes the order to the depth.
  const usable = ladder.filter((l) => l.price <= best + maxSlippage + 1e-9);
  const usableDepth = usable.reduce((a, l) => a + l.size, 0);
  const fill = fillCost(usable, tradeSize);
  let status: LiqStatus = "ok";
  let note = `${fmt(tradeSize)} ${side} fillable at avg ${fill.avgPrice!.toFixed(3)} (best ask ${best.toFixed(2)}, ${fmt(ladder[0].size)} available there)`;
  if (usableDepth < 1) {
    status = "thin";
    note = `less than one ${side} contract is offered within ${(maxSlippage * 100).toFixed(0)}¢ of the best ask`;
  } else if (!fill.fully) {
    note = `only ${fmt(fill.filled)} of ${fmt(tradeSize)} ${side} contracts are offered near the best price: it will buy those ${fmt(fill.filled)} at avg ${fill.avgPrice!.toFixed(3)}`;
  }
  return { side, status, bestAsk: best, depthAtBest: ladder[0].size, depthNear, totalDepth, fill, note };
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export interface EdgeAssessment {
  side: Side;
  /** Price used for the comparison: average fill if fillable, else best ask. */
  price: number | null;
  cents: number | null;
  /** Model beats the price by enough on paper, ignoring liquidity. */
  onPaper: boolean;
  /** On paper AND the size is actually buyable. Only this may be shown as a clear edge. */
  clear: boolean;
  strong: boolean;
  illiquid: boolean;
  liquidity: Liquidity;
  note: string;
}

/** `winProb` = model probability that `side` wins. Thresholds: >= 5 cents over the price and >= 60% win chance. */
/**
 * An edge is ANY expected profit after Kalshi's fee (default: at least half a cent per contract), however small: a thin but positive
 * trade is still worth taking. `cents` is the expected profit per contract after the fee.
 */
export function assessEdge(winProb: number, book: OrderBook | null, side: Side, tradeSize: number, secondsToClose: number, maxSlippage = 0.05, minProfit = 0.005): EdgeAssessment {
  const liq = assessLiquidity(book, side, tradeSize, maxSlippage);
  const price = liq.fill.avgPrice ?? liq.bestAsk;
  if (price === null) {
    return { side, price: null, cents: null, onPaper: false, clear: false, strong: false, illiquid: liq.status === "none" || liq.status === "unknown", liquidity: liq, note: `no ${side} price to compare against: ${liq.note}` };
  }
  // the fee is charged once per order and rounded up, so judge it at the size that can actually be bought
  const fee = feePerContract(price, Math.max(1, liq.fill.filled || tradeSize));
  const cents = (winProb - price - fee) * 100;
  const onPaper = cents >= minProfit * 100 - 1e-9 && secondsToClose > 20;
  const clear = onPaper && liq.status === "ok";
  const strong = clear && cents >= 8 && winProb >= 0.75;
  const illiquid = onPaper && liq.status !== "ok";
  const note = illiquid
    ? `model likes ${side} (${(winProb * 100).toFixed(0)}% vs ${(price * 100).toFixed(0)}¢) but it is not buyable at size: ${liq.note}`
    : clear
      ? `model ${(winProb * 100).toFixed(1)}% vs ${(price * 100).toFixed(0)}¢ + ${(fee * 100).toFixed(0)}¢ fee: expected profit ${cents.toFixed(1)}¢ per contract. ${liq.note}`
      : cents > 0
        ? `expected profit after the ${(fee * 100).toFixed(0)}¢ fee is only ${cents.toFixed(2)}¢ per contract, below the ${(minProfit * 100).toFixed(1)}¢ minimum`
        : `the ${side} price (${(price * 100).toFixed(0)}¢) plus the ${(fee * 100).toFixed(0)}¢ fee is at or above the model's ${(winProb * 100).toFixed(1)}%: no profit expected`;
  return { side, price, cents, onPaper, clear, strong, illiquid, liquidity: liq, note };
}

export interface SidePick {
  side: Side;
  edge: EdgeAssessment;
  yes: EdgeAssessment;
  no: EdgeAssessment;
  /** A side with a profit expected after the fee exists. */
  profitable: boolean;
  /** The profitable side is the opposite of the one the probability leans to. */
  flipped: boolean;
}

/**
 * Choose the side to trade by expected profit after the fee, not by which way the probability leans. In a tight market near 50/50 the
 * profitable side is whichever one the book prices too low, even when the model's lean is slight. If neither side is profitable it
 * falls back to the leaned side (so the caller can still explain why there is no trade).
 */
export function pickSide(p: number, book: OrderBook | null, tradeSize: number, secondsToClose: number, maxSlippage = 0.05, minProfit = 0.005): SidePick {
  const yes = assessEdge(p, book, "YES", tradeSize, secondsToClose, maxSlippage, minProfit);
  const no = assessEdge(1 - p, book, "NO", tradeSize, secondsToClose, maxSlippage, minProfit);
  const best = [yes, no].filter((e) => e.clear).sort((a, b) => (b.cents ?? 0) - (a.cents ?? 0))[0];
  const lean: Side = p >= 0.5 ? "YES" : "NO";
  const side = best ? best.side : lean;
  return { side, edge: side === "YES" ? yes : no, yes, no, profitable: !!best, flipped: !!best && best.side !== lean };
}
