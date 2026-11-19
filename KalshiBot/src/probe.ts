// Stage-1/2 verification: backfill once, then watch live increments arrive. `npm run probe`
import { KalshiClient } from "./kalshi/client.ts";
import { Collector } from "./data/collector.ts";

const c = new Collector(new KalshiClient(), { pollMs: 3000, marketPollMs: 3000, staleAfterMs: 30_000, backfillHours: Number(process.env.BACKFILL_HOURS ?? 3), keepHours: 48 });
const t0 = Date.now();
await c.start();
console.log(`startup ${Date.now() - t0}ms: ${c.series.length} obs, ${new Date(c.series.firstT!).toISOString()} -> ${new Date(c.series.lastT!).toISOString()}`);
console.log("market", c.market?.ticker, "strike", c.market?.strike, "yes bid/ask", c.market?.yesBid, c.market?.yesAsk);
console.log("gaps>2.5s:", c.series.gaps().length, "gaps>60s:", c.series.gaps(60_000).map((g) => `${new Date(g.from).toISOString()}+${g.seconds}s`));
let n = c.series.length;
c.on("obs", (o: any[]) => console.log(`+${o.length} new obs, last ${o.at(-1).v.toFixed(2)} @ ${new Date(o.at(-1).t).toISOString()}  total=${c.series.length}`));
await new Promise((r) => setTimeout(r, Number(process.env.WATCH_MS ?? 15000)));
c.stop();
console.log("stats", c.stats, "state", c.state, "added since start", c.series.length - n);
