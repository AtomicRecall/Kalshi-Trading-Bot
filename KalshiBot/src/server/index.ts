import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { exec } from "node:child_process";
import { resolveApiBase, startEnvFor, KALSHI_ENVS } from "../kalshi/client.ts";
import { TrainerPool } from "./pool.ts";
import { Runtime } from "./runtime.ts";
import { tradeGuard } from "./tradeRoutes.ts";
import { Pages } from "./pages.ts";
import { Ledger } from "../ledger/ledger.ts";
import { PaperResets, type PaperAccountName } from "../persist/resets.ts";
import { startPublicApi } from "./public-api.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
const PORT = Number(env("PORT", "5173"));
// closing the last browser tab stops the server, however it was started (Start Kalshi Bot, npm start, ...); AUTO_EXIT=0 keeps it running without a tab
const pages = new Pages({ autoExit: env("AUTO_EXIT", "1") !== "0" });
// every open tab's connection (/api/page/live): each is told "bye" when the server stops, so the tabs close at once
const liveTabs = new Set<import("node:http").ServerResponse>();
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const pool = new TrainerPool(Number(env("TRAIN_THREADS", "2")));

/** Demo and real data live in separate folders so they can never be mixed. */
function build(envName: "demo" | "prod", apiOverride?: string): Runtime {
  const r = resolveApiBase(envName, apiOverride);
  const dataDir = env("DATA_DIR", r.env === "demo" ? join(ROOT, "data") : join(ROOT, "data", r.env));
  const rt = new Runtime({ envName: r.env, apiBase: r.apiBase, dataDir, pool });
  // the price feeds are restarted during a Kalshi outage only while a browser tab is open (closing the tab is what stops the bot)
  rt.hasTab = () => pages.open() > 0;
  return rt;
}

// The safety net: a request to Kalshi that fails while it is down (or any other slip in a background task) is written to this window and the bot
// keeps running; it never takes the server down with it. Only a flood of unexpected errors makes it exit, and then it is started again (supervise.ts).
const slips: number[] = [];
process.on("unhandledRejection", (e) => {
  console.error("[kept running] a background task failed:", e instanceof Error ? e.message : e);
});
process.on("uncaughtException", (e) => {
  console.error("[kept running] unexpected error:", e instanceof Error ? e.stack ?? e.message : e);
  const now = Date.now();
  while (slips.length && now - slips[0] > 60_000) slips.shift();
  slips.push(now);
  if (slips.length > 20) {
    console.error("Over 20 unexpected errors in a minute: restarting the server.");
    process.exit(1);
  }
});

// Starts on the REAL Kalshi unless KALSHI_ENV=demo (trading still starts OFF, with no API key). The header switch changes this at runtime, no restart needed.
const startEnv = startEnvFor(process.env);
let current = build(startEnv, process.env.KALSHI_API); // KALSHI_API (custom URL) only applies to the environment it was started with
let switching = false;
const SWITCH_TOKEN = randomUUID();
const REAL_PHRASE = "USE REAL KALSHI";

/** One ledger per environment, readable at any time whichever environment the server is running (they only read that environment's saved order log). */
const ledgers = new Map<string, Ledger>();
type Who = "paper" | "sniper" | "sniper2" | "spicy" | "gambler" | "looker";
const LEDGER_FILES: Record<Who, [string, string]> = { paper: ["trades.jsonl", "ledger-results.json"], sniper: ["trades-sniper.jsonl", "ledger-results-sniper.json"], sniper2: ["trades-sniper2.jsonl", "ledger-results-sniper2.json"], spicy: ["trades-spicy.jsonl", "ledger-results-spicy.json"], gambler: ["trades-gambler.jsonl", "ledger-results-gambler.json"], looker: ["trades-looker.jsonl", "ledger-results-looker.json"] };
const whoOf = (v: string | null): Who => (v === "sniper" || v === "sniper2" || v === "spicy" || v === "gambler" || v === "looker" ? v : "paper");
/** Each trader (Default, Sniper, Sniper 2, Spicy Sniper, Default Gambler) has its own order log, so its own ledger. */
function ledgerFor(envName: "demo" | "prod", who: Who = "paper"): Ledger {
  if (current.envName === envName) return current.algo(who)!.ledger;
  const dir = current.envName === envName ? current.dataDir : envName === "demo" ? join(ROOT, "data") : join(ROOT, "data", "prod");
  const key = envName + "|" + dir + "|" + who;
  let l = ledgers.get(key);
  if (!l) {
    l = new Ledger(envName, dir, KALSHI_ENVS[envName], undefined, LEDGER_FILES[who][0], LEDGER_FILES[who][1]);
    // that environment's own P&L resets (its data folder keeps them)
    const rk = RESET_KEY[who];
    l.paperSince = () => resetsFor(envName)[rk];
    l.liveSince = () => resetsFor(envName).live[rk];
    ledgers.set(key, l);
  }
  return l;
}
/** Which reset slot each trader's P&L uses. */
const RESET_KEY: Record<Who, PaperAccountName> = { paper: "house", sniper: "sniper", sniper2: "sniper2", spicy: "spicy", gambler: "gambler", looker: "looker" };
/** The P&L resets of an environment: the running one's, or (read from its data folder, a few seconds at most old) the other one's. */
const otherResets = new Map<string, { at: number; r: PaperResets }>();
function resetsFor(envName: "demo" | "prod"): PaperResets {
  if (current.envName === envName) return current.resets;
  const dir = envName === "demo" ? join(ROOT, "data") : join(ROOT, "data", "prod");
  const c = otherResets.get(dir);
  if (c && Date.now() - c.at < 3000) return c.r;
  const r = new PaperResets(dir);
  otherResets.set(dir, { at: Date.now(), r });
  return r;
}

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml" };

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > 8000) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : {};
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const json = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  try {
    // ---- the open pages: each tab keeps this connection open; it ends when the tab is closed (see src/server/pages.ts)
    if (url.pathname === "/api/page/live" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(`data: ${JSON.stringify({ autoExit: pages.autoExit })}\n\n`);
      // one bot tab at a time: an older tab (a second window, a restored tab) would keep the server alive after you close the one you use, so it is
      // told to step aside: it closes itself, or goes quiet and stops counting as open
      for (const old of liveTabs) {
        try { old.write("event: replaced\ndata: {}\n\n"); } catch {}
      }
      const release = pages.connect();
      liveTabs.add(res);
      console.log(`Browser tab opened (${pages.open()} open).`);
      const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearInterval(ping);
        liveTabs.delete(res);
        release();
        const n = pages.open();
        console.log(n ? `Browser tab closed (${n} still open).` : pages.autoExit ? "Browser tab closed (none open): the bot stops in 3 seconds unless a tab reconnects." : "Browser tab closed (none open).");
      };
      req.on("close", end);
      res.on("close", end);
      return;
    }
    // ---- environment switch: demo.kalshi.co <-> kalshi.com
    if (url.pathname === "/api/env" && req.method === "GET") {
      const bad = tradeGuard(req, false, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      return json(200, { env: current.envName, apiBase: current.apiBase, token: SWITCH_TOKEN, switching, ready: current.allReady, options: { demo: KALSHI_ENVS.demo, prod: KALSHI_ENVS.prod } });
    }
    if (url.pathname === "/api/env/switch" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const to = body.env === "prod" ? "prod" : body.env === "demo" ? "demo" : null;
      if (!to) return json(400, { error: "env must be demo or prod" });
      if (to === current.envName) return json(200, { env: current.envName, changed: false });
      if (to === "prod" && body.confirm !== REAL_PHRASE) return json(400, { error: `switching to the REAL Kalshi needs the confirmation phrase ${REAL_PHRASE}` });
      if (switching) return json(409, { error: "already switching" });
      switching = true;
      try {
        const old = current;
        old.stop(); // stops trading, forgets the API key (keys are per environment), closes all streams
        current = build(to);
        current.start();
        console.log(`switched ${old.envName} -> ${current.envName} (${current.apiBase})`);
      } finally {
        switching = false;
      }
      return json(200, { env: current.envName, changed: true });
    }

    // ---- Machine Learning mode
    if (url.pathname === "/api/ml" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      try {
        current.setMachineLearning(body.on === true);
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
      return json(200, current.mlState());
    }

    // ---- real-money P&L resets: the bot's count of real profit and loss starts again from zero (nothing changes on Kalshi; no trade is deleted)
    if (url.pathname === "/api/live/reset" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const map: Record<string, PaperAccountName | "all"> = { paper: "house", house: "house", sniper: "sniper", sniper2: "sniper2", spicy: "spicy", gambler: "gambler", looker: "looker", all: "all" };
      const which = map[String(body.which)];
      if (!which) return json(400, { error: "which must be paper, sniper, sniper2, spicy, gambler, looker or all" });
      const envName: "demo" | "prod" = body.env === "prod" ? "prod" : body.env === "demo" ? "demo" : current.envName === "prod" ? "prod" : "demo";
      const whos: Who[] = which === "all" ? ["paper", "sniper", "sniper2", "spicy", "gambler", "looker"] : [(Object.keys(RESET_KEY) as Who[]).find((w) => RESET_KEY[w] === which)!];
      const archived: Partial<Record<PaperAccountName, number>> = {};
      for (const w of whos) archived[RESET_KEY[w]] = ledgerFor(envName, w).entries().filter((e) => e.mode === "live").length;
      const r = resetsFor(envName);
      r.resetLive(which, archived);
      otherResets.delete(envName === "demo" ? join(ROOT, "data") : join(ROOT, "data", "prod"));
      return json(200, { ok: true, env: envName });
    }
    // ---- paper P&L resets
    if (url.pathname === "/api/paper/reset" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const map: Record<string, "house" | "sniper" | "sniper2" | "spicy" | "gambler" | "looker" | "all"> = { paper: "house", house: "house", sniper: "sniper", sniper2: "sniper2", spicy: "spicy", gambler: "gambler", looker: "looker", all: "all" };
      const which = map[String(body.which)];
      if (!which) return json(400, { error: "which must be paper, sniper, sniper2, spicy, gambler, looker or all" });
      const count = (l: { entries: () => { mode: string }[] }) => l.entries().filter((e) => e.mode === "paper").length;
      // the Ledger tab may be showing the other environment: its own data folder keeps its resets
      const envName: "demo" | "prod" = body.env === "prod" ? "prod" : body.env === "demo" ? "demo" : current.envName === "prod" ? "prod" : "demo";
      if (envName !== current.envName) {
        const led = (w: Who) => count(ledgerFor(envName, w));
        resetsFor(envName).reset(which, { house: led("paper"), sniper: led("sniper"), sniper2: led("sniper2"), spicy: led("spicy"), gambler: led("gambler"), looker: led("looker") });
        otherResets.delete(envName === "demo" ? join(ROOT, "data") : join(ROOT, "data", "prod"));
        return json(200, { ok: true, env: envName });
      }
      current.resets.reset(which, { house: count(current.ledger), sniper: count(current.sniperLedger), sniper2: count(current.sniper2Ledger), spicy: count(current.spicyLedger), gambler: count(current.gamblerLedger), looker: count(current.lookerLedger) });
      // only the trader(s) whose paper P&L was reset start their plan over
      for (const [w, t] of [["house", current.trader], ["sniper", current.sniper], ["sniper2", current.sniper2], ["spicy", current.spicy], ["gambler", current.gambler], ["looker", current.looker]] as const) if (which === "all" || which === w) t.clearPaperPlan();
      return json(200, { ok: true });
    }

    // ---- the paper balance every paper account starts with: an amount you type
    // one paper balance for every trader (shared: true), or one each (false)
    if (url.pathname === "/api/paper/shared" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      if (typeof body.shared !== "boolean") return json(400, { error: "shared must be true or false" });
      current.setPaperShared(body.shared);
      return json(200, current.paperStart);
    }
    // keep one trader out of the shared paper balance (solo: true, it gets its own paper account) or put it back in (false)
    if (url.pathname === "/api/paper/solo" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      if (typeof body.which !== "string" || typeof body.solo !== "boolean") return json(400, { error: "which must name a trader and solo must be true or false" });
      try {
        current.setPaperSolo(body.which, body.solo);
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
      return json(200, current.paperStart);
    }
    if (url.pathname === "/api/paper/start" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      try {
        current.setPaperStart(Number(body.usd), typeof body.which === "string" ? body.which : undefined);
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
      return json(200, current.paperStart);
    }

    // ---- start / stop any trader: real money (needs the key and the confirmation phrases) or paper
    if (url.pathname === "/api/algo/mode" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const names: string[] = Array.isArray(body.which) ? body.which.map(String) : [String(body.which)];
      if (body.mode !== "paper" && body.mode !== "off" && body.mode !== "live") return json(400, { error: "mode must be paper, live or off" });
      try {
        if (body.mode === "live") {
          if (body.confirm !== "PUT THE HOUSE DOWN") return json(400, { error: "type PUT THE HOUSE DOWN to confirm real-money trading" });
          if (current.envName !== "demo" && body.confirmReal !== "REAL MONEY") return json(400, { error: "this is the REAL Kalshi API: type REAL MONEY to confirm" });
        }
        if (typeof body.stopLoss === "boolean") for (const n of names) current.algo(n)?.trader.setStopLoss(body.stopLoss);
        if (!(body.mode === "paper" || body.mode === "live" || body.mode === "off")) return json(400, { error: "bad mode" });
        for (const n of names) current.setAlgoMode(n, body.mode);
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
      return json(200, { modes: { paper: current.trader.mode, sniper: current.sniper.mode, sniper2: current.sniper2.mode, spicy: current.spicy.mode, gambler: current.gambler.mode, looker: current.looker.mode } });
    }
    // ---- copy a paper trade with real money: one buy of exactly the same contract (same market, same side), never another one
    if (url.pathname === "/api/copy-real" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const side = body.side === "YES" || body.side === "NO" ? body.side : null;
      const contracts = Number(body.contracts);
      if (!side || typeof body.ticker !== "string" || !(contracts >= 1)) return json(400, { error: "ticker, side and contracts are needed" });
      const dry = body.dryRun !== false;
      if (!dry) {
        if (body.confirm !== "PUT THE HOUSE DOWN") return json(400, { error: "type PUT THE HOUSE DOWN to confirm real-money buying" });
        if (current.envName !== "demo" && body.confirmReal !== "REAL MONEY") return json(400, { error: "this is the REAL Kalshi API: type REAL MONEY to confirm" });
      }
      try {
        // through the trader whose paper trade is copied: it is that trader's real trade (its log, its P&L, its stop-loss), never Default's
        const a = current.algo(String(body.which ?? "paper"));
        if (!a) return json(400, { error: "unknown trader" });
        if (a.trader !== current.trader) {
          if (!current.trader.client) throw new Error("connect your Kalshi API key first");
          if (a.trader.client !== current.trader.client) a.trader.setClient(current.trader.client);
        }
        return json(200, await a.trader.copyReal({ ticker: body.ticker, side, contracts }, !dry));
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    // ---- stop-loss switches and tuning, per trader
    if (url.pathname === "/api/algo/config" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const target = current.algo(String(body.which))?.trader ?? null;
      if (!target) return json(400, { error: "which must be paper, sniper, sniper2, spicy, gambler or looker" });
      // the take-profit of a trader that has one (Paper, Spicy Sniper)
      if (target.tp && (typeof body.tpOn === "boolean" || typeof body.tpAuto === "boolean" || typeof body.stopAuto === "boolean" || "tpCents" in body)) {
        try {
          target.tp.set({ ...(typeof body.tpOn === "boolean" ? { on: body.tpOn } : {}), ...(typeof body.tpAuto === "boolean" ? { auto: body.tpAuto } : {}), ...(typeof body.stopAuto === "boolean" ? { stopAuto: body.stopAuto } : {}), ...("tpCents" in body ? { manualCents: Number(body.tpCents) } : {}) });
        } catch (e) {
          return json(400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      try {
        // real money: the trader's own balance (a dollar amount), or null / "" to share the account again
        if ("ownBalanceUsd" in body) target.setOwnBalance(body.ownBalanceUsd === null || body.ownBalanceUsd === "" ? null : Number(body.ownBalanceUsd));
        if (typeof body.stopLoss === "boolean") target.setStopLoss(body.stopLoss);
        target.setStopTuning({
          ...("stopCents" in body ? { stopCents: body.stopCents === null || body.stopCents === "" ? null : Number(body.stopCents) } : {}),
          ...(typeof body.thesisStop === "boolean" ? { thesisStop: body.thesisStop } : {}),
          ...("thesisSd" in body ? { thesisSd: Number(body.thesisSd) } : {}),
          ...("stopHoldSec" in body ? { stopHoldSec: Number(body.stopHoldSec) } : {}),
          ...(typeof body.stopChart === "boolean" ? { stopChart: body.stopChart } : {}),
          ...(typeof body.stopTrend === "boolean" ? { stopTrend: body.stopTrend } : {}),
          ...("stopTrendMoves" in body ? { stopTrendMoves: Number(body.stopTrendMoves) } : {}),
        });
      } catch (e) {
        return json(400, { error: e instanceof Error ? e.message : String(e) });
      }
      return json(200, { ok: true });
    }

    // ---- header strip: today / all-time profit and every undecided position, fast
    if (url.pathname === "/api/ledger/brief") {
      const bad = tradeGuard(req, false, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const envName = url.searchParams.get("env") === "prod" ? "prod" : url.searchParams.get("env") === "demo" ? "demo" : current.envName === "prod" ? "prod" : "demo";
      const led = ledgerFor(envName);
      await led.refresh();
      return json(200, { ...led.brief(), activeEnv: current.envName });
    }

    // ---- ledger: every paper and live order with what happened to it, for demo and for real
    if (url.pathname === "/api/ledger" || url.pathname === "/api/ledger.csv") {
      const bad = tradeGuard(req, false, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const envName = url.searchParams.get("env") === "prod" ? "prod" : url.searchParams.get("env") === "demo" ? "demo" : current.envName === "prod" ? "prod" : "demo";
      const m = url.searchParams.get("mode");
      const mode = m === "paper" || m === "live" ? m : "all";
      const who = whoOf(url.searchParams.get("who"));
      const led = ledgerFor(envName, who);
      await led.refresh();
      if (url.pathname === "/api/ledger.csv") {
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="ledger-${envName}-${who}-${mode}.csv"`, "cache-control": "no-store" });
        return res.end(led.csv(mode));
      }
      return json(200, { ...led.view(mode), who, activeEnv: current.envName, resets: { paper: { since: led.paperSince(), archived: led.paperArchived() }, live: { since: led.liveSince(), archived: led.liveArchived() } } });
    }

    if (await current.handle(req, res, url)) return;

    if (url.pathname === "/vendor/lightweight-charts.js") {
      const f = await readFile(join(ROOT, "node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js"));
      res.writeHead(200, { "content-type": MIME[".js"], "cache-control": "max-age=86400" });
      return res.end(f);
    }
    if (url.pathname.startsWith("/api/")) return json(404, { error: "not found" });
    const rel = normalize(url.pathname === "/" ? "/index.html" : url.pathname).replace(/^([/\\])+/, "");
    if (rel.includes("..")) throw Object.assign(new Error("bad path"), { code: "ENOENT" });
    const f = await readFile(join(ROOT, "public", rel));
    res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream", "cache-control": "no-cache" });
    res.end(f);
  } catch (e: any) {
    res.writeHead(e?.code === "ENOENT" ? 404 : 500, { "content-type": "text/plain" });
    res.end(e?.code === "ENOENT" ? "not found" : "server error");
  }
});

// Loopback only: nothing else on the network can reach the dashboard, the environment switch or the trading endpoints.
server.listen(PORT, "127.0.0.1", () => console.log(`Kalshi 15-minute crypto analyzer [${current.envName.toUpperCase()} ${current.apiBase}]: http://localhost:${PORT}  (${[...current.rts.keys()].join(", ")})`));
current.start();

// The read-only network API for other devices on this network (PUBLIC-API.md): its own port, GET only, no controls. PUBLIC_API=0 turns it off;
// PUBLIC_CODE=... makes every request need ?code=...; PUBLIC_HOST=127.0.0.1 keeps it on this computer only.
if (env("PUBLIC_API", "1") !== "0") startPublicApi(() => current, { port: Number(env("PUBLIC_PORT", "5174")), host: env("PUBLIC_HOST", "0.0.0.0"), code: env("PUBLIC_CODE", "") || undefined });

// The server opens its own browser tab once every coin has loaded (after 10 minutes it opens anyway), however it was started. A tab opened this way has
// only this page in its history, which is what lets it close itself when the server stops. NO_BROWSER=1 skips it.
function openBrowser(url: string): void {
  const cmd = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}
if (!env("NO_BROWSER", "")) {
  const t0 = Date.now();
  const wait = setInterval(() => {
    if (pages.open() > 0) return clearInterval(wait); // a tab is already open (reloaded by hand): no second one
    if (!current.allReady && Date.now() - t0 < 600_000) return;
    clearInterval(wait);
    openBrowser(`http://localhost:${PORT}`);
    console.log(`Opened http://localhost:${PORT} in your browser. Closing that tab stops the bot; closing this window closes the tab.`);
  }, 1000);
}

let stopping = false;
function shutdown(why: string): void {
  if (stopping) return;
  stopping = true;
  console.log(why);
  // tell every open tab first, so it closes itself straight away instead of having to notice that the server is gone
  for (const res of liveTabs) {
    try { res.write("event: bye\ndata: {}\n\n"); } catch {}
  }
  current.stop();
  pool.close();
  setTimeout(() => process.exit(0), liveTabs.size ? 300 : 0);
}
process.on("SIGINT", () => shutdown("Stopped."));
// its window was closed (a Mac's Terminal window, or a Windows console window) or it was asked to stop: stop the same way, so its tab closes at once
process.on("SIGHUP", () => shutdown("Its window was closed: stopped."));
process.on("SIGTERM", () => shutdown("Stopped."));
pages.onLastClosed = () => shutdown("The last browser tab was closed: the bot stopped. (Start it again with Start Kalshi Bot or npm start.)");
// started again after a crash (supervise.ts): the open tab reconnects by itself; if none does within 2 minutes, the tab was closed meanwhile, so stop
if (env("RESTARTED", "") && pages.autoExit) {
  setTimeout(() => {
    if (pages.open() === 0) shutdown("No browser tab came back after the restart (it was closed): the bot stopped.");
  }, 120_000);
}
