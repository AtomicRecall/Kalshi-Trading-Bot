import { createServer, type IncomingMessage } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { resolveApiBase, startEnvFor, KALSHI_ENVS } from "../kalshi/client.ts";
import { TrainerPool } from "./pool.ts";
import { Runtime } from "./runtime.ts";
import { tradeGuard } from "./tradeRoutes.ts";
import { Ledger } from "../ledger/ledger.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
const PORT = Number(env("PORT", "5173"));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const pool = new TrainerPool(Number(env("TRAIN_THREADS", "2")));

/** Demo and real data live in separate folders so they can never be mixed. */
function build(envName: "demo" | "prod", apiOverride?: string): Runtime {
  const r = resolveApiBase(envName, apiOverride);
  const dataDir = env("DATA_DIR", r.env === "demo" ? join(ROOT, "data") : join(ROOT, "data", r.env));
  return new Runtime({ envName: r.env, apiBase: r.apiBase, dataDir, pool });
}

// Starts on the REAL Kalshi unless KALSHI_ENV=demo (trading still starts OFF, with no API key). The header switch changes this at runtime, no restart needed.
const startEnv = startEnvFor(process.env);
let current = build(startEnv, process.env.KALSHI_API); // KALSHI_API (custom URL) only applies to the environment it was started with
let switching = false;
const SWITCH_TOKEN = randomUUID();
const REAL_PHRASE = "USE REAL KALSHI";

/** One ledger per environment, readable at any time whichever environment the server is running (they only read that environment's saved order log). */
const ledgers = new Map<string, Ledger>();
type Who = "paper" | "sniper" | "sniper2" | "spicy" | "market" | "amalgam";
const LEDGER_FILES: Record<Who, [string, string]> = { paper: ["trades.jsonl", "ledger-results.json"], sniper: ["trades-sniper.jsonl", "ledger-results-sniper.json"], sniper2: ["trades-sniper2.jsonl", "ledger-results-sniper2.json"], spicy: ["trades-spicy.jsonl", "ledger-results-spicy.json"], market: ["trades-market.jsonl", "ledger-results-market.json"], amalgam: ["trades-amalgam.jsonl", "ledger-results-amalgam.json"] };
const whoOf = (v: string | null): Who => (v === "sniper" || v === "sniper2" || v === "spicy" || v === "market" || v === "amalgam" ? v : "paper");
/** Each trader (Paper, Sniper, Sniper 2, Spicy Sniper, Market Player) has its own order log, so its own ledger. */
function ledgerFor(envName: "demo" | "prod", who: Who = "paper"): Ledger {
  if (current.envName === envName) return current.algo(who)!.ledger;
  const dir = current.envName === envName ? current.dataDir : envName === "demo" ? join(ROOT, "data") : join(ROOT, "data", "prod");
  const key = envName + "|" + dir + "|" + who;
  let l = ledgers.get(key);
  if (!l) {
    l = new Ledger(envName, dir, KALSHI_ENVS[envName], undefined, LEDGER_FILES[who][0], LEDGER_FILES[who][1]);
    ledgers.set(key, l);
  }
  return l;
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
    // ---- environment switch: demo.kalshi.co <-> kalshi.com
    if (url.pathname === "/api/env" && req.method === "GET") {
      const bad = tradeGuard(req, false, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      return json(200, { env: current.envName, apiBase: current.apiBase, token: SWITCH_TOKEN, switching, options: { demo: KALSHI_ENVS.demo, prod: KALSHI_ENVS.prod } });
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

    // ---- paper P&L resets
    if (url.pathname === "/api/paper/reset" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      const map: Record<string, "house" | "sniper" | "sniper2" | "spicy" | "market" | "amalgam" | "all"> = { paper: "house", house: "house", sniper: "sniper", sniper2: "sniper2", spicy: "spicy", market: "market", amalgam: "amalgam", all: "all" };
      const which = map[String(body.which)];
      if (!which) return json(400, { error: "which must be paper, sniper, sniper2, spicy, market, amalgam or all" });
      const count = (l: { entries: () => { mode: string }[] }) => l.entries().filter((e) => e.mode === "paper").length;
      current.resets.reset(which, { house: count(current.ledger), sniper: count(current.sniperLedger), sniper2: count(current.sniper2Ledger), spicy: count(current.spicyLedger), market: count(current.marketLedger), amalgam: count(current.amalgamLedger) });
      for (const t of [current.trader, current.sniper, current.sniper2, current.spicy, current.market, current.amalgam]) t.clearPaperPlan();
      return json(200, { ok: true });
    }

    // ---- the paper balance every paper account starts with: an amount you type
    if (url.pathname === "/api/paper/start" && req.method === "POST") {
      const bad = tradeGuard(req, true, SWITCH_TOKEN);
      if (bad) return json(403, { error: bad });
      const body = await readJson(req);
      try {
        current.setPaperStart(Number(body.usd));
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
      return json(200, { modes: { paper: current.trader.mode, sniper: current.sniper.mode, sniper2: current.sniper2.mode, spicy: current.spicy.mode, market: current.market.mode, amalgam: current.amalgam.mode } });
    }
    // ---- copy a paper trade with real money: one buy of the same contract, or the cheapest fillable one of the same side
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
        return json(200, await current.trader.copyReal({ ticker: body.ticker, side, contracts }, !dry));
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
      if (!target) return json(400, { error: "which must be paper, sniper, sniper2, spicy, market or amalgam" });
      // Amalgamation's council: how much agreement it needs, and whether that follows what it learned
      if (target.council && (typeof body.amAuto === "boolean" || "amNeed" in body)) {
        try {
          target.council.set({ ...(typeof body.amAuto === "boolean" ? { auto: body.amAuto } : {}), ...("amNeed" in body ? { manualNeed: Number(body.amNeed) / 100 } : {}) });
        } catch (e) {
          return json(400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      // the take-profit of a trader that has one (Paper, Spicy Sniper)
      if (target.tp && (typeof body.tpOn === "boolean" || typeof body.tpAuto === "boolean" || typeof body.stopAuto === "boolean" || "tpCents" in body)) {
        try {
          target.tp.set({ ...(typeof body.tpOn === "boolean" ? { on: body.tpOn } : {}), ...(typeof body.tpAuto === "boolean" ? { auto: body.tpAuto } : {}), ...(typeof body.stopAuto === "boolean" ? { stopAuto: body.stopAuto } : {}), ...("tpCents" in body ? { manualCents: Number(body.tpCents) } : {}) });
        } catch (e) {
          return json(400, { error: e instanceof Error ? e.message : String(e) });
        }
      }
      try {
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
      return json(200, { ...led.view(mode), who, activeEnv: current.envName });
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

process.on("SIGINT", () => {
  current.stop();
  pool.close();
  process.exit(0);
});
