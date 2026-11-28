import { authHeaders, type LoadedKey } from "./signer.ts";

export type TradeSide = "YES" | "NO";
export type OrderApi = "v2" | "legacy";

export interface BuyOrder {
  ticker: string;
  side: TradeSide;
  contracts: number;
  /** Highest price you will pay per contract of THIS side, in dollars (0..1). */
  limitPrice: number;
  clientOrderId: string;
}

export interface BuyResult {
  orderId: string | null;
  filled: number;
  avgPrice: number | null;
  feePaid: number | null;
  raw: unknown;
}

const PREFIX = "/trade-api/v2";
const num = (x: unknown): number | null => {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
const price4 = (p: number) => (Math.round(p * 10000) / 10000).toFixed(4);

export interface AccountPosition {
  ticker: string;
  /** Net YES contracts: positive = long YES, negative = long NO. */
  net: number;
  exposureUsd: number;
}

export interface RestingOrder {
  ticker: string;
  /** Which way the order pushes: bullish = wants YES to win, bearish = wants NO to win. */
  intent: "bullish" | "bearish";
  remaining: number;
  /** Cash reserved by a resting buy order. */
  committedUsd: number;
}

/**
 * Kalshi splits each account's cash into exchange shards, one per group of markets, and an order is checked only against the cash on its market's
 * shard. The 15-minute crypto markets are on shard 2 ("Crypto and Commodities"). The Kalshi app moves cash there by itself when you place an order;
 * orders sent through the API do not, so crypto orders are refused ("insufficient balance") while the cash sits on another shard.
 */
export const CRYPTO_SHARD = 2;

export interface AccountSnapshot {
  /** Cash on every shard together. */
  balanceUsd: number | null;
  /** Cash on each exchange shard (Kalshi's balance_breakdown), when it reports it: what an order on that shard's markets can actually use. */
  shardCashUsd?: Record<number, number>;
  /** Kalshi's own mark-to-market value of the positions you hold (portfolio_value), when it reports it. */
  portfolioUsd?: number | null;
  positions: AccountPosition[];
  resting: RestingOrder[];
  fetchedAt: number;
}

const dollars = (x: unknown): number | null => {
  const n = num(x);
  return n === null ? null : n;
};

/** Parse `/portfolio/positions` defensively across the cent and dollar field variants. */
export function parsePositions(j: any): AccountPosition[] {
  const out: AccountPosition[] = [];
  for (const r of (j?.market_positions ?? []) as any[]) {
    const net = num(r?.position_fp ?? r?.position);
    if (!r?.ticker || net === null || net === 0) continue;
    let exposure = dollars(r.market_exposure_dollars);
    if (exposure === null) {
      const c = num(r.market_exposure);
      exposure = c !== null ? c / 100 : Math.abs(net) * 0.5; // unknown cost: assume half a dollar per contract
    }
    out.push({ ticker: r.ticker, net, exposureUsd: Math.abs(exposure) });
  }
  return out;
}

/** Parse resting orders from `/portfolio/orders?status=resting` (legacy yes/no + action, or V2 bid/ask). */
export function parseRestingOrders(j: any): RestingOrder[] {
  const out: RestingOrder[] = [];
  for (const o of (j?.orders ?? []) as any[]) {
    const remaining = num(o?.remaining_count_fp ?? o?.remaining_count);
    if (!o?.ticker || remaining === null || remaining <= 0) continue;
    const side = String(o.side ?? "").toLowerCase();
    const action = String(o.action ?? "buy").toLowerCase();
    const yesP = num(o.yes_price_dollars) ?? (num(o.yes_price) !== null ? num(o.yes_price)! / 100 : null) ?? num(o.price);
    const noP = num(o.no_price_dollars) ?? (num(o.no_price) !== null ? num(o.no_price)! / 100 : null) ?? (yesP !== null ? 1 - yesP : null);
    let intent: RestingOrder["intent"];
    let committed = 0;
    if (side === "yes" || side === "bid") {
      intent = action === "sell" ? "bearish" : "bullish";
      if (intent === "bullish") committed = remaining * (yesP ?? 1);
    } else if (side === "no") {
      intent = action === "sell" ? "bullish" : "bearish";
      if (intent === "bearish") committed = remaining * (noP ?? 1);
    } else if (side === "ask") {
      intent = "bearish";
      committed = remaining * (1 - (yesP ?? 0));
    } else continue;
    out.push({ ticker: o.ticker, intent, remaining, committedUsd: committed });
  }
  return out;
}

export class TradeError extends Error {
  status: number;
  body: string;
  constructor(status: number, message: string, body = "") {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/** A stop-loss sale of contracts this app bought: immediate-or-cancel, at or above a floor price. The only sell the app can send. */
export interface SellOrder {
  ticker: string;
  /** The side being held (and sold). */
  side: TradeSide;
  contracts: number;
  /** Lowest price you will accept per contract of THIS side, in dollars (0..1). */
  minPrice: number;
  clientOrderId: string;
}

export function buildSellBody(o: SellOrder, api: OrderApi): { path: string; body: Record<string, unknown> } {
  const count = api === "legacy" ? Math.floor(o.contracts) : Math.floor(o.contracts * 100 + 1e-6) / 100; // V2 takes partial contracts (hundredths)
  if (!(count >= (api === "legacy" ? 1 : 0.01)) || !Number.isFinite(o.contracts)) throw new Error(api === "legacy" ? "contracts must be at least 1" : "contracts must be at least 0.01");
  if (!(o.minPrice > 0 && o.minPrice < 1)) throw new Error("minimum price must be between 0 and 1");
  if (o.side !== "YES" && o.side !== "NO") throw new Error("side must be YES or NO");
  if (api === "legacy") {
    const cents = Math.round(o.minPrice * 100);
    return {
      path: "/portfolio/orders",
      body: {
        ticker: o.ticker,
        client_order_id: o.clientOrderId,
        side: o.side === "YES" ? "yes" : "no",
        action: "sell",
        type: "limit",
        count,
        ...(o.side === "YES" ? { yes_price: cents } : { no_price: cents }),
        time_in_force: "immediate_or_cancel",
      },
    };
  }
  // V2's single YES book: selling YES at p offers it ("ask"); selling NO at p is buying YES at 1-p ("bid"), which closes a NO position.
  const yesBook = o.side === "YES";
  return {
    path: "/portfolio/events/orders",
    body: {
      ticker: o.ticker,
      side: yesBook ? "ask" : "bid",
      count: count.toFixed(2),
      price: price4(yesBook ? o.minPrice : 1 - o.minPrice),
      time_in_force: "immediate_or_cancel",
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: o.clientOrderId,
      cancel_order_on_pause: true,
    },
  };
}

/** GET /portfolio/balance: total cash (cents, or a dollar string), Kalshi's value of the positions, and the cash on each exchange shard. */
export function parseBalance(j: any): { cashUsd: number | null; portfolioUsd: number | null; shardCashUsd?: Record<number, number> } {
  const cents = num(j?.balance);
  const pv = num(j?.portfolio_value);
  const out: { cashUsd: number | null; portfolioUsd: number | null; shardCashUsd?: Record<number, number> } = { cashUsd: cents !== null ? cents / 100 : num(j?.balance_dollars), portfolioUsd: pv !== null ? pv / 100 : num(j?.portfolio_value_dollars) };
  if (Array.isArray(j?.balance_breakdown)) {
    const shards: Record<number, number> = {};
    for (const r of j.balance_breakdown) {
      const i = num(r?.exchange_index);
      const v = num(r?.balance);
      if (i !== null && v !== null) shards[i] = (shards[i] ?? 0) + v; // dollars (Kalshi sums subaccounts already)
    }
    out.shardCashUsd = shards;
  }
  return out;
}

/** The intra-account transfer: from one shard's cash to another's, amount in centicents (1/100 of a cent: $1 = 10,000). */
export function buildShardTransferBody(amountUsd: number, fromShard: number, toShard: number, clientTransferId: string) {
  if (!(amountUsd >= 0.01) || !Number.isFinite(amountUsd)) throw new Error("the amount must be at least $0.01");
  if (fromShard === toShard) throw new Error("the cash is already on that shard");
  return { source: "event_contract", destination: "event_contract", amount: Math.round(amountUsd * 100) * 100, source_exchange_shard: fromShard, destination_exchange_shard: toShard, client_transfer_id: clientTransferId };
}

/** Request bodies. Every order the app can produce is a buy, except the stop-loss sale above. */
export function buildBuyBody(o: BuyOrder, api: OrderApi): { path: string; body: Record<string, unknown> } {
  const count = api === "legacy" ? Math.floor(o.contracts) : Math.floor(o.contracts * 100 + 1e-6) / 100; // V2 takes partial contracts (hundredths)
  if (!(count >= (api === "legacy" ? 1 : 0.01)) || !Number.isFinite(o.contracts)) throw new Error(api === "legacy" ? "contracts must be at least 1" : "contracts must be at least 0.01");
  if (!(o.limitPrice > 0 && o.limitPrice < 1)) throw new Error("limit price must be between 0 and 1");
  if (o.side !== "YES" && o.side !== "NO") throw new Error("side must be YES or NO");
  if (api === "legacy") {
    const cents = Math.round(o.limitPrice * 100);
    return {
      path: "/portfolio/orders",
      body: {
        ticker: o.ticker,
        client_order_id: o.clientOrderId,
        side: o.side === "YES" ? "yes" : "no",
        action: "buy",
        type: "limit",
        count,
        ...(o.side === "YES" ? { yes_price: cents } : { no_price: cents }),
        time_in_force: "immediate_or_cancel",
      },
    };
  }
  // V2 uses a single YES book: "bid" = buy YES. Buying NO at p is the same contract as offering YES at 1-p ("ask"),
  // which for an account holding no YES opens a NO position. The trader refuses to send NO buys when YES is held.
  const yesBook = o.side === "YES";
  return {
    path: "/portfolio/events/orders",
    body: {
      ticker: o.ticker,
      side: yesBook ? "bid" : "ask",
      count: count.toFixed(2),
      price: price4(yesBook ? o.limitPrice : 1 - o.limitPrice),
      time_in_force: "immediate_or_cancel", // fills what it can right now at or better than the limit; nothing rests on the book
      self_trade_prevention_type: "taker_at_cross",
      client_order_id: o.clientOrderId,
      cancel_order_on_pause: true,
    },
  };
}

export function parseBuyResponse(j: any, api: OrderApi): BuyResult {
  if (api === "legacy") {
    const o = j?.order ?? j;
    const filled = num(o?.taker_fill_count ?? o?.fill_count) ?? 0;
    const costCents = num(o?.taker_fill_cost);
    return { orderId: o?.order_id ?? null, filled, avgPrice: filled > 0 && costCents !== null ? costCents / 100 / filled : null, feePaid: num(o?.taker_fees) !== null ? num(o?.taker_fees)! / 100 : null, raw: j };
  }
  return { orderId: j?.order_id ?? null, filled: num(j?.fill_count) ?? 0, avgPrice: num(j?.average_fill_price), feePaid: num(j?.average_fee_paid), raw: j };
}

/**
 * V2 has one YES book: a NO order is an order on YES at 1 - p, and the reply's average price is the YES price. So a NO buy that the reply reports at
 * 18¢ really cost 82¢ per contract (and a NO sale reported at 18¢ really sold at 82¢). Convert it back to the side's own price. The order's own limit
 * is the sanity check: a buy cannot have cost more than its limit, a sale cannot have brought in less than its floor.
 */
export function ownSidePrice(reported: number | null, side: TradeSide, api: OrderApi, kind: "buy" | "sell", limit: number): number | null {
  if (reported === null || api !== "v2" || side !== "NO") return reported;
  const flipped = Math.round((1 - reported) * 10000) / 10000;
  const ok = (p: number) => (kind === "buy" ? p <= limit + 0.005 : p >= limit - 0.005);
  if (ok(flipped)) return flipped;
  return ok(reported) ? reported : flipped;
}

export class TradeClient {
  apiBase: string;
  keyId: string;
  private key: LoadedKey;
  private f: typeof fetch;
  orderApi: OrderApi;

  constructor(apiBase: string, keyId: string, key: LoadedKey, orderApi: OrderApi = "v2", fetchImpl: typeof fetch = fetch) {
    this.apiBase = apiBase.replace(/\/+$/, "");
    this.keyId = keyId;
    this.key = key;
    this.orderApi = orderApi;
    this.f = fetchImpl;
  }

  /** How far this computer's clock is behind (+) or ahead (-) of Kalshi's, learned from the "Date" header of its replies. Signatures use Kalshi's time. */
  skewMs = 0;

  private async request(method: "GET" | "POST", path: string, body?: unknown, retried = false): Promise<any> {
    const full = PREFIX + path;
    const headers: Record<string, string> = { accept: "application/json", ...authHeaders(this.keyId, this.key, method, full, Date.now() + this.skewMs) };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.f(this.apiBase + full, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    const server = Date.parse(res.headers?.get?.("date") ?? "");
    if (Number.isFinite(server)) this.skewMs = server - Date.now() + 500; // the Date header is whole seconds: aim in the middle of that second
    if (!res.ok) {
      // "header timestamp expired": this computer's clock is off. Learn Kalshi's time from the reply and send the same request once more.
      if (res.status === 401 && /timestamp/i.test(text) && !retried && Number.isFinite(server)) return this.request(method, path, body, true);
      throw new TradeError(res.status, `Kalshi returned HTTP ${res.status} for ${method} ${path}`, text.slice(0, 400));
    }
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }

  /** Cash balance in dollars (also proves the key works). */
  async balanceUsd(): Promise<number | null> {
    return (await this.balanceInfo()).cashUsd;
  }

  /** Cash, plus Kalshi's own value of the positions held (so the total is Kalshi's number, not our guess). */
  async balanceInfo(): Promise<{ cashUsd: number | null; portfolioUsd: number | null; shardCashUsd?: Record<number, number> }> {
    const j = await this.request("GET", "/portfolio/balance");
    return parseBalance(j);
  }

  /** One shard top-up at a time for every trader using this key, so two traders short of cash at once do not both move it. */
  private moving: Promise<unknown> = Promise.resolve();
  /** How long to wait between balance reads while a move goes through (tests set it to 0). */
  moveWaitMs = 1000;

  /**
   * Make sure shard `toShard` holds at least `needUsd`: if it is short, the shortfall is moved over from the shard holding the most cash (what the
   * Kalshi app does by itself before an order). Kalshi processes a move shortly after, so this waits (up to about 5 s) until the balance shows it.
   */
  async ensureShardCash(needUsd: number, toShard: number, newId: () => string): Promise<{ movedUsd: number; fromShard: number | null; haveUsd: number }> {
    const run = async () => {
      const b = await this.balanceInfo();
      const shards = b.shardCashUsd;
      if (!shards) throw new Error("Kalshi did not report the cash on each shard");
      const have = shards[toShard] ?? 0;
      if (have >= needUsd - 1e-9) return { movedUsd: 0, fromShard: null, haveUsd: have };
      const from = Object.entries(shards).map(([i, v]) => ({ i: Number(i), v })).filter((x) => x.i !== toShard && x.v >= 0.01).sort((a, z) => z.v - a.v)[0];
      if (!from) return { movedUsd: 0, fromShard: null, haveUsd: have };
      const amt = Math.min(Math.ceil((needUsd - have) * 100 - 1e-6) / 100, Math.floor(from.v * 100 + 1e-6) / 100);
      if (!(amt >= 0.01)) return { movedUsd: 0, fromShard: null, haveUsd: have };
      await this.moveCash(amt, from.i, toShard, newId());
      for (let k = 0; k < 5; k++) {
        await new Promise((r) => setTimeout(r, this.moveWaitMs));
        const now = await this.balanceInfo().catch(() => null);
        const h = now?.shardCashUsd?.[toShard];
        if (h !== undefined && h >= have + amt - 0.005) return { movedUsd: amt, fromShard: from.i, haveUsd: h };
      }
      return { movedUsd: amt, fromShard: from.i, haveUsd: have }; // sent, but Kalshi does not show it yet
    };
    const p = this.moving.then(run, run);
    this.moving = p.catch(() => {});
    return p;
  }

  /** Move cash between two exchange shards of this account (Kalshi's intra-account transfer). Nothing leaves the account. Kalshi processes it shortly after. */
  async moveCash(amountUsd: number, fromShard: number, toShard: number, clientTransferId: string): Promise<{ transferId: string | null }> {
    const j = await this.request("POST", "/portfolio/intra_exchange_instance_transfer", buildShardTransferBody(amountUsd, fromShard, toShard, clientTransferId));
    return { transferId: j?.transfer_id ?? null };
  }

  /** Net YES position in the market: positive = long YES, negative = long NO, 0 = none. Throws if it cannot be read. */
  async netYesPosition(ticker: string): Promise<number> {
    const j = await this.request("GET", `/portfolio/positions?ticker=${encodeURIComponent(ticker)}`);
    const rows: any[] = j?.market_positions ?? [];
    const row = rows.find((r) => r?.ticker === ticker);
    if (!row) return 0;
    const v = num(row.position_fp ?? row.position);
    if (v === null) throw new Error("position field not recognised");
    return v;
  }

  /** Perpetuals fee schedule (fractions of notional). Needs the key: Kalshi only serves it to signed requests. */
  async feeTierRates(): Promise<{ schedule: string; tier: number; maker: number; taker: number }[]> {
    const j = await this.request("GET", "/margin/fee_tier_rates");
    return ((j?.fee_tier_rates ?? []) as any[]).map((r) => ({ schedule: String(r.fee_schedule), tier: Number(r.tier), maker: Number(r.maker_fee_rate), taker: Number(r.taker_fee_rate) })).filter((r) => Number.isFinite(r.taker) && Number.isFinite(r.maker));
  }

  /** Everything the bot must respect before buying: cash, positions you already hold, and your resting orders. */
  async account(now = Date.now()): Promise<AccountSnapshot> {
    const [bal, pos, ord] = await Promise.all([this.balanceInfo(), this.request("GET", "/portfolio/positions?limit=200"), this.request("GET", "/portfolio/orders?status=resting&limit=200")]);
    return { balanceUsd: bal.cashUsd, portfolioUsd: bal.portfolioUsd, ...(bal.shardCashUsd ? { shardCashUsd: bal.shardCashUsd } : {}), positions: parsePositions(pos), resting: parseRestingOrders(ord), fetchedAt: now };
  }

  /** Stop-loss sale of contracts the bot bought (the trader checks the account holds them first). */
  async placeSell(o: SellOrder): Promise<BuyResult> {
    const { path, body } = buildSellBody(o, this.orderApi);
    const r = parseBuyResponse(await this.request("POST", path, body), this.orderApi);
    return { ...r, avgPrice: ownSidePrice(r.avgPrice, o.side, this.orderApi, "sell", o.minPrice) };
  }

  async placeBuy(o: BuyOrder): Promise<BuyResult> {
    const { path, body } = buildBuyBody(o, this.orderApi);
    const r = parseBuyResponse(await this.request("POST", path, body), this.orderApi);
    return { ...r, avgPrice: ownSidePrice(r.avgPrice, o.side, this.orderApi, "buy", o.limitPrice) };
  }
}
