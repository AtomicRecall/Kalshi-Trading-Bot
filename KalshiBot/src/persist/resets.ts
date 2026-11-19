import { join } from "node:path";
import { readJsonSafe, writeAtomic } from "./atomic.ts";

export type PaperAccountName = "house" | "sniper" | "sniper2" | "spicy" | "market" | "amalgam";

/**
 * "Reset paper P&L": a paper account starts again from its starting balance as of a moment in time. Nothing is deleted: earlier paper trades stay
 * in the order logs (and in the dated backups), they just stop counting toward the account, the P&L and the ledger view.
 */
export class PaperResets {
  house = 0;
  sniper = 0;
  sniper2 = 0;
  spicy = 0;
  market = 0;
  amalgam = 0;
  /** When each reset happened and how many paper trades it set aside, newest last. */
  history: { which: PaperAccountName; at: number; archived: number }[] = [];
  private file: string | null;

  constructor(dir: string | null) {
    this.file = dir ? join(dir, "paper-reset.json") : null;
    if (!this.file) return;
    const r = readJsonSafe<{ house?: number; sniper?: number; sniper2?: number; spicy?: number; market?: number; amalgam?: number; history?: PaperResets["history"] }>(this.file);
    if (!r) return;
    this.house = Number(r.value.house) || 0;
    this.sniper = Number(r.value.sniper) || 0;
    this.sniper2 = Number(r.value.sniper2) || 0;
    this.spicy = Number(r.value.spicy) || 0;
    this.market = Number(r.value.market) || 0;
    this.amalgam = Number(r.value.amalgam) || 0;
    this.history = Array.isArray(r.value.history) ? r.value.history.filter((h) => h.which === "house" || h.which === "sniper" || h.which === "sniper2" || h.which === "spicy" || h.which === "market" || h.which === "amalgam").slice(-50) : [];
  }

  since(which: PaperAccountName): number {
    return this[which];
  }

  reset(which: PaperAccountName | "all", archived: Partial<Record<PaperAccountName, number>> = {}, now = Date.now()) {
    for (const w of which === "all" ? (["house", "sniper", "sniper2", "spicy", "market", "amalgam"] as const) : [which]) {
      this[w] = now;
      this.history.push({ which: w, at: now, archived: archived[w] ?? 0 });
    }
    this.history = this.history.slice(-50);
    if (this.file) {
      try {
        writeAtomic(this.file, JSON.stringify({ house: this.house, sniper: this.sniper, sniper2: this.sniper2, spicy: this.spicy, market: this.market, amalgam: this.amalgam, history: this.history }));
      } catch {}
    }
  }
}
