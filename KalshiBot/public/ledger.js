// P&L and balances, at the top of the TRADERS tab (it was the LEDGER tab):
//  - every trader's cash and total, and its profit and loss today and all time, on paper and with real money;
//  - every trade, by market or by day, picked from a drop-down (closed until you pick one), for one trader, environment and mode, with the CSV
//    download and the P&L resets.
// The balances come from the states the header already fetches ("traderstates"); the trade lists are only fetched while one is picked.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (x, d = 2) => (x == null || !isFinite(x) ? "—" : "$" + Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "%");
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const resetDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const cls = (x) => (x > 0.004 ? "up" : x < -0.004 ? "down" : "dim");
const gainTxt = (x) => (Math.abs(x) < 1 ? (x >= 0 ? "+" : "-") + Math.round(Math.abs(x) * 100) + "¢" : sgn(x));
const WHO = { paper: "Default", sniper: "Sniper", sniper2: "Sniper 2", spicy: "Spicy Sniper", gambler: "Default Gambler", looker: "The Looker" };
const ICON = { paper: "📝", sniper: "🎯", sniper2: "🎯", spicy: "🌶️", gambler: "🎲", looker: "👀" };

const box = document.createElement("section");
box.className = "card trade";
box.id = "tr-ledger";
box.innerHTML = `<div class="lgc-h"><b>💰 P&amp;L and balances</b> <span class="seg" id="lgc-panel"><button data-panel="graph">P&amp;L graph</button><button data-panel="table">Balances and trades</button></span> <span class="dim small" id="lgc-env"></span><div id="lgc-total" class="lgc-total"><div class="lgc-tmain dim" id="lgc-tmain"><span class="lgc-tval">—</span></div><div class="lgc-tside"><details class="lgc-tpick" id="lgc-tpick"><summary class="lgc-tlabel" id="lgc-tsum" title="Choose which traders count in the overall figure">Overall, all traders ▾</summary><div class="lgc-tpick-body small" id="lgc-tpick-body"></div></details><div id="lgc-tstats" class="dim">loading…</div></div></div></div>
  <div id="lgc-graphview">
    <div class="lgc-bar small" style="border-top:0;margin-top:0;padding-top:0">
      <label>Environment <select id="lgc-genv"><option value="demo">DEMO</option><option value="prod">REAL</option></select></label>
      <label>Trades <select id="lgc-gmode"><option value="tab">as in each trader's tab</option><option value="all">paper and real</option><option value="paper">paper only</option><option value="live">real money only</option></select></label>
      <span class="dim">running profit / loss of each trader's settled trades, after fees (since its last P&amp;L reset); every trade sits at its 15-minute window's close. Hover a point for that window's trades; zoom in (mouse wheel) for a dot on each window: green made money, red lost</span>
    </div>
    <div id="lgc-legend" class="lgc-legend small"></div>
    <div class="lgc-chartwrap"><div id="lgc-chart"></div><div id="lgc-tip" class="lgc-tip" hidden></div></div>
  </div>
  <div id="lgc-tableview" hidden>
  <div id="lgc-table"><span class="dim small">loading…</span></div>
  <div class="lgc-bar small">
    <label>Show <select id="lgc-show"><option value="">— pick a list —</option><option value="trades">Every trade</option><option value="market">By market</option><option value="day">By day</option></select></label>
    <label>Trader <select id="lgc-who">${Object.entries(WHO).map(([k, n]) => `<option value="${k}">${n}</option>`).join("")}</select></label>
    <label>Environment <select id="lgc-envsel"><option value="demo">DEMO</option><option value="prod">REAL</option></select></label>
    <label>Trades <select id="lgc-mode"><option value="all">paper and real</option><option value="paper">paper only</option><option value="live">real money only</option></select></label>
    <a id="lgc-csv" class="btn sm" href="#" download>⬇ CSV</a>
  </div>
  <div id="lgc-list"></div>
  </div>`;
const top = $("#traders-top");
top.parentNode.insertBefore(box, top);
// the overall figure of every trader sits in the page header, under the window clock (kept up to date on every tab)
{
  const tEl = box.querySelector("#lgc-total");
  const head = document.querySelector("header.top");
  // one column in the header: the window clock on top, the overall figure under it
  const clock = document.getElementById("win-timer");
  if (tEl && clock) {
    const col = document.createElement("div");
    col.className = "hd-clockcol";
    clock.parentNode.insertBefore(col, clock);
    col.append(clock, tEl);
    // the rest of the right side beside it: the DEMO / REAL, Machine Learning and key buttons, with the live status line under them
    const brand = col.parentElement;
    const meta = head && head.querySelector(":scope > .meta");
    if (brand && meta) {
      const stack = document.createElement("div");
      stack.className = "hd-rightstack";
      const row = document.createElement("div");
      row.className = "hd-btnrow";
      for (const el of [...brand.children]) if (el !== col) row.append(el);
      stack.append(row, meta);
      // the buttons and status on the left of this section, the clock and the overall P&L on its right
      brand.insertBefore(stack, col);
    }
  } else if (tEl && head) head.insertBefore(tEl, head.querySelector(".brand"));
  // a click on the figure (not its dropdown) opens the P&L graph in the TRADERS tab
  tEl?.querySelector("#lgc-tmain")?.addEventListener("click", () => {
    document.querySelector('#tabs button[data-tab="traders"]')?.click();
    document.getElementById("tr-ledger")?.scrollIntoView({ behavior: "smooth" });
  });
}

// panel: "graph" (the default: every trader's running P&L on one chart) or "table" (balances, P&L figures and the trade lists)
// gmode: the graph's trades. "tab" (the default) draws each trader from the same trades its tab's trades section shows: paper, or real money while it runs on it
let view = { env: null, mode: "all", gmode: "tab", who: "paper", show: "", panel: "graph" };
try {
  const j = JSON.parse(sessionStorage.getItem("lgcView") || "{}");
  if (WHO[j.who]) view.who = j.who;
  if (["all", "paper", "live"].includes(j.mode)) view.mode = j.mode;
  if (["tab", "all", "paper", "live"].includes(j.gmode)) view.gmode = j.gmode;
  if (["", "trades", "market", "day"].includes(j.show)) view.show = j.show;
  if (j.panel === "table") view.panel = "table";
} catch {}
const save = () => { try { sessionStorage.setItem("lgcView", JSON.stringify({ who: view.who, mode: view.mode, gmode: view.gmode, show: view.show, panel: view.panel })); } catch {} };
let lastTable = "";
let lastList = "";
let realMoney = false;

// ---- every trader's balances and P&L
function table(states) {
  const any = Object.values(states).find(Boolean);
  if (any) realMoney = !!any.realMoney;
  const pl = (b, label) => {
    if (!b || !b.all || !b.all.trades) return `<span class="dim">${label}: no trades</span>`;
    return `<span class="dim">${label}</span> today <b class="${cls(b.today.pnlUsd)}">${sgn(b.today.pnlUsd)}</b> · all <b class="${cls(b.all.pnlUsd)}">${sgn(b.all.pnlUsd)}</b> <span class="dim">${b.all.wins}W–${b.all.losses}L${b.all.winRate != null ? " · " + pct(b.all.winRate) : ""}</span>`;
  };
  const rows = Object.keys(WHO).map((k) => {
    const a = states[k];
    if (!a) return `<tr><td><b>${ICON[k]} ${WHO[k]}</b></td><td colspan="4" class="dim">loading…</td></tr>`;
    const ac = a.account;
    const run = a.mode === "live" ? '<span class="lm live">REAL</span>' : a.mode === "paper" ? '<span class="lm paper">PAPER</span>' : '<span class="bt-off">OFF</span>';
    const b = a.brief || {};
    return `<tr class="${a.mode}"><td><b>${ICON[k]} ${WHO[k]}</b> ${run}</td><td class="num">${ac ? money(ac.cashUsd) : "—"}<div class="dim small">${ac ? (ac.source === "live" ? "real cash" : "paper cash") : ""}</div></td><td class="num"><b>${ac ? money(ac.equityUsd) : "—"}</b><div class="dim small">${ac && ac.deployedUsd ? money(ac.deployedUsd) + " at work" : ""}</div></td><td>${pl(b.paper, "paper")}</td><td>${pl(b.live, "real")}</td></tr>`;
  }).join("");
  return `<div class="hd-scroll lgc-scroll"><table class="small lgc-table"><thead><tr><th>Trader</th><th class="num">Cash</th><th class="num">Total</th><th>Paper P&amp;L</th><th>Real-money P&amp;L</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
window.addEventListener("traderstates", (e) => {
  const html = table(e.detail);
  if (html !== lastTable) { lastTable = html; $("#lgc-table").innerHTML = html; }
  if (!view.env) { view.env = realMoney ? "prod" : "demo"; paintControls(); loadList(); loadGraph(); }
  $("#lgc-env").textContent = realMoney ? "· REAL Kalshi (kalshi.com) · cash and totals now, P&L after fees" : "· DEMO (demo.kalshi.co) · cash and totals now, P&L after fees";
});

// ---- the list picked from the drop-down
function paintControls() {
  $("#lgc-show").value = view.show;
  $("#lgc-who").value = view.who;
  $("#lgc-mode").value = view.mode;
  if (view.env) $("#lgc-envsel").value = $("#lgc-genv").value = view.env;
  $("#lgc-gmode").value = view.gmode;
  for (const b of document.querySelectorAll("#lgc-panel button")) b.classList.toggle("on", b.dataset.panel === view.panel);
  $("#lgc-graphview").hidden = view.panel !== "graph";
  $("#lgc-tableview").hidden = view.panel !== "table";
  $("#lgc-csv").href = `/api/ledger.csv?env=${view.env || "prod"}&mode=${view.mode}&who=${view.who}`;
}
function badge(e) {
  const paper = e.mode === "paper";
  // settled from the bot's own price feed until Kalshi publishes its result
  const est = e.estimated ? ` <span class="lb-est" title="Settled from the bot's own price feed the moment the window closed; Kalshi's official result replaces it in a few minutes">· estimated</span>` : "";
  if (e.status === "won") return `<span class="lb win">${paper ? "WOULD HAVE WON" : "WON"}${est}</span>`;
  if (e.status === "lost") return `<span class="lb loss">${paper ? "WOULD HAVE LOST" : "LOST"}${est}</span>`;
  if (e.status === "open") return `<span class="lb open">OPEN · window running</span>`;
  return `<span class="lb pend">PENDING · awaiting result</span>`;
}
function resetNote(s) {
  const r = s.resets;
  if (!r) return "";
  const bit = (x, what) => (x && x.since ? `${what} reset ${resetDay.format(new Date(x.since))} ET (${x.archived} set aside)` : "");
  const parts = [bit(r.paper, "paper"), bit(r.live, "real money")].filter(Boolean);
  return parts.length ? " · " + parts.join(" · ") : "";
}
function listHtml(s) {
  const t = s.summary;
  const head = `<div class="small lgc-sum">${WHO[view.who]} · ${view.env === "prod" ? "REAL Kalshi" : "DEMO"} · ${view.mode === "all" ? "paper and real" : view.mode === "paper" ? "paper" : "real money"}: <b class="${cls(t.pnlUsd)}">${sgn(t.pnlUsd)}</b> after ${money(t.feesUsd)} of fees · ${t.trades} trades · <b class="up">${t.wins} won</b> · <b class="down">${t.losses} lost</b>${t.winRate != null ? " · " + pct(t.winRate) : ""} · ${t.open} open · ${t.pending} pending</div>
    <div class="small lg-resets"><button class="btn sm" data-lg-reset="paper">Reset paper P&amp;L · ${WHO[view.who]}</button> <button class="btn sm live" data-lg-reset="live">Reset real-money P&amp;L · ${WHO[view.who]}</button> <span class="dim">each starts that count from zero; earlier trades stay in the log but stop counting${resetNote(s)}. A real-money reset changes nothing on Kalshi.</span></div>`;
  if (view.show === "trades") {
    const rows = s.entries.map((e) => `<tr class="lg-row ${e.status}"><td class="mono">${etDay.format(new Date(e.at))}</td><td><span class="lm ${e.mode}">${e.mode === "paper" ? "PAPER" : "REAL"}</span></td><td><b>${esc(e.asset)}</b></td><td class="${e.side === "YES" ? "up" : "down"}"><b>${e.side}</b></td><td class="num">${e.contracts}</td><td class="num">${(e.avgPrice * 100).toFixed(0)}¢</td><td class="num">${money(e.costUsd)}<div class="dim small">+${money(e.feeUsd)} fee</div></td><td>${badge(e)}${e.sold ? `<div class="dim small">${e.sold.reason.startsWith("stop-loss") ? "STOP-LOSS" : e.sold.reason.startsWith("take-profit") ? "TAKE-PROFIT" : "SOLD EARLY"} at ${Math.round(e.sold.price * 100)}¢</div>` : e.result ? `<div class="dim small">ended ${e.result.toUpperCase()}</div>` : ""}</td><td class="num"><b class="${cls(e.pnlUsd)}">${e.pnlUsd == null ? "—" : gainTxt(e.pnlUsd)}</b></td><td class="small dim lg-why">${esc(e.note)}</td></tr>`).join("");
    return head + (rows ? `<div class="dim small">Newest first${s.total > s.entries.length ? `, showing ${s.entries.length} of ${s.total}` : ""}.</div><div class="lg-scroll"><table class="small lg-table"><thead><tr><th>Time (ET)</th><th>Mode</th><th>Market</th><th>Side</th><th class="num">Contracts</th><th class="num">Bought at</th><th class="num">Cost</th><th>Result</th><th class="num">Profit / loss</th><th>Why it bought</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="dim small">No trades yet.</div>');
  }
  const g = view.show === "market" ? s.byAsset : s.byDay;
  const label = view.show === "market" ? "Market" : "Day (ET)";
  return head + (g.length ? `<div class="lg-scroll"><table class="small"><thead><tr><th>${label}</th><th class="num">Trades</th><th class="num">Won</th><th class="num">Lost</th><th class="num">Win rate</th><th class="num">Fees</th><th class="num">P&amp;L</th></tr></thead><tbody>${g.map((x) => `<tr><td><b>${esc(x.key)}</b></td><td class="num">${x.trades}</td><td class="num">${x.wins}</td><td class="num">${x.losses}</td><td class="num">${pct(x.winRate)}</td><td class="num dim">${money(x.feesUsd)}</td><td class="num"><b class="${cls(x.pnlUsd)}">${sgn(x.pnlUsd)}</b></td></tr>`).join("")}</tbody></table></div>` : '<div class="dim small">No trades yet.</div>');
}
async function loadList() {
  const el = $("#lgc-list");
  if (!view.show) { lastList = ""; if (el.innerHTML) el.innerHTML = ""; return; }
  if (!view.env || $("#view-traders").hidden) return;
  const asked = JSON.stringify(view);
  try {
    const r = await fetch(`/api/ledger?env=${view.env}&mode=${view.mode}&who=${view.who}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const s = await r.json();
    // the pick changed while this was loading (or the list was closed): this answer is for something no longer asked for
    if (JSON.stringify(view) !== asked) return;
    const html = listHtml(s);
    if (html === lastList) return;
    const sc = el.querySelector(".lg-scroll");
    const keep = sc ? sc.scrollTop : 0;
    lastList = html;
    el.innerHTML = html;
    const nu = el.querySelector(".lg-scroll");
    if (nu) nu.scrollTop = keep;
  } catch (e) {
    el.innerHTML = `<div class="warnbox small">Could not load the trades: ${esc(e.message)}</div>`;
    lastList = "";
  }
}
setInterval(loadList, 8000);

for (const [id, key] of [["#lgc-show", "show"], ["#lgc-who", "who"], ["#lgc-envsel", "env"], ["#lgc-mode", "mode"], ["#lgc-genv", "env"], ["#lgc-gmode", "gmode"]]) {
  $(id).addEventListener("change", (e) => {
    view[key] = e.target.value;
    save();
    lastList = "";
    paintControls();
    loadList();
    if (key === "env" || key === "mode" || key === "gmode") { lastGraph = ""; loadGraph(); }
  });
}
paintControls();

// the reset buttons: for the trader and environment picked here
$("#lgc-list").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-lg-reset]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  const live = b.dataset.lgReset === "live";
  const name = WHO[view.who].toUpperCase();
  const where = view.env === "prod" ? "REAL Kalshi" : "DEMO";
  const msg = live
    ? `Reset the REAL-MONEY P&L for ${name} (${where})?\n\nIts real-money profit and loss start again from zero from now on. Nothing changes on Kalshi: your balance, positions and open orders stay as they are, and no trade is deleted (earlier real trades stay in the order log, they just stop counting).\n\nContinue?`
    : `Reset the paper P&L for ${name} (${where})?\n\nIts paper account goes back to the starting balance and its profit and loss start from zero. Earlier paper trades are not deleted (they stay in the order log), they just stop counting.\n\nContinue?`;
  if (!confirm(msg)) return;
  try {
    const env = await fetch("/api/env", { cache: "no-store" }).then((r) => r.json());
    const r = await fetch(live ? "/api/live/reset" : "/api/paper/reset", { method: "POST", headers: { "content-type": "application/json", "x-trade-token": env.token }, body: JSON.stringify({ which: view.who, env: view.env }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
    lastList = "";
    loadList();
  } catch (err) {
    alert("Reset: " + err.message);
  }
});
window.addEventListener("tabchange", (e) => { if (e.detail === "traders") { loadList(); lastGraph = ""; loadGraph(); } });
window.addEventListener("envchange", () => { view.env = null; lastList = ""; });

// ---- the P&L graph: every trader's running profit and loss on one chart (settled trades, after fees)
const LW = window.LightweightCharts;
const COLORS = { paper: "#5aa2ff", sniper: "#f2b33d", sniper2: "#b388ff", spicy: "#f0616d", gambler: "#ff8a3d", looker: "#3ddc97" };
let chart = null;
const lines = {};
let lastGraph = "";
function ensureChart() {
  if (chart || !LW) return;
  const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  chart = LW.createChart($("#lgc-chart"), { autoSize: true, height: 300, layout: { background: { type: "solid", color: css("--bg") }, textColor: css("--dim"), fontSize: 11 }, grid: { vertLines: { color: "rgba(135,147,160,0.10)" }, horzLines: { color: "rgba(135,147,160,0.14)" } }, rightPriceScale: { borderVisible: false }, timeScale: { borderVisible: false, timeVisible: true, tickMarkFormatter: (t) => etDay.format(new Date(t * 1000)).replace(/:\d\d\s/, " ") }, localization: { priceFormatter: (p) => (p < 0 ? "-$" : "$") + Math.abs(p).toFixed(2), timeFormatter: (t) => etDay.format(new Date(t * 1000)) + " ET" } });
  for (const k of Object.keys(WHO)) lines[k] = chart.addLineSeries({ color: COLORS[k], lineWidth: 2, priceLineVisible: false, lastValueVisible: true, title: WHO[k] });
  lines.paper.createPriceLine({ price: 0, color: "rgba(135,147,160,.6)", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: false, title: "" });
  // hovering a trader's line, or its value tag at the right edge, shows only that trader's line; moving off brings them all back
  const el = $("#lgc-chart");
  el.addEventListener("mousemove", (e) => {
    const r = el.getBoundingClientRect();
    setFocus(hoverAt(e.clientX - r.left, e.clientY - r.top));
  });
  el.addEventListener("mouseleave", () => { setFocus(null); showTrades(null); });
  chart.subscribeCrosshairMove((p) => showTrades(p && p.point && p.time != null ? p : null));
  chart.timeScale().subscribeVisibleLogicalRangeChange(() => paintDots());
}

// ---- the details of the window under the mouse: every trade in it (of the line shown alone, or of every trader), what it was and what it made
const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const c0 = (x) => (x == null ? "—" : Math.round(x * 100) + "¢");
function showTrades(p) {
  const tip = $("#lgc-tip");
  if (!tip) return;
  if (!p) { tip.hidden = true; return; }
  const keys = focusK ? [focusK] : Object.keys(WHO);
  // the window under the mouse, or the nearest one these traders traded in (within a few pixels): the mouse snaps to any trader's point
  const ts = chart.timeScale();
  let t = Number(p.time);
  const has = (tt) => keys.some((k) => winTrades[k] && winTrades[k].has(tt));
  if (!has(t)) {
    let best = null, bd = 24;
    for (const k of keys) {
      const pts = linePts[k];
      if (!pts || !pts.length) continue;
      let lo = 0, hi = pts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].time <= t) lo = mid;
        else hi = mid;
      }
      for (const i of [lo, hi]) {
        const x = ts.timeToCoordinate(pts[i].time);
        if (x !== null && Math.abs(x - p.point.x) <= bd) { bd = Math.abs(x - p.point.x); best = pts[i].time; }
      }
    }
    if (best === null) { tip.hidden = true; return; }
    t = best;
  }
  const trades = [];
  for (const k of keys) for (const x of (winTrades[k] && winTrades[k].get(t)) || []) trades.push(x);
  if (!trades.length) { tip.hidden = true; return; }
  const net = trades.reduce((a, x) => a + x.pnl, 0);
  const won = trades.filter((x) => x.won).length;
  const from = new Date((t - 900) * 1000), to = new Date(t * 1000);
  const rows = trades
    .sort((a, b) => a.k.localeCompare(b.k) || a.at - b.at)
    .slice(0, 14)
    .map((x) => {
      const how = x.sold ? `sold at ${c0(x.sold.price)}${x.sold.reason ? " (" + esc(String(x.sold.reason).split(":")[0]) + ")" : ""}` : `window ended ${x.result ? String(x.result).toUpperCase() : "?"}`;
      return `<tr><td><i style="background:${COLORS[x.k]}"></i>${ICON[x.k]} ${esc(WHO[x.k])}${x.mode === "live" ? ' <b class="lgc-real">REAL</b>' : ""}</td><td><b>${esc(x.asset)}</b> <span class="${x.side === "YES" ? "up" : "down"}">${esc(x.side)}</span> ×${x.contracts} @ ${c0(x.price)}</td><td class="dim">cost ${sgn(-x.costUsd).replace("-", "")}</td><td>${x.won ? '<b class="up">WON</b>' : '<b class="down">LOST</b>'}${x.estimated ? ' <span class="dim">(est.)</span>' : ""}</td><td class="${cls(x.pnl)}"><b>${sgn(x.pnl)}</b></td><td class="dim">${how}</td></tr>`;
    })
    .join("");
  tip.innerHTML =
    `<div class="lgc-tip-h"><b>${etTime.format(from)} – ${etTime.format(to).split(", ").pop()} ET window</b> · ${trades.length} trade${trades.length === 1 ? "" : "s"} · ${won} won, ${trades.length - won} lost · <b class="${cls(net)}">${sgn(net)}</b></div>` +
    `<table class="small">${rows}</table>` +
    (trades.length > 14 ? `<div class="dim small">and ${trades.length - 14} more in this window</div>` : "");
  tip.hidden = false;
  // beside the mouse, kept inside the chart
  const box = $("#lgc-chart").getBoundingClientRect();
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = p.point.x + 16, top = p.point.y + 12;
  if (left + w > box.width) left = Math.max(0, p.point.x - w - 16);
  if (top + h > box.height) top = Math.max(0, box.height - h);
  tip.style.left = left + "px";
  tip.style.top = top + "px";
}

// ---- one trader at a time: the line (or value tag, or name above the chart) under the mouse
const linePts = {}; // each trader's points as drawn: [{ time, value }]
const winTrades = {}; // each trader's trades by window (the point's time, in seconds)
const dots = {}; // each trader's dots, one per window it traded
const DOT_PX = 3; // shown once each window on screen gets at least this many pixels (zoomed further out, they would cover the lines)
let dotsOn = null;
function paintDots(force) {
  if (!chart) return;
  const r = chart.timeScale().getVisibleLogicalRange();
  const on = !!r && $("#lgc-chart").clientWidth / Math.max(1, r.to - r.from) >= DOT_PX;
  if (on === dotsOn && !force) return;
  dotsOn = on;
  for (const [k, s] of Object.entries(lines)) s.setMarkers(on ? dots[k] || [] : []);
}
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
let focusK = null;
/** Show only trader k's line (null: every line). */
function setFocus(k) {
  if (k === focusK) return;
  focusK = k;
  // the scale stays where it was while one line shows (fitting the chart to that line alone would move it out from under the mouse)
  if (chart) chart.priceScale("right").applyOptions({ autoScale: !k });
  for (const [kk, s] of Object.entries(lines)) s.applyOptions({ visible: !k || kk === k });
  for (const el of document.querySelectorAll("#lgc-legend .lgc-key[data-k]")) el.classList.toggle("dimmed", !!k && el.dataset.k !== k);
}
/** Where trader k's line is drawn at pixel x (its height in pixels), or null where it has no line. */
function lineYAt(k, x) {
  const pts = linePts[k];
  const s = lines[k];
  if (!chart || !s || !pts || !pts.length) return null;
  const ts = chart.timeScale();
  const xOf = (i) => ts.timeToCoordinate(pts[i].time);
  const x0 = xOf(0), x1 = xOf(pts.length - 1);
  if (x0 === null || x1 === null || x < x0 - 3 || x > x1 + 3) return null;
  let lo = 0, hi = pts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const xm = xOf(mid);
    if (xm !== null && xm <= x) lo = mid;
    else hi = mid;
  }
  const xa = xOf(lo), xb = xOf(hi);
  const ya = s.priceToCoordinate(pts[lo].value), yb = s.priceToCoordinate(pts[hi].value);
  if (ya === null || yb === null || xa === null || xb === null) return null;
  if (xb === xa || x <= xa) return ya;
  if (x >= xb) return yb;
  return ya + ((yb - ya) * (x - xa)) / (xb - xa);
}
/** Which trader the mouse is on at (x, y) in the chart: its line within a few pixels, or its value tag on the right-hand scale. */
function hoverAt(x, y) {
  if (!chart) return null;
  const keys = Object.keys(WHO).filter((k) => linePts[k] && linePts[k].length);
  // the value tags sit along the right edge (each trader's name and last value): over that strip, the tag at the mouse's height wins
  const W = $("#lgc-chart").clientWidth;
  if (x > W - 130) {
    const tags = keys.map((k) => ({ k, y: lines[k].priceToCoordinate(linePts[k][linePts[k].length - 1].value) })).filter((t) => t.y !== null).sort((a, b) => a.y - b.y);
    for (let i = 1; i < tags.length; i++) if (tags[i].y - tags[i - 1].y < 18) tags[i].y = tags[i - 1].y + 18;
    let best = null;
    for (const t of tags) if (Math.abs(t.y - y) <= 10 && (!best || Math.abs(t.y - y) < Math.abs(best.y - y))) best = t;
    if (best) return best.k;
    if (x > W - 75) return null; // the price scale itself: no line there
  }
  // on the chart: while one line shows, stay on it as long as the mouse follows it; otherwise the nearest line under the mouse
  const near = (k) => {
    const ly = lineYAt(k, x);
    return ly === null ? Infinity : Math.abs(ly - y);
  };
  if (focusK && near(focusK) <= 12) return focusK;
  let best = null, bd = 8;
  for (const k of keys) {
    const d = near(k);
    if (d <= bd) { best = k; bd = d; }
  }
  return best;
}
/** Each trader's running P&L: one point per 15-minute window it traded in (where its total stands after that window). */
function linePoints(curve) {
  const byWin = new Map();
  for (const p of curve || []) byWin.set(Math.round(p.t / 1000), p.cum);
  return [...byWin.entries()].sort((a, b) => a[0] - b[0]).map(([time, value]) => ({ time, value }));
}
let pubKey = "";
function publishLines(got, modes) {
  const lines = Object.keys(WHO).map((k, i) => ({ k, name: WHO[k], icon: ICON[k], color: COLORS[k], kind: modes[i] === "live" ? "live" : modes[i] === "paper" ? "paper" : "all", pts: linePoints(got[i] ? got[i].curve : []) }));
  const key = JSON.stringify(lines);
  if (key === pubKey) return;
  pubKey = key;
  window.__pnlLines = lines;
  window.dispatchEvent(new CustomEvent("pnllines", { detail: lines }));
}
// the wallpaper asks for the lines when it opens (they load with the page, and again after every window closes)
window.__reloadPnlLines = () => { pubKey = ""; loadGraph(); };

async function loadGraph() {
  if (!view.env || document.hidden) return;
  // the graph is drawn only while it is on screen; the overall figure in the page header is kept up to date on every tab
  const drawing = view.panel === "graph" && !$("#view-traders").hidden;
  // each trader's trades: as its tab's trades section shows them (paper, or real money), or the picked kind for all of them
  const modeOf = (k) => (view.gmode === "tab" ? (window.__traderSection ? window.__traderSection(k) : "paper") : view.gmode);
  const modes = Object.keys(WHO).map(modeOf);
  const asked = JSON.stringify([view.env, view.gmode, modes]);
  const got = await Promise.all(Object.keys(WHO).map((k, i) => fetch(`/api/ledger?env=${view.env}&mode=${modes[i]}&who=${k}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null)));
  if (JSON.stringify([view.env, view.gmode, Object.keys(WHO).map(modeOf)]) !== asked) return; // the pick changed while loading
  const key = JSON.stringify([modes, got.map((s) => (s ? s.curve : null))]);
  // the overall figure: every trader's line where it ends now
  const rows = Object.keys(WHO).map((k, i) => {
    const s = got[i];
    const c = s && s.curve && s.curve.length ? s.curve : null;
    const end = c ? [...c].sort((a, b) => a.t - b.t)[c.length - 1].cum : null;
    // its positions that finished in the last 30 minutes (held to the end): counted once their "finished" pop-up has shown (the same id as header.js)
    const recent = Date.now() - 1800_000;
    const fresh = s && Array.isArray(s.entries) ? s.entries.filter((e) => e.pnlUsd != null && !e.sold && (e.status === "won" || e.status === "lost") && (e.windowCloseMs ?? e.closeMs ?? 0) >= recent).map((e) => ({ id: `${k}:${e.mode}:${e.ticker}:${e.side}`, pnl: e.pnlUsd, won: e.status === "won" })) : [];
    return { k, end, fresh, kind: modes[i] === "live" ? "live" : modes[i] === "paper" ? "paper" : "all", trades: s ? s.summary.trades || 0 : 0, wins: s ? s.summary.wins || 0 : 0, losses: s ? s.summary.losses || 0 : 0 };
  });
  // the wallpaper (wallpaper.js) draws the same lines, whether or not the graph is on screen here
  publishLines(got, modes);
  const tk = JSON.stringify([rows, view.gmode]);
  if (tk !== totKey) {
    totKey = tk;
    totRows = rows;
    renderTotal();
  }
  if (!drawing || key === lastGraph) return;
  lastGraph = key;
  ensureChart();
  let any = false;
  const legend = Object.keys(WHO).map((k, i) => {
    const s = got[i];
    const curve = s ? s.curve : [];
    // every trade sits at the close of its 15-minute window: one point per window (where the running P&L stands after it), its trades kept
    const byWin = new Map();
    for (const p of curve) {
      const t = Math.round(p.t / 1000);
      const w = byWin.get(t) ?? { time: t, value: 0, trades: [] };
      w.value = p.cum;
      w.trades.push({ ...(p.trade || {}), pnl: p.pnl, k });
      byWin.set(t, w);
    }
    const wins = [...byWin.values()].sort((a, b) => a.time - b.time);
    const pts = wins.map((w) => ({ time: w.time, value: w.value }));
    if (lines[k]) {
      lines[k].setData(pts);
      // a dot on every window it traded: green when that window made money, red when it lost
      const up = css("--green") || "#0ac285", down = css("--red") || "#f0616d";
      dots[k] = wins.map((w) => {
        const net = w.trades.reduce((a, x) => a + x.pnl, 0);
        return { time: w.time, position: "inBar", shape: "circle", size: 0.5, color: net >= 0 ? up : down };
      });
    }
    linePts[k] = pts;
    winTrades[k] = new Map(wins.map((w) => [w.time, w.trades]));
    if (pts.length) any = true;
    const end = pts.length ? pts[pts.length - 1].value : null;
    const kind = view.gmode === "tab" ? ` <span class="dim">(${modes[i] === "live" ? "real money" : "paper"})</span>` : "";
    return `<span class="lgc-key" data-k="${k}"><i style="background:${COLORS[k]}"></i>${ICON[k]} ${WHO[k]}${kind} ${end == null ? '<span class="dim">no settled trades</span>' : `<b class="${cls(end)}">${sgn(end)}</b> <span class="dim">${s.summary.trades} trades</span>`}</span>`;
  }).join("");
  $("#lgc-legend").innerHTML = legend + (any ? "" : ' <span class="dim">· the lines appear once trades have settled</span>');
  if (chart) chart.timeScale().fitContent();
  paintDots(true);
}

// ---- the overall figure: every included trader's line added up (so it is exactly what the graph shows); the dropdown picks which traders count
let totRows = [];
let totKey = "";
let excluded = new Set();
try { excluded = new Set(JSON.parse(localStorage.getItem("lgcExcluded") || "[]").filter((k) => k in WHO)); } catch {}
/** Each trader's figures without the just-finished positions whose pop-up has not shown yet (header.js), so the total changes together with it. */
function shownRows() {
  const shown = window.__finShown;
  if (!shown || !window.__finReady) return totRows;
  return totRows.map((r) => {
    if (r.end == null || !r.fresh || !r.fresh.length) return r;
    let end = r.end, wins = r.wins, losses = r.losses;
    for (const e of r.fresh) {
      if (shown.has(e.id)) continue;
      end -= e.pnl;
      if (e.won) wins--;
      else losses--;
    }
    return { ...r, end, wins: Math.max(0, wins), losses: Math.max(0, losses) };
  });
}
function renderTotal() {
  const tot = { all: 0, paper: 0, live: 0, trades: 0, wins: 0, losses: 0, lines: 0, kinds: new Set() };
  const rowsNow = shownRows();
  for (const r of rowsNow) {
    if (excluded.has(r.k) || r.end == null) continue;
    tot.all += r.end;
    tot.lines++;
    tot.trades += r.trades;
    tot.wins += r.wins;
    tot.losses += r.losses;
    tot.kinds.add(r.kind);
    if (r.kind !== "all") tot[r.kind] += r.end;
  }
  const keys = Object.keys(WHO);
  const n = keys.filter((k) => !excluded.has(k)).length;
  $("#lgc-tsum").textContent = (n === keys.length ? "Overall, all traders" : n === 0 ? "Overall, no traders" : `Overall, ${n} of ${keys.length} traders`) + " ▾";
  const word = tot.all > 0.004 ? "UP" : tot.all < -0.004 ? "DOWN" : "EVEN";
  const main = $("#lgc-tmain");
  main.className = "lgc-tmain " + (tot.lines ? cls(tot.all) : "dim");
  main.innerHTML = tot.lines ? `<span class="lgc-tword">${word}</span><span class="lgc-tval">${sgn(tot.all)}</span>` : `<span class="lgc-tval">—</span>`;
  const split = tot.kinds.has("paper") && tot.kinds.has("live") && !tot.kinds.has("all")
    ? `<div class="lgc-tsplit"><span>📝 paper <b class="${cls(tot.paper)}">${sgn(tot.paper)}</b></span><span>💵 real money <b class="${cls(tot.live)}">${sgn(tot.live)}</b></span></div>`
    : "";
  $("#lgc-tstats").innerHTML = tot.lines ? `<div>${tot.trades} trades · ${tot.wins}W–${tot.losses}L</div>${split}` : `<div>${n === 0 ? "no trader picked" : "no settled trades yet"}</div>`;
  // wallpaper mode (wallpaper.js) shows the same figure
  // per: each trader's own figure (its own trades only, whatever account it shares), for its card in wallpaper mode
  const per = Object.fromEntries(rowsNow.map((r) => [r.k, { pnl: r.end, trades: r.trades, wins: r.wins, losses: r.losses, kind: r.kind }]));
  window.__pnlTotal = { all: tot.all, paper: tot.paper, live: tot.live, trades: tot.trades, wins: tot.wins, losses: tot.losses, lines: tot.lines, kinds: [...tot.kinds], counted: n, of: keys.length, excluded: [...excluded], per };
  window.dispatchEvent(new CustomEvent("pnltotal", { detail: window.__pnlTotal }));
  const what = view.gmode === "paper" ? "paper trades" : view.gmode === "live" ? "real-money trades" : view.gmode === "all" ? "paper and real trades" : "trades as in each trader's tab";
  $("#lgc-total").title = tot.lines ? `Every trader's P&L added up: the sum of ${tot.lines} line${tot.lines === 1 ? "" : "s"} of the P&L graph (${what}), after fees. Click the figure to open the graph${n < keys.length ? `; left out: ${keys.filter((k) => excluded.has(k)).map((k) => WHO[k]).join(", ")}` : ""}` : "";
  // the dropdown: one switch per trader, with what its line stands at
  const body = $("#lgc-tpick-body");
  const byK = Object.fromEntries(rowsNow.map((r) => [r.k, r]));
  body.innerHTML =
    `<div class="lgc-tpick-head"><b>Count in the overall figure</b><span><button type="button" class="btn sm" data-tp="all">All</button><button type="button" class="btn sm" data-tp="none">None</button></span></div>` +
    keys.map((k) => {
      const r = byK[k];
      const v = r && r.end != null ? `<b class="${cls(r.end)}">${sgn(r.end)}</b>` : '<span class="dim">no trades</span>';
      return `<label class="lgc-tpick-row"><input type="checkbox" data-k="${k}" ${excluded.has(k) ? "" : "checked"}><i style="background:${COLORS[k]}"></i>${ICON[k]} ${WHO[k]}<span class="lgc-tpick-v">${v}</span></label>`;
    }).join("");
}
// a finished position's pop-up just showed: count it now, and fetch the latest figures straight away
window.addEventListener("positionfinished", () => {
  renderTotal();
  totKey = "";
  loadGraph();
});
function saveExcluded() {
  try { localStorage.setItem("lgcExcluded", JSON.stringify([...excluded])); } catch {}
}
$("#lgc-tpick-body").addEventListener("change", (e) => {
  const c = e.target.closest("input[data-k]");
  if (!c) return;
  if (c.checked) excluded.delete(c.dataset.k);
  else excluded.add(c.dataset.k);
  saveExcluded();
  renderTotal();
});
$("#lgc-tpick-body").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tp]");
  if (!b) return;
  e.preventDefault();
  excluded = b.dataset.tp === "all" ? new Set() : new Set(Object.keys(WHO));
  saveExcluded();
  renderTotal();
});
// a click anywhere else closes the dropdown
document.addEventListener("click", (e) => {
  const d = $("#lgc-tpick");
  if (d && d.open && !d.contains(e.target)) d.open = false;
});
// hovering a trader's name above the chart shows only its line too
$("#lgc-legend").addEventListener("mouseover", (e) => { const k = e.target.closest(".lgc-key[data-k]"); if (k) setFocus(k.dataset.k); });
$("#lgc-legend").addEventListener("mouseleave", () => setFocus(null));
setInterval(loadGraph, 15000);
// right after every 15-minute window closes, look again a few times: the P&L settles each trade from the bot's own feed within seconds of the close
function afterClose() {
  const WIN = 900_000;
  const next = (Math.floor(Date.now() / WIN) + 1) * WIN;
  for (const d of [2500, 5000, 9000, 16000, 30000]) setTimeout(() => { lastGraph = ""; loadGraph(); if (view.panel !== "graph") loadList(); }, next - Date.now() + d);
  setTimeout(afterClose, next - Date.now() + 1000);
}
afterClose();
// a trader's trades section switched between paper and real money (or a trader started or stopped): redraw from the same trades
window.addEventListener("sectionchange", () => { lastGraph = ""; loadGraph(); });
window.addEventListener("tradechange", () => { lastGraph = ""; setTimeout(loadGraph, 1500); });
$("#lgc-panel").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-panel]");
  if (!b || b.dataset.panel === view.panel) return;
  view.panel = b.dataset.panel;
  save();
  paintControls();
  if (view.panel === "graph") { lastGraph = ""; loadGraph(); } else loadList();
});
paintControls();
