// Chronological walk-forward evaluation report on the stored history. `npm run evaluate`
import { KalshiClient } from "./kalshi/client.ts";
import { Collector } from "./data/collector.ts";
import { ObsLog } from "./data/persist.ts";
import { gridFromSeries } from "./analysis/prep.ts";
import { trainHorizon } from "./analysis/model.ts";
import { backtestContract } from "./analysis/contract.ts";
import { HORIZONS } from "./types.ts";

const hours = Number(process.env.BACKFILL_HOURS ?? 24);
const c = new Collector(new KalshiClient(), { pollMs: 5000, marketPollMs: 5000, staleAfterMs: 30_000, backfillHours: hours, keepHours: Math.max(hours, 72), log: new ObsLog("data/obs.jsonl") });
await c.start();
c.stop();
const g = gridFromSeries(c.series);
console.log(`history: ${g.n} observations, ${((g.t[g.n - 1] - g.t[0]) / 3600000).toFixed(1)}h, gaps>60s: ${c.series.gaps(60000).length}`);
const f = (x: number) => x.toFixed(4);
for (const h of HORIZONS) {
  const t0 = Date.now();
  const m = trainHorizon(g, h);
  console.log(`\n== ${h / 60}m horizon  (${Date.now() - t0}ms)  status=${m.status} ${m.statusNote}`);
  console.log(`samples=${m.nSamples} (~${m.nEff} independent) stride=${m.strideSec}s baseRate(up)=${f(m.baseRate)} oos=${m.nOos}`);
  if (m.oos) {
    console.log(`  model    brier=${f(m.oos.model.brier)} logloss=${f(m.oos.model.logLoss)} acc=${f(m.oos.model.accuracy)}`);
    console.log(`  baseline brier=${f(m.oos.baseline.brier)} logloss=${f(m.oos.baseline.logLoss)} acc=${f(m.oos.baseline.accuracy)}`);
    if (m.oos.calibrated) console.log(`  platt-calibrated brier=${f(m.oos.calibrated.brier)} logloss=${f(m.oos.calibrated.logLoss)}`);
    console.log(`  edge: gain=${f(m.edge.meanLogLossGain)} z=${m.edge.z.toFixed(2)} weight=${m.edge.weight.toFixed(2)} -> ${m.edge.note}`);
    console.log("  calibration:", m.oos.calibration.map((b) => `${b.meanPred.toFixed(2)}->${b.freqUp.toFixed(2)}(n${b.n})`).join(" "));
  }
  const top = Object.entries(m.patternHistory).sort((a, b) => b[1].n - a[1].n).slice(0, 6);
  console.log("  patterns:", top.map(([k, v]) => `${k}: ${v.up}/${v.n} up (~${v.nEff} indep)`).join(" | "));
}
console.log("\n== Kalshi contract model (settlement-aligned, vs realised 15m windows)");
for (const r of backtestContract(g)) console.log(`  ${r.remainingSec}s left: n=${r.n} brier=${f(r.brier)} (50% baseline ${f(r.baselineBrier)}) logloss=${f(r.logLoss)} acc=${f(r.accuracy)} ${r.note}`);
