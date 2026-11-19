import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Obs } from "../types.ts";

/** Append-only "t,v" lines: lightweight persistence so history survives restarts. */
export class ObsLog {
  private path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }

  load(): Obs[] {
    if (!existsSync(this.path)) return [];
    const out: Obs[] = [];
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      const i = line.indexOf(",");
      if (i < 0) continue;
      const t = Number(line.slice(0, i));
      const v = Number(line.slice(i + 1));
      if (Number.isFinite(t) && Number.isFinite(v)) out.push({ t, v });
    }
    return out;
  }

  append(obs: Obs[]): void {
    if (!obs.length) return;
    appendFileSync(this.path, obs.map((o) => `${o.t},${o.v}`).join("\n") + "\n");
  }

  /** Rewrite the log with exactly `obs` (used for compaction after trimming). */
  rewrite(obs: Obs[]): void {
    writeFileSync(this.path, obs.map((o) => `${o.t},${o.v}`).join("\n") + (obs.length ? "\n" : ""));
  }
}
