import { join } from "node:path";
import { readJsonSafe, writeAtomic } from "./atomic.ts";

export type PaperAccountName = "house" | "sniper" | "sniper2" | "spicy" | "amalgam" | "gambler" | "looker";
const NAMES: PaperAccountName[] = ["house", "sniper", "sniper2", "spicy", "amalgam", "gambler", "looker"];

/**
 * "Reset P&L": a trader's profit and loss start again from zero as of a moment in time, for its paper account or for its real-money trades.
 * Nothing is deleted: earlier trades stay in the order logs (and in the dated backups), they just stop counting toward the P&L and the ledger view.
 * A paper reset also starts the paper account again from its starting balance. A real-money reset changes nothing on Kalshi: the real balance and
 * positions are what Kalshi says; only the bot's own count of real profit and loss starts over.
 */
export class PaperResets {
  house = 0;
  sniper = 0;
  sniper2 = 0;
  spicy = 0;
  amalgam = 0;
  gambler = 0;
  looker = 0;
  /** Real-money resets: real trades before these times no longer count in the P&L. */
  live: Record<PaperAccountName, number> = { house: 0, sniper: 0, sniper2: 0, spicy: 0, amalgam: 0, gambler: 0, looker: 0 };
  /** When each reset happened (paper or real money) and how many trades it set aside, newest last. */
  history: { which: PaperAccountName; at: number; archived: number; mode?: "paper" | "live" }[] = [];
  private file: string | null;

  constructor(dir: string | null) {
    this.file = dir ? join(dir, "paper-reset.json") : null;
    if (!this.file) return;
    const r = readJsonSafe<{ house?: number; sniper?: number; sniper2?: number; spicy?: number; amalgam?: number; gambler?: number; looker?: number; live?: Partial<Record<PaperAccountName, number>>; history?: PaperResets["history"] }>(this.file);
    if (!r) return;
    for (const n of NAMES) {
      this[n] = Number(r.value[n]) || 0;
      this.live[n] = Number(r.value.live?.[n]) || 0;
    }
    this.history = Array.isArray(r.value.history) ? r.value.history.filter((h) => NAMES.includes(h.which)).slice(-50) : [];
  }

  since(which: PaperAccountName): number {
    return this[which];
  }

  /** Reset the paper P&L of one trader (or all of them). */
  reset(which: PaperAccountName | "all", archived: Partial<Record<PaperAccountName, number>> = {}, now = Date.now()) {
    for (const w of which === "all" ? NAMES : [which]) {
      this[w] = now;
      this.history.push({ which: w, at: now, archived: archived[w] ?? 0, mode: "paper" });
    }
    this.save();
  }

  /** Reset the real-money P&L of one trader (or all of them). */
  resetLive(which: PaperAccountName | "all", archived: Partial<Record<PaperAccountName, number>> = {}, now = Date.now()) {
    for (const w of which === "all" ? NAMES : [which]) {
      this.live[w] = now;
      this.history.push({ which: w, at: now, archived: archived[w] ?? 0, mode: "live" });
    }
    this.save();
  }

  private save() {
    this.history = this.history.slice(-50);
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ house: this.house, sniper: this.sniper, sniper2: this.sniper2, spicy: this.spicy, amalgam: this.amalgam, gambler: this.gambler, looker: this.looker, live: this.live, history: this.history }));
    } catch {}
  }
}
