/** Kalshi 15-minute crypto up/down series (KX<SYMBOL>15M). Each is analysed independently on its own chart feed. */
export interface AssetDef {
  symbol: string;
  name: string;
}

export const ALL_ASSETS: AssetDef[] = [
  { symbol: "BTC", name: "Bitcoin" },
  { symbol: "ETH", name: "Ethereum" },
  { symbol: "SOL", name: "Solana" },
  { symbol: "XRP", name: "XRP" },
  { symbol: "ZEC", name: "Zcash" },
  { symbol: "NEAR", name: "NEAR" },
  { symbol: "DOGE", name: "Dogecoin" },
  { symbol: "BNB", name: "BNB" },
  { symbol: "HYPE", name: "Hyperliquid" },
];

export const seriesFor = (symbol: string) => `KX${symbol}15M`;

export function selectAssets(csv: string | undefined): AssetDef[] {
  if (!csv) return ALL_ASSETS;
  const want = csv.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  const known = new Map(ALL_ASSETS.map((a) => [a.symbol, a]));
  return want.flatMap((s) => (known.has(s) ? [known.get(s)!] : []));
}
