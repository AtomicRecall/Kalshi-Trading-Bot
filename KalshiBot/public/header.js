// The header shows every active position of every trader (open, or waiting for its payout), and a pop-up in the top right corner for every trade a trader makes.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const cls = (x) => (x > 0.004 ? "up" : x < -0.004 ? "down" : "dim");
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const cents = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "¢");

const TRADERS = [["paper", "📝 Default"], ["sniper", "🎯 Sniper"], ["sniper2", "🎯 Sniper 2"], ["spicy", "🌶️ Spicy Sniper"], ["amalgam", "🧬 Amalgamation"], ["gambler", "🎲 Default Gambler"]];
const LABEL = Object.fromEntries(TRADERS);
const state = { paper: null, sniper: null, sniper2: null, spicy: null, amalgam: null, gambler: null }; // /api/trade/state and /api/algo/state
let last = "";

async function getJson(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
// every trader's state; the P&L and balances table on the TRADERS tab (ledger.js) gets it too ("traderstates"), so it is fetched once
const pollTrade = () => {};
const pollAlgos = () => Promise.all(TRADERS.map(([k]) => getJson("/api/algo/state?which=" + k).then((j) => { state[k] = j; }).catch(() => {}))).then(() => { paint(); window.dispatchEvent(new CustomEvent("traderstates", { detail: state })); });

function chip(key, p) {
  // the trader stands out; paper or real money is plain text next to it
  const tag = `<span class="fl-mode">${p.mode === "paper" ? "paper" : "real money"}</span>`;
  const what = `<b>${esc(p.asset)}</b> <span class="${p.side === "YES" ? "up" : "down"}">${p.side === "YES" ? "▲" : "▼"}${p.side}</span> ×${p.contracts} @${cents(p.avgPrice)}`;
  const who = `<i class="fl-who">${esc(LABEL[key])}</i>`;
  if (p.phase === "open") {
    const s = p.standing;
    const stand = s ? `<span class="${s.ahead ? "up" : "down"}">${s.ahead ? "ahead" : "behind"} ${usd(Math.abs(s.margin), Math.abs(s.margin) < 10 ? 2 : 0)}</span>` : "";
    const b = p.bidNow;
    const bid = b && b.ifSoldUsd != null ? ` <span class="dim">sell now</span> <b class="${cls(b.ifSoldUsd)}">${sgn(b.ifSoldUsd)}</b>` : "";
    return `<span class="fl-p open">${who} ${tag} ${what} ${stand}${bid} <span class="dim mono">${mmss(p.secsLeft || 0)}</span></span>`;
  }
  return "";
}

// the loading screen covers the page (nothing can be clicked) until every trader's state has loaded
let loaded = false;
function ready() {
  if (loaded) return;
  // one trader that never answers does not lock the page for good: after 20 s with the server answering, the page opens anyway
  const missing = performance.now() > 20_000 && TRADERS.some(([k]) => state[k]) ? [] : TRADERS.filter(([k]) => !state[k]);
  const el = document.getElementById("loading");
  if (missing.length) {
    const msg = el && el.querySelector(".ld-msg");
    if (msg) msg.textContent = `Loading traders… ${TRADERS.length - missing.length} of ${TRADERS.length}`;
    return;
  }
  loaded = true;
  if (!el) return;
  el.classList.add("done");
  document.body.classList.remove("is-loading");
  setTimeout(() => el.remove(), 400);
}
// the server not answering yet (still starting): say so on the loading screen
setTimeout(() => {
  const msg = !loaded && document.querySelector("#loading .ld-msg");
  if (msg && TRADERS.every(([k]) => !state[k])) msg.textContent = "Waiting for the server to answer… (is it running?)";
}, 8000);

function paint() {
  const el = $("#fl");
  if (!el) return;
  // lifeline.js asks before closing the tab while real money is running (closing the last tab stops the bot)
  window.__realMoneyRunning = TRADERS.some(([k]) => state[k] && state[k].mode === "live");
  const chips = [];
  // only positions still open in their window: finished trades waiting for their payout are not shown
  for (const [k] of TRADERS) for (const p of (state[k] && state[k].positions) || []) if (p.phase === "open") chips.push(chip(k, p));
  ready();
  const html = chips.length
    // the positions fill the header column by column: down first, then the next column to the right (scrolls sideways if they do not all fit)
    ? `<div class="fl-row"><span class="dim small"><b>POSITIONS</b> · ${chips.length} active</span></div><div class="fl-grid">${chips.join("")}</div>`
    : '<div class="fl-row"><span class="dim small">No active positions.</span></div>';
  if (html === last) return;
  last = html;
  el.innerHTML = html;
}

// a click on the positions opens the P&L and balances at the top of the TRADERS tab
$("#fl").addEventListener("click", () => {
  document.querySelector('#tabs button[data-tab="traders"]')?.click();
  document.getElementById("tr-ledger")?.scrollIntoView({ behavior: "smooth" });
});

// --- trade pop-ups, top right: one for every buy and every sale, by any trader ---
const box = document.createElement("div");
box.id = "toasts";
box.setAttribute("aria-live", "polite");
document.body.appendChild(box);
let since = null; // the server's clock: only trades made after the page opened pop up
const seen = new Set();

function toast(r) {
  const id = [r.bot, r.kind, r.at, r.ticker, r.side, r.contracts].join("|");
  if (seen.has(id)) return;
  seen.add(id);
  const real = r.mode !== "paper";
  const sell = r.kind === "sell";
  const el = document.createElement("div");
  el.className = `toast ${sell ? "sell" : "buy"}${real ? " real" : ""}`;
  el.title = "Click to close";
  const head = `<div class="toast-h"><i class="fl-t ${real ? "live" : "paper"}">${real ? "REAL" : "PAPER"}</i> <b>${esc(LABEL[r.bot] || r.botName)}</b> ${sell ? "sold" : "bought"}</div>`;
  const body = `<div><b>${esc(r.asset)}</b> <span class="${r.side === "YES" ? "up" : "down"}">${esc(r.side)}</span> ×${r.contracts} @ ${cents(r.price)}${sell && r.pnlUsd != null ? ` · <b class="${cls(r.pnlUsd)}">${sgn(r.pnlUsd)}</b>` : ""}</div>`;
  const why = sell && r.reason ? `<div class="dim small">${esc(r.reason)}</div>` : "";
  el.innerHTML = head + body + why + `<div class="dim small mono">${new Date(r.at).toLocaleTimeString()}</div>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 300); };
  el.addEventListener("click", close);
  box.prepend(el);
  while (box.children.length > 6) box.lastElementChild.remove();
  setTimeout(close, 10_000);
}

// the page title: the latest contract bought and who bought it
function titleFor(r) {
  const who = LABEL[r.bot] ? LABEL[r.bot].replace(/^\S+\s/, "") : r.botName; // without the emoji
  document.title = `${who} bought ${r.asset} ${r.side} ×${r.contracts} @ ${cents(r.price)}${r.mode !== "paper" ? " (REAL)" : ""} · Kalshi Trading Bot`;
}

const pollTrades = () => getJson("/api/trades/recent?since=" + (since ?? Date.now() - 86_400_000) + "&limit=500").then((j) => {
  if (since == null) {
    // opening the page: the title shows the last buy of the past day; only newer trades pop up
    const lastBuy = (j.rows || []).filter((r) => r.kind === "buy").pop();
    if (lastBuy) titleFor(lastBuy);
    since = j.at;
    return;
  }
  for (const r of j.rows || []) {
    toast(r);
    if (r.kind === "buy") titleFor(r);
    since = Math.max(since, r.at - 1);
  }
  if (seen.size > 500) seen.clear();
}).catch(() => {});

pollTrade();
pollAlgos();
setInterval(pollAlgos, 3000);
setInterval(pollTrades, 2000);
// the page may be on another environment after a switch: refresh straight away
window.addEventListener("envchange", () => { last = ""; pollTrade(); pollAlgos(); });
window.addEventListener("keychange", () => { last = ""; pollTrade(); pollAlgos(); });
window.addEventListener("tradechange", () => { pollTrade(); pollAlgos(); });
