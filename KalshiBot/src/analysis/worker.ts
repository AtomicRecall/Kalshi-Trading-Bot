import { parentPort } from "node:worker_threads";
import { buildGrid } from "./prep.ts";
import { trainHorizon } from "./model.ts";
import { backtestContract, varianceRatios } from "./contract.ts";
import { HORIZONS } from "../types.ts";

/** Training runs off the main thread so the live feed and UI stay responsive. */
parentPort!.on("message", (msg: { id: number; t: Float64Array; v: Float64Array }) => {
  try {
    const t0 = Date.now();
    const g = buildGrid(msg.t, msg.v);
    const models = HORIZONS.map((h) => trainHorizon(g, h));
    const contractBacktest = backtestContract(g);
    const vr = varianceRatios(g);
    parentPort!.postMessage({ id: msg.id, ok: true, models, contractBacktest, vr, ms: Date.now() - t0, n: g.n });
  } catch (e) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.stack : String(e) });
  }
});
