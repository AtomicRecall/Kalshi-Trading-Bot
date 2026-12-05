// Wallpaper mode: the whole screen (the browser goes fullscreen) shows only what matters at a glance, blown up to fill it:
// the time left in this 15-minute window, the clock, every trader's P&L added up, each trader's balance, and every open position.
// Open it with the 🖼 Wallpaper button in the header or the W key; leave it with Esc, W, the ✕ in its corner, or a double-click.
// It reads what the page already fetches (header.js sends every trader's state as "traderstates", ledger.js the overall P&L as "pnltotal").
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const cls = (x) => (x > 0.004 ? "up" : x < -0.004 ? "down" : "dim");
const cents = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "¢");

const TRADERS = [["paper", "📝", "Default"], ["sniper", "🎯", "Sniper"], ["sniper2", "🎯", "Sniper 2"], ["spicy", "🌶️", "Spicy Sniper"], ["gambler", "🎲", "Default Gambler"], ["looker", "👀", "The Looker"]];
const WIN = 900_000;
// the most position tiles on screen at once (the rest are counted in a "+N more" tile)
const MAX_TILES = 16;

let states = {};
let total = window.__pnlTotal || null;
let on = false;
let lastTraders = "";
let lastPos = "";

const root = document.createElement("div");
root.id = "wallpaper";
root.hidden = true;
root.innerHTML = `
  <div class="wp-top">
    <div class="wp-brand"><b>KALSHI BOT</b> <span id="wp-env" class="wp-env"></span></div>
    <div class="wp-now"><b id="wp-time" class="mono"></b><span id="wp-date"></span></div>
    <button id="wp-exit" class="wp-exit" title="Leave wallpaper mode (Esc or W)">✕</button>
  </div>
  <div class="wp-hero">
    <div class="wp-clock" id="wp-clock">
      <div class="wp-label">WINDOW CLOSES IN</div>
      <div class="wp-left mono" id="wp-left">--:--</div>
      <div class="wp-bar"><i id="wp-fill"></i></div>
      <div class="wp-sub" id="wp-closes"></div>
    </div>
    <div class="wp-pnl" id="wp-pnl">
      <div class="wp-label" id="wp-pnl-label">OVERALL P&amp;L</div>
      <div class="wp-pnl-main mono" id="wp-pnl-main">—</div>
      <div class="wp-sub" id="wp-pnl-sub"></div>
    </div>
  </div>
  <div class="wp-traders" id="wp-traders"></div>
  <div class="wp-pos-h"><span class="wp-label">OPEN POSITIONS</span> <span id="wp-pos-count" class="wp-count"></span></div>
  <div class="wp-pos" id="wp-pos"></div>`;
document.body.appendChild(root);
const $ = (s) => root.querySelector(s);

// ---- what it shows
function envName() {
  const b = document.querySelector("#envswitch button.on");
  return b && b.dataset.e === "prod" ? "REAL KALSHI" : b ? "DEMO" : "";
}

function paintClock() {
  const now = Date.now();
  const closeAt = (Math.floor(now / WIN) + 1) * WIN;
  const left = Math.max(0, Math.ceil((closeAt - now) / 1000));
  $("#wp-left").textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  $("#wp-fill").style.width = `${Math.min(100, ((WIN / 1000 - left) / (WIN / 1000)) * 100).toFixed(1)}%`;
  const box = $("#wp-clock");
  box.classList.toggle("soon", left <= 180 && left > 60);
  box.classList.toggle("last", left <= 60);
  $("#wp-closes").textContent = `closes at ${new Date(closeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  const d = new Date(now);
  $("#wp-time").textContent = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  $("#wp-date").textContent = d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  const env = envName();
  const envEl = $("#wp-env");
  envEl.textContent = env;
  envEl.className = "wp-env " + (env === "REAL KALSHI" ? "real" : "demo");
}

function paintTotal() {
  const main = $("#wp-pnl-main");
  const t = total;
  if (!t || !t.lines) {
    main.className = "wp-pnl-main mono dim";
    main.innerHTML = "—";
    $("#wp-pnl-sub").textContent = t && t.counted === 0 ? "no trader picked" : "no settled trades yet";
  } else {
    const word = t.all > 0.004 ? "UP" : t.all < -0.004 ? "DOWN" : "EVEN";
    main.className = "wp-pnl-main mono " + cls(t.all);
    main.innerHTML = `<span class="wp-pnl-word">${word}</span>${esc(sgn(t.all))}`;
    const split = t.kinds && t.kinds.includes("paper") && t.kinds.includes("live") && !t.kinds.includes("all")
      ? ` · 📝 paper <b class="${cls(t.paper)}">${esc(sgn(t.paper))}</b> · 💵 real <b class="${cls(t.live)}">${esc(sgn(t.live))}</b>`
      : "";
    $("#wp-pnl-sub").innerHTML = `${t.trades} trades · ${t.wins}W–${t.losses}L${split}`;
  }
  $("#wp-pnl-label").textContent = t && t.of && t.counted < t.of ? `OVERALL P&L · ${t.counted} OF ${t.of} TRADERS` : "OVERALL P&L · ALL TRADERS";
}

function paintTraders() {
  const cards = TRADERS.map(([k, icon, name]) => {
    const s = states[k];
    const mode = s ? s.mode : null;
    const running = mode === "paper" || mode === "live";
    // a real-money trader with its own balance shows that balance; the others show the account they trade with
    const ac = (mode === "live" && s.ownAccount) || (s && s.account) || null;
    const open = ((s && s.positions) || []).filter((p) => p.phase === "open").length;
    const badge = mode === "live" ? `<span class="wp-badge real">REAL</span>` : mode === "paper" ? `<span class="wp-badge paper">PAPER</span>` : `<span class="wp-badge off">OFF</span>`;
    const bal = ac ? usd(ac.cashUsd) : "—";
    const sub = ac ? `total ${usd(ac.equityUsd)}${open ? ` · ${open} open` : ""}` : s ? "no account" : "loading…";
    return `<div class="wp-tr${running ? "" : " off"}"><div class="wp-tr-h"><span class="wp-tr-name">${icon} ${esc(name)}</span>${badge}</div><div class="wp-tr-bal mono">${esc(bal)}</div><div class="wp-tr-sub">${esc(sub)}</div></div>`;
  }).join("");
  if (cards !== lastTraders) {
    lastTraders = cards;
    $("#wp-traders").innerHTML = cards;
  }
}

function paintPositions() {
  const all = [];
  for (const [k, icon, name] of TRADERS) for (const p of (states[k] && states[k].positions) || []) if (p.phase === "open") all.push({ k, icon, name, p });
  // the most money at stake first
  all.sort((a, b) => (b.p.costUsd || 0) - (a.p.costUsd || 0));
  const shown = all.length > MAX_TILES ? all.slice(0, MAX_TILES - 1) : all;
  const tiles = shown.map(({ icon, name, p }) => {
    const bn = p.bidNow;
    const bid = bn && bn.bid != null ? bn.bid : null;
    const net = bn && bn.ifSoldUsd != null ? bn.ifSoldUsd : bid != null ? (bid - p.avgPrice) * p.contracts : null;
    const st = bid == null || net == null ? "" : net > 0 ? "win" : "lose";
    const n = Math.round(p.contracts * 100) / 100;
    const yes = p.side === "YES";
    return `<div class="wp-p ${st}">
      <div class="wp-p-top"><b class="wp-p-asset">${esc(p.asset)}</b><span class="wp-p-side ${yes ? "up" : "down"}">${yes ? "▲" : "▼"} ${esc(p.side)}</span></div>
      <div class="wp-p-mid mono">×${n} @ ${cents(p.avgPrice)}${p.costUsd != null ? ` <span class="dim">(${esc(usd(p.costUsd))})</span>` : ""}</div>
      <div class="wp-p-now mono">${bid == null ? `<span class="dim">no bid right now</span>` : `now ${cents(bid)} · <b class="${cls(net)}">${esc(sgn(net))}</b>`}</div>
      <div class="wp-p-who">${icon} ${esc(name)} · ${p.mode === "paper" ? "paper" : "real money"}</div>
    </div>`;
  });
  if (all.length > shown.length) tiles.push(`<div class="wp-p more"><b>+${all.length - shown.length}</b><span>more</span></div>`);
  const html = tiles.length ? tiles.join("") : `<div class="wp-empty">No open positions</div>`;
  $("#wp-pos-count").textContent = all.length ? String(all.length) : "";
  if (html !== lastPos) {
    lastPos = html;
    const el = $("#wp-pos");
    el.innerHTML = html;
    // fewer tiles, bigger tiles: the size steps down as more positions open so they all fit on the screen
    const c = tiles.length;
    const cols = c <= 1 ? 1 : c <= 2 ? 2 : c <= 6 ? 3 : 4;
    el.style.setProperty("--wp-cols", String(Math.max(1, cols)));
    el.style.setProperty("--wp-ps", String(c <= 2 ? 1 : c <= 3 ? 0.9 : 0.78));
    // past 6, each tile turns sideways (the coin on the left, the figures on the right) so 4 rows still fit
    el.classList.toggle("compact", c > 6);
    el.style.setProperty("--wp-cs", String(c <= 8 ? 1.3 : c <= 12 ? 1.1 : 0.95));
  }
}

function paint() {
  if (!on) return;
  paintClock();
  paintTotal();
  paintTraders();
  paintPositions();
}

window.addEventListener("traderstates", (e) => {
  states = e.detail || {};
  if (on) {
    paintTraders();
    paintPositions();
  }
});
window.addEventListener("pnltotal", (e) => {
  total = e.detail;
  if (on) paintTotal();
});
setInterval(() => {
  if (on) paintClock();
}, 1000);

// ---- on and off
let wake = null;
let idle = 0;
async function enter() {
  if (on) return;
  on = true;
  root.hidden = false;
  document.body.classList.add("wp-on");
  lastTraders = lastPos = "";
  paint();
  // fullscreen (the browser lets a page do this only right after a click or key press, which is how this is opened)
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen({ navigationUI: "hide" });
  } catch {}
  // keep the screen awake while it is up, like a wallpaper (where the browser allows it)
  try {
    wake = await navigator.wakeLock?.request("screen");
  } catch {}
  poke();
}
function leave() {
  if (!on) return;
  on = false;
  root.hidden = true;
  document.body.classList.remove("wp-on", "wp-idle");
  clearTimeout(idle);
  try { wake?.release(); } catch {}
  wake = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
const toggle = () => (on ? leave() : void enter());
window.wallpaper = { enter, leave, toggle };

// the mouse pointer hides after 3 s without moving
function poke() {
  document.body.classList.remove("wp-idle");
  clearTimeout(idle);
  if (on) idle = setTimeout(() => document.body.classList.add("wp-idle"), 3000);
}
root.addEventListener("mousemove", poke);
root.addEventListener("dblclick", leave);
$("#wp-exit").addEventListener("click", leave);
// Esc leaves fullscreen in the browser itself: leaving fullscreen leaves wallpaper mode too
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && on) leave();
});
// the browser may have taken back the screen lock (the tab was hidden): take it again when the tab is back
document.addEventListener("visibilitychange", async () => {
  if (on && document.visibilityState === "visible" && (!wake || wake.released)) {
    try { wake = await navigator.wakeLock?.request("screen"); } catch {}
  }
});

// the W key (not while typing in a box), and Esc when the browser did not go fullscreen
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  const t = e.target;
  const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  if (e.key === "Escape" && on) {
    leave();
    return;
  }
  if (typing || document.querySelector("dialog[open]")) return;
  if (e.key === "w" || e.key === "W") {
    e.preventDefault();
    toggle();
  }
});

document.getElementById("wp-btn")?.addEventListener("click", () => void enter());
