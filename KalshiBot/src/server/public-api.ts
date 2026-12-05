// The network API: a READ-ONLY window onto the bot for other devices on the same network (a phone, a tablet, another computer, a script).
// It runs on its own port (5174 unless PUBLIC_PORT says otherwise), separate from the bot's own page and controls, which stay reachable from this
// computer only. Nothing here can trade, start or stop a trader, change a setting or touch the API key: it only answers GET requests with JSON.
// PUBLIC_API=0 turns it off. PUBLIC_CODE=something makes every request need ?code=something (or the header x-access-code).
// Every endpoint is described in PUBLIC-API.md.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { summarize, type LedgerEntry } from "../ledger/ledger.ts";

const WIN = 900_000;
const TRADERS: [string, string][] = [["paper", "Default"], ["sniper", "Sniper"], ["sniper2", "Sniper 2"], ["spicy", "Spicy Sniper"], ["gambler", "Default Gambler"], ["looker", "The Looker"]];

// ---- what it reads from the running bot (only these fields, so a test can hand it a small stand-in)
interface AccountLike { cashUsd: number; equityUsd: number; deployedUsd?: number | null; startUsd?: number | null; realizedUsd?: number | null; balanceUsd?: number | null }
interface PosLike {
  asset: string; ticker: string; side: string; contracts: number; avgPrice: number; costUsd: number; mode: string; phase: string;
  closeMs?: number | null; secsLeft?: number; bidNow?: { bid?: number | null; ifSoldUsd?: number | null } | null;
  estPnlUsd?: number | null; ownWon?: boolean | null;
}
export interface PublicTrader {
  name: string;
  label?: string;
  trader: { mode: string; summary(): { account: AccountLike | null; ownAccount?: AccountLike | null; positions: PosLike[] } };
  ledger: { entries(now?: number): LedgerEntry[] };
}
export interface PublicCoin {
  symbol: string;
  name: string;
  ready: boolean;
  collector: { state: string; series: { lastV: number | null; lastT: number | null } };
  engine: {
    contract: { market: { ticker: string; strike: number | null; closeTime: string; openTime: string; yesBid: number | null; yesAsk: number | null; noBid: number | null; noAsk: number | null } | null; implied?: { p: number | null } | null; strikeGraph: number | null; strikeOfficial: number | null } | null;
    signal: { lean: "UP" | "DOWN" | null; side: "YES" | "NO" | null; p: number; headline?: string; secondsToClose?: number } | null;
    projection: { issuedAt: number; insufficient: boolean; pts: { s: number; med: number; lo: number; hi: number; xlo: number; xhi: number }[]; note?: string } | null;
  };
}
export interface PublicSource {
  envName: string;
  rts: Map<string, PublicCoin>;
  traderList(): PublicTrader[];
}

// ---- small helpers
const r2 = (x: number | null | undefined) => (x == null || !isFinite(x) ? null : Math.round(x * 100) / 100);
const r4 = (x: number | null | undefined) => (x == null || !isFinite(x) ? null : Math.round(x * 10000) / 10000);
// a coin price without float noise (43346.227000004 -> 43346.227), whatever its size
const px = (x: number | null | undefined) => (x == null || !isFinite(x) ? null : Number(x.toPrecision(10)));
const iso = (ms: number | null | undefined) => (ms == null || !isFinite(ms) ? null : new Date(ms).toISOString());
const dayET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

/** The 15-minute window running right now (every coin's Kalshi window opens and closes together). */
export function windowInfo(now = Date.now()) {
  const opened = Math.floor(now / WIN) * WIN;
  const closes = opened + WIN;
  return {
    openedAt: iso(opened),
    closesAt: iso(closes),
    openedAtMs: opened,
    closesAtMs: closes,
    secondsLeft: Math.max(0, Math.ceil((closes - now) / 1000)),
    elapsedPct: Math.round(((now - opened) / WIN) * 1000) / 10,
  };
}

/** Wins, losses and P&L of some trades (only settled ones count toward the P&L). */
function tally(rows: LedgerEntry[]) {
  const s = summarize(rows);
  return { pnlUsd: r2(s.pnlUsd) ?? 0, trades: s.settled, wins: s.wins, losses: s.losses, winRate: s.winRate == null ? null : Math.round(s.winRate * 1000) / 10, open: s.open, waiting: s.pending };
}

/** One trader: on or off, its balance, its starting amount, its P&L (overall and today). */
export function traderView(t: PublicTrader, now = Date.now()) {
  const sm = t.trader.summary();
  const mode = t.trader.mode;
  // its P&L counts the money it trades with right now: real money while it runs on real money, paper otherwise (as the page's P&L graph does)
  const kind: "paper" | "live" = mode === "live" ? "live" : "paper";
  const ac = (mode === "live" && sm.ownAccount) || sm.account || null;
  const all = t.ledger.entries(now);
  const mine = all.filter((e) => e.mode === kind);
  const today = dayET.format(new Date(now));
  const todays = mine.filter((e) => dayET.format(new Date(e.windowCloseMs ?? e.closeMs ?? e.at)) === today);
  const start = ac && ac.startUsd != null ? ac.startUsd : null;
  const label = TRADERS.find(([k]) => k === t.name)?.[1] ?? t.label ?? t.name;
  const open = sm.positions.filter((p) => p.phase === "open").length;
  const pnl = tally(mine);
  return {
    key: t.name,
    name: label,
    mode,
    running: mode === "paper" || mode === "live",
    money: kind === "live" ? "real" : "paper",
    balance: ac
      ? { cashUsd: r2(ac.cashUsd), totalUsd: r2(ac.equityUsd), startedWithUsd: r2(start), atWorkUsd: r2(ac.deployedUsd ?? null), changeUsd: start != null ? r2(ac.equityUsd - start) : null, changePct: start ? Math.round(((ac.equityUsd - start) / start) * 1000) / 10 : null }
      : null,
    pnl: { ...pnl, todayUsd: tally(todays).pnlUsd, todayTrades: tally(todays).trades },
    paper: tally(all.filter((e) => e.mode === "paper")),
    real: tally(all.filter((e) => e.mode === "live")),
    openPositions: open,
  };
}

/** Every trader's P&L added up (each counted in the money it trades with), as the page header's overall figure. */
export function pnlView(traders: PublicTrader[], now = Date.now()) {
  const views = traders.map((t) => traderView(t, now));
  const tot = { totalUsd: 0, paperUsd: 0, realUsd: 0, todayUsd: 0, trades: 0, wins: 0, losses: 0 };
  for (const v of views) {
    tot.totalUsd += v.pnl.pnlUsd;
    if (v.money === "real") tot.realUsd += v.pnl.pnlUsd;
    else tot.paperUsd += v.pnl.pnlUsd;
    tot.todayUsd += v.pnl.todayUsd;
    tot.trades += v.pnl.trades;
    tot.wins += v.pnl.wins;
    tot.losses += v.pnl.losses;
  }
  const word = tot.totalUsd > 0.004 ? "UP" : tot.totalUsd < -0.004 ? "DOWN" : "EVEN";
  return {
    direction: word,
    totalUsd: r2(tot.totalUsd),
    paperUsd: r2(tot.paperUsd),
    realUsd: r2(tot.realUsd),
    todayUsd: r2(tot.todayUsd),
    trades: tot.trades,
    wins: tot.wins,
    losses: tot.losses,
    winRate: tot.trades ? Math.round((tot.wins / tot.trades) * 1000) / 10 : null,
    byTrader: views.map((v) => ({ key: v.key, name: v.name, money: v.money, pnlUsd: v.pnl.pnlUsd, todayUsd: v.pnl.todayUsd, trades: v.pnl.trades })),
  };
}

/** Every position still open in its window, and every finished one waiting for Kalshi's payout. */
export function positionsView(traders: PublicTrader[], only: string | null = null, now = Date.now()) {
  const open: unknown[] = [];
  const waiting: unknown[] = [];
  for (const t of traders) {
    if (only && t.name !== only) continue;
    const name = TRADERS.find(([k]) => k === t.name)?.[1] ?? t.name;
    for (const p of t.trader.summary().positions) {
      const base = { trader: t.name, traderName: name, money: p.mode === "live" ? "real" : "paper", coin: p.asset, ticker: p.ticker, side: p.side, contracts: r2(p.contracts), avgPriceCents: Math.round(p.avgPrice * 100), costUsd: r2(p.costUsd) };
      if (p.phase === "open") {
        const bid = p.bidNow && p.bidNow.bid != null ? p.bidNow.bid : null;
        const ifSold = p.bidNow && p.bidNow.ifSoldUsd != null ? p.bidNow.ifSoldUsd : bid != null ? (bid - p.avgPrice) * p.contracts : null;
        open.push({ ...base, closesAt: iso(p.closeMs ?? null), secondsLeft: p.secsLeft != null ? Math.round(p.secsLeft) : p.closeMs ? Math.max(0, Math.round((p.closeMs - now) / 1000)) : null, sellPriceNowCents: bid == null ? null : Math.round(bid * 100), ifSoldNowUsd: r2(ifSold), winningNow: ifSold == null ? null : ifSold > 0 });
      } else if (p.phase === "pending") {
        waiting.push({ ...base, closedAt: iso(p.closeMs ?? null), expectedPnlUsd: r2(p.estPnlUsd ?? null), expectedToWin: p.ownWon ?? null });
      }
    }
  }
  return { open, waiting, openCount: open.length, waitingCount: waiting.length };
}

/** One coin: its price, this window's target, the model's call, the market's prices, and (detail) the predicted path to the close. */
export function coinView(rt: PublicCoin, detail = false) {
  const c = rt.engine.contract;
  const m = c && c.market;
  const price = px(rt.collector.series.lastV);
  const target = px(c ? c.strikeGraph ?? (m ? m.strike : null) : null);
  const sig = rt.engine.signal;
  const pr = rt.engine.projection;
  const cents = (x: number | null | undefined) => (x == null ? null : Math.round(x * 100));
  const out: Record<string, unknown> = {
    symbol: rt.symbol,
    name: rt.name,
    ready: rt.ready,
    feed: rt.collector.state,
    price,
    priceAt: iso(rt.collector.series.lastT),
    target,
    targetOfficial: px(c ? c.strikeOfficial : null),
    aboveTarget: price != null && target != null ? price >= target : null,
    distanceFromTarget: price != null && target != null ? r4(price - target) : null,
    distanceFromTargetPct: price != null && target ? r4(((price - target) / target) * 100) : null,
    // the model's chance the coin ends above the target (YES wins) or below it, and the side it thinks is worth buying at today's prices (which can be
    // the less likely side, when the market prices it too low)
    model: sig ? { chanceUpPct: Math.round(sig.p * 1000) / 10, chanceDownPct: Math.round((1 - sig.p) * 1000) / 10, bestBuy: sig.side, lean: sig.lean, headline: sig.headline ?? null } : null,
    market: m
      ? { ticker: m.ticker, opensAt: m.openTime, closesAt: m.closeTime, yesBidCents: cents(m.yesBid), yesAskCents: cents(m.yesAsk), noBidCents: cents(m.noBid), noAskCents: cents(m.noAsk), impliedYesPct: c && c.implied && c.implied.p != null ? Math.round(c.implied.p * 1000) / 10 : null }
      : null,
  };
  if (detail) {
    out.prediction = pr && !pr.insufficient && pr.pts.length
      ? { issuedAt: iso(pr.issuedAt), points: pr.pts.map((q) => ({ at: iso(pr.issuedAt + Math.round(q.s * 1000)), median: px(q.med), low: px(q.lo), high: px(q.hi), extremeLow: px(q.xlo), extremeHigh: px(q.xhi) })) }
      : { issuedAt: pr ? iso(pr.issuedAt) : null, points: [], note: pr?.note ?? "no prediction yet" };
  }
  return out;
}

/** The trades bought in the window running now (every trader), newest first. */
function windowTrades(traders: PublicTrader[], now = Date.now()) {
  const closes = windowInfo(now).closesAtMs;
  const out: { at: number; row: unknown }[] = [];
  for (const t of traders) {
    const name = TRADERS.find(([k]) => k === t.name)?.[1] ?? t.name;
    for (const e of t.ledger.entries(now)) {
      const w = e.windowCloseMs ?? (Math.floor(e.at / WIN) + 1) * WIN;
      if (w !== closes) continue;
      out.push({ at: e.at, row: { at: iso(e.at), trader: t.name, traderName: name, money: e.mode === "live" ? "real" : "paper", coin: e.asset, ticker: e.ticker, side: e.side, contracts: r2(e.contracts), avgPriceCents: Math.round(e.avgPrice * 100), costUsd: r2(e.costUsd + e.feeUsd), status: e.status, sold: !!e.sold, pnlUsd: r2(e.pnlUsd) } });
    }
  }
  return out.sort((a, b) => b.at - a.at).map((x) => x.row);
}

/** The most recent settled trades of every trader (or one), newest first. */
function recentTrades(traders: PublicTrader[], only: string | null, limit: number, now = Date.now()) {
  const out: { t: number; row: unknown }[] = [];
  for (const t of traders) {
    if (only && t.name !== only) continue;
    const name = TRADERS.find(([k]) => k === t.name)?.[1] ?? t.name;
    for (const e of t.ledger.entries(now)) {
      if (e.pnlUsd === null) continue;
      const closed = e.windowCloseMs ?? e.closeMs ?? e.at;
      out.push({ t: closed, row: { closedAt: iso(closed), trader: t.name, traderName: name, money: e.mode === "live" ? "real" : "paper", coin: e.asset, ticker: e.ticker, side: e.side, contracts: r2(e.contracts), avgPriceCents: Math.round(e.avgPrice * 100), costUsd: r2(e.costUsd + e.feeUsd), result: e.status === "won" ? "WON" : "LOST", pnlUsd: r2(e.pnlUsd), sold: !!e.sold, estimated: !!e.estimated } });
    }
  }
  return out.sort((a, b) => b.t - a.t).slice(0, limit).map((x) => x.row);
}

const ENDPOINTS = [
  ["/api/status", "Everything at once: the window, the overall P&L, every trader, every open position and every coin."],
  ["/api/window", "The 15-minute window running now: when it opened and closes, seconds left, and the trades bought in it."],
  ["/api/pnl", "Every trader's P&L added up (total, paper, real money, today), and each trader's share."],
  ["/api/traders", "Every trader: on or off, paper or real money, balance, starting amount and P&L."],
  ["/api/traders/{key}", "One trader (paper, sniper, sniper2, spicy, gambler, looker), with its open positions and last 10 results."],
  ["/api/positions", "Every open position (and finished ones waiting for their payout). ?trader=key for one trader."],
  ["/api/coins", "Every coin: price, this window's target, above or below it, the model's call, the market's prices."],
  ["/api/coins/{symbol}", "One coin (BTC, ETH, ...), with the model's predicted path to the close."],
  ["/api/trades/recent", "The latest finished trades, newest first. ?limit=1..200 (20 by default), ?trader=key."],
  ["/api/health", "Is the bot up: the time, uptime, and how many coin feeds are live."],
];

/** Answers one request. Read-only: anything but GET (and HEAD / OPTIONS) is refused. */
export function handlePublic(src: () => PublicSource, req: IncomingMessage, res: ServerResponse, opts: { code?: string; startedAt?: number; now?: () => number } = {}): void {
  const now = (opts.now ?? Date.now)();
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "access-control-allow-headers": "x-access-code" });
    res.end(req.method === "HEAD" ? undefined : JSON.stringify(body, null, 2));
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS", "access-control-allow-headers": "x-access-code" });
    return void res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD") return send(405, { error: "This API is read-only: only GET requests are answered." });
  const url = new URL(req.url ?? "/", "http://x");
  if (opts.code) {
    const given = url.searchParams.get("code") ?? (req.headers["x-access-code"] as string | undefined) ?? "";
    if (given !== opts.code) return send(401, { error: "This API needs the access code: add ?code=YOUR_CODE to the address (or the header x-access-code)." });
  }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  try {
    const s = src();
    const traders = s.traderList();
    const coins = [...s.rts.values()];
    const head = { time: iso(now), env: s.envName === "prod" ? "real" : "demo" };
    if (path === "/" || path === "/api") return send(200, { ...head, about: "Kalshi Trading Bot, read-only network API. Every endpoint answers GET with JSON.", endpoints: ENDPOINTS.map(([p, d]) => ({ path: p, what: d })) });
    if (path === "/api/health") {
      const live = coins.filter((c) => c.ready && c.collector.state === "live").length;
      return send(200, { ...head, ok: true, uptimeSec: Math.round((now - (opts.startedAt ?? now)) / 1000), feedsLive: live, feedsTotal: coins.length });
    }
    if (path === "/api/window") return send(200, { ...head, window: windowInfo(now), trades: windowTrades(traders, now) });
    if (path === "/api/pnl") return send(200, { ...head, pnl: pnlView(traders, now) });
    if (path === "/api/traders") return send(200, { ...head, traders: traders.map((t) => traderView(t, now)) });
    const tm = path.match(/^\/api\/traders\/([a-z0-9]+)$/i);
    if (tm) {
      const t = traders.find((x) => x.name === tm[1].toLowerCase());
      if (!t) return send(404, { error: `No trader called ${tm[1]}. Traders: ${traders.map((x) => x.name).join(", ")}.` });
      return send(200, { ...head, trader: { ...traderView(t, now), positions: positionsView([t], null, now), recentTrades: recentTrades([t], null, 10, now) } });
    }
    if (path === "/api/positions") {
      const only = url.searchParams.get("trader");
      if (only && !traders.some((t) => t.name === only)) return send(404, { error: `No trader called ${only}. Traders: ${traders.map((x) => x.name).join(", ")}.` });
      return send(200, { ...head, window: windowInfo(now), positions: positionsView(traders, only, now) });
    }
    if (path === "/api/coins") return send(200, { ...head, window: windowInfo(now), coins: coins.map((c) => coinView(c)) });
    const cm = path.match(/^\/api\/coins\/([a-z0-9]+)$/i);
    if (cm) {
      const c = s.rts.get(cm[1].toUpperCase());
      if (!c) return send(404, { error: `No coin called ${cm[1]}. Coins: ${coins.map((x) => x.symbol).join(", ")}.` });
      return send(200, { ...head, window: windowInfo(now), coin: coinView(c, true) });
    }
    if (path === "/api/trades/recent") {
      const only = url.searchParams.get("trader");
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 20));
      return send(200, { ...head, trades: recentTrades(traders, only, limit, now) });
    }
    if (path === "/api/status") {
      return send(200, { ...head, window: windowInfo(now), pnl: pnlView(traders, now), traders: traders.map((t) => traderView(t, now)), positions: positionsView(traders, null, now), coins: coins.map((c) => coinView(c)) });
    }
    return send(404, { error: "No such endpoint. GET / lists them all." });
  } catch (e) {
    console.error("[network API] request failed:", e instanceof Error ? e.message : e);
    return send(500, { error: "The bot could not answer that right now. Try again in a moment." });
  }
}

/** This computer's addresses on the local network (what other devices type in). */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  // a home network's usual addresses (192.168.x.x, 10.x.x.x) first, virtual adapters after
  const rank = (ip: string) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

/** Starts the network API. It never takes the bot down: if its port is taken it says so and the bot carries on without it. */
export function startPublicApi(src: () => PublicSource, opts: { port: number; host?: string; code?: string }): Server {
  const startedAt = Date.now();
  const server = createServer((req, res) => handlePublic(src, req, res, { code: opts.code, startedAt }));
  server.on("error", (e: NodeJS.ErrnoException) => {
    console.error(`[network API] could not start on port ${opts.port}: ${e.code === "EADDRINUSE" ? "that port is already in use (set PUBLIC_PORT to another one)" : e.message}. The bot runs on without it.`);
  });
  server.listen(opts.port, opts.host ?? "0.0.0.0", () => {
    const host = opts.host ?? "0.0.0.0";
    // on every network address, or only the one it was given (PUBLIC_HOST)
    const ips = host === "0.0.0.0" || host === "::" ? lanAddresses() : [host];
    const q = opts.code ? `?code=${opts.code}` : "";
    console.log(`Network API (read-only): ${ips.length ? ips.map((ip) => `http://${ip}:${opts.port}/api/status${q}`).join("  ") : `port ${opts.port}`}  (see PUBLIC-API.md)`);
  });
  return server;
}
