import { copyBtn } from "/copy.js";
/** One Sniper trade: the trade, what it cost, why it bought, what happened, what to think about next time. Profit is ended-for minus cost (+11¢, not +$3.11). */
/** `snap` is the trade chart block (journal only), placed under what it cost. */
export function sniperCard(e, snap = "") {
  const gain = (usd) => (Math.abs(usd) < 1 ? (usd >= 0 ? "+" : "-") + Math.round(Math.abs(usd) * 100) + "¢" : (usd >= 0 ? "+" : "-") + "$" + Math.abs(usd).toFixed(2));
  const cents = (x) => Math.round(x * 100) + "¢";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const r = e.result;
  const lines = (a) => '<ul class="tight small">' + a.map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul>";
    const tpSold = !!e.sale && String(e.sale.reason).startsWith("take-profit");
    const exitSold = !!e.sale && String(e.sale.reason).startsWith("time exit");
    const status = e.status === "open" ? '<b style="color:var(--blue)">⏳ OPEN</b>' + (e.sale ? (exitSold ? " (sold before the close" : " (sold by its " + (tpSold ? "take-profit" : "stop")) + ", review after the window closes)" : "") : r.verdict === "good" ? '<b class="up">✅ ' + gain(r.netUsd) + "</b>" : '<b class="down">❌ ' + gain(r.netUsd) + "</b>";
  const money = (x) => "$" + x.toFixed(2);
  const trade = e.contracts + " " + e.side + " at " + cents(e.entry) + " · " + e.asset + " · " + e.secsLeft.toFixed(0) + "s before close · " + (e.mode === "live" ? "REAL" : "paper");
  const bits = [
    '<div class="kd-h">' + status + " · <b>" + esc(e.asset) + '</b> <span class="' + (e.side === "YES" ? "up" : "down") + '"><b>' + e.side + "</b> ×" + e.contracts + "</span> @ " + cents(e.entry) + ' <span class="dim small">' + new Date(e.at).toLocaleTimeString() + "</span></div>",
    '<div class="small"><b>The trade:</b> ' + esc(trade) + "</div>",
    '<div class="small"><b>What it cost:</b> ' + money(e.costUsd) + " for " + e.contracts + " contracts (" + cents(e.entry) + " each) + " + money(e.feeUsd) + " fee. " + (e.exitPlan ? "It is not held to the end. " + esc(e.exitPlan) + "</div>" : "It wins " + cents(1 - e.entry) + " a contract if right and loses " + cents(e.entry) + " if wrong." + (e.stopBid != null ? " Stop-loss at " + cents(e.stopBid) + " (or sooner if the price crosses the line)." : e.stopTrend != null ? " Trend stop-loss: it sells when the coin moves " + e.stopTrend + " one-minute moves against it in 60 s." : " No stop-loss was set.") + (e.tpBid != null ? " Take-profit at " + cents(e.tpBid) + "." : "") + "</div>"),
    snap,
    '<div class="small"><b>Why it bought:</b> ' + esc(e.why) + "</div>",
    '<ul class="tight small">' + e.checks.map((c) => "<li>" + (c.ok ? "✔" : "✘") + " " + esc(c.name) + ": <span class=\"dim\">" + esc(c.detail) + "</span></li>").join("") + "</ul>",
  ];
  if (r) bits.push(
    '<div class="small"><b>What happened:</b> ' + esc(r.happened) + (r.how === "stop" ? "" : "") + "</div>",
    `<div class="small"><b>Profit = ended for − cost:</b> ${money(r.endedForUsd)} − ${money(e.costUsd)} = <b class="${r.endedForUsd - e.costUsd >= 0 ? "up" : "down"}">${gain(r.endedForUsd - e.costUsd)}</b> before the ${money(e.feeUsd + (e.sale ? e.sale.sellFee : 0))} fees → <b>${gain(r.netUsd)}</b> after (${r.netCents >= 0 ? "+" : ""}${r.netCents}¢ a contract)</div>`,
    '<div class="small"><b>What to think about next time before buying:</b></div>',
    // the stop-loss and take-profit parts: from the trade's take-profit replays when it has them (Market Player, Spicy Sniper), else from the journal
    e.stopLesson && e.stopLesson.length ? '<div class="small"><b>🛑 Stop-loss</b></div>' + lines(e.stopLesson) : r.stop && r.stop.lines && r.stop.lines.length ? '<div class="small"><b>🛑 Stop-loss</b></div>' + lines(r.stop.lines) : "",
    e.tpLesson && e.tpLesson.length ? '<div class="small"><b>💰 Take-profit</b></div>' + lines(e.tpLesson) : r.how === "take-profit" ? '<div class="small"><b>💰 Take-profit</b></div>' + lines([r.happened, r.next]) : "",
    e.councilLesson && e.councilLesson.length ? '<div class="small"><b>🧬 The council</b></div>' + lines(e.councilLesson) : "",
    r.call && r.call.length ? '<div class="small"><b>' + (r.verdict === "good" ? "✅ Win" : "❌ Loss") + (e.exitPlan ? " / the trend</b></div>" : " / prediction</b></div>") + lines(r.call) : '<div class="small">' + esc(r.next) + (r.changes.length ? " <b>Applied:</b> " + r.changes.map(esc).join("; ") + "." : "") + "</div>"
  );
  bits.push(copyBtn({ mode: e.mode, ticker: e.ticker, side: e.side, contracts: e.contracts, at: e.at, closeMs: e.closeMs }));
  return '<div class="lesson kd ' + (e.status === "open" ? "off" : r.verdict === "good" ? "" : "bad") + '">' + bits.join("") + "</div>";
}
