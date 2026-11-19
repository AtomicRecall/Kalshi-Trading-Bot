/**
 * Kalshi charges its trading fee PER ORDER, not per contract: 7% x contracts x price x (1 - price), rounded UP to the next cent once.
 * So a bigger order pays less per contract (10 contracts at 50c: 18c = 1.8c each; 1 contract: 2c). Near 50c, where prices are tight and
 * the margin over the fee is smallest, getting this right decides whether a thin trade is worth taking.
 */
export const orderFee = (contracts: number, price: number) => Math.ceil(0.07 * contracts * price * (1 - price) * 100 - 1e-9) / 100;

/** Fee per contract for an order of `n` contracts (default 10, a typical size). */
export const feePerContract = (price: number, n = 10) => (n > 0 ? orderFee(n, price) / n : 0);

/** Expected profit per contract after the fee, for a contract bought at `price` that wins with probability `win` (pays $1), in an order of n. */
export const expectedProfit = (win: number, price: number, n = 10) => win - price - feePerContract(price, n);

/** Highest whole-cent price at which an order of n contracts still earns at least `minProfit` per contract after the fee. */
export function maxProfitablePrice(win: number, minProfit: number, n = 10): number {
  for (let c = Math.min(99, Math.floor(win * 100)); c >= 1; c--) {
    const p = c / 100;
    if (expectedProfit(win, p, n) >= minProfit - 1e-9) return p;
  }
  return 0;
}
