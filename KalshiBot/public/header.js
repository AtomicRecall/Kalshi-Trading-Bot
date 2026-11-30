// The header shows every active position of every trader (open, or waiting for its payout), and a pop-up in the top right corner for every trade a trader makes.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const cls = (x) => (x > 0.004 ? "up" : x < -0.004 ? "down" : "dim");
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const cents = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "¢");

const TRADERS = [["paper", "📝 Default"], ["sniper", "🎯 Sniper"], ["sniper2", "🎯 Sniper 2"], ["spicy", "🌶️ Spicy Sniper"], ["gambler", "🎲 Default Gambler"], ["looker", "👀 The Looker"]];
const LABEL = Object.fromEntries(TRADERS);
const state = { paper: null, sniper: null, sniper2: null, spicy: null, gambler: null, looker: null }; // /api/trade/state and /api/algo/state
let last = "";

async function getJson(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
// every trader's state; the P&L and balances table on the TRADERS tab (ledger.js) gets it too ("traderstates"), so it is fetched once
const pollTrade = () => {};
const pollAlgos = () => Promise.all(TRADERS.map(([k]) => getJson("/api/algo/state?which=" + k).then((j) => { state[k] = j; }).catch(() => {}))).then(() => { paint(); window.dispatchEvent(new CustomEvent("traderstates", { detail: state })); });

// one position: the trader (it stands out), paper or real money (plain text), what it holds and what that cost; its color says whether it is profitable right now (sell price against buy price)
function chip(key, p) {
  const tag = `<span class="fl-mode">${p.mode === "paper" ? "paper" : "real money"}</span>`;
  const n = Math.round(p.contracts * 100) / 100;
  const what = `<b>${esc(p.asset)}</b> <span class="${p.side === "YES" ? "up" : "down"}">${p.side === "YES" ? "▲" : "▼"}${p.side}</span> ×${n} @${cents(p.avgPrice)}${p.costUsd != null ? ` <span class="dim">(${usd(p.costUsd)})</span>` : ""}`;
  const who = `<i class="fl-who">${esc(LABEL[key])}</i>`;
  // profitable or not: green while selling it now (at the best bid for its side) would make money after Kalshi's fees, red while it would lose
  // (a sell price at or below what was paid always loses once the fees are counted); no color while nobody is bidding for it. Hover for the prices.
  const bn = p.bidNow;
  const bid = bn && bn.bid != null ? bn.bid : null;
  const net = bn && bn.ifSoldUsd != null ? bn.ifSoldUsd : bid != null ? (bid - p.avgPrice) * p.contracts : null;
  const state = bid == null || net == null ? "" : net > 0 ? "win" : "lose";
  const tip = bid == null ? ` title="Nobody is bidding for it right now"` : ` title="${state === "win" ? "Profitable" : "Not profitable"} right now: it sells at ${cents(bid)}, it was bought at ${cents(p.avgPrice)}; selling now: ${sgn(net)} after fees"`;
  return `<span class="fl-p open ${state}"${tip}>${who} ${tag} ${what}</span>`;
}
// the 15-minute window a position belongs to: when it closes (rounded to the window's boundary)
const WIN_MS = 900_000;
const windowClose = (p) => Math.round((Date.now() + (p.secsLeft || 0) * 1000) / WIN_MS) * WIN_MS;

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
  // only positions still open in their window (finished trades waiting for their payout are not shown), grouped by the window they were bought in
  const groups = new Map();
  let count = 0;
  for (const [k] of TRADERS) for (const p of (state[k] && state[k].positions) || []) {
    if (p.phase !== "open") continue;
    const w = windowClose(p);
    if (!groups.has(w)) groups.set(w, []);
    groups.get(w).push(chip(k, p));
    count++;
  }
  ready();
  // one box per window, the time left until that window's contracts end in its top left; inside, the positions fill column by column (down, then right)
  const boxes = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([w, chips]) => `<div class="fl-win"><div class="fl-win-h"><span class="mono fl-left" data-close="${w}"></span> <span class="dim">left · ${chips.length} position${chips.length === 1 ? "" : "s"}</span></div><div class="fl-grid">${chips.join("")}</div></div>`);
  const html = count
    // no title row above them: every bit of the header's height goes to the positions (each window box says how many it holds)
    ? `<div class="fl-wins">${boxes.join("")}</div>`
    : '<div class="fl-row"><span class="dim small">No active positions.</span></div>';
  if (html !== last) {
    last = html;
    el.innerHTML = html;
  }
  tickWindows();
}
// each window's countdown, every second
function tickWindows() {
  for (const el of document.querySelectorAll("#fl .fl-left")) {
    const s = Math.max(0, (Number(el.dataset.close) - Date.now()) / 1000);
    el.textContent = mmss(s);
  }
}
setInterval(tickWindows, 1000);

// a click on the positions opens the P&L and balances at the top of the TRADERS tab
$("#fl").addEventListener("click", () => {
  document.querySelector('#tabs button[data-tab="traders"]')?.click();
  document.getElementById("tr-ledger")?.scrollIntoView({ behavior: "smooth" });
});

// --- trade pop-ups, top right: one for every fill (buy) and every sale, by any trader ---
// They come a few at a time: at most 3 on screen, a new one every 1.2 s, each for 8 s (shorter while more are waiting). When a burst piles up
// (a Sniper buying several coins at once), whatever is still waiting beyond 6 is folded into one "and N more" pop-up.
const MAX_ON = 3;
const GAP_MS = 1200;
const SHOW_MS = 8000;
const FOLD_AFTER = 6;
const queue = [];
let lastShown = 0;
let pumpTimer = null;
function pump() {
  pumpTimer = null;
  if (!queue.length) return;
  const on = box.querySelectorAll(".toast:not(.out)").length;
  const wait = Math.max(0, lastShown + GAP_MS - Date.now());
  if (on >= MAX_ON || wait > 0) {
    pumpTimer = setTimeout(pump, on >= MAX_ON ? 400 : wait);
    return;
  }
  if (queue.length > FOLD_AFTER) {
    // too many waiting: the oldest few still show one by one, the rest become one summary
    const rest = queue.splice(FOLD_AFTER - 1);
    queue.push({ kind: "fold", rows: rest });
  }
  const r = queue.shift();
  lastShown = Date.now();
  showToast(r, queue.length > 2 ? SHOW_MS / 2 : SHOW_MS);
  if (queue.length) pumpTimer = setTimeout(pump, GAP_MS);
}
function enqueue(r) {
  queue.push(r);
  if (!pumpTimer) pump();
}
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
  enqueue(r);
  desktop(r);
}

function showToast(r, ms) {
  if (r.kind === "fold") return showFold(r.rows, ms);
  if (r.kind === "finished") return showFinished(r, ms);
  const real = r.mode !== "paper";
  const sell = r.kind === "sell";
  const el = document.createElement("div");
  el.className = `toast ${sell ? "sell" : "buy"}${real ? " real" : ""}`;
  el.title = "Click to close";
  const head = `<div class="toast-h"><i class="fl-t ${real ? "live" : "paper"}">${real ? "REAL" : "PAPER"}</i> <b>${esc(LABEL[r.bot] || r.botName)}</b> ${sell ? "sold" : "filled a buy"}</div>`;
  const body = `<div><b>${esc(r.asset)}</b> <span class="${r.side === "YES" ? "up" : "down"}">${esc(r.side)}</span> ×${r.contracts} @ ${cents(r.price)}${sell && r.pnlUsd != null ? ` · <b class="${cls(r.pnlUsd)}">${sgn(r.pnlUsd)}</b>` : ""}</div>`;
  const why = sell && r.reason ? `<div class="dim small">${esc(r.reason)}</div>` : "";
  el.innerHTML = head + body + why + `<div class="dim small mono">${new Date(r.at).toLocaleTimeString()}</div>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 300); };
  el.addEventListener("click", close);
  box.prepend(el);
  while (box.children.length > 6) box.lastElementChild.remove();
  setTimeout(close, ms);
}

/** A position held to the end of its window: clearly WON or LOST, and what it made or lost after fees. */
function showFinished(r, ms) {
  const real = r.mode !== "paper";
  const el = document.createElement("div");
  el.className = `toast fin ${r.won ? "won" : "lost"}${real ? " real" : ""}`;
  el.title = "Click to close";
  const who = esc(LABEL[r.bot] || r.botName);
  const fix = r.corrected ? `<div class="small"><b>Corrected:</b> Kalshi's official result differs from the bot's own reading shown earlier.</div>` : "";
  el.innerHTML =
    `<div class="fin-h"><span class="fin-badge">${r.won ? "✅ WON" : "❌ LOST"}</span><b class="fin-pnl ${cls(r.pnlUsd)}">${sgn(r.pnlUsd)}</b></div>` +
    `<div class="toast-h"><i class="fl-t ${real ? "live" : "paper"}">${real ? "REAL" : "PAPER"}</i> <b>${who}</b> · position finished</div>` +
    `<div><b>${esc(r.asset)}</b> <span class="${r.side === "YES" ? "up" : "down"}">${esc(r.side)}</span> ×${r.contracts} · cost ${sgn(-r.costUsd).replace("-", "")} · the window ended ${r.result ? esc(String(r.result).toUpperCase()) : "?"}</div>` +
    fix +
    `<div class="dim small">${r.estimated ? "from the bot's own price feed; Kalshi's official result follows in a few minutes · " : ""}${new Date(r.closeMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} window</div>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 300); };
  el.addEventListener("click", close);
  box.prepend(el);
  while (box.children.length > 6) box.lastElementChild.remove();
  setTimeout(close, Math.max(ms, 10_000)); // a result stays a little longer than a fill
}

/** One pop-up for the rest of a burst: how many fills and sales, by whom. */
function showFold(rows, ms) {
  const el = document.createElement("div");
  const real = rows.some((r) => r.mode !== "paper");
  el.className = "toast fold" + (real ? " real" : "");
  el.title = "Click to close";
  const by = {};
  for (const r of rows) by[r.bot] = (by[r.bot] || 0) + 1;
  const buys = rows.filter((r) => r.kind === "buy").length;
  const fins = rows.filter((r) => r.kind === "finished");
  const sells = rows.length - buys - fins.length;
  const wonN = fins.filter((r) => r.won).length;
  const net = fins.reduce((a, r) => a + r.pnlUsd, 0);
  const what = [buys ? `${buys} more fill${buys === 1 ? "" : "s"}` : "", sells ? `${sells} more sale${sells === 1 ? "" : "s"}` : "", fins.length ? `${fins.length} more finished (${wonN} won, ${fins.length - wonN} lost, ${sgn(net)})` : ""].filter(Boolean).join(" and ");
  el.innerHTML = `<div class="toast-h"><b>… and ${what}</b></div><div class="dim small">${Object.entries(by).map(([k, n]) => `${esc(LABEL[k] || k)} ${n}`).join(" · ")}</div><div class="dim small">every trade is in each trader's tab and journal</div>`;
  const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 300); };
  el.addEventListener("click", close);
  box.prepend(el);
  setTimeout(close, ms);
}

// --- desktop notifications (optional, the 🔔 button in the header): only while this tab is in the background, paced the same way ---
let notifyOn = false;
try { notifyOn = localStorage.getItem("fillNotify") === "1"; } catch {}
const canNotify = () => typeof Notification !== "undefined" && Notification.permission === "granted";
const dqueue = [];
let dTimer = null;
const D_GAP_MS = 4000;
function desktop(r) {
  if (!notifyOn || !canNotify() || !document.hidden) return;
  dqueue.push(r);
  if (!dTimer) dPump();
}
function dPump() {
  dTimer = null;
  if (!dqueue.length) return;
  const many = dqueue.length > 3;
  const rows = many ? dqueue.splice(0) : [dqueue.shift()];
  try {
    if (rows.length === 1 && rows[0].kind === "finished") {
      const r = rows[0];
      const who = (LABEL[r.bot] || r.botName || "").replace(/^\S+\s/, "");
      new Notification(`${r.won ? "✅ WON" : "❌ LOST"} ${sgn(r.pnlUsd)} · ${who}${r.mode !== "paper" ? " (REAL)" : ""}`, { body: `${r.asset} ${r.side} ×${r.contracts}: the window ended ${String(r.result || "?").toUpperCase()}`, tag: "fin-" + r.id });
    } else if (rows.length === 1) {
      const r = rows[0];
      const who = (LABEL[r.bot] || r.botName || "").replace(/^\S+\s/, "");
      new Notification(`${who} ${r.kind === "sell" ? "sold" : "filled a buy"}${r.mode !== "paper" ? " (REAL)" : ""}`, { body: `${r.asset} ${r.side} ×${r.contracts} @ ${cents(r.price)}${r.kind === "sell" && r.pnlUsd != null ? " · " + sgn(r.pnlUsd) : ""}`, tag: "fill-" + r.at, silent: false });
    } else {
      const by = {};
      for (const r of rows) by[r.bot] = (by[r.bot] || 0) + 1;
      const fins = rows.filter((r) => r.kind === "finished");
      const net = fins.reduce((a, r) => a + r.pnlUsd, 0);
      new Notification(fins.length === rows.length ? `${fins.length} positions finished: ${fins.filter((r) => r.won).length} won, ${fins.filter((r) => !r.won).length} lost (${sgn(net)})` : `${rows.length} trades just filled or finished`, { body: Object.entries(by).map(([k, n]) => `${(LABEL[k] || k).replace(/^\S+\s/, "")} ${n}`).join(" · "), tag: "fill-burst" });
    }
  } catch {}
  if (dqueue.length) dTimer = setTimeout(dPump, D_GAP_MS);
  else dTimer = setTimeout(() => { dTimer = null; if (dqueue.length) dPump(); }, D_GAP_MS);
}
// the 🔔 button: turns desktop notifications on (asking the browser's permission the first time) or off
{
  const b = document.createElement("button");
  b.id = "notify-btn";
  b.className = "btn sm notify-btn";
  const paint = () => {
    const on = notifyOn && canNotify();
    b.textContent = on ? "🔔 Fill alerts on" : "🔕 Fill alerts off";
    b.classList.toggle("on", on);
    b.title = typeof Notification === "undefined" ? "This browser cannot show desktop notifications" : Notification.permission === "denied" ? "Notifications are blocked for this page in your browser's site settings" : on ? "A desktop notification for every fill and sale while this tab is in the background (a few at a time). Click to turn off." : "Get a desktop notification for every fill and sale while this tab is in the background (a few at a time)";
  };
  b.addEventListener("click", async () => {
    if (typeof Notification === "undefined") return paint();
    if (!notifyOn && Notification.permission === "default") {
      try { await Notification.requestPermission(); } catch {}
    }
    notifyOn = !notifyOn && Notification.permission === "granted";
    try { localStorage.setItem("fillNotify", notifyOn ? "1" : "0"); } catch {}
    paint();
  });
  paint();
  const brand = document.querySelector(".top > .brand");
  if (brand) brand.prepend(b);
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

// finished positions: each one pops up once, when its result is known (the bot's own reading right after the close, or Kalshi's); one already
// finished when the page opened does not. If Kalshi's official result later differs from the bot's own reading, a correction pops up.
const finSeen = new Map(); // id -> won
let finReady = false;
const pollFinished = () => getJson("/api/positions/finished").then((j) => {
  for (const r of j.rows || []) {
    const before = finSeen.get(r.id);
    finSeen.set(r.id, r.won);
    if (!finReady) continue;
    if (before === undefined) { const x = { ...r, kind: "finished" }; enqueue(x); desktop(x); }
    else if (before !== r.won && !r.estimated) { const x = { ...r, kind: "finished", corrected: true }; enqueue(x); desktop(x); }
  }
  finReady = true;
  if (finSeen.size > 2000) finSeen.clear();
}).catch(() => {});
pollFinished();
setInterval(pollFinished, 3000);

pollTrade();
pollAlgos();
setInterval(pollAlgos, 3000);
setInterval(pollTrades, 2000);
// the page may be on another environment after a switch: refresh straight away
window.addEventListener("envchange", () => { last = ""; pollTrade(); pollAlgos(); });
window.addEventListener("keychange", () => { last = ""; pollTrade(); pollAlgos(); });
window.addEventListener("tradechange", () => { pollTrade(); pollAlgos(); });
