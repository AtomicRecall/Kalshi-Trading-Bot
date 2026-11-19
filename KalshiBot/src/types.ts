/** One BRTI observation as published by Kalshi: epoch milliseconds and index level (USD). */
export interface Obs {
  t: number;
  v: number;
}

export interface MarketOdds {
  ticker: string;
  eventTicker: string;
  title: string;
  status: string;
  strike: number | null;
  openTime: string;
  closeTime: string;
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  last: number | null;
  volume: number | null;
  openInterest: number | null;
  rulesPrimary: string;
  /** Settlement result once known: "yes", "no", or empty while unsettled. */
  result: string;
  fetchedAt: number;
}

export interface ImpliedProb {
  /** Market-implied P(YES), null when no usable quote exists. */
  p: number | null;
  method: "mid" | "last-trade" | "unavailable";
  spread: number | null;
  note: string;
}

export const HORIZONS = [180, 300, 600, 900] as const;
export type Horizon = (typeof HORIZONS)[number];

export interface Level {
  /** Bid price in dollars (0..1) and contracts available. */
  price: number;
  size: number;
}

/** Bids only, best (highest) first, exactly as Kalshi publishes them. */
export interface OrderBook {
  yesBids: Level[];
  noBids: Level[];
  fetchedAt: number;
}
