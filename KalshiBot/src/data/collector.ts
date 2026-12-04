import { EventEmitter } from "node:events";
import { KalshiClient, eventTickerFor, KalshiHttpError } from "../kalshi/client.ts";
import { PriceSeries } from "./series.ts";
import { ObsLog } from "./persist.ts";
import type { MarketOdds, Obs, OrderBook } from "../types.ts";

export type ConnState = "connecting" | "live" | "stale" | "disconnected";
/** A price poll that has not come back after this long is given up (the request itself times out after 10 s; this is the safety net). */
export const POLL_HUNG_MS = 30_000;

export interface CollectorConfig {
  pollMs: number;
  marketPollMs: number;
  /** When set, the order book alone is refreshed this often between the market polls (a trader holds a position here). */
  bookPollMs?: number | null;
  staleAfterMs: number;
  backfillHours: number;
  keepHours: number;
  log?: ObsLog;
}

export interface ConnEvent {
  at: number;
  kind: "start" | "connected" | "disconnected" | "stale" | "recovered" | "market-change" | "backfill";
  detail: string;
}

/**
 * Owns the price series. Backfills once (hourly historical events, each a 1h window), then polls only the
 * live event and merges observations newer than what is stored. Polls never overlap; failures back off.
 */
export class Collector extends EventEmitter {
  series = new PriceSeries();
  market: MarketOdds | null = null;
  book: OrderBook | null = null;
  bookTicker: string | null = null;
  bookError: string | null = null;
  state: ConnState = "connecting";
  lastSuccessAt: number | null = null;
  lastNewObsAt: number | null = null;
  lastError: string | null = null;
  /** Newest observation age against Kalshi's own server clock at the last poll (the feed's real lag), and our request round trip. */
  feedLagMs: number | null = null;
  pollRttMs: number | null = null;
  errors: { at: number; msg: string }[] = [];
  events: ConnEvent[] = [];
  stats = { polls: 0, failures: 0, duplicatesSkipped: 0, conflicts: 0, accepted: 0, backfilledPoints: 0 };
  eventTicker: string | null = null;
  private running = false;
  private inflight = false;
  /** When the poll in flight started: a poll that has not come back after POLL_HUNG_MS is given up, so one stuck request cannot stop the feed. */
  private inflightSince = 0;
  private failStreak = 0;
  private timer: NodeJS.Timeout | null = null;
  private marketTimer: NodeJS.Timeout | null = null;
  private marketInflight = false;
  private bookTimer: NodeJS.Timeout | null = null;
  private bookInflight = false;

  client: KalshiClient;
  cfg: CollectorConfig;

  constructor(client: KalshiClient, cfg: CollectorConfig) {
    super();
    this.client = client;
    this.cfg = cfg;
  }

  private note(kind: ConnEvent["kind"], detail: string): void {
    this.events.push({ at: Date.now(), kind, detail });
    if (this.events.length > 200) this.events.shift();
  }

  private setState(s: ConnState, detail = ""): void {
    if (s === this.state) return;
    const prev = this.state;
    this.state = s;
    this.note(s === "live" ? (prev === "connecting" ? "connected" : "recovered") : s === "stale" ? "stale" : "disconnected", detail || s);
    this.emit("state", s);
  }

  private ingest(obs: Obs[], persist = true) {
    const r = this.series.merge(obs);
    this.stats.duplicatesSkipped += r.duplicates;
    this.stats.conflicts += r.conflicts;
    this.stats.accepted += r.added;
    if (persist && r.accepted.length) this.cfg.log?.append(r.accepted);
    return r;
  }

  /** Load persisted history, then backfill missing hours via historical events. */
  async start(): Promise<void> {
    this.running = true;
    this.note("start", "collector started");
    if (this.cfg.log) {
      const saved = this.cfg.log.load();
      const r = this.ingest(saved, false);
      this.note("backfill", `restored ${r.added} observations from disk`);
    }
    this.series.trim(this.cfg.keepHours * 3600_000);
    await this.refreshMarket().catch((e) => this.recordError(e));
    await this.backfill().catch((e) => this.recordError(e));
    this.loopPoll();
    this.loopMarket();
    this.loopBook();
  }

  /**
   * Start over after an outage: the polling loops again from scratch (no waiting out the back-off), the gap filled from history; the data already
   * in memory is kept. A loop still waiting on an old request ends quietly (the generation it belongs to is over).
   */
  async restart(): Promise<void> {
    this.stop();
    this.running = true;
    this.failStreak = 0;
    this.inflight = false;
    this.note("start", "collector restarted after an outage");
    const g = this.gen;
    await this.refreshMarket().catch((e) => this.recordError(e));
    await this.backfill().catch((e) => this.recordError(e));
    if (!this.running || g !== this.gen) return;
    this.loopPoll();
    this.loopMarket();
    this.loopBook();
  }

  /** Bumped by every stop: a loop from an earlier run does not schedule itself again. */
  private gen = 0;

  stop(): void {
    this.gen++;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.marketTimer) clearTimeout(this.marketTimer);
    if (this.bookTimer) clearTimeout(this.bookTimer);
  }

  private recordError(e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.lastError = msg;
    this.errors.push({ at: Date.now(), msg });
    if (this.errors.length > 100) this.errors.shift();
  }

  /** Fetch hourly historical windows going back until backfillHours is covered or stored history already covers the hour. */
  private async backfill(): Promise<void> {
    const now = Date.now();
    const want = now - this.cfg.backfillHours * 3600_000;
    const q = 900_000;
    let close = Math.floor(now / q) * q - 900_000; // newest fully closed window
    let pulled = 0;
    let misses = 0;
    for (let i = 0; i < this.cfg.backfillHours + 2 && this.running; i++, close -= 3600_000) {
      const winStart = close - 3600_000;
      if (winStart < want) break;
      if (this.coveredBetween(winStart, close)) continue;
      const ticker = eventTickerFor(this.client.series, close);
      try {
        const ld = await this.client.liveData(ticker);
        const r = this.ingest(ld.obs);
        pulled += r.added;
        misses = 0;
      } catch (e) {
        if (e instanceof KalshiHttpError && (e.status === 404 || e.status === 400)) {
          if (++misses > 6) break;
          continue;
        }
        this.recordError(e);
        break;
      }
    }
    this.stats.backfilledPoints += pulled;
    this.note("backfill", `historical backfill added ${pulled} observations`);
  }

  private coveredBetween(a: number, b: number): boolean {
    const i = this.series.indexAtOrBefore(b);
    const j = this.series.indexAtOrBefore(a);
    if (i < 0 || j < 0) return false;
    return i - j >= ((b - a) / 1000) * 0.95;
  }

  /** The order book, only if it belongs to the current market and is fresh enough to trust. */
  bookFor(ticker: string | undefined, maxAgeMs = 30_000, now = Date.now()): OrderBook | null {
    if (!ticker || !this.book || this.bookTicker !== ticker) return null;
    return now - this.book.fetchedAt <= maxAgeMs ? this.book : null;
  }

  async refreshMarket(): Promise<void> {
    if (this.marketInflight) return;
    this.marketInflight = true;
    try {
      const m = await this.client.currentMarket();
      if (m) {
        if (!this.market || this.market.ticker !== m.ticker) {
          this.note("market-change", `${this.market?.ticker ?? "none"} -> ${m.ticker}`);
        }
        this.market = m;
        this.eventTicker = m.eventTicker;
        try {
          this.book = await this.client.orderbook(m.ticker);
          this.bookTicker = m.ticker;
          this.bookError = null;
        } catch (e) {
          this.bookError = e instanceof Error ? e.message : String(e);
          if (this.bookTicker !== m.ticker) this.book = null;
        }
        this.emit("market", m);
      } else if (this.market && Date.parse(this.market.closeTime) < Date.now()) {
        // Window closed and the next one is not open yet: keep it but flag it as closed.
        this.market = { ...this.market, status: "closed" };
      }
    } finally {
      this.marketInflight = false;
    }
  }

  /**
   * Fetch only the order book of the current market (one request), for when prices must be fresher than the market poll gives: a trader holds a
   * position here, or a copy is about to buy. Skipped while a market refresh or another book refresh is in flight, and once the window has
   * closed. Returns whether a new book was stored.
   */
  async refreshBook(now = Date.now()): Promise<boolean> {
    const m = this.market;
    if (!m || this.bookInflight || this.marketInflight || !(Date.parse(m.closeTime) > now)) return false;
    this.bookInflight = true;
    try {
      const book = await this.client.orderbook(m.ticker);
      // the market may have rolled over while the request was out: a book of the old market is not kept
      if (this.market?.ticker !== m.ticker) return false;
      this.book = book;
      this.bookTicker = m.ticker;
      this.bookError = null;
      this.emit("market", this.market);
      return true;
    } catch (e) {
      this.bookError = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      this.bookInflight = false;
    }
  }

  /** While cfg.bookPollMs is set, keep the order book that fresh between the market polls. */
  private loopBook(): void {
    if (!this.running) return;
    const g = this.gen;
    this.bookTimer = setTimeout(async () => {
      const every = this.cfg.bookPollMs;
      if (every && (!this.book || Date.now() - this.book.fetchedAt >= every)) await this.refreshBook().catch(() => false);
      if (g !== this.gen) return;
      this.loopBook();
    }, 1000);
  }

  private loopMarket(): void {
    if (!this.running) return;
    const g = this.gen;
    this.marketTimer = setTimeout(async () => {
      try {
        await this.refreshMarket();
      } catch (e) {
        this.recordError(e);
      }
      if (g !== this.gen) return;
      this.loopMarket();
    }, this.cfg.marketPollMs);
  }

  /**
   * Event whose chart feed to poll. While the listed market is still open that is its event; between windows
   * (list momentarily empty or window already closed) it is derived from the newest observation time, which is
   * immune to local clock skew (Kalshi timestamps can differ from the machine clock by tens of seconds).
   */
  liveTicker(): string {
    const ref = this.series.lastT ?? Date.now();
    const m = this.market;
    if (m && m.eventTicker && Date.parse(m.closeTime) > ref) return m.eventTicker;
    return eventTickerFor(this.client.series, Math.ceil((ref + 1) / 900_000) * 900_000);
  }

  /** One live poll. Guarded against overlap. Returns number of new observations. */
  async pollOnce(): Promise<number> {
    if (this.inflight) {
      if (Date.now() - this.inflightSince < POLL_HUNG_MS) return 0;
      // the last poll never came back (a request that hung): give it up and poll again, or the coin's price would stop updating for good
      this.recordError(new Error(`a price request hung for over ${Math.round(POLL_HUNG_MS / 1000)}s: polling again`));
    }
    this.inflight = true;
    this.inflightSince = Date.now();
    this.stats.polls++;
    try {
      const ticker = this.liveTicker();
      const t0 = Date.now();
      const ld = await this.client.liveData(ticker);
      this.pollRttMs = Date.now() - t0;
      const newest = ld.obs.length ? ld.obs[ld.obs.length - 1].t : null;
      if (ld.serverTimeMs !== null && newest !== null) this.feedLagMs = Math.max(0, ld.serverTimeMs - newest);
      const horizon = Date.now() + 10 * 60_000; // tolerate local clock skew, reject obviously wrong events
      const r = this.ingest(ld.obs.filter((o) => o.t <= horizon));
      this.failStreak = 0;
      this.lastSuccessAt = Date.now();
      if (r.added > 0) {
        this.lastNewObsAt = Date.now();
        this.emit("obs", r.accepted);
        this.setState("live", "data flowing");
      }
      return r.added;
    } catch (e) {
      this.failStreak++;
      this.stats.failures++;
      this.recordError(e);
      if (e instanceof KalshiHttpError && e.status === 404) this.eventTicker = null; // re-derive on the next poll
      this.setState("disconnected", this.lastError ?? "poll failed");
      return 0;
    } finally {
      this.inflight = false;
    }
  }

  private loopPoll(): void {
    if (!this.running) return;
    const delay = this.failStreak ? Math.min(60_000, this.cfg.pollMs * 2 ** Math.min(this.failStreak, 5)) : this.cfg.pollMs;
    const g = this.gen;
    this.timer = setTimeout(async () => {
      // the next poll is always scheduled, whatever happens in this one (an error anywhere here used to stop the coin's feed for good: "STALE")
      let guard: ReturnType<typeof setTimeout> | undefined;
      try {
        const finished = await Promise.race([this.pollOnce().then(() => true), new Promise<boolean>((r) => (guard = setTimeout(() => r(false), POLL_HUNG_MS)))]);
        if (!finished) {
          // that poll is stuck: stop waiting for it, let the next one start (STALE used to stay until a restart)
          this.recordError(new Error(`a price request hung for over ${Math.round(POLL_HUNG_MS / 1000)}s: polling again`));
          this.inflight = false;
        }
        this.checkStale();
      } catch (e) {
        this.recordError(e);
      } finally {
        clearTimeout(guard);
        if (g === this.gen) this.loopPoll();
      }
    }, delay);
  }

  /** Connection counts as live only while new observations keep arriving. */
  checkStale(now = Date.now()): void {
    if (this.state === "disconnected" || this.state === "connecting") return;
    const ref = this.lastNewObsAt ?? 0;
    if (now - ref > this.cfg.staleAfterMs) this.setState("stale", `no new observations for ${Math.round((now - ref) / 1000)}s`);
  }
}
