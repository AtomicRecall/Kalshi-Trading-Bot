// LEDGER tab: every paper and live order, with whether it won or lost, for DEMO and for REAL.
const LW = window.LightweightCharts;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (x, d = 2) => (x == null || !isFinite(x) ? "—" : "$" + Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "%");
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const cls = (x) => (x > 0 ? "up" : x < 0 ? "down" : "dim");

const gainTxt = (x) => (Math.abs(x) < 1 ? (x >= 0 ? "+" : "-") + Math.round(Math.abs(x) * 100) + "¢" : usd(x));
const WHO = { paper: "Paper", sniper: "Sniper", sniper2: "Sniper 2", spicy: "Spicy Sniper", market: "Market Player", amalgam: "Amalgamation" };
let view = { env: null, mode: "all", who: "paper" };
try { const w = sessionStorage.getItem("lgWho"); if (WHO[w]) view.who = w; } catch {}
let timer = 0;
let chart = null;
let line = null;
let last = "";

function params() { return `env=${view.env}&mode=${view.mode}&who=${view.who}`; }

async function load() {
  if (!view.env) {
    const j = await fetch("/api/env").then((r) => r.json()).catch(() => null);
    view.env = j && j.env === "prod" ? "prod" : "demo";
    paintControls();
  }
  let s;
  try {
    const r = await fetch(`/api/ledger?${params()}`, { cache: "no-store" });
    if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than the ledger. Stop it (Ctrl+C) and run npm start again." : `HTTP ${r.status}`);
    s = await r.json();
  } catch (e) {
    $("#lg-body").innerHTML = `<div class="warnbox small">${esc(e.message)}</div>`;
    return;
  }
  render(s);
}

function paintControls() {
  document.querySelectorAll("#lg-env button").forEach((b) => b.classList.toggle("on", b.dataset.e === view.env));
  document.querySelectorAll("#lg-who button").forEach((b) => b.classList.toggle("on", b.dataset.w === view.who));
  document.querySelectorAll("#lg-mode button").forEach((b) => b.classList.toggle("on", b.dataset.m === view.mode));
  $("#lg-csv").href = `/api/ledger.csv?${params()}`;
  $("#lg-env-note").textContent = view.env === "prod" ? "REAL Kalshi (kalshi.com): trades made while the REAL switch was on" : "DEMO (demo.kalshi.co): trades made while the DEMO switch was on";
}

function badge(e) {
  const paper = e.mode === "paper";
  if (e.status === "won") return `<span class="lb win">${paper ? "WOULD HAVE WON" : "WON"}</span>`;
  if (e.status === "lost") return `<span class="lb loss">${paper ? "WOULD HAVE LOST" : "LOST"}</span>`;
  if (e.status === "open") return `<span class="lb open">OPEN · window running</span>`;
  return `<span class="lb pend">PENDING · awaiting result</span>`;
}

function card(label, value, sub, c = "") {
  return `<div class="lg-card"><div class="small dim">${label}</div><div class="lg-big ${c}">${value}</div><div class="small dim">${sub || ""}</div></div>`;
}

function render(s) {
  const t = s.summary;
  const pa = s.byMode.paper;
  const li = s.byMode.live;
  const paperBox = (m, title, hint) => `<div class="lg-mode ${m.trades ? "" : "empty"}"><div class="lg-mode-h"><b>${title}</b> <span class="dim small">${hint}</span></div>${m.trades ? `<div class="lg-mode-n ${cls(m.pnlUsd)}">${usd(m.pnlUsd)}</div><div class="small">${m.trades} trades · <b class="up">${m.wins} won</b> · <b class="down">${m.losses} lost</b> · ${m.open} open · ${m.pending} pending${m.winRate != null ? " · " + pct(m.winRate) + " win rate" : ""}</div>` : `<div class="small dim">none yet</div>`}</div>`;
  const rows = s.entries
    .map((e) => `<tr class="lg-row ${e.status}"><td class="mono">${etDay.format(new Date(e.at))}</td><td><span class="lm ${e.mode}">${e.mode === "paper" ? "PAPER" : "LIVE"}</span></td><td><b>${esc(e.asset)}</b> <span class="dim small mono">${esc(e.ticker.slice(-10))}</span></td><td class="${e.side === "YES" ? "up" : "down"}"><b>${e.side}</b> <span class="dim small">${e.side === "YES" ? "UP" : "DOWN"}</span></td><td class="num">${e.contracts}${e.contracts < e.requested ? `<span class="dim small"> of ${e.requested}</span>` : ""}</td><td class="num">${(e.avgPrice * 100).toFixed(0)}¢</td><td class="num">${e.endPrice == null ? "—" : Math.round(e.endPrice * 100) + "¢"}</td><td class="num">${money(e.costUsd)}</td><td class="num dim">${money(e.feeUsd)}</td><td>${badge(e)}${e.result ? `<div class="dim small">window ended ${e.result.toUpperCase()}</div>` : ""}${e.sold ? `<div class="dim small">${e.sold.reason.startsWith("stop-loss") ? "STOP-LOSS" : e.sold.reason.startsWith("take-profit") ? "TAKE-PROFIT" : e.sold.reason.startsWith("time exit") ? "SOLD BEFORE THE CLOSE" : "SWING"}: sold at ${Math.round(e.sold.price * 100)}¢ (${esc(e.sold.reason)})</div>` : ""}</td><td class="num"><b class="${cls(e.pnlUsd)}">${e.pnlUsd == null ? "—" : gainTxt(e.pnlUsd)}</b>${e.grossUsd != null ? `<div class="dim small">ended for ${money(e.endedForUsd)} − cost ${money(e.costUsd)} = ${gainTxt(e.grossUsd)}, fees ${money(e.feeUsd)}</div>` : ""}${e.roi != null ? `<div class="dim small">${(e.roi * 100).toFixed(0)}% return</div>` : ""}</td><td class="small dim lg-why">${esc(e.note)}</td></tr>`)
    .join("");
  const group = (g, label) => g.length ? `<table class="small"><thead><tr><th>${label}</th><th class="num">Trades</th><th class="num">Won</th><th class="num">Lost</th><th class="num">Win rate</th><th class="num">Fees</th><th class="num">P&amp;L</th></tr></thead><tbody>${g.map((x) => `<tr><td><b>${esc(x.key)}</b></td><td class="num">${x.trades}</td><td class="num">${x.wins}</td><td class="num">${x.losses}</td><td class="num">${pct(x.winRate)}</td><td class="num dim">${money(x.feesUsd)}</td><td class="num"><b class="${cls(x.pnlUsd)}">${usd(x.pnlUsd)}</b></td></tr>`).join("")}</tbody></table>` : `<div class="dim small">nothing yet</div>`;
  const html = `
    <div class="small" style="margin:4px 0"><button class="btn sm" data-reset="${view.who}">Reset ${WHO[view.who]} paper P&amp;L</button> <span class="dim">starts ${WHO[view.who]}'s virtual paper account again; earlier paper trades stay in the log but stop counting. Real trades are never reset.</span></div>
    <div class="lg-modes">${paperBox(pa, "📝 PAPER trades", "pretend money, real order book: would these have made money?")}${paperBox(li, "💵 LIVE trades", "real orders on this environment's account")}</div>
    <div class="lg-cards">
      ${card("Net profit / loss (" + (view.mode === "all" ? "all trades" : view.mode) + ")", usd(t.pnlUsd), `after ${money(t.feesUsd)} of fees on ${t.trades} trades`, cls(t.pnlUsd))}
      ${card("Win rate", pct(t.winRate), `${t.wins} won · ${t.losses} lost`)}
      ${card("Average per settled trade", usd(t.avgPnlUsd), t.roi != null ? `${(t.roi * 100).toFixed(1)}% return on money put in` : "", cls(t.avgPnlUsd))}
      ${card("Still undecided", `${t.open + t.pending}`, `${t.open} open (window running) · ${t.pending} pending (awaiting result)`)}
      ${card("Best / worst trade", `${usd(t.best)} / ${usd(t.worst)}`, "")}
    </div>
    <div class="t small dim" style="margin-top:12px">RUNNING PROFIT / LOSS (settled trades, after fees)</div>
    <div id="lg-chart"></div>
    <div class="t small dim" style="margin-top:12px">EVERY TRADE <span class="dim">(newest first${s.total > s.entries.length ? `, showing ${s.entries.length} of ${s.total}` : ""})</span></div>
    ${rows ? `<div class="lg-scroll"><table class="small lg-table"><thead><tr><th>Time (ET)</th><th>Mode</th><th>Market</th><th>Side</th><th class="num">Contracts</th><th class="num">Bought at</th><th class="num">Ended at</th><th class="num">Cost</th><th class="num">Fee</th><th>Result</th><th class="num">Profit / loss</th><th>Why it bought</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="dim small">No trades recorded for ${WHO[view.who]} on this environment yet. Start it on the 15-MIN MARKETS tab and every order will appear here.</div>`}
    <div class="lg-two"><div><div class="t small dim" style="margin-top:12px">BY MARKET</div>${group(s.byAsset, "Market")}</div><div><div class="t small dim" style="margin-top:12px">BY DAY (ET)</div>${group(s.byDay, "Day")}</div></div>`;
  if (html === last) return;
  last = html;
  $("#lg-body").innerHTML = html;
  drawCurve(s.curve);
}

function drawCurve(curve) {
  const el = $("#lg-chart");
  if (!el || !LW) return;
  if (!curve.length) { el.innerHTML = '<div class="dim small" style="padding:20px 0">The curve appears once a trade has settled.</div>'; return; }
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  chart = LW.createChart(el, { autoSize: true, height: 220, layout: { background: { type: "solid", color: css("--bg") }, textColor: css("--dim"), fontSize: 11 }, grid: { vertLines: { color: "rgba(135,147,160,0.10)" }, horzLines: { color: "rgba(135,147,160,0.14)" } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true, tickMarkFormatter: (t) => etDay.format(new Date(t * 1000)).replace(/:\d\d$/, "") }, localization: { priceFormatter: (p) => "$" + p.toFixed(2) } });
  const good = curve[curve.length - 1].cum >= 0;
  line = chart.addBaselineSeries({ baseValue: { type: "price", price: 0 }, topLineColor: "#0ac285", topFillColor1: "rgba(10,194,133,.28)", topFillColor2: "rgba(10,194,133,.02)", bottomLineColor: "#f0616d", bottomFillColor1: "rgba(240,97,109,.02)", bottomFillColor2: "rgba(240,97,109,.28)", lineWidth: 2 });
  const seen = new Set();
  const pts = [];
  for (const p of curve) {
    let t = Math.round(p.t / 1000);
    while (seen.has(t)) t++;
    seen.add(t);
    pts.push({ time: t, value: p.cum });
  }
  line.setData(pts);
  chart.timeScale().fitContent();
  void good;
}

function start() {
  if (timer) return;
  load();
  timer = setInterval(() => !$("#view-ledger").hidden && load(), 8000);
}

$("#lg-who").addEventListener("click", (e) => { const b = e.target.closest("button[data-w]"); if (b) { view.who = b.dataset.w; try { sessionStorage.setItem("lgWho", view.who); } catch {} last = ""; paintControls(); load(); } });
$("#lg-env").addEventListener("click", (e) => { const b = e.target.closest("button[data-e]"); if (b) { view.env = b.dataset.e; last = ""; paintControls(); load(); } });
$("#lg-mode").addEventListener("click", (e) => { const b = e.target.closest("button[data-m]"); if (b) { view.mode = b.dataset.m; last = ""; paintControls(); load(); } });
window.addEventListener("tabchange", (e) => { if (e.detail === "ledger") { last = ""; start(); load(); } });
if (new URLSearchParams(location.search).get("tab") === "ledger") start();
