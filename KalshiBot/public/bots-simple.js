// A trader's Live section (TRADERS tab), simple view: one trader at a time, every coin on one line: is it buying, why not right now, and what has to happen next.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x) => (x == null ? "—" : "$" + Number(x).toFixed(2));
const cents = (x) => (x == null ? "—" : Math.round(x * 100) + "¢");
const ICON = { paper: "📝", sniper: "🎯", sniper2: "🎯", spicy: "🌶️", amalgam: "🧬", gambler: "🎲" };

/** "2m 05s", "40s". */
export const mmss = (s) => (s == null ? "" : s <= 0 ? "0s" : (s >= 60 ? Math.floor(s / 60) + "m " + String(Math.round(s % 60)).padStart(2, "0") : String(Math.round(s))) + "s");
const grab = (re, txt) => {
  const m = re.exec(txt || "");
  return m ? m.slice(1) : null;
};

/** How far a coin got in its trader's checks: checks passed out of all the checks before BUY. */
export function progress(bot, r) {
  const ids = bot.tree.map((s) => s.id);
  const total = ids.length - 1;
  const i = Math.max(0, ids.indexOf(r.step));
  return { passed: r.step === "buy" ? total : i, total };
}

/** Its state in a word or two. */
export function status(r) {
  if (r.step === "buy") return { cls: "go", text: r.state === "ordering" ? "BUYING NOW" : "WILL BUY" };
  if (r.state === "at-target") return { cls: "held", text: r.step === "done" ? "DONE THIS WINDOW" : "ALREADY HOLDS IT" };
  if (r.state === "waiting") return { cls: "wait", text: "WAITING" };
  return { cls: "no", text: "NOT NOW" };
}

/** The reason, without what the line already shows (Amalgamation repeats its own call in front of it). */
export function whyText(bot, r) {
  if (r.step === "buy") return "every check passed";
  let t = r.reason || "";
  if (bot.key === "amalgam") t = t.replace(/^Its own mind says [^)]*\)\.?\s*/, "").replace(/^,?\s*but /, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** What has to happen before this trader would buy this coin, in plain words. */
export function nextStep(bot, r) {
  const s = r.secondsToClose;
  const k = bot.key;
  const t = r.reason || "";
  switch (r.step) {
    case "buy":
      return r.state === "ordering" ? "The order is going out right now." : bot.mode === "off" ? "It would buy now if it were running (it is OFF)." : "It buys on its next turn.";
    case "data":
    case "book":
      return "Wait for fresh prices for this market.";
    case "clock":
      return "Wait for this window's market to open.";
    case "dip":
      return "Wait a few seconds for the price to settle after its jump.";
    case "done":
      return "Nothing more this window: it looks again when the next 15-minute window opens.";
    case "holding":
      if (k === "gambler") return "It has already bet on this coin this window: it waits for the result, and bets again next window.";
      return "It already holds this: it waits for the result (or its stop-loss / take-profit).";
    case "time":
      if (k === "sniper" || k === "spicy") return s > 300 ? `Wait ${mmss(s - 300)}: it only buys in the last 5 minutes.` : "Too close to the close this window: next window.";
      if (k === "sniper2") return s >= 120 ? `Wait ${mmss(s - 120)}: it only buys with under 2 minutes left.` : "Too close to the close this window: next window.";
      if (k === "amalgam") return s > 840 ? `Wait ${mmss(s - 840)}: it decides from 14 minutes before the close.` : "Under a minute left: next window.";
      if (k === "gambler") return "Under 30 seconds left: it bets again on the next window.";
      return "Wait for the right time in the window.";
    case "graph":
      return "Needs the projected price graph (it appears once enough price history is in).";
    case "lines":
      return "Needs the coin far enough from the target that every projected path ends on the same side.";
    case "agree":
      return "Needs the projected paths and the prediction to point the same way.";
    case "price": {
      if (k === "amalgam") return "Needs someone selling that side between 10¢ and 95¢.";
      if (k === "gambler") return "Needs someone selling that side below 99¢.";
      if (/waiting until the last 2\.5 minutes/.test(t) && s != null) return `Wait ${mmss(s - 150)}: below 87¢ it only buys in the last 2.5 minutes.`;
      return "Needs the winning side to cost between 80¢ and 99¢.";
    }
    case "obvious": {
      const m = grab(/is ([\d.]+) SD clear.*needs ([\d.]+)/, t);
      return m ? `Needs the coin further from the target: ${m[0]} of the ${m[1]} needed (it needs less as the close gets nearer).` : "Needs the coin further from the target line.";
    }
    case "sure": {
      if (k === "gambler") return "Waits until the prediction is at least 60% sure of one side, then bets on it.";
      const m = grab(/([\d.]+)% sure.*needs ([\d.]+)%/, t);
      return m ? `Needs the model more sure: ${m[0]}% now, ${m[1]}% needed.` : "Needs the model more sure of the result.";
    }
    case "reach": {
      const m = grab(/YES (\S+), NO (\S+)\)/, t);
      return m ? `Waits for YES or NO to cost 85¢ or more (now YES ${m[0]}, NO ${m[1]}).` : "Waits for a side to reach 85¢.";
    }
    case "line":
      return "Needs the coin on the winning side of the target line.";
    case "mind": {
      const m = grab(/at (\d+)%.*needs (\d+)%/, t);
      return m ? `Its own call is ${m[0]}% sure: it needs ${m[1]}% before it asks the other traders.` : "Its own call needs to be surer.";
    }
    case "council": {
      const m = grab(/That is (\d+)% of the trust; it needs (\d+)%/, t);
      return m ? `Needs more of the other traders to call it a good trade: ${m[0]}% of the trust agrees, ${m[1]}% needed.` : "Needs more of the other traders to agree.";
    }
    case "cash":
      return "Needs more cash or room in the account (its money is at work elsewhere).";
    case "profit":
      return "The price is too high to make money after the fee: waits for a cheaper price or a surer call.";
    case "gate":
      return "A late, high-price buy right after a sharp move: it waits until such buys have been paying again.";
    case "call":
      return "Waits for the prediction to lean clearly one way (it is near 50/50).";
    case "side":
      return "Waits for the coin's price to cross to the side it predicts (unless it becomes super sure).";
    case "edge":
      if (/nobody is offering/.test(t)) return "Nobody is selling that side right now: waits for an offer.";
      if (/already at the target/.test(t)) return "It already has as much in this market as it wants.";
      if (/too small to buy here/.test(t)) return "Its stake here is smaller than one contract: it needs a bigger account (or a surer call, which earns a bigger stake).";
      return "Waits for the price to drop below its chance of winning (no profit expected at this price).";
    case "lessons":
      return "A lesson from earlier losses blocks this setup: it skips it.";
    case "size":
      return "Too few contracts on offer to size an order: waits for more offers.";
    default:
      return "Waits for its next check.";
  }
}

/** The whole simple view: the trader picker, a one-line summary, then every coin, closest to buying first. */
export function simpleHtml(data, focus, h) {
  const bots = data.bots;
  const bot = bots.find((b) => b.key === focus) || bots[0];
  const pick = bots
    .map((b) => {
      const rows = b.plan.filter((r) => r.asset !== "ALL");
      const buying = rows.filter((r) => r.step === "buy").length;
      const best = rows.map((r) => ({ r, p: progress(b, r) })).sort((x, y) => y.p.passed - x.p.passed)[0];
      const sub = buying ? `<b class="up">${buying} to buy</b>` : best ? `closest: ${esc(best.r.asset)} ${best.p.passed}/${best.p.total}` : "no data yet";
      return `<button class="bt-tbtn${b.key === bot.key ? " on" : ""}" data-focus="${b.key}"><b>${ICON[b.key] || ""} ${esc(b.name)}</b> ${h.modeBadge(b.mode)}<span class="small dim">${sub}</span></button>`;
    })
    .join("");
  const rows = bot.plan
    .filter((r) => r.asset !== "ALL")
    .map((r) => ({ r, p: progress(bot, r) }))
    .sort((a, b) => b.p.passed - a.p.passed || a.r.asset.localeCompare(b.r.asset));
  const all = bot.plan.find((r) => r.asset === "ALL");
  const buying = rows.filter((x) => x.r.step === "buy").length;
  const a = bot.account;
  const running = bot.mode === "live" ? "running on REAL money" : bot.mode === "paper" ? "running on fake money" : "OFF (showing what it would do)";
  const sum = all
    ? `<div class="bt-sum no"><b>${esc(bot.name)}</b> is not buying anything: ${esc(all.reason)}</div>`
    : `<div class="bt-sum ${buying ? "go" : ""}"><b>${esc(bot.name)}</b> is <b>${running}</b>. ${buying ? `<b class="up">${buying} coin${buying === 1 ? "" : "s"} ready to buy.</b>` : "Nothing to buy right now."}${a ? ` Cash ${usd(a.cashUsd)} of ${usd(a.equityUsd)}.` : ""}${bot.holding ? ` Holding ${bot.holding} position${bot.holding === 1 ? "" : "s"}.` : ""}</div>`;
  const line = ({ r, p }) => {
    const st = status(r);
    const info = [r.winProb != null ? `${Math.round(r.winProb * 100)}% sure` : "", r.step === "buy" && r.contracts ? `${r.contracts} at up to ${cents(r.limitPrice)}` : ""].filter(Boolean).join(" · ");
    const stepLabel = (bot.tree.find((x) => x.id === r.step) || {}).label || "";
    const side = r.side ? ` <span class="pill-side ${r.side === "YES" ? "u" : "d"}">${r.side} · ${r.side === "YES" ? "UP" : "DOWN"}</span>` : "";
    return (
      `<div class="bt-line ${st.cls}">` +
      `<div class="bt-coin"><b>${esc(r.asset)}</b>${side}<div class="small dim">${info}</div></div>` +
      `<div class="bt-state"><span class="bt-pill ${st.cls}">${st.text}</span><div class="bt-bar" title="${p.passed} of ${p.total} checks passed"><i style="width:${Math.round((100 * p.passed) / p.total)}%"></i></div><div class="small dim">${p.passed} of ${p.total} checks</div></div>` +
      `<div class="bt-text"><div><span class="dim small">${r.step === "buy" ? "Why" : "Why not now"}${stepLabel && r.step !== "buy" ? ` (${esc(stepLabel.toLowerCase())})` : ""}:</span> ${esc(whyText(bot, r))}</div>` +
      `<div class="bt-next"><span class="small">➜ Next:</span> ${esc(nextStep(bot, r))}</div>` +
      (r.votes ? `<details class="small"><summary class="dim">what each trader said</summary>${h.votesHtml(r)}</details>` : "") +
      `</div></div>`
    );
  };
  // h.noPick: shown inside one trader's own tab, so no trader picker
  return `${h.noPick ? "" : `<div class="bt-tpick">${pick}</div>`}${sum}<div class="bt-lines">${rows.length ? rows.map(line).join("") : '<div class="dim small">No markets yet.</div>'}</div><div class="dim small" style="margin-top:6px">Closest to buying first. The bar is how many of this trader's checks the coin passes right now: it buys when it passes all of them. Switch to <b>Decision tree</b> to see every check.</div>`;
}
