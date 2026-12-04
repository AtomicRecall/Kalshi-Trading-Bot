import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KalshiClient } from "../kalshi/client.ts";
import { orderFee } from "../kalshi/fees.ts";
import { settlementPrice, tradeProfit } from "./profit.ts";

/**
 * Your own ledger: every order the bot filled, paper or live, in one environment (demo or real), with what happened to it.
 * It is built from that environment's order log (trades.jsonl) and Kalshi's official settlement of each window, and it can be read for
 * either environment at any time, regardless of which one the server is currently running.
 */
export type LedgerStatus = "open" | "pending" | "won" | "lost";

export interface LedgerEntry {
  id: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  tier: string;
  contracts: number;
  requested: number;
  avgPrice: number;
  limitPrice: number;
  /** Total fee for the order. */
  feeUsd: number;
  /** Price x contracts, before fees. */
  costUsd: number;
  status: LedgerStatus;
  /** Paper swing trade that was sold before the window settled: price it sold at and why. */
  sold?: { price: number; reason: string };
  closeMs: number | null;
  /** When this buy's 15-minute market closes, also for a trade sold early (whose closeMs is the sale time). */
  windowCloseMs?: number;
  result: "yes" | "no" | null;
  /** What it ended for per contract once decided: $1 / $0 at settlement, or the price it was sold at. Null while undecided. */
  endPrice: number | null;
  /** endPrice x contracts. */
  endedForUsd: number | null;
  /** What it ended for minus what it was bought for (before fees). */
  grossUsd: number | null;
  /** Profit or loss after the fee once settled, else null. */
  pnlUsd: number | null;
  /** pnl / (cost + fee). */
  roi: number | null;
  note: string;
  /** Settled from the bot's own price feed right after the window closed, until Kalshi publishes its official result (which then replaces it). */
  estimated?: boolean;
}

interface LogLine {
  /** "sell" marks a paper swing sale (not a buy). */
  kind?: "sell";
  price?: number;
  buyAt?: number;
  /** A sale covers every contract of the market's guard, top-ups included. */
  contracts?: number;
  pnlUsd?: number;
  reason?: string;
  at: number;
  mode: "paper" | "live";
  asset: string;
  ticker: string;
  side: "YES" | "NO";
  tier: string;
  requested: number;
  limitPrice: number;
  filled: number;
  avgPrice: number | null;
  feeUsd: number | null;
  status: string;
  note: string;
}

interface Resolved {
  closeMs: number | null;
  result: "yes" | "no" | null;
  checkedAt: number;
}

export interface Summary {
  trades: number;
  settled: number;
  wins: number;
  losses: number;
  open: number;
  pending: number;
  winRate: number | null;
  pnlUsd: number;
  feesUsd: number;
  costUsd: number;
  avgPnlUsd: number | null;
  roi: number | null;
  best: number | null;
  worst: number | null;
}

const empty = (): Summary => ({ trades: 0, settled: 0, wins: 0, losses: 0, open: 0, pending: 0, winRate: null, pnlUsd: 0, feesUsd: 0, costUsd: 0, avgPnlUsd: null, roi: null, best: null, worst: null });

export function summarize(rows: LedgerEntry[]): Summary {
  const s = empty();
  for (const e of rows) {
    s.trades++;
    s.costUsd += e.costUsd;
    s.feesUsd += e.feeUsd;
    if (e.status === "open") s.open++;
    else if (e.status === "pending") s.pending++;
    else {
      s.settled++;
      if (e.status === "won") s.wins++;
      else s.losses++;
      s.pnlUsd += e.pnlUsd ?? 0;
      s.best = s.best === null ? e.pnlUsd : Math.max(s.best, e.pnlUsd ?? 0);
      s.worst = s.worst === null ? e.pnlUsd : Math.min(s.worst, e.pnlUsd ?? 0);
    }
  }
  s.winRate = s.settled ? s.wins / s.settled : null;
  s.avgPnlUsd = s.settled ? s.pnlUsd / s.settled : null;
  const settledCost = rows.filter((e) => e.status === "won" || e.status === "lost").reduce((a, e) => a + e.costUsd + e.feeUsd, 0);
  s.roi = settledCost > 0 ? s.pnlUsd / settledCost : null;
  return s;
}

/** Profit of one filled order given the official result. */
export function settle(side: "YES" | "NO", contracts: number, avg: number, fee: number, result: "yes" | "no"): { won: boolean; pnl: number } {
  const won = (side === "YES") === (result === "yes");
  return { won, pnl: tradeProfit({ contracts, buyPrice: avg, endPrice: settlementPrice(side, result), buyFee: fee }).netUsd };
}

/**
 * The sale that closed a buy. A sale is recorded against the FIRST buy of its guard (buyAt), but top-ups of the same market join that guard and are sold with
 * it, so a buy belongs to the sale of its market that came after it and whose guard started at or before it.
 */
function saleOf(sells: LogLine[] | Map<string, LogLine[]>, l: LogLine): LogLine | undefined {
  const list = Array.isArray(sells) ? sells : sells.get(l.mode + ":" + l.ticker) ?? [];
  return list.find((s) => s.ticker === l.ticker && s.mode === l.mode && s.buyAt !== undefined && l.at >= s.buyAt && l.at <= s.at);
}
/** The sales by mode and contract, so finding a buy's sale does not scan every sale. */
function sellIndex(lines: LogLine[]): Map<string, LogLine[]> {
  const m = new Map<string, LogLine[]>();
  for (const l of lines) if (l.kind === "sell") (m.get(l.mode + ":" + l.ticker) ?? m.set(l.mode + ":" + l.ticker, []).get(l.mode + ":" + l.ticker)!).push(l);
  return m;
}

export class Ledger {
  readonly env: string;
  readonly dir: string;
  private client: KalshiClient;
  private cache = new Map<string, Resolved>();
  private file: string;
  private lastRefresh = 0;
  private inflight = false;
  /** The trade log as last read, and the file size and time it had then: it is only read and parsed again when the file changed. */
  private logCache: { key: string; lines: LogLine[]; sells: Map<string, LogLine[]> } | null = null;
  /** The last entries() result and what it depended on (a trader asks for it several times a second). */
  private entriesCache: { key: string; out: LedgerEntry[] } | null = null;
  /** Goes up whenever a market's result or close time is learned. */
  private cacheVer = 0;

  private logName: string;
  /** Paper trades made before this time were set aside by a reset and no longer count. */
  paperSince: () => number = () => 0;
  /** Real-money trades made before this time were set aside by a real-money P&L reset and no longer count (nothing changes on Kalshi). */
  liveSince: () => number = () => 0;

  constructor(env: string, dir: string, apiBase: string, fetchImpl?: typeof fetch, logName = "trades.jsonl", cacheName = "ledger-results.json") {
    this.env = env;
    this.dir = dir;
    this.logName = logName;
    this.client = new KalshiClient({ apiBase, fetchImpl });
    this.file = join(dir, cacheName);
    if (existsSync(this.file)) {
      try {
        const j = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, Resolved>;
        for (const [k, v] of Object.entries(j)) this.cache.set(k, v);
      } catch {}
    }
  }

  /** The trade log, parsed. Reading and parsing a long log took up to a second and blocked the server (every click waited), so it is only
   *  done again when the file's size or time changed. */
  private readLog(): LogLine[] {
    return this.log().lines;
  }
  private log(): { key: string; lines: LogLine[]; sells: Map<string, LogLine[]> } {
    const p = join(this.dir, this.logName);
    let key = "none";
    try {
      const st = statSync(p);
      key = st.size + ":" + st.mtimeMs;
    } catch {}
    if (this.logCache && this.logCache.key === key) return this.logCache;
    this.logCache = { key, lines: key === "none" ? [] : this.parseLog(p), sells: new Map() };
    this.logCache.sells = sellIndex(this.logCache.lines);
    return this.logCache;
  }
  private parseLog(p: string): LogLine[] {
    const out: LogLine[] = [];
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }

  /**
   * The bot's own settlement of a closed window, from its copy of Kalshi's price feed (the last-minute average against the line): "yes" / "no", or
   * null while it is too close to call or the feed does not cover the close yet. Set by the server. The P&L counts it at once; Kalshi's official
   * result replaces it when it comes (a few minutes later).
   */
  estimate: ((ticker: string, closeMs: number) => "yes" | "no" | null) | null = null;
  private est = new Map<string, "yes" | "no">();
  private estTried = new Map<string, number>();
  private estVer = 0;
  /** Markets with a buy still undecided, and when they close (from the last entries()). */
  private awaiting = new Map<string, number>();

  /** Settle every just-closed window with an undecided buy from the bot's own feed (called every second; each market is tried at most every 2 s). */
  estimateTick(now = Date.now()) {
    if (!this.estimate || !this.awaiting.size) return;
    for (const [ticker, closeMs] of this.awaiting) {
      if (this.est.has(ticker) || this.cache.get(ticker)?.result) continue;
      if (now < closeMs + 1500 || now > closeMs + 6 * 3600_000) continue; // the feed needs a moment past the close; very old ones wait for Kalshi
      if (now - (this.estTried.get(ticker) ?? 0) < 2000) continue;
      this.estTried.set(ticker, now);
      let r: "yes" | "no" | null = null;
      try {
        r = this.estimate(ticker, closeMs);
      } catch {}
      if (r) {
        this.est.set(ticker, r);
        this.estVer++;
      }
    }
  }

  /** Look up settlement for windows whose result is not known yet (a few per call; results that are final are cached forever). */
  async refresh(now = Date.now(), maxLookups = 6): Promise<void> {
    if (this.inflight || now - this.lastRefresh < 5_000) return;
    this.inflight = true;
    this.lastRefresh = now;
    try {
      const need: string[] = [];
      const lg = this.log();
      const sellLines = lg.sells;
      for (const l of lg.lines) {
        if (l.kind === "sell" || saleOf(sellLines, l)) continue; // a swing sold early has no settlement to wait for
        if (l.filled <= 0 || l.avgPrice === null) continue;
        const c = this.cache.get(l.ticker);
        if (c?.result) continue;
        if (c && c.closeMs && c.closeMs > now) continue; // still running: nothing to find out yet
        if (c && now - c.checkedAt < 15_000) continue;
        if (!need.includes(l.ticker)) need.push(l.ticker);
      }
      let changed = false;
      for (const t of need.slice(0, maxLookups)) {
        try {
          const m = await this.client.market(t);
          const r: Resolved = { closeMs: Date.parse(m.closeTime) || null, result: m.result === "yes" || m.result === "no" ? m.result : null, checkedAt: now };
          this.cache.set(t, r);
          this.cacheVer++;
          changed = true;
        } catch {
          this.cache.set(t, { closeMs: this.cache.get(t)?.closeMs ?? null, result: null, checkedAt: now });
          this.cacheVer++;
        }
      }
      if (changed) {
        try {
          mkdirSync(this.dir, { recursive: true });
          writeFileSync(this.file, JSON.stringify(Object.fromEntries(this.cache)));
        } catch {}
      }
    } finally {
      this.inflight = false;
    }
  }

  entries(now = Date.now()): LedgerEntry[] {
    const since = this.paperSince();
    const liveSince = this.liveSince();
    const lg = this.log();
    // the result only changes with the log, what is known about each market, the resets, and which known markets have closed by `now`
    let closed = 0;
    for (const c of this.cache.values()) if (c.closeMs && c.closeMs <= now) closed++;
    const key = [lg.key, this.cacheVer, since, liveSince, closed, this.estVer].join("|");
    if (this.entriesCache && this.entriesCache.key === key) return this.entriesCache.out.slice();
    const out: LedgerEntry[] = [];
    const lines = lg.lines;
    const sells = lg.sells;
    for (const l of lines) {
      if (l.kind === "sell") continue;
      if (l.filled <= 0 || l.avgPrice === null) continue;
      if (l.mode === "paper" && l.at < since) continue;
      if (l.mode === "live" && l.at < liveSince) continue;
      const c = this.cache.get(l.ticker);
      const fee = l.feeUsd !== null && l.mode === "live" ? l.feeUsd * l.filled : orderFee(l.filled, l.avgPrice);
      const cost = l.filled * l.avgPrice;
      let status: LedgerStatus;
      let pnl: number | null = null;
      const sale = saleOf(sells, l);
      if (sale) {
        // sold early as a swing trade: the profit is what it sold for, after both fees
        const pr = tradeProfit({ contracts: l.filled, buyPrice: l.avgPrice, endPrice: sale.price ?? 0, buyFee: fee, sellFee: (sale.feeUsd ?? 0) * (sale.contracts && sale.contracts > 0 ? Math.min(1, l.filled / sale.contracts) : 1) });
        pnl = pr.netUsd;
        status = pnl > 0 ? "won" : "lost";
        out.push({ id: `${l.mode}:${l.ticker}:${l.at}`, at: l.at, mode: l.mode, asset: l.asset, ticker: l.ticker, side: l.side, tier: l.tier, contracts: l.filled, requested: l.requested, avgPrice: l.avgPrice, limitPrice: l.limitPrice, feeUsd: pr.feesUsd, costUsd: cost, status, sold: { price: sale.price ?? 0, reason: sale.reason ?? "" }, closeMs: sale.at, result: null, endPrice: pr.endPrice, endedForUsd: pr.endedForUsd, grossUsd: pr.grossUsd, pnlUsd: pnl, roi: pnl / (cost + pr.feesUsd), note: l.note });
        continue;
      }
      let endPrice: number | null = null;
      let endedFor: number | null = null;
      let gross: number | null = null;
      // Kalshi's official result, or until it is published the bot's own settlement from its price feed (marked estimated)
      const winClose = c?.closeMs ?? (Math.floor(l.at / 900_000) + 1) * 900_000;
      const res = c?.result ?? (winClose <= now ? this.est.get(l.ticker) ?? null : null);
      const estimated = !c?.result && !!res;
      if (!res) this.awaiting.set(l.ticker, winClose);
      if (res) {
        const pr = tradeProfit({ contracts: l.filled, buyPrice: l.avgPrice, endPrice: settlementPrice(l.side, res), buyFee: fee });
        status = pr.endPrice === 1 ? "won" : "lost";
        pnl = pr.netUsd;
        endPrice = pr.endPrice;
        endedFor = pr.endedForUsd;
        gross = pr.grossUsd;
      } else if (c?.closeMs && c.closeMs <= now) status = "pending";
      else if (c?.closeMs) status = "open";
      else status = "pending"; // window details not looked up yet
      out.push({ id: `${l.mode}:${l.ticker}:${l.at}`, at: l.at, mode: l.mode, asset: l.asset, ticker: l.ticker, side: l.side, tier: l.tier, contracts: l.filled, requested: l.requested, avgPrice: l.avgPrice, limitPrice: l.limitPrice, feeUsd: fee, costUsd: cost, status, closeMs: c?.closeMs ?? (estimated ? winClose : null), result: res, endPrice, endedForUsd: endedFor, grossUsd: gross, pnlUsd: pnl, roi: pnl === null ? null : pnl / (cost + fee), note: l.note, ...(estimated ? { estimated: true } : {}) });
    }
    for (const e of out) e.windowCloseMs = this.cache.get(e.ticker)?.closeMs ?? (Math.floor(e.at / 900_000) + 1) * 900_000;
    // a market that has its official result no longer waits for the bot's own settlement
    for (const t of [...this.awaiting.keys()]) if (this.cache.get(t)?.result) this.awaiting.delete(t);
    out.sort((a, b) => b.at - a.at);
    this.entriesCache = { key, out };
    return out.slice();
  }

  /** Everything the ledger page needs for one view. */
  view(mode: "all" | "paper" | "live", now = Date.now()) {
    const all = this.entries(now);
    const rows = mode === "all" ? all : all.filter((e) => e.mode === mode);
    // every trade sits at the close of its own 15-minute window (the time shared by every trade of that window), also one sold early, whose
    // result is the sale; each point carries the trade itself, for the graph's markers and its details on hover
    const winOf = (e: LedgerEntry) => e.windowCloseMs ?? (Math.floor(e.at / 900_000) + 1) * 900_000;
    const settled = rows.filter((e) => e.pnlUsd !== null).sort((a, b) => winOf(a) - winOf(b) || a.at - b.at);
    let cum = 0;
    const curve = settled.map((e) => ({
      t: winOf(e),
      pnl: e.pnlUsd as number,
      cum: (cum += e.pnlUsd as number),
      trade: { at: e.at, mode: e.mode, asset: e.asset, ticker: e.ticker, side: e.side, contracts: e.contracts, price: e.avgPrice, costUsd: e.costUsd + e.feeUsd, won: e.status === "won", result: e.result, sold: e.sold ?? null, estimated: !!e.estimated },
    }));
    const group = (key: (e: LedgerEntry) => string) => {
      const m = new Map<string, LedgerEntry[]>();
      for (const e of rows) (m.get(key(e)) ?? m.set(key(e), []).get(key(e))!).push(e);
      return [...m.entries()].map(([k, v]) => ({ key: k, ...summarize(v) })).sort((a, b) => b.pnlUsd - a.pnlUsd);
    };
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
    return {
      env: this.env,
      mode,
      now,
      summary: summarize(rows),
      byMode: { paper: summarize(all.filter((e) => e.mode === "paper")), live: summarize(all.filter((e) => e.mode === "live")) },
      byAsset: group((e) => e.asset),
      byDay: group((e) => day.format(new Date(e.at))).sort((a, b) => (a.key < b.key ? 1 : -1)),
      curve,
      entries: rows.slice(0, 500),
      total: rows.length,
    };
  }

  /** Paper trades set aside by the last reset (still in the log, no longer counted). */
  paperArchived(): number {
    const since = this.paperSince();
    return since ? this.readLog().filter((l) => l.mode === "paper" && l.filled > 0 && l.avgPrice !== null && l.at < since).length : 0;
  }

  /** Real-money trades set aside by the last real-money reset (still in the log, no longer counted). */
  liveArchived(): number {
    const since = this.liveSince();
    return since ? this.readLog().filter((l) => l.mode === "live" && l.kind !== "sell" && l.filled > 0 && l.avgPrice !== null && l.at < since).length : 0;
  }

  /** Money the paper or live bot has made so far and money still riding on undecided windows (cost + fee), for the account figures. */
  account(mode: "paper" | "live", now = Date.now()) {
    let realizedUsd = 0;
    let atWorkUsd = 0;
    let open = 0;
    let pending = 0;
    for (const e of this.entries(now)) {
      if (e.mode !== mode) continue;
      if (e.pnlUsd !== null) realizedUsd += e.pnlUsd;
      else {
        atWorkUsd += e.costUsd + e.feeUsd;
        if (e.status === "open") open++;
        else pending++;
      }
    }
    return { realizedUsd, atWorkUsd, open, pending };
  }

  /** Small summary for the page header: profit today and all time, and every position that is still undecided. */
  brief(now = Date.now()) {
    const all = this.entries(now);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
    const today = day.format(new Date(now));
    const lite = (rows: LedgerEntry[]) => {
      const s = summarize(rows);
      return { trades: s.trades, wins: s.wins, losses: s.losses, open: s.open, pending: s.pending, winRate: s.winRate, pnlUsd: s.pnlUsd, feesUsd: s.feesUsd };
    };
    const mode = (m: "paper" | "live") => {
      const rows = all.filter((e) => e.mode === m);
      return { all: lite(rows), today: lite(rows.filter((e) => day.format(new Date(e.closeMs ?? e.at)) === today)) };
    };
    return {
      env: this.env,
      now,
      paper: mode("paper"),
      live: mode("live"),
      positions: all.filter((e) => e.status === "open" || e.status === "pending").slice(0, 24),
    };
  }

  csv(mode: "all" | "paper" | "live", now = Date.now()): string {
    const rows = this.view(mode, now).entries;
    const iso = (t: number | null) => (t ? new Date(t).toISOString() : "");
    const head = ["time_utc", "environment", "mode", "asset", "market", "side", "contracts", "avg_price", "cost_usd", "end_price", "ended_for_usd", "gross_usd", "fee_usd", "status", "result", "closed_utc", "pnl_usd", "roi", "reason"];
    const q = (s: unknown) => `"${String(s ?? "").replace(/"/g, '""')}"`;
    const lines = rows.map((e) => [iso(e.at), this.env, e.mode, e.asset, e.ticker, e.side, e.contracts, e.avgPrice.toFixed(4), e.costUsd.toFixed(4), e.endPrice === null ? "" : e.endPrice.toFixed(4), e.endedForUsd === null ? "" : e.endedForUsd.toFixed(4), e.grossUsd === null ? "" : e.grossUsd.toFixed(4), e.feeUsd.toFixed(4), e.status, e.result ?? "", iso(e.closeMs), e.pnlUsd === null ? "" : e.pnlUsd.toFixed(4), e.roi === null ? "" : e.roi.toFixed(4), q(e.note)].join(","));
    return [head.join(","), ...lines].join("\n") + "\n";
  }
}
