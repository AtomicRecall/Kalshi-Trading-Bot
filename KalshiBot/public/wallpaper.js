// Wallpaper mode: the whole screen (the browser goes fullscreen) shows only what matters at a glance, blown up to fill it:
// the time left in this 15-minute window, the clock, every trader's P&L added up, each trader's balance, P&L and starting amount, every open
// position, and a slideshow (a new slide every 12 s): the P&L graph (every trader's running P&L and all of them added up), then every coin's
// 15-minute chart with the model's prediction lines.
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
const MAX_TILES = 12;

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
  <div class="wp-main">
    <div class="wp-chartbox">
      <div class="wp-ch-h">
        <b class="wp-ch-coin" id="wp-ch-coin">—</b>
        <span class="wp-ch-price mono" id="wp-ch-price"></span>
        <span class="wp-ch-vs" id="wp-ch-vs"></span>
        <span class="wp-ch-lean" id="wp-ch-lean"></span>
        <span class="wp-ch-dots" id="wp-ch-dots" title="The P&amp;L graph, then every coin in turn (← → to step)"></span>
      </div>
      <div class="wp-ch-mine" id="wp-ch-mine"></div>
      <div class="wp-pnl-keys" id="wp-pnl-keys"></div>
      <div class="wp-ch-area"><div class="wp-chart" id="wp-chart"></div><div class="wp-chart" id="wp-pnl-chart"></div><div class="wp-ch-key"><span class="k-price">━ price</span><span class="k-target">┅ target</span><span class="k-med">╍ predicted path</span><span class="k-mid">┈ middle half</span><span class="k-ext">╌ extremes</span></div></div>
      <div class="wp-ch-prog"><i id="wp-ch-prog"></i></div>
    </div>
    <div class="wp-poscol">
      <div class="wp-pos-h"><span class="wp-label">OPEN POSITIONS</span> <span id="wp-pos-count" class="wp-count"></span></div>
      <div class="wp-pos" id="wp-pos"></div>
    </div>
  </div>`;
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

// is the paper balance one account the traders share? (the TRADERS tab's "shared paper balance" switch), and which traders were kept out of it
let paperShared = false;
let paperSolo = [];
async function loadPaperShared() {
  try {
    const r = await fetch("/api/paper/state", { cache: "no-store" });
    if (!r.ok) return;
    const st = (await r.json()).start || {};
    const was = paperShared + ":" + paperSolo.join();
    paperShared = !!st.shared;
    paperSolo = Array.isArray(st.solo) ? st.solo : [];
    if (was !== paperShared + ":" + paperSolo.join() && on) paintTraders();
  } catch {}
}
setInterval(() => {
  if (on) void loadPaperShared();
}, 30_000);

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
    const start = ac && ac.startUsd != null ? ac.startUsd : null;
    // an account it shares with other traders (the shared paper balance, or the one real Kalshi account): the account's change is everyone's,
    // so its P&L is its own trades only (the figure its line on the P&L graph ends at)
    const shared = !!ac && ((mode === "live" && !s.ownAccount) || (mode !== "live" && paperShared && !paperSolo.includes(k)));
    const own = total && total.per ? total.per[k] : null;
    let pnl, pct, sub;
    if (shared) {
      pnl = own ? own.pnl : null;
      pct = null;
      const rec = own && own.trades ? `${own.wins}W–${own.losses}L` : "no trades yet";
      sub = `${rec} · shared balance${open ? ` · ${open} open` : ""}`;
    } else {
      // its own account: what its total is now against the amount it started with (what its trades made or lost after fees)
      pnl = ac ? (start != null ? ac.equityUsd - start : ac.realizedUsd ?? null) : null;
      pct = start && pnl != null ? (pnl / start) * 100 : null;
      sub = ac ? `${start != null ? `started at ${usd(start)}` : `total ${usd(ac.equityUsd)}`}${open ? ` · ${open} open` : ""}` : s ? "no account" : "loading…";
    }
    const pnlTxt = pnl == null ? "" : `<div class="wp-tr-pnl mono ${cls(pnl)}">${esc(sgn(pnl))}${pct != null ? ` <small>${pnl >= 0 ? "+" : "-"}${Math.abs(pct).toFixed(1)}%</small>` : ""}</div>`;
    return `<div class="wp-tr${running ? "" : " off"}${pnlGraph.focused() === k ? " focus" : ""}" data-k="${k}" title="Show ${esc(name)}'s P&L line"><div class="wp-tr-h"><span class="wp-tr-name">${icon} ${esc(name)}</span>${badge}</div><div class="wp-tr-bal mono">${esc(bal)}</div>${pnlTxt}<div class="wp-tr-sub">${esc(sub)}</div></div>`;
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
    return `<div class="wp-p ${st}" data-asset="${esc(p.asset)}" title="Show the ${esc(p.asset)} chart">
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
    el.style.setProperty("--wp-cols", c <= 3 ? "1" : "2");
    el.style.setProperty("--wp-ps", String(c <= 1 ? 0.95 : c <= 2 ? 0.78 : 0.62));
    // past 3, each tile turns sideways (the coin on the left, the figures on the right) in two columns, so up to 12 still fit
    el.classList.toggle("compact", c > 3);
    el.style.setProperty("--wp-cs", String(c <= 6 ? 1 : c <= 8 ? 0.92 : 0.78));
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
  if (on) {
    paintTotal();
    // with a shared balance the cards show each trader's own figure, which comes with the overall one
    paintTraders();
    // a trader taken out of (or put back into) the overall figure: the graph follows
    pnlGraph.paint();
    slides.pnlHead();
  }
});
window.addEventListener("pnllines", () => {
  if (on) pnlGraph.paint();
});
setInterval(() => {
  if (on) paintClock();
}, 1000);

// ---- the chart slideshow: one coin at a time, its price in this window, the target, and the model's projection to the close
const LW = window.LightweightCharts;
const SLIDE_MS = 12_000;
// a slide picked by a click (a position, a trader, a dot) stays up this long before the slideshow moves on
const PICKED_MS = 45_000;
// the slideshow's first slide: the P&L graph
const PNL = "P&L";
const decFor = (p) => (p >= 100 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : 6);
const etT = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: true });
const jget = async (u) => {
  const r = await fetch(u, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const slides = (() => {
  let coins = [];
  let idx = 0;
  let chart = null;
  let ser = null;
  let targetLine = null;
  let coin = null;
  let pts = [];
  let state = null;
  let dec = 2;
  let slideAt = 0;
  let dur = SLIDE_MS;
  let timers = [];
  let gen = 0;

  function build() {
    if (chart || !LW) return;
    const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const fs = Math.max(11, Math.round(Math.min(innerWidth, innerHeight) * 0.015));
    chart = LW.createChart($("#wp-chart"), {
      autoSize: true,
      layout: { background: { type: "solid", color: css("--card") }, textColor: css("--dim"), fontSize: fs },
      grid: { vertLines: { color: "rgba(135,147,160,0.08)" }, horzLines: { color: "rgba(135,147,160,0.08)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 2, tickMarkFormatter: (t) => etT.format(new Date(t * 1000)) },
      crosshair: { vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
      handleScroll: false,
      handleScale: false,
    });
    const st = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    ser = {
      xhi: chart.addLineSeries({ ...st, color: "rgba(240,97,109,.75)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed }),
      xlo: chart.addLineSeries({ ...st, color: "rgba(240,97,109,.75)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed }),
      hi: chart.addLineSeries({ ...st, color: "rgba(90,162,255,.6)", lineWidth: 2, lineStyle: LW.LineStyle.Dotted }),
      lo: chart.addLineSeries({ ...st, color: "rgba(90,162,255,.6)", lineWidth: 2, lineStyle: LW.LineStyle.Dotted }),
      med: chart.addLineSeries({ ...st, color: "#5aa2ff", lineWidth: 3, lineStyle: LW.LineStyle.Dashed }),
      price: chart.addLineSeries({ color: "#F7931A", lineWidth: 3, priceLineVisible: false, lastValueVisible: true }),
    };
  }

  // a coin's price since two minutes before this window, one point per second
  async function loadPoints(c) {
    const from = Math.floor(Date.now() / WIN) * WIN - 120_000;
    const j = await jget(`/api/series?asset=${encodeURIComponent(c)}&from=${from}&max=2000`);
    const seen = new Set();
    const out = [];
    for (const [t, v] of j.points) {
      const sec = Math.floor(t / 1000);
      if (seen.has(sec) || !isFinite(v)) continue;
      seen.add(sec);
      out.push({ time: sec, value: v });
    }
    return out.sort((a, b) => a.time - b.time);
  }
  const strikeOf = (s) => { const c = s && s.contract; return c ? (c.strikeGraph ?? (c.market && c.market.strike) ?? null) : null; };
  function projRows(s) {
    const pr = s && s.projection;
    if (!pr || pr.insufficient || !pr.pts || !pr.pts.length) return [];
    return pr.pts.map((q) => ({ t: Math.floor(pr.issuedAt / 1000) + Math.round(q.s), q })).filter((x, i, a) => i === 0 || x.t > a[i - 1].t);
  }

  function paintLines(fit) {
    if (!chart) return;
    const pf = pts.length ? { type: "price", precision: dec, minMove: Math.pow(10, -dec) } : null;
    if (pf) for (const k in ser) ser[k].applyOptions({ priceFormat: pf });
    ser.price.setData(pts);
    // the projection starts where the price is now, so it is never drawn over the price already seen
    const lastT = pts.length ? pts[pts.length - 1].time : 0;
    const rows = projRows(state).filter((x) => x.t >= lastT);
    const line = (f) => rows.map((x) => ({ time: x.t, value: f(x.q) }));
    ser.med.setData(line((q) => q.med));
    ser.hi.setData(line((q) => q.hi));
    ser.lo.setData(line((q) => q.lo));
    ser.xhi.setData(line((q) => q.xhi));
    ser.xlo.setData(line((q) => q.xlo));
    const strike = strikeOf(state);
    if (targetLine) { try { ser.price.removePriceLine(targetLine); } catch {} targetLine = null; }
    if (strike != null) targetLine = ser.price.createPriceLine({ price: strike, color: "#f2b33d", lineWidth: 2, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true, title: "target" });
    if (fit) chart.timeScale().fitContent();
  }

  function paintHead() {
    const last = pts[pts.length - 1];
    const strike = strikeOf(state);
    $("#wp-ch-coin").textContent = coin || "—";
    $("#wp-ch-price").className = "wp-ch-price mono";
    $("#wp-ch-price").textContent = last ? "$" + last.value.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }) : "";
    const vs = $("#wp-ch-vs");
    if (last && strike != null) {
      const up = last.value >= strike;
      vs.className = "wp-ch-vs " + (up ? "up" : "down");
      vs.textContent = `${up ? "▲ above" : "▼ below"} the target by $${Math.abs(last.value - strike).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
    } else vs.textContent = "";
    const sig = state && state.signal;
    const lean = $("#wp-ch-lean");
    if (sig && sig.lean) {
      lean.className = "wp-ch-lean " + (sig.lean === "UP" ? "up" : sig.lean === "DOWN" ? "down" : "dim");
      // the model's chance it ends above the target, and the side it thinks is worth buying at these prices (it can be the less likely one, when cheap)
      lean.textContent = `${Math.round(sig.p * 100)}% chance UP · best buy ${sig.side || (sig.lean === "UP" ? "YES" : "NO")}`;
    } else {
      lean.className = "wp-ch-lean dim";
      lean.textContent = state && state.projection && state.projection.insufficient ? "no prediction yet" : "";
    }
    // our open positions on this coin
    const mine = [];
    for (const [k, icon, name] of TRADERS) for (const p of (states[k] && states[k].positions) || []) {
      if (p.phase !== "open" || p.asset !== coin) continue;
      mine.push(`<span class="wp-ch-pos"><span class="${p.side === "YES" ? "up" : "down"}">${p.side === "YES" ? "▲" : "▼"} ${esc(p.side)}</span> ×${Math.round(p.contracts * 100) / 100} @ ${cents(p.avgPrice)} <span class="dim">${icon} ${esc(name)}</span></span>`);
    }
    $("#wp-ch-mine").innerHTML = mine.length ? mine.join("") : `<span class="dim">no position on ${esc(coin || "")} · YES wins if it ends above the target</span>`;
    paintDots();
  }
  // one dot per slide: the P&L graph (a square), then each coin
  function paintDots() {
    $("#wp-ch-dots").innerHTML = [PNL, ...coins].map((c, i) => `<i class="${i === idx ? "on" : ""}${c === PNL ? " pnl" : ""}" data-i="${i}" title="${esc(c)}"></i>`).join("");
  }
  // the P&L slide's heading: the overall figure, its trades, and which traders it adds up
  function pnlHead() {
    if (coin !== null || !$("#wallpaper .wp-chartbox.pnl")) return;
    const t = total;
    // one trader picked: its own figure, the other lines faded
    const fk = pnlGraph.focused();
    if (fk) {
      const tr = TRADERS.find(([k]) => k === fk) || [fk, "", fk];
      const l = (window.__pnlLines || []).find((x) => x.k === fk);
      const v = l && l.pts.length ? l.pts[l.pts.length - 1].value : null;
      $("#wp-ch-coin").textContent = `${tr[1]} ${tr[2]}`;
      const pr = $("#wp-ch-price");
      pr.className = "wp-ch-price mono " + (v == null ? "dim" : cls(v));
      pr.textContent = v == null ? "—" : sgn(v);
      const vs = $("#wp-ch-vs");
      vs.className = "wp-ch-vs dim";
      vs.textContent = v == null ? "no settled trades yet" : `its P&L · ${l.pts.length} windows traded · click it again for all traders`;
      return;
    }
    $("#wp-ch-coin").textContent = "P&L";
    const pr = $("#wp-ch-price");
    pr.className = "wp-ch-price mono " + (t && t.lines ? cls(t.all) : "dim");
    pr.textContent = t && t.lines ? sgn(t.all) : "—";
    const vs = $("#wp-ch-vs");
    vs.className = "wp-ch-vs dim";
    vs.textContent = t && t.lines ? `${t.counted < t.of ? `${t.counted} of ${t.of} traders` : "all traders"} added up · ${t.trades} trades · ${t.wins}W–${t.losses}L` : "no settled trades yet";
  }
  const setPnl = (yes) => root.querySelector(".wp-chartbox").classList.toggle("pnl", yes);

  // picked: shown because of a click, so it stays longer; trader: on the P&L slide, the one line to pick out
  async function show(i, picked = false, trader = null) {
    const list = [PNL, ...coins];
    idx = ((i % list.length) + list.length) % list.length;
    const g = ++gen;
    const c = list[idx];
    slideAt = Date.now();
    dur = picked ? PICKED_MS : SLIDE_MS;
    pnlGraph.focus(c === PNL ? trader : null);
    paintTraders();
    // the P&L slide: every trader's running P&L and all of them added up
    if (c === PNL) {
      coin = null;
      pts = [];
      setPnl(true);
      pnlGraph.show();
      pnlHead();
      paintDots();
      return;
    }
    try {
      const [p, s] = await Promise.all([loadPoints(c), jget(`/api/state?asset=${encodeURIComponent(c)}`)]);
      if (g !== gen || !on) return;
      setPnl(false);
      coin = c;
      pts = p;
      state = s;
      dec = pts.length ? decFor(pts[pts.length - 1].value) : 2;
      paintLines(true);
      paintHead();
    } catch {}
  }
  // the shown coin: new prices every 2 s, a fresh projection every 6 s
  async function tick() {
    if (!on || !coin || !pts.length) return;
    const g = gen;
    try {
      const last = pts[pts.length - 1].time;
      // a new 15-minute window started: load the coin again from the start of it
      if (Math.floor(Date.now() / WIN) * WIN - 120_000 > pts[0].time * 1000 + 60_000) return void show(idx);
      const j = await jget(`/api/series?asset=${encodeURIComponent(coin)}&from=${last * 1000 - 3000}&max=300`);
      if (g !== gen) return;
      for (const [t, v] of j.points) {
        const sec = Math.floor(t / 1000);
        if (sec > pts[pts.length - 1].time && isFinite(v)) pts.push({ time: sec, value: v });
      }
      paintLines(false);
      paintHead();
    } catch {}
  }
  async function tickState() {
    if (!on || !coin) return;
    const g = gen;
    try {
      const s = await jget(`/api/state?asset=${encodeURIComponent(coin)}`);
      if (g !== gen) return;
      state = s;
      paintLines(false);
      paintHead();
    } catch {}
  }
  function progress() {
    const el = $("#wp-ch-prog");
    if (el) el.style.width = `${Math.min(100, ((Date.now() - slideAt) / dur) * 100).toFixed(1)}%`;
    if (Date.now() - slideAt >= dur) void show(idx + 1);
  }

  $("#wp-ch-dots").addEventListener("click", (e) => {
    const d = e.target.closest("[data-i]");
    if (d) void show(Number(d.dataset.i), true);
  });

  return {
    async start() {
      build();
      if (!coins.length) {
        try { coins = (await jget("/api/assets")).assets.map((a) => a.symbol); } catch { coins = []; }
      }
      if (!on) return;
      // start on a coin we hold, if any (slide 0 is the P&L graph)
      const held = coins.findIndex((c) => TRADERS.some(([k]) => ((states[k] && states[k].positions) || []).some((p) => p.phase === "open" && p.asset === c)));
      await show(held >= 0 ? held + 1 : idx);
      timers.forEach(clearInterval);
      timers = [setInterval(tick, 2000), setInterval(tickState, 6000), setInterval(progress, 200)];
    },
    stop() {
      timers.forEach(clearInterval);
      timers = [];
      gen++;
    },
    step(d) {
      void show(idx + d);
    },
    // a position clicked: its coin's chart
    coin(c) {
      const i = coins.indexOf(c);
      if (i >= 0) void show(i + 1, true);
    },
    // a trader clicked: the P&L graph with only its line picked out; the same trader again shows them all
    trader(k) {
      const again = coin === null && pnlGraph.focused() === k;
      void show(0, true, again ? null : k);
    },
    pnlHead,
  };
})();

// ---- the P&L graph: each counted trader's running P&L (its colour, as on the TRADERS tab's graph) and all of them added up (the bold line)
const pnlGraph = (() => {
  let chart = null;
  let overall = null;
  const lines = {};
  let zero = null;
  let lastKey = "";
  let focusK = null;
  // a colour faded right back, for the lines that are not the picked trader's
  const fade = (c, a) => (/^#[0-9a-f]{6}$/i.test(c) ? `rgba(${parseInt(c.slice(1, 3), 16)},${parseInt(c.slice(3, 5), 16)},${parseInt(c.slice(5, 7), 16)},${a})` : c);
  const dayT = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
  function build() {
    if (chart || !LW) return;
    const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    const fs = Math.max(10, Math.round(Math.min(innerWidth, innerHeight) * 0.013));
    chart = LW.createChart($("#wp-pnl-chart"), {
      autoSize: true,
      layout: { background: { type: "solid", color: css("--card") }, textColor: css("--dim"), fontSize: fs },
      grid: { vertLines: { visible: false }, horzLines: { color: "rgba(135,147,160,0.08)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } },
      // dates for days, clock times within a day (Eastern time, like Kalshi)
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 1, tickMarkFormatter: (t, type) => (type <= 2 ? dayT : etT).format(new Date(t * 1000)) },
      crosshair: { vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
      handleScroll: false,
      handleScale: false,
    });
    const money = { type: "custom", minMove: 0.01, formatter: (v) => sgn(v) };
    for (const [k] of TRADERS) lines[k] = chart.addLineSeries({ lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, priceFormat: money });
    overall = chart.addLineSeries({ color: css("--text") || "#e7eaee", lineWidth: 4, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false, priceFormat: money });
    zero = overall.createPriceLine({ price: 0, color: "rgba(135,147,160,0.45)", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: false });
  }
  function paint() {
    if (!chart) return;
    const all = window.__pnlLines || [];
    const excluded = new Set((total && total.excluded) || []);
    const shown = all.filter((l) => !excluded.has(l.k) && l.pts.length);
    const key = JSON.stringify([shown.map((l) => [l.k, l.color, l.pts]), [...excluded], focusK]);
    if (key === lastKey) return;
    lastKey = key;
    // the picked trader is drawn even when it is left out of the overall figure
    const picked = focusK ? all.find((x) => x.k === focusK && x.pts.length) : null;
    for (const [k] of TRADERS) {
      const l = shown.find((x) => x.k === k) || (picked && picked.k === k ? picked : null);
      const hi = focusK === k;
      lines[k].applyOptions({ color: !l ? "transparent" : focusK && !hi ? fade(l.color, 0.16) : l.color, lineWidth: hi ? 5 : focusK ? 1 : 2, lastValueVisible: hi });
      lines[k].setData(l ? l.pts : []);
    }
    overall.applyOptions({ color: focusK ? fade("#e7eaee", 0.2) : getComputedStyle(document.documentElement).getPropertyValue("--text").trim() || "#e7eaee", lineWidth: focusK ? 2 : 4, lastValueVisible: !focusK });
    // all of them added up: at every window any of them traded, each trader's total so far (0 before its first trade)
    const times = [...new Set(shown.flatMap((l) => l.pts.map((p) => p.time)))].sort((a, b) => a - b);
    const at = shown.map(() => 0);
    const cur = shown.map(() => 0);
    const sum = times.map((t) => {
      shown.forEach((l, i) => {
        while (at[i] < l.pts.length && l.pts[at[i]].time <= t) cur[i] = l.pts[at[i]++].value;
      });
      return { time: t, value: Math.round(cur.reduce((a, b) => a + b, 0) * 100) / 100 };
    });
    overall.setData(sum);
    chart.timeScale().fitContent();
    // the key: the bold line, then each trader on the graph with where its line ends
    const end = (pts) => (pts.length ? pts[pts.length - 1].value : 0);
    const chip = (k, color, label, v, bold) => `<span class="wp-pk${bold ? " all" : ""}${focusK && k !== focusK ? " faded" : ""}${k === focusK ? " on" : ""}" data-k="${k}"><i style="background:${color}"></i>${esc(label)} <b class="${cls(v)}">${esc(sgn(v))}</b></span>`;
    const keyed = picked && !shown.includes(picked) ? [...shown, picked] : shown;
    $("#wp-pnl-keys").innerHTML = keyed.length
      ? chip("", "var(--text)", "All", sum.length ? sum[sum.length - 1].value : 0, true) + keyed.map((l) => chip(l.k, l.color, `${l.icon} ${l.name}`, end(l.pts), false)).join("")
      : "";
  }
  return {
    show() {
      build();
      lastKey = "";
      paint();
      // not loaded yet (or never): ask the page for them
      if (!window.__pnlLines && window.__reloadPnlLines) window.__reloadPnlLines();
    },
    paint,
    focus(k) {
      if (focusK === k) return;
      focusK = k;
      paint();
    },
    focused: () => focusK,
  };
})();

// clicking a position tile shows its coin's chart; clicking a trader (a card, or its name in the graph's key) picks out its P&L line
$("#wp-pos").addEventListener("click", (e) => {
  const t = e.target.closest("[data-asset]");
  if (t) slides.coin(t.dataset.asset);
});
$("#wp-traders").addEventListener("click", (e) => {
  const t = e.target.closest("[data-k]");
  if (t) slides.trader(t.dataset.k);
});
$("#wp-pnl-keys").addEventListener("click", (e) => {
  const t = e.target.closest("[data-k]");
  if (!t) return;
  if (t.dataset.k) slides.trader(t.dataset.k);
  else if (pnlGraph.focused()) slides.trader(pnlGraph.focused());
});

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
  void loadPaperShared();
  pnlGraph.show();
  void slides.start();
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
  slides.stop();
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
// a double-click on empty space leaves; on the things that can be clicked it does not (two quick clicks there are just clicks)
root.addEventListener("dblclick", (e) => {
  if (!e.target.closest("[data-k], [data-asset], [data-i]")) leave();
});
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
  if (on && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
    e.preventDefault();
    slides.step(e.key === "ArrowRight" ? 1 : -1);
    return;
  }
  if (typing || document.querySelector("dialog[open]")) return;
  if (e.key === "w" || e.key === "W") {
    e.preventDefault();
    toggle();
  }
});

document.getElementById("wp-btn")?.addEventListener("click", () => void enter());
