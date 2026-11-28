import type { Obs, MarketOdds, ImpliedProb, OrderBook, Level } from "../types.ts";

/** Same endpoints on both; the server starts on prod (see startEnvFor), KALSHI_ENV=demo for the demo (or any URL via KALSHI_API). Market data is public, no keys needed. */
export const KALSHI_ENVS = { demo: "https://demo-api.kalshi.co", prod: "https://api.elections.kalshi.com" } as const;
export const DEFAULT_API = KALSHI_ENVS.demo;

export function resolveApiBase(envName?: string, override?: string): { env: string; apiBase: string } {
  if (override) return { env: envName ?? "custom", apiBase: override.replace(/\/+$/, "") };
  const key = (envName ?? "demo").toLowerCase();
  if (key === "prod" || key === "production" || key === "live" || key === "real") return { env: "prod", apiBase: KALSHI_ENVS.prod };
  if (key === "demo") return { env: "demo", apiBase: KALSHI_ENVS.demo };
  throw new Error(`unknown KALSHI_ENV "${envName}" (use demo or prod)`);
}

/** Which Kalshi the server starts on: the REAL one (kalshi.com) unless KALSHI_ENV=demo. A custom KALSHI_API url starts on demo (its data kept apart from the real data) unless KALSHI_ENV=prod. */
export function startEnvFor(e: { KALSHI_ENV?: string; KALSHI_API?: string }): "demo" | "prod" {
  return resolveApiBase(e.KALSHI_ENV ?? (e.KALSHI_API ? "demo" : "prod"), e.KALSHI_API).env === "prod" ? "prod" : "demo";
}

const toLevels = (rows: unknown, scale: number): Level[] => {
  if (!Array.isArray(rows)) return [];
  const out: Level[] = [];
  for (const r of rows) {
    const price = Number(r?.[0]) * scale;
    const size = Number(r?.[1]);
    const pr = Math.round(price * 10000) / 10000;
    if (Number.isFinite(pr) && Number.isFinite(size) && size > 0 && pr > 0 && pr < 1) out.push({ price: pr, size });
  }
  return out.sort((a, b) => b.price - a.price);
};

/** Parse `/markets/{ticker}/orderbook` (current dollar format, or the legacy integer-cent format). Bids only, best first. */
export function parseOrderbook(json: any, now = Date.now()): OrderBook {
  const fp = json?.orderbook_fp;
  if (fp && (Array.isArray(fp.yes_dollars) || Array.isArray(fp.no_dollars))) return { yesBids: toLevels(fp.yes_dollars, 1), noBids: toLevels(fp.no_dollars, 1), fetchedAt: now };
  const ob = json?.orderbook;
  if (ob && (Array.isArray(ob.yes) || Array.isArray(ob.no) || ob.yes === null || ob.no === null)) return { yesBids: toLevels(ob.yes, 0.01), noBids: toLevels(ob.no, 0.01), fetchedAt: now };
  throw new Error("orderbook payload not recognised");
}
export const DEFAULT_SERIES = "KXBTC15M";

export interface LiveData {
  eventTicker: string;
  coin: string;
  maturityMs: number;
  /** Kalshi server clock (HTTP Date header, 1 s resolution) at response time, or null. Immune to local clock skew. */
  serverTimeMs: number | null;
  isHistorical: boolean;
  obs: Obs[];
}

/** Parse the `/v1/live_data/events/{event}` payload that backs Kalshi's chart. Throws on malformed input. */
export function parseLiveData(json: any): LiveData {
  const ld = json?.live_data;
  const ts = ld?.details?.timeseries;
  if (!ld || !Array.isArray(ts)) throw new Error("live_data payload has no timeseries");
  const obs: Obs[] = [];
  for (const p of ts) {
    if (p && Number.isFinite(p.t) && Number.isFinite(p.v) && p.v > 0) obs.push({ t: p.t, v: p.v });
  }
  return {
    eventTicker: String(ld.details.event_ticker ?? ""),
    coin: String(ld.details.coin ?? ""),
    maturityMs: Number(ld.details.maturity_ts_ms ?? 0),
    serverTimeMs: null,
    isHistorical: Boolean(ld.is_historical),
    obs,
  };
}

const num = (x: unknown): number | null => {
  if (x === null || x === undefined || x === "") return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};

/** Parse one market object from `/trade-api/v2/markets`. Prices are dollars in [0,1]. */
export function parseMarket(m: any, now = Date.now()): MarketOdds {
  if (!m || typeof m.ticker !== "string") throw new Error("market payload missing ticker");
  return {
    ticker: m.ticker,
    eventTicker: String(m.event_ticker ?? ""),
    title: String(m.title ?? m.yes_sub_title ?? ""),
    status: String(m.status ?? ""),
    strike: num(m.floor_strike),
    openTime: String(m.open_time ?? ""),
    closeTime: String(m.close_time ?? ""),
    yesBid: num(m.yes_bid_dollars),
    yesAsk: num(m.yes_ask_dollars),
    noBid: num(m.no_bid_dollars),
    noAsk: num(m.no_ask_dollars),
    last: num(m.last_price_dollars),
    volume: num(m.volume_fp),
    openInterest: num(m.open_interest_fp),
    rulesPrimary: String(m.rules_primary ?? ""),
    result: String(m.result ?? ""),
    fetchedAt: now,
  };
}

const MAX_SPREAD = 0.25;

/**
 * Market-implied P(YES). Mid of the best bid/ask when both sides are quoted with a sane spread
 * (a quote is a price, not an unbiased probability: the spread is returned alongside).
 * Falls back to the last trade price (flagged), else unavailable. Never fabricated.
 */
export function impliedProbability(o: MarketOdds | null): ImpliedProb {
  if (!o) return { p: null, method: "unavailable", spread: null, note: "No market loaded" };
  const { yesBid: b, yesAsk: a } = o;
  if (b !== null && a !== null && a >= b && a > 0 && b > 0) {
    const spread = a - b;
    if (spread <= MAX_SPREAD) {
      return { p: (a + b) / 2, method: "mid", spread, note: `mid of YES bid ${b.toFixed(2)} / ask ${a.toFixed(2)}` };
    }
    if (o.last !== null && o.last > 0) {
      return { p: o.last, method: "last-trade", spread, note: `spread ${spread.toFixed(2)} too wide for mid; last trade used` };
    }
    return { p: null, method: "unavailable", spread, note: `spread ${spread.toFixed(2)} too wide, no last trade` };
  }
  if (o.last !== null && o.last > 0) {
    return { p: o.last, method: "last-trade", spread: null, note: "one-sided or empty book; last trade used" };
  }
  return { p: null, method: "unavailable", spread: null, note: "no bid/ask or last trade" };
}

/** Event ticker for a KXBTC15M-style series whose window closes at `closeMs` (ET wall clock in ticker). */
export function eventTickerFor(series: string, closeMs: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "2-digit",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(closeMs));
  const g = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${series}-${g("year")}${g("month").toUpperCase()}${g("day")}${g("hour")}${g("minute")}`;
}

export class KalshiHttpError extends Error {
  status: number;
  constructor(status: number, url: string) {
    super(`HTTP ${status} for ${url}`);
    this.status = status;
  }
}

export interface ClientOptions {
  apiBase?: string;
  series?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class KalshiClient {
  apiBase: string;
  series: string;
  timeoutMs: number;
  private f: typeof fetch;

  constructor(opts: ClientOptions = {}) {
    this.apiBase = opts.apiBase ?? DEFAULT_API;
    this.series = opts.series ?? DEFAULT_SERIES;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.f = opts.fetchImpl ?? fetch;
  }

  private async getJson(path: string, onDate?: (ms: number | null) => void): Promise<any> {
    const url = this.apiBase + path;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // the whole request, reading the reply included, must finish in time (the abort signal alone did not always end a reply that stalled mid-way)
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new Error(`Kalshi did not answer within ${Math.round(this.timeoutMs / 1000)}s: ${path}`));
      }, this.timeoutMs);
    });
    const work = (async () => {
      const res = await this.f(url, { signal: ctl.signal, headers: { accept: "application/json" } });
      if (!res.ok) throw new KalshiHttpError(res.status, url);
      const d = Date.parse(res.headers?.get?.("date") ?? "");
      onDate?.(Number.isFinite(d) ? d : null);
      return res.json();
    })();
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
      work.catch(() => {}); // a request given up on may still fail later: nobody is waiting for it
    }
  }

  async liveData(eventTicker: string): Promise<LiveData> {
    let server: number | null = null;
    const ld = parseLiveData(await this.getJson(`/v1/live_data/events/${encodeURIComponent(eventTicker)}`, (d) => (server = d)));
    ld.serverTimeMs = server;
    return ld;
  }

  /**
   * The currently trading market: earliest close time still in the future among open markets.
   * (The listing can contain stale zombie markets from months ago, so close_time and strike are validated.)
   */
  async currentMarket(now = Date.now()): Promise<MarketOdds | null> {
    const j = await this.getJson(`/trade-api/v2/markets?series_ticker=${this.series}&status=open&limit=50`);
    const ms = ((j.markets ?? []) as any[])
      .filter((m) => Date.parse(m.close_time) > now - 5_000 && Date.parse(m.close_time) < now + 24 * 3600_000 && m.floor_strike != null)
      .sort((a, b) => String(a.close_time).localeCompare(String(b.close_time)));
    return ms.length ? parseMarket(ms[0], now) : null;
  }

  /** Resting bids on both sides: the only honest source of how much can really be bought, and at what price. */
  async orderbook(ticker: string): Promise<OrderBook> {
    return parseOrderbook(await this.getJson(`/trade-api/v2/markets/${encodeURIComponent(ticker)}/orderbook`));
  }

  async market(ticker: string): Promise<MarketOdds> {
    const j = await this.getJson(`/trade-api/v2/markets/${encodeURIComponent(ticker)}`);
    return parseMarket(j.market);
  }
}
