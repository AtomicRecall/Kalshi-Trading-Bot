import type { Side } from "../kalshi/liquidity.ts";
import { orderFee } from "../kalshi/fees.ts";
import { readJsonSafe, writeAtomic } from "../persist/atomic.ts";

/**
 * AMALGAMATION: the trader that is a combination of all the others. It has its own mind about which way a coin's price will end (the model's chance,
 * nudged by the coin's trend over the last minute), but before it buys it asks every other trader (Paper, Sniper, Sniper 2, Spicy Sniper, Market
 * Player) whether that trade is a good one by that trader's own way of thinking. Each trader's answer counts for as much as Amalgamation has learned
 * to trust it. It buys when the trusted share of "good trade" answers reaches what it needs ("most of them" to start with: half the trust).
 *
 * It learns from its mistakes in two ways, after every window it had a call in (bought or not):
 *  - TRUST: each trader's answer is scored against how the window ended ("good trade" and the side won, or "not a good trade" and it lost, is
 *    right). A trader's trust is its share of right answers over its last 80, so a trader that keeps approving losers counts for less.
 *  - HOW MANY IT NEEDS: it replays its last 40 calls at every needed share from 30% to 90% and moves its own a step (5 points) toward the one that
 *    would have made the most money, so after approving losers it asks for more agreement and after skipping winners it asks for less.
 *
 * Nothing here has been tested on past data: the numbers are starting points that the learning then moves.
 */
export const AM = {
  /** It decides between 14 minutes and 1 minute before the close. */
  maxSecs: 840,
  minSecs: 60,
  /** Its own mind: the model's chance for the side plus this much per one-minute move of the coin's chart toward it over the last 60 s (at most 2 moves). */
  trendNudge: 0.03,
  trendSecs: 60,
  trendCap: 2,
  /** Its own chance for the side has to reach this before it asks the council at all. */
  minP: 0.58,
  /** It pays between 10¢ and 95¢. */
  askMin: 0.1,
  askMax: 0.95,
  /** The share of the council's trust that has to say "good trade": where it starts and how far learning may move it. */
  needStart: 0.5,
  needMin: 0.3,
  needMax: 0.9,
  needStep: 0.05,
  /** Learning uses the last 40 reviewed calls, needs 12 before it moves anything, and moves only for a gain of 0.2¢ a contract or more. */
  window: 40,
  needs: 12,
  margin: 0.002,
  /** Trust: the share of right answers over a trader's last 80, started as if it had 2 right and 2 wrong (50%). */
  trustWindow: 80,
  priorRight: 2,
  priorWrong: 2,
};

export const ADVISERS: { key: string; name: string }[] = [
  { key: "paper", name: "Paper" },
  { key: "sniper", name: "Sniper" },
  { key: "sniper2", name: "Sniper 2" },
  { key: "spicy", name: "Spicy Sniper" },
  { key: "market", name: "Market Player" },
];

export interface Vote {
  key: string;
  name: string;
  good: boolean;
  why: string;
  /** The trust this answer counted for when it was given. */
  trust: number;
}

export interface CouncilCase {
  id: string;
  at: number;
  asset: string;
  ticker: string;
  side: Side;
  ask: number;
  secsLeft: number;
  closeMs: number;
  /** Its own chance for the side. */
  pOwn: number;
  votes: Vote[];
  /** The trusted share that said "good trade", and what it needed then. */
  share: number;
  need: number;
  bought: boolean;
  status: "open" | "reviewed";
  outcome?: "yes" | "no";
  result?: {
    won: boolean | null;
    /** What one contract bought at the ask and held to the end made (after the buying fee). */
    perContractUsd: number | null;
    /** bought and won / bought and lost / skipped a loser / skipped a winner. */
    verdict: "good-buy" | "bad-buy" | "good-skip" | "bad-skip" | "unknown";
    lines: string[];
    change: string | null;
  };
}

export interface CouncilParams {
  need: number;
  auto: boolean;
  /** Your own needed share, used while `auto` is off. */
  manualNeed: number;
}

interface Saved {
  version: 1;
  params: CouncilParams & { learnedNeed: number };
  cases: CouncilCase[];
  record: Record<string, [boolean, boolean][]>;
  log: { at: number; from: number; to: number; why: string }[];
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const cents = (x: number) => `${Math.round(x * 100)}¢`;
const r2 = (x: number) => Math.round(x * 100) / 100;
const signedCents = (usd: number) => `${usd >= 0 ? "+" : "-"}${(Math.abs(usd) * 100).toFixed(1)}¢`;

/** What one contract bought at `ask` and held to the settlement makes, after the buying fee. */
export function heldPerContract(ask: number, won: boolean): number {
  return (won ? 1 : 0) - ask - orderFee(100, ask) / 100;
}

/** The trusted share of the votes that say "good trade" (0 when nobody is trusted at all). */
export function shareOf(votes: Pick<Vote, "good" | "trust">[]): number {
  const all = votes.reduce((a, v) => a + v.trust, 0);
  return all > 0 ? votes.filter((v) => v.good).reduce((a, v) => a + v.trust, 0) / all : 0;
}

export class Council {
  /** The needed share that learning has reached (used while `auto` is on). */
  learnedNeed = AM.needStart;
  auto = true;
  manualNeed = AM.needStart;
  cases: CouncilCase[] = [];
  log: Saved["log"] = [];
  /** Each adviser's scored answers, oldest first: [said good, the side won]. */
  private record = new Map<string, [boolean, boolean][]>();
  private file: string | null;
  private now: () => number;

  constructor(path: string | null, now: () => number = Date.now) {
    this.file = path;
    this.now = now;
    if (!path) return;
    const r = readJsonSafe<Saved>(path);
    if (!r || r.value?.version !== 1) return;
    const p = r.value.params;
    if (p) {
      if (typeof p.learnedNeed === "number") this.learnedNeed = Math.min(AM.needMax, Math.max(AM.needMin, p.learnedNeed));
      if (typeof p.auto === "boolean") this.auto = p.auto;
      if (typeof p.manualNeed === "number") this.manualNeed = Math.min(1, Math.max(0, p.manualNeed));
    }
    this.cases = r.value.cases ?? [];
    this.log = r.value.log ?? [];
    this.record = new Map(Object.entries(r.value.record ?? {}));
  }

  save() {
    if (!this.file) return;
    try {
      writeAtomic(this.file, JSON.stringify({ version: 1, params: { need: this.need, auto: this.auto, manualNeed: this.manualNeed, learnedNeed: this.learnedNeed }, cases: this.cases.slice(-300), record: Object.fromEntries(this.record), log: this.log.slice(-40) } satisfies Saved));
    } catch {}
  }

  /** The share it needs right now: the learned one, or your own while learning is not applied. */
  get need(): number {
    return this.auto ? this.learnedNeed : this.manualNeed;
  }

  set(o: { auto?: boolean; manualNeed?: number }) {
    if (o.manualNeed !== undefined) {
      if (!(Number.isFinite(o.manualNeed) && o.manualNeed >= 0.05 && o.manualNeed <= 1)) throw new Error("the needed share must be between 5% and 100%");
      this.manualNeed = r2(o.manualNeed);
    }
    if (o.auto !== undefined) this.auto = !!o.auto;
    this.save();
  }

  /** How much one trader's answer counts: its share of right answers over its last 80, started at 50%. */
  trust(key: string): { trust: number; n: number; right: number; saidGood: number } {
    const rec = (this.record.get(key) ?? []).slice(-AM.trustWindow);
    const right = rec.filter(([good, won]) => good === won).length;
    return { trust: (right + AM.priorRight) / (rec.length + AM.priorRight + AM.priorWrong), n: rec.length, right, saidGood: rec.filter(([g]) => g).length };
  }

  /** Weigh the advisers' answers: each gets the trust it has earned, and the share is the trusted part that said "good trade". */
  weigh(answers: { key: string; name: string; good: boolean; why: string }[]): { votes: Vote[]; share: number; need: number; pass: boolean } {
    const votes = answers.map((a) => ({ ...a, trust: this.trust(a.key).trust }));
    const share = shareOf(votes);
    return { votes, share, need: this.need, pass: share >= this.need - 1e-9 };
  }

  /**
   * Remember a call of its own mind and what the council said, once per market: while it has not bought, the snapshot with the highest share is kept
   * (the best chance that call had); once bought, the snapshot of the buy is final.
   */
  note(c: Omit<CouncilCase, "id" | "status" | "at" | "bought"> & { final?: boolean }) {
    const at = this.now();
    const cur = this.cases.find((x) => x.ticker === c.ticker && x.status === "open");
    // one call a market: nothing more once it has bought, once the window has closed, or once that market's call has been reviewed
    if (cur?.bought || at >= c.closeMs || this.cases.some((x) => x.ticker === c.ticker && x.status === "reviewed")) return;
    const { final, ...rest } = c;
    const next: CouncilCase = { ...rest, id: cur?.id ?? `${at}:${c.ticker}`, at, bought: false, status: "open" };
    if (!cur) this.cases.push(next);
    else if (final || cur.side !== next.side || next.share >= cur.share) Object.assign(cur, next);
    else return;
    this.save();
  }

  bought(ticker: string) {
    const cur = this.cases.find((x) => x.ticker === ticker && x.status === "open");
    if (cur && !cur.bought) {
      cur.bought = true;
      this.save();
    }
  }

  /** Review every call whose window has closed and whose result is known (or has been unknown for 10 minutes): score the advisers, then learn. */
  tick(now: number, outcomeOf: (ticker: string) => "yes" | "no" | null): number {
    let n = 0;
    for (const c of this.cases) {
      if (c.status !== "open" || now < c.closeMs) continue;
      const o = outcomeOf(c.ticker);
      if (!o && now < c.closeMs + 600_000) continue;
      if (o) c.outcome = o;
      c.result = this.review(c);
      c.status = "reviewed";
      n++;
    }
    if (n) {
      const ch = this.learnNeed();
      const last = this.cases.filter((x) => x.result).at(-1);
      if (ch && last?.result) {
        last.result.change = ch;
        last.result.lines.push(`Edit applied: ${ch}.`);
      }
      this.save();
    }
    return n;
  }

  private review(c: CouncilCase): NonNullable<CouncilCase["result"]> {
    const lines: string[] = [];
    const said = (good: boolean) => c.votes.filter((v) => v.good === good).map((v) => `${v.name} (trusted ${pct(v.trust)})`).join(", ") || "nobody";
    const head = `Its own call was ${c.side} at ${pct(c.pOwn)} with ${Math.round(c.secsLeft)}s left, at ${cents(c.ask)}. Good trade: ${said(true)}. Not a good trade: ${said(false)}. That was ${pct(c.share)} of the trust; it needed ${pct(c.need)}, so it ${c.bought ? "bought" : "did not buy"}.`;
    if (!c.outcome) return { won: null, perContractUsd: null, verdict: "unknown", lines: [head, "The window's result was never reported, so nobody is scored on this one."], change: null };
    const won = (c.side === "YES") === (c.outcome === "yes");
    const per = heldPerContract(c.ask, won);
    const verdict = c.bought ? (won ? "good-buy" : "bad-buy") : won ? "bad-skip" : "good-skip";
    lines.push(head);
    lines.push(`The window ended ${c.outcome.toUpperCase()}: ${c.side} ${won ? "won" : "lost"}. ${c.bought ? (won ? `Buying was right: ${signedCents(per)} a contract held to the end.` : `Buying was a mistake: ${signedCents(per)} a contract held to the end.`) : won ? `Not buying was a mistake: it would have made ${signedCents(per)} a contract.` : `Not buying was right: it would have lost ${signedCents(-per).replace("+", "")} a contract.`}`);
    // score every adviser on this call and say how its trust moved
    const moved: string[] = [];
    for (const v of c.votes) {
      const before = this.trust(v.key).trust;
      const rec = this.record.get(v.key) ?? [];
      rec.push([v.good, won]);
      this.record.set(v.key, rec.slice(-AM.trustWindow * 2));
      const after = this.trust(v.key).trust;
      moved.push(`${v.name} was ${v.good === won ? "right" : "wrong"} (${pct(before)} → ${pct(after)})`);
    }
    if (moved.length) lines.push(`Trust: ${moved.join("; ")}.`);
    return { won, perContractUsd: per, verdict, lines, change: null };
  }

  /** Average profit per call (a call it would not have bought counts as 0) at each needed share over the latest reviewed calls. */
  curve(): { n: number; byNeed: Map<number, number> } {
    const rev = this.cases.filter((c) => c.result && c.result.perContractUsd !== null).slice(-AM.window);
    const byNeed = new Map<number, number>();
    for (let t = AM.needMin; t <= AM.needMax + 1e-9; t += AM.needStep) byNeed.set(r2(t), rev.length ? rev.reduce((a, c) => a + (c.share >= t - 1e-9 ? c.result!.perContractUsd! : 0), 0) / rev.length : 0);
    return { n: rev.length, byNeed };
  }

  /** Move the learned needed share one step toward the one that would have made the most over the latest calls. Returns what changed, or null. */
  private learnNeed(): string | null {
    const { n, byNeed } = this.curve();
    if (n < AM.needs) return null;
    const cur = r2(this.learnedNeed);
    const curAvg = byNeed.get(cur) ?? 0;
    let best = cur;
    let bestAvg = curAvg;
    for (const [t, avg] of byNeed) if (avg > bestAvg + 1e-9 || (Math.abs(avg - bestAvg) <= 1e-9 && Math.abs(t - cur) < Math.abs(best - cur))) { best = t; bestAvg = avg; }
    if (best === cur || bestAvg < curAvg + AM.margin) return null;
    const to = r2(Math.min(AM.needMax, Math.max(AM.needMin, cur + (best > cur ? AM.needStep : -AM.needStep))));
    if (to === cur) return null;
    const why = `over the last ${n} calls, needing ${pct(best)} would have made ${signedCents(bestAvg)} a call against ${signedCents(curAvg)} at ${pct(cur)}: ${to > cur ? "it approved too many losers, so it asks for more agreement" : "it skipped too many winners, so it asks for less agreement"}`;
    this.learnedNeed = to;
    this.log.unshift({ at: this.now(), from: cur, to, why });
    return `needed share ${pct(cur)} → ${pct(to)} (${why})`;
  }

  /** The lesson lines of one call (for the journal card of the buy made at that time in that market). */
  lessonFor(ticker: string): string[] | null {
    const c = this.cases.filter((x) => x.ticker === ticker && x.bought && x.result).at(-1);
    return c?.result ? c.result.lines : null;
  }

  /** Everything the page shows about the council. */
  snapshot() {
    const rev = this.cases.filter((c) => c.result && c.result.verdict !== "unknown");
    const count = (v: string) => rev.filter((c) => c.result!.verdict === v).length;
    const { n, byNeed } = this.curve();
    return {
      need: this.need,
      learnedNeed: this.learnedNeed,
      auto: this.auto,
      manualNeed: this.manualNeed,
      rules: AM,
      advisers: ADVISERS.map((a) => ({ ...a, ...this.trust(a.key) })),
      summary: { calls: this.cases.length, reviewed: rev.length, goodBuys: count("good-buy"), badBuys: count("bad-buy"), goodSkips: count("good-skip"), badSkips: count("bad-skip") },
      learning: { trades: n, needs: AM.needs, table: [...byNeed].map(([need, avg]) => ({ need, avgCents: avg * 100 })) },
      log: this.log.slice(0, 10),
      cases: this.cases.slice(-40).reverse(),
    };
  }
}
