// The warning-sign gate of one trader, in a line: is it buying or skipping late 88¢+ buys right after a sharp or market-wide move, and why.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });

export function gateState(g) {
  if (!g.seeded) return '<b class="dim">⏳ reading past setups</b>';
  return g.open ? '<b class="up">✅ BUYING them</b>' : '<b class="down">⛔ SKIPPING them</b>';
}

export function gateLine(name, g) {
  if (!g) return "";
  const r = g.rule;
  const rec = g.n
    ? `last ${g.n}: the call was right ${g.won} times (${Math.round(g.winRate * 100)}%); their prices need ${(g.needs * 100).toFixed(1)}%, so it is <b>${g.pGood > 0 && g.pGood < 0.005 ? "under 1%" : Math.round(g.pGood * 100) + "%"} sure</b> they pay (${g.perContract >= 0 ? "+" : ""}${(g.perContract * 100).toFixed(1)}¢ a contract held to the end)`
    : "no such setup recorded yet";
  const rule = `it skips them when under ${Math.round(r.closeBelow * 100)}% sure and buys again when over ${Math.round(r.openAbove * 100)}% sure, after at least ${r.min} of them`;
  return `${name ? `<b>${esc(name)}</b>: ` : "⚠ <b>Warning-sign rule</b> (late 88¢+ buys right after a sharp or market-wide move): "}${gateState(g)} · ${rec}${g.watching ? ` · watching ${g.watching} now` : ""} <span class="dim">(${rule})</span>${g.log && g.log[0] ? `<div class="dim">Last change ${et.format(new Date(g.log[0].at))} ET: ${esc(g.log[0].why)}</div>` : ""}`;
}

/** The latest setups in the record: what it did (bought or skipped and watched) and whether the call was right. */
export function gateRecent(g) {
  if (!g || !g.recent || !g.recent.length) return "";
  return '<ul class="tight small">' + g.recent.map((x) => `<li>${et.format(new Date(x.at))} · <b>${esc(x.asset)} ${x.side}</b> ${Math.round(x.price * 100)}¢ · ${x.bought ? "bought" : "<b>skipped, watched</b>"}${x.source === "history" ? " (past trade)" : ""} · <b class="${x.won ? "up" : "down"}">call ${x.won ? "right" : "wrong"}</b></li>`).join("") + "</ul>";
}
