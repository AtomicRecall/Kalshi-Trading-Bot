import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Trader } from "../trading/trader.ts";
import { TradeClient } from "../trading/tradeClient.ts";
import { loadPrivateKey } from "../trading/signer.ts";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface TradeRouteOptions {
  trader: Trader;
  env: string;
  tradeApi: string;
  token?: string;
  /** Called after risk / profit / stop-loss options change, so every trader can follow them. */
  onConfig?: () => void;
}

/** Trading endpoints only answer this machine's own page: Host must be loopback, Origin (if any) same-origin, JSON + secret token on writes. */
export function tradeGuard(req: Pick<IncomingMessage, "headers">, write: boolean, token: string): string | null {
  const host = String(req.headers.host ?? "");
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ""))) return "trading endpoints are only available on localhost";
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(String(origin)).host !== host) return "cross-origin request refused";
    } catch {
      return "bad origin";
    }
  }
  if (write) {
    if (!String(req.headers["content-type"] ?? "").includes("application/json")) return "JSON required";
    if (req.headers["x-trade-token"] !== token) return "missing or wrong token";
  }
  return null;
}

async function readJson(req: IncomingMessage, limit = 64_000): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  const t = Buffer.concat(chunks).toString("utf8");
  return t ? JSON.parse(t) : {};
}

export function createTradeHandler(opts: TradeRouteOptions) {
  const { trader, env, tradeApi } = opts;
  const token = opts.token ?? randomUUID();
  const state = () => ({ ...trader.summary(), token, tradeApi, realMoney: env !== "demo" });

  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const write = req.method === "POST";
    const bad = tradeGuard(req, write, token);
    if (bad) return json(403, { error: bad });
    if (pathname === "/api/trade/state" && !write) return json(200, state());
    if (!write) return json(404, { error: "not found" });
    let body: any;
    try {
      body = await readJson(req);
    } catch (e) {
      return json(400, { error: e instanceof Error ? e.message : "bad body" });
    }
    try {
      if (pathname === "/api/trade/connect") {
        const keyId = String(body.keyId ?? "").trim();
        if (!/^[A-Za-z0-9-]{8,80}$/.test(keyId)) return json(400, { error: "Key ID looks wrong (it is the UUID-style id Kalshi shows next to the key)" });
        const key = loadPrivateKey(String(body.privateKey ?? ""));
        const client = new TradeClient(tradeApi, keyId, key, body.orderApi === "legacy" ? "legacy" : "v2");
        let bal: number | null;
        try {
          bal = await client.balanceUsd(); // proves the key and the environment match before anything is armed
        } catch (e: any) {
          const hint = e?.status === 401 || e?.status === 403 ? " Kalshi rejected the key: demo keys only work on the demo site and real keys only on the real one (this server is on " + env + ")." : "";
          return json(400, { error: String(e?.message ?? e) + hint });
        }
        trader.setClient(client);
        await trader.refreshAccount(); // cash, positions and resting orders
        if (trader.snapshot && trader.snapshot.balanceUsd === null) trader.snapshot.balanceUsd = bal;
        return json(200, state());
      }
      if (pathname === "/api/trade/disconnect") {
        trader.setClient(null);
        trader.mode = "off";
        return json(200, state());
      }
      if (pathname === "/api/trade/stop") {
        trader.mode = "off";
        return json(200, state());
      }
      // move cash to Kalshi's crypto shard (an intra-account transfer: nothing leaves the account); only from the button, after you confirm
      if (pathname === "/api/trade/shard-move") {
        if (body.confirm !== "MOVE") return json(400, { error: "confirm the move first" });
        const usd = Number(body.amountUsd);
        if (!(usd >= 0.01)) return json(400, { error: "the amount must be at least $0.01" });
        const r = await trader.moveToCryptoShard(usd);
        return json(200, { ...state(), moved: r });
      }
      if (pathname === "/api/trade/refresh") {
        await trader.refreshAccount();
        return json(200, state());
      }
      if (pathname === "/api/trade/config") {
        if (body.risk) trader.setRisk(body.risk);
        if (typeof body.partial === "boolean") trader.setPartial(body.partial);
        if (typeof body.autoShard === "boolean") trader.setAutoShard(body.autoShard);
        if (typeof body.stopLoss === "boolean") trader.setStopLoss(body.stopLoss);
        if (body.mode) {
          const m = body.mode;
          if (m !== "off" && m !== "paper" && m !== "live") return json(400, { error: "mode must be off, paper or live" });
          if (m === "live") {
            if (body.confirm !== "PUT THE HOUSE DOWN") return json(400, { error: "type PUT THE HOUSE DOWN to confirm live trading" });
            if (env !== "demo" && body.confirmReal !== "REAL MONEY") return json(400, { error: "this is the REAL Kalshi API: type REAL MONEY to confirm" });
          }
          trader.setMode(m);
        }
        opts.onConfig?.();
        return json(200, state());
      }
      return json(404, { error: "not found" });
    } catch (e) {
      return json(400, { error: e instanceof Error ? e.message : String(e) });
    }
  };
}
