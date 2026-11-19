/**
 * One definition of profit for every trade the bot makes, paper or real, held to settlement or sold early:
 *
 *   gross profit = what the trade ended for  -  what it was bought for
 *   net profit   = gross profit  -  the fees paid (on the buy, and on the sale when it was sold early)
 *
 * "Ended for" is the settlement value ($1 per contract if the side won, $0 if it lost) or the price it was sold at. "Bought for" is the average price
 * actually paid. The bot's P&L figures, the ledger, positions and the journals all use this function.
 */
export interface Profit {
  boughtForUsd: number;
  endedForUsd: number;
  grossUsd: number;
  feesUsd: number;
  netUsd: number;
  /** Per contract. */
  endPrice: number;
}

export function tradeProfit(o: { contracts: number; buyPrice: number; endPrice: number; buyFee: number; sellFee?: number }): Profit {
  const boughtForUsd = o.contracts * o.buyPrice;
  const endedForUsd = o.contracts * o.endPrice;
  const feesUsd = o.buyFee + (o.sellFee ?? 0);
  return { boughtForUsd, endedForUsd, grossUsd: endedForUsd - boughtForUsd, feesUsd, netUsd: endedForUsd - boughtForUsd - feesUsd, endPrice: o.endPrice };
}

/** What one contract of this side is worth when the window settles. */
export const settlementPrice = (side: "YES" | "NO", result: "yes" | "no"): 1 | 0 => ((side === "YES") === (result === "yes") ? 1 : 0);
