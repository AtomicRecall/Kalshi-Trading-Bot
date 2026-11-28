// A trader's Live section (TRADERS tab), Chart view. Three layouts:
//  - One chart: one coin's live chart with what every trader is thinking drawn on it;
//  - Several charts: the same, for every coin you pick, side by side;
//  - Mega chart: every coin on one chart, each as how far it is above or below its own target (in %), with every trade marked.
// A coin chart has:
//  - the main chart: the coin's price, the target line of this 15-minute window, the projection (typical path, middle half, extremes), and a marker
//    for every buy, order and sale a trader made on this coin;
//  - under it, one lane per trader on the same time axis: green while it would buy, red while it says not now, amber while it waits, blue while it
//    already holds or is done for the window;
//  - move the mouse over either and the panel beside them says, for that moment, what each trader decided, why, and what it was waiting for.
import { nextStep, status, progress } from "/bots-simple.js";
const LW = window.LightweightCharts;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const etT = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const decFor = (p) => (p >= 100 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : 6);
const ALL_BOTS = [
  ["paper", "Default", "📝"],
  ["sniper", "Sniper", "🎯"],
  ["sniper2", "Sniper 2", "🎯"],
  ["spicy", "Spicy Sniper", "🌶️"],
  ["amalgam", "Amalgamation", "🧬"],
  ["gambler", "Default Gambler", "🎲"],
];
// the chart sits in one trader's tab and shows only that trader (mountBotsChart's "only"); the chart is rebuilt when another trader is picked
let BOTS = ALL_BOTS;
let ONLY = null;
const BOT_NAME = Object.fromEntries(ALL_BOTS.map(([k, n]) => [k, n]));
const COLOR = { go: "#0ac285", no: "rgba(240,97,109,.75)", wait: "rgba(242,179,61,.8)", held: "rgba(90,162,255,.8)", none: "rgba(135,147,160,.18)" };
// one colour per coin on the mega chart
const COIN_COLORS = ["#F7931A", "#8c8cff", "#14F195", "#e6e6e6", "#f4b728", "#00c1de", "#c2a633", "#f0b90b", "#ff5fa2", "#7fd1ff", "#b388ff", "#ff8a65"];
const WIN = 900_000;
const jget = async (u) => {
  const r = await fetch(u, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const chartOpts = (h) => ({
  autoSize: true,
  height: h,
  layout: { background: { type: "solid", color: cssv("--bg") }, textColor: cssv("--dim"), fontSize: 11 },
  grid: { vertLines: { color: "rgba(135,147,160,0.1)" }, horzLines: { color: "rgba(135,147,160,0.1)" } },
  rightPriceScale: { borderVisible: false },
  timeScale: { borderVisible: false, timeVisible: true, secondsVisible: true, rightOffset: 4, tickMarkFormatter: (t) => etT.format(new Date(t * 1000)) },
  localization: { timeFormatter: (t) => etT.format(new Date(t * 1000)) + " ET" },
  crosshair: { mode: LW.CrosshairMode.Normal },
});
// a coin's price since two minutes before this window: [{time, value}], one point per second
async function loadPoints(coin) {
  const from = Math.floor(Date.now() / WIN) * WIN - 120_000;
  const j = await jget(`/api/series?asset=${coin}&from=${from}&max=2000`);
  const seen = new Set();
  const pts = [];
  for (const [t, v] of j.points) {
    const s = Math.floor(t / 1000);
    if (seen.has(s) || !isFinite(v)) continue;
    seen.add(s);
    pts.push({ time: s, value: v });
  }
  return pts.sort((a, b) => a.time - b.time);
}
// the newer points after the last one we have
async function newPoints(coin, pts) {
  const last = pts[pts.length - 1].time;
  const j = await jget(`/api/series?asset=${coin}&from=${last * 1000 - 3000}&max=300`);
  const out = [];
  for (const [t, v] of j.points) {
    const s = Math.floor(t / 1000);
    if (s > (out.length ? out[out.length - 1].time : last) && isFinite(v)) out.push({ time: s, value: v });
  }
  return out;
}
const strikeOf = (s) => { const c = s && s.contract; return c ? (c.strikeGraph ?? (c.market && c.market.strike) ?? null) : null; };

// ---------- one coin's chart, its trader lanes and the "what each trader thinks" panel ----------
function coinPanel(host, coin, { compact = false, getLive }) {
  let dec = 2;
  let pts = [];
  let projTimes = [];
  let decisions = [];
  let strike = null;
  let strikeLine = null;
  let hoverT = null;
  let busy = false;
  let fresh = true;

  host.innerHTML = `<div class="bc-panel${compact ? " compact" : ""}">
    <div class="bc-ph small"><b class="bc-coin">${esc(coin)}</b> <span class="dim bc-info"></span>${compact ? `<button class="bt-chip bc-x" data-bc-remove="${esc(coin)}" title="Remove this chart">✕</button>` : ""}</div>
    <div class="bc-wrap"><div class="bc-charts"><div class="bc-main"></div><div class="bc-lanes-h small dim"></div><div class="bc-lanes"></div></div>${compact ? "" : '<div class="bc-side small"></div>'}</div></div>`;
  const $ = (s) => host.querySelector(s);

  const main = LW.createChart($(".bc-main"), chartOpts(compact ? 280 : 380));
  const price = main.addLineSeries({ color: "#F7931A", lineWidth: 2, priceLineVisible: false, lastValueVisible: true });
  const st = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
  const xhi = main.addLineSeries({ ...st, color: "rgba(240,97,109,.8)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
  const xlo = main.addLineSeries({ ...st, color: "rgba(240,97,109,.8)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
  const hi = main.addLineSeries({ ...st, color: "rgba(90,162,255,.55)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
  const lo = main.addLineSeries({ ...st, color: "rgba(90,162,255,.55)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
  const med = main.addLineSeries({ ...st, color: "#5aa2ff", lineWidth: 2, lineStyle: LW.LineStyle.Dashed });

  // the lanes: one histogram per trader, each in its own row of the pane
  const laneH = BOTS.length > 1 ? 130 : 36;
  $(".bc-lanes").style.height = laneH + "px";
  const lanes = LW.createChart($(".bc-lanes"), { ...chartOpts(laneH), rightPriceScale: { visible: false }, leftPriceScale: { visible: false }, grid: { vertLines: { visible: false }, horzLines: { visible: false } }, handleScroll: false, handleScale: false });
  lanes.timeScale().applyOptions({ visible: false });
  const laneSeries = BOTS.map(([k], i) => {
    const s = lanes.addHistogramSeries({ priceScaleId: "lane" + k, priceLineVisible: false, lastValueVisible: false, base: 0 });
    const row = 1 / BOTS.length;
    lanes.priceScale("lane" + k).applyOptions({ scaleMargins: { top: i * row + 0.02, bottom: 1 - (i + 1) * row + 0.02 }, visible: false });
    return s;
  });
  $(".bc-lanes-h").innerHTML = BOTS.map(([, n, ic]) => `<span>${ic} ${esc(n)}</span>`).join("");

  main.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r) lanes.timeScale().setVisibleLogicalRange(r); });
  let hoverSrc = null;
  const onMove = (src) => (param) => {
    if (param && param.time) { hoverT = param.time; hoverSrc = src; }
    else if (hoverSrc === src) { hoverT = null; hoverSrc = null; }
    paintSide();
  };
  main.subscribeCrosshairMove(onMove("main"));
  lanes.subscribeCrosshairMove(onMove("lanes"));

  function decisionAt(bot, t) {
    const ms = t * 1000;
    let best = null;
    for (const d of decisions) {
      if (d.kind !== "decision" || d.bot !== bot) continue;
      if (d.at <= ms + 999 && ms <= d.until + 1500) if (!best || d.at > best.at) best = d;
    }
    return best;
  }
  const laneColor = (d) => (!d ? COLOR.none : COLOR[status(d).cls] || COLOR.none);

  function paintLanes() {
    const times = pts.map((p) => p.time);
    BOTS.forEach(([k], i) => {
      const ds = decisions.filter((d) => d.kind === "decision" && d.bot === k).sort((a, b) => a.at - b.at);
      let j = -1;
      const data = times.map((t) => {
        const ms = t * 1000;
        while (j + 1 < ds.length && ds[j + 1].at <= ms + 999) j++;
        const d = j >= 0 && ms <= ds[j].until + 1500 ? ds[j] : null;
        return { time: t, value: 1, color: laneColor(d) };
      });
      if (i === 0) {
        const have = new Set(times);
        for (const t of projTimes) if (!have.has(t)) data.push({ time: t });
        data.sort((a, b) => a.time - b.time);
      }
      laneSeries[i].setData(data);
    });
    const r = main.timeScale().getVisibleLogicalRange();
    if (r) lanes.timeScale().setVisibleLogicalRange(r);
  }

  function paintMarkers() {
    const times = pts.map((p) => p.time);
    if (!times.length) return price.setMarkers([]);
    const snap = (ms) => {
      const t = Math.round(ms / 1000);
      let lo2 = 0, hi2 = times.length - 1;
      while (lo2 < hi2) { const m = (lo2 + hi2) >> 1; if (times[m] < t) lo2 = m + 1; else hi2 = m; }
      return Math.abs(times[lo2] - t) <= 5 ? times[lo2] : null;
    };
    const ms = [];
    for (const d of decisions) {
      const name = BOT_NAME[d.bot] || d.bot;
      const t = snap(d.at);
      if (t === null) continue;
      if (d.kind === "order") {
        const got = d.contracts > 0;
        ms.push({ time: t, position: got ? "belowBar" : "aboveBar", color: got ? COLOR.go : COLOR.no, shape: got ? "arrowUp" : "circle", text: `${name} ${got ? "bought " + d.contracts + " " + d.side : "order " + d.status}` });
      } else if (d.kind === "sell") {
        ms.push({ time: t, position: "aboveBar", color: d.pnlUsd >= 0 ? COLOR.go : COLOR.no, shape: "arrowDown", text: `${name} sold ${d.pnlUsd >= 0 ? "+" : "-"}$${Math.abs(d.pnlUsd).toFixed(2)}` });
      }
    }
    ms.sort((a, b) => a.time - b.time);
    price.setMarkers(ms);
  }

  function paintSide() {
    const el = $(".bc-side");
    const live = getLive();
    // several charts share one decision tree bar above them (mountBotsChart) instead of a side panel each
    if (!live || !el) return;
    const atT = hoverT && pts.length && hoverT <= pts[pts.length - 1].time ? hoverT : null;
    const head = atT ? `At <b>${etT.format(new Date(atT * 1000))}</b> ET` : `<b>Right now</b>${compact ? "" : ' <span class="dim">(move the mouse over the chart to go back in time)</span>'}`;
    const p = atT ? pts.find((x) => x.time === atT) : pts[pts.length - 1];
    const vs = p && strike != null ? ` · ${p.value >= strike ? '<b class="up">above</b>' : '<b class="down">below</b>'} the target by $${Math.abs(p.value - strike).toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}` : "";
    const rows = BOTS.map(([k, name, ic]) => {
      const bot = live.bots.find((b) => b.key === k);
      const r = atT ? decisionAt(k, atT) : bot && bot.plan.find((x) => x.asset === coin);
      if (!bot || !r) return `<div class="bc-row"><b>${ic} ${esc(name)}</b> <span class="dim">no decision recorded${atT ? " at that moment" : ""}</span></div>`;
      const s = status(r);
      const mode = bot.mode === "live" ? '<span class="lm live">REAL</span>' : bot.mode === "paper" ? '<span class="lm paper">PAPER</span>' : '<span class="bt-off">OFF</span>';
      return `<div class="bc-row ${s.cls}"><div><b>${ic} ${esc(name)}</b> ${mode} <span class="bt-pill ${s.cls}">${s.text}</span>${r.side ? ` <span class="${r.side === "YES" ? "up" : "down"}">${r.side}</span>` : ""}</div><div class="dim">${esc(r.reason)}</div><div class="bt-next"><span class="small">➜</span> ${esc(nextStep(bot, r))}</div></div>`;
    }).join("");
    const html = `<div class="bc-at">${head}${p ? ` · $${p.value.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}` : ""}${vs}</div>${rows}`;
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  async function loadSeries() {
    pts = await loadPoints(coin);
    if (pts.length) {
      dec = decFor(pts[pts.length - 1].value);
      const pf = { type: "price", precision: dec, minMove: Math.pow(10, -dec) };
      for (const s of [price, med, hi, lo, xhi, xlo]) s.applyOptions({ priceFormat: pf });
    }
    price.setData(pts);
  }
  async function tickSeries() {
    if (!pts.length) return loadSeries();
    for (const p of await newPoints(coin, pts)) { pts.push(p); price.update(p); }
  }
  async function tickState() {
    const s = await jget(`/api/state?asset=${coin}`);
    strike = strikeOf(s);
    if (strikeLine) { try { price.removePriceLine(strikeLine); } catch {} strikeLine = null; }
    if (strike != null) strikeLine = price.createPriceLine({ price: strike, color: "#f2b33d", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true, title: "target" });
    const pr = s.projection;
    const rows = pr && !pr.insufficient && pr.pts.length ? pr.pts.map((q) => ({ t: Math.floor(pr.issuedAt / 1000) + Math.round(q.s), q })).filter((x, i, a) => i === 0 || x.t > a[i - 1].t) : [];
    const ser = (f) => rows.map((x) => ({ time: x.t, value: f(x.q) }));
    med.setData(ser((q) => q.med));
    hi.setData(ser((q) => q.hi));
    lo.setData(ser((q) => q.lo));
    xhi.setData(ser((q) => q.xhi));
    xlo.setData(ser((q) => q.xlo));
    projTimes = rows.map((x) => x.t);
    const left = s.signal ? Math.round(s.signal.secondsToClose) : null;
    $(".bc-info").textContent = (left != null ? `window closes in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "") + (s.signal && s.signal.lean ? ` · the model leans ${s.signal.lean} ${Math.round(Math.max(s.signal.p, 1 - s.signal.p) * 100)}%` : "");
  }
  async function tickDecisions() {
    decisions = (await jget(`/api/bots/decisions?coin=${coin}&limit=1000${ONLY ? `&which=${ONLY}` : ""}`)).rows;
  }

  return {
    coin,
    async refresh() {
      if (busy) return;
      busy = true;
      const full = fresh;
      try {
        if (full) await loadSeries();
        else await tickSeries();
        await tickState();
        await tickDecisions();
        paintLanes();
        paintMarkers();
        paintSide();
        if (full) main.timeScale().fitContent();
        fresh = false;
      } catch {} finally { busy = false; }
    },
    paintSide,
    destroy() { try { main.remove(); lanes.remove(); } catch {} host.remove(); },
  };
}

// ---------- the mega chart: every coin on one chart, as % above or below its own target ----------
function megaPanel(host, { coins, getLive, onPick }) {
  host.innerHTML = `<div class="bc-panel mega">
    <div class="bc-ph small"><b>Every coin</b> <span class="dim">each line is how far that coin is above (+) or below (−) its own target for this window, in %. Above 0 = YES is winning, below 0 = NO is winning.</span></div>
    <div class="bc-wrap"><div class="bc-charts"><div class="bc-main mega-main"></div></div><div class="bc-side small mega-side"></div></div></div>`;
  const $ = (s) => host.querySelector(s);
  const chart = LW.createChart($(".mega-main"), chartOpts(520));
  const pf = { type: "custom", formatter: (v) => (v >= 0 ? "+" : "") + v.toFixed(3) + "%" };
  const per = {}; // coin -> { series, pts (raw), strike, color }
  coins.forEach((c, i) => {
    const color = COIN_COLORS[i % COIN_COLORS.length];
    const series = chart.addLineSeries({ color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, title: c, priceFormat: pf });
    per[c] = { series, pts: [], strike: null, color, hidden: false };
  });
  // every coin's target is 0 %
  if (coins.length) per[coins[0]].series.createPriceLine({ price: 0, color: "#f2b33d", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true, title: "target" });
  let hoverT = null;
  let busy = false;
  let fresh = true;
  let rows = []; // this trader's decisions, orders and sales (every coin), from /api/bots/decisions
  let secsLeft = null;
  chart.subscribeCrosshairMove((p) => { hoverT = p && p.time ? p.time : null; paintSide(); });

  const pct = (c, v) => { const s = per[c].strike; return s ? ((v - s) / s) * 100 : null; };
  // the line in % of the target; before the target is known (or before this window started) it starts from the first price instead
  function dataFor(c) {
    const { pts, strike } = per[c];
    const base = strike || (pts[0] && pts[0].value);
    return base ? pts.map((p) => ({ time: p.time, value: ((p.value - base) / base) * 100 })) : [];
  }
  function valueAt(c, t) {
    const pts = per[c].pts;
    if (!pts.length) return null;
    if (t == null) return pts[pts.length - 1].value;
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pts[m].time <= t) lo = m; else hi = m - 1; }
    return pts[lo].time <= t ? pts[lo].value : null;
  }
  // its decision about coin c at time t (seconds): the decision row that covered that moment
  function decisionAt(c, t) {
    const ms = t * 1000;
    let best = null;
    for (const d of rows) {
      if (d.kind !== "decision" || d.asset !== c) continue;
      if (d.at <= ms + 999 && ms <= d.until + 1500) if (!best || d.at > best.at) best = d;
    }
    return best;
  }
  function paintMarkers() {
    const by = {};
    for (const r of rows) {
      if (r.kind === "decision" || !per[r.asset]) continue;
      const t = Math.round(r.at / 1000);
      const pts = per[r.asset].pts;
      if (!pts.length || t < pts[0].time - 5) continue;
      // snap to that coin's nearest point
      let lo = 0, hi = pts.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m].time < t) lo = m + 1; else hi = m; }
      if (Math.abs(pts[lo].time - t) > 5) continue;
      const got = r.contracts > 0;
      (by[r.asset] ||= []).push(r.kind === "sell"
        ? { time: pts[lo].time, position: "aboveBar", color: r.pnlUsd >= 0 ? COLOR.go : COLOR.no, shape: "arrowDown", text: `${r.asset} sold ${r.pnlUsd >= 0 ? "+" : "-"}${Math.abs(r.pnlUsd).toFixed(2)}` }
        : got
          ? { time: pts[lo].time, position: "belowBar", color: COLOR.go, shape: "arrowUp", text: `${r.asset} bought ${r.contracts} ${r.side}` }
          : { time: pts[lo].time, position: "aboveBar", color: COLOR.no, shape: "circle", text: `${r.asset} order not filled` });
    }
    for (const c of coins) per[c].series.setMarkers((by[c] || []).sort((a, b) => a.time - b.time));
  }
  function paintSide() {
    const live = getLive();
    const atT = hoverT;
    const head = atT ? `At <b>${etT.format(new Date(atT * 1000))}</b> ET` : `<b>Right now</b>${secsLeft != null ? ` · window closes in ${Math.floor(secsLeft / 60)}:${String(secsLeft % 60).padStart(2, "0")}` : ""}`;
    const rows = coins.map((c) => {
      const v = valueAt(c, atT);
      const p = v == null ? null : pct(c, v);
      // the trader's decision about this coin: right now from its plan, or at the moment under the mouse from its decision log
      const bot = live && live.bots[0];
      const d = atT ? decisionAt(c, atT) : bot && bot.plan.find((x) => x.asset === c);
      const s = d ? status(d) : null;
      const who = d ? `<div class="mega-dec"><span class="bt-pill ${s.cls}">${s.text}</span>${d.side ? ` <span class="${d.side === "YES" ? "up" : "down"}">${d.side}</span>` : ""} <span class="dim" title="${esc(d.reason)}">${esc(d.reason)}</span></div>` : `<div class="dim">no decision recorded${atT ? " at that moment" : ""}</div>`;
      return `<div class="bc-row mega-row${per[c].hidden ? " off" : ""}" data-mega-coin="${esc(c)}" title="Click to hide or show this coin; double-click to open its own chart"><div><i class="mega-dot" style="background:${per[c].color}"></i> <b>${esc(c)}</b> ${p == null ? '<span class="dim">—</span>' : `<b class="${p >= 0 ? "up" : "down"}">${p >= 0 ? "+" : ""}${p.toFixed(3)}%</b> <span class="dim">${p >= 0 ? "YES" : "NO"} winning</span>`}</div>${who}</div>`;
    }).join("");
    const html = `<div class="bc-at">${head}</div>${rows}<div class="dim small">Click a coin to hide or show it · double-click to open its own chart.</div>`;
    const el = $(".mega-side");
    if (el.innerHTML !== html) el.innerHTML = html;
  }
  host.addEventListener("click", (e) => {
    const r = e.target.closest("[data-mega-coin]");
    if (!r) return;
    const c = r.dataset.megaCoin;
    per[c].hidden = !per[c].hidden;
    per[c].series.applyOptions({ visible: !per[c].hidden });
    paintSide();
  });
  host.addEventListener("dblclick", (e) => {
    const r = e.target.closest("[data-mega-coin]");
    if (r) onPick(r.dataset.megaCoin);
  });

  return {
    async refresh() {
      if (busy) return;
      busy = true;
      const full = fresh;
      try {
        await Promise.all(coins.map(async (c) => {
          const s = await jget(`/api/state?asset=${c}`).catch(() => null);
          const k = strikeOf(s);
          const changed = k !== per[c].strike;
          per[c].strike = k;
          if (s && s.signal && c === coins[0]) secsLeft = Math.round(s.signal.secondsToClose);
          // a new window: start again from two minutes before it
          const newWin = per[c].pts.length && per[c].pts[0].time * 1000 < Math.floor(Date.now() / WIN) * WIN - 180_000;
          if (full || newWin || !per[c].pts.length) {
            per[c].pts = await loadPoints(c);
            per[c].series.setData(dataFor(c));
          } else {
            const add = await newPoints(c, per[c].pts);
            per[c].pts.push(...add);
            if (changed || add.length) per[c].series.setData(dataFor(c));
          }
        }));
        rows = (await jget(`/api/bots/decisions?limit=1000${ONLY ? `&which=${ONLY}` : ""}`)).rows;
        paintMarkers();
        paintSide();
        if (full) chart.timeScale().fitContent();
        fresh = false;
      } catch {} finally { busy = false; }
    },
    paintSide,
    destroy() { try { chart.remove(); } catch {} host.remove(); },
  };
}

// ---------- the Chart view: picks the layout and the coins, and keeps the charts fed ----------
export function mountBotsChart(root, opts = {}) {
  ONLY = opts.only || null;
  BOTS = ONLY ? ALL_BOTS.filter(([k]) => k === ONLY) : ALL_BOTS;
  let live = null;
  let layout = store.get("bcLayout", "one"); // one | many | mega
  if (!["one", "many", "mega"].includes(layout)) layout = "one";
  let one = store.get("bcCoin", null) ?? (() => { try { return localStorage.getItem("btCoin"); } catch { return null; } })();
  let many = store.get("bcCoins", []);
  let panels = []; // what is on screen now
  let shown = ""; // the layout + coins those panels were built for
  let timer = null;

  root.innerHTML = `<div class="bc-bar small"><span class="seg" id="bc-layout"><button data-bc-layout="one">One chart</button><button data-bc-layout="many">Several charts</button><button data-bc-layout="mega">Mega chart (every coin)</button></span><span class="bc-coins"></span></div>
    <div class="bc-tree" hidden></div>
    <div class="bc-panels"></div>
    <div class="dim small bc-legend"></div>`;
  const $ = (s) => root.querySelector(s);
  const allCoins = () => (live ? [...new Set(live.bots.flatMap((b) => b.plan.map((r) => r.asset)))].filter((c) => c !== "ALL").sort() : []);

  function paintBar() {
    for (const b of root.querySelectorAll("[data-bc-layout]")) b.classList.toggle("on", b.dataset.bcLayout === layout);
    const coins = allCoins();
    let html = "";
    if (layout === "one") html = "Coin: " + coins.map((c) => `<button class="bt-chip pick${c === one ? " picked" : ""}" data-bc-coin="${esc(c)}">${esc(c)}</button>`).join("");
    else if (layout === "many") html = "Charts: " + coins.map((c) => `<button class="bt-chip pick${many.includes(c) ? " picked" : ""}" data-bc-coin="${esc(c)}" title="${many.includes(c) ? "Remove" : "Add"} ${esc(c)}">${many.includes(c) ? "✓ " : "+ "}${esc(c)}</button>`).join("") + ` <button class="bt-chip" data-bc-all>all</button>`;
    else html = `<span class="dim">${coins.length} coins on one chart</span>`;
    if ($(".bc-coins").innerHTML !== html) $(".bc-coins").innerHTML = html;
    $(".bc-legend").innerHTML = layout === "mega"
      ? "Markers: ▲ bought · ● order not filled · ▼ sold. On the right, its decision about every coin; move the mouse over the chart to see what it decided at that moment."
      : `Lanes: <b style="color:${COLOR.go}">■</b> would buy · <b style="color:${COLOR.no}">■</b> not now · <b style="color:${COLOR.wait}">■</b> waiting · <b style="color:${COLOR.held}">■</b> holds it / done this window. Markers on the price: ▲ bought, ● order not filled or skipped, ▼ sold. Move the mouse over the chart or the lanes to see what each trader thought at that moment.`;
  }

  // several charts: one bar above them with the trader's checks left to right and each shown coin at the step that stopped it
  function paintTree() {
    const el = $(".bc-tree");
    const bot = live && live.bots[0];
    el.hidden = layout !== "many" || !bot;
    if (el.hidden) return;
    const rows = bot.plan.filter((r) => many.includes(r.asset));
    const idx = new Map(bot.tree.map((st, i) => [st.id, i]));
    const last = bot.tree.length - 1;
    const steps = bot.tree.map((st, i) => {
      const here = rows.filter((r) => (r.step === "buy" ? last : idx.get(r.step) ?? 0) === i);
      const chips = here.map((r) => {
        const s = status(r);
        const p = progress(bot, r);
        return `<span class="bt-chip ${s.cls === "go" ? "buy" : s.cls}" title="${esc(r.asset)}: ${esc(r.reason)} (${p.passed} of ${p.total} checks)">${esc(r.asset)}${r.side ? ` <span class="${r.side === "YES" ? "up" : "down"}">${r.side}</span>` : ""}</span>`;
      }).join("");
      return `<div class="bc-tstep${i === last ? " buy" : ""}${here.length ? " has" : ""}"><div class="bc-tlabel">${esc(st.label)}</div><div class="bc-tchips">${chips}</div></div>`;
    }).join('<span class="bc-tarrow">›</span>');
    const html = `<div class="bc-th small"><b>Decision tree</b> <span class="dim">${esc(bot.name)}'s checks, left to right: each coin sits at the check that stopped it (hover it for why); coins at BUY passed every check.</span></div><div class="bc-tsteps">${steps}</div>`;
    if (el.__h !== html) { el.__h = html; el.innerHTML = html; }
  }

  function build() {
    paintTree();
    const coins = allCoins();
    if (!coins.length) return;
    if (!one || !coins.includes(one)) one = coins.includes("BTC") ? "BTC" : coins[0];
    many = many.filter((c) => coins.includes(c));
    if (!many.length) many = coins.slice(0, Math.min(4, coins.length));
    const want = layout === "one" ? [one] : layout === "many" ? many : coins;
    const key = layout + ":" + want.join(",");
    if (key === shown) return;
    shown = key;
    for (const p of panels) p.destroy();
    panels = [];
    const box = $(".bc-panels");
    box.className = "bc-panels" + (layout === "many" ? " grid" : "");
    const getLive = () => live;
    if (layout === "mega") {
      const host = document.createElement("div");
      box.appendChild(host);
      panels.push(megaPanel(host, { coins, getLive, onPick: (c) => { one = c; store.set("bcCoin", c); setLayout("one"); } }));
    } else {
      for (const c of want) {
        const host = document.createElement("div");
        box.appendChild(host);
        panels.push(coinPanel(host, c, { compact: layout === "many", getLive }));
      }
    }
    for (const p of panels) p.refresh();
  }
  function setLayout(l) {
    layout = l;
    store.set("bcLayout", l);
    paintTree();
    paintBar();
    build();
  }

  root.addEventListener("click", (e) => {
    const l = e.target.closest("[data-bc-layout]");
    if (l) return setLayout(l.dataset.bcLayout);
    const rm = e.target.closest("[data-bc-remove]");
    if (rm) {
      many = many.filter((c) => c !== rm.dataset.bcRemove);
      if (!many.length) many = [rm.dataset.bcRemove]; // at least one chart
      store.set("bcCoins", many);
      paintBar();
      return build();
    }
    if (e.target.closest("[data-bc-all]")) {
      many = allCoins();
      store.set("bcCoins", many);
      paintBar();
      return build();
    }
    const b = e.target.closest("[data-bc-coin]");
    if (!b) return;
    const c = b.dataset.bcCoin;
    if (layout === "one") {
      if (c === one) return;
      one = c;
      store.set("bcCoin", c);
    } else {
      many = many.includes(c) ? many.filter((x) => x !== c) : [...many, c];
      if (!many.length) many = [c];
      // keep them in the same order as the buttons
      const order = allCoins();
      many.sort((a, z) => order.indexOf(a) - order.indexOf(z));
      store.set("bcCoins", many);
    }
    paintBar();
    build();
  });

  return {
    update(data) {
      live = data;
      paintBar();
      build();
      if (!timer) {
        // refreshed every 2 s while it is on screen (not while another tab is showing); several charts take turns so they do not all ask at once
        timer = setInterval(() => {
          if (document.hidden || !root.offsetParent) return;
          panels.forEach((p, i) => setTimeout(() => p.refresh(), i * 150));
        }, 2000);
      }
      for (const p of panels) p.paintSide();
      paintTree();
    },
    destroy() {
      clearInterval(timer);
      timer = null;
      for (const p of panels) p.destroy();
      panels = [];
    },
  };
}
