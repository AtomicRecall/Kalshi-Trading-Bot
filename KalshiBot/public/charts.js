// CHARTS tab: open several graphs at once (any of the 15-minute assets), side by side, all live.
const LW = window.LightweightCharts;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const etShort = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: true });
const etFull = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const decFor = (p) => (p >= 100 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : 6);
const MAX_PANELS = 12;
const RANGE_MS = { "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000 };

const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

let assets = [];
let panels = load("chartsPanels", [{ id: "BTC" }, { id: "ETH" }]);
let cols = load("chartsCols", 2);
let range = load("chartsRange", "5m");
const live = new Map(); // id -> panel runtime
let started = false;
let timer = 0;

const title = (id) => id;

async function jget(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

function makePanel(id) {
  const root = document.createElement("section");
  root.className = "card cpanel";
  root.dataset.id = id;
  root.innerHTML = '<div class="cp-h"><b class="cp-t">' + esc(title(id)) + '</b> <span class="cp-px mono"></span> <span class="cp-sig small"></span> <span class="cp-info small dim"></span><button class="btn sm cp-x" title="Close this graph">✕</button></div><div class="cp-chart"></div>';
  $("#cg-grid").appendChild(root);
  const el = root.querySelector(".cp-chart");
  const chart = LW.createChart(el, {
    autoSize: true,
    layout: { background: { type: "solid", color: cssv("--bg") }, textColor: cssv("--dim"), fontSize: 11 },
    grid: { vertLines: { color: "rgba(135,147,160,0.12)" }, horzLines: { color: "rgba(135,147,160,0.12)" } },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, tickMarkFormatter: (t) => etShort.format(new Date(t * 1000)) },
    localization: { timeFormatter: (t) => etFull.format(new Date(t * 1000)) + " ET" },
    crosshair: { mode: LW.CrosshairMode.Normal },
  });
  const line = chart.addLineSeries({ color: "#58a6ff", lineWidth: 2, priceLineVisible: true, lastValueVisible: true });
  // every projection, as on the main chart: the typical path (blue dashed), the middle-half band (dotted), the extreme-volatility edges (red long-dashed),
  // and the projection frozen a minute or two ago (grey dashed) to compare with what really happened
  const st = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
  const ghost = chart.addLineSeries({ ...st, color: "rgba(135,147,160,.75)", lineWidth: 1, lineStyle: LW.LineStyle.Dashed });
  const xhi = chart.addLineSeries({ ...st, color: "rgba(240,97,109,.85)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
  const xlo = chart.addLineSeries({ ...st, color: "rgba(240,97,109,.85)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
  const hi = chart.addLineSeries({ ...st, color: "rgba(90,162,255,.6)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
  const lo = chart.addLineSeries({ ...st, color: "rgba(90,162,255,.6)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
  const proj = chart.addLineSeries({ ...st, color: "#5aa2ff", lineWidth: 2, lineStyle: LW.LineStyle.Dashed });
  const p = { id, root, chart, line, proj, hi, lo, xhi, xlo, ghost, strikeLine: null, lastT: 0, ahead: 0, dec: 2, busy: false };
  root.querySelector(".cp-x").addEventListener("click", () => removePanel(id));
  live.set(id, p);
  return p;
}

function fit(p) {
  try {
    const last = p.lastT || Math.floor(Date.now() / 1000);
    p.chart.timeScale().setVisibleRange({ from: last - RANGE_MS[range] / 1000, to: last + Math.max(120, p.ahead || 0) + 30 });
  } catch {}
}

async function loadSeries(p) {
  const since = Date.now() - RANGE_MS[range] - 60_000;
  const j = await jget("/api/series?asset=" + p.id + "&from=" + Math.floor(since) + "&max=1500");
  const pts = j.points;
  const seen = new Set();
  const data = [];
  for (const [t, v] of pts) {
    const s = Math.floor(t / 1000);
    if (seen.has(s) || !isFinite(v)) continue;
    seen.add(s);
    data.push({ time: s, value: v });
  }
  data.sort((a, b) => a.time - b.time);
  if (data.length) {
    p.dec = decFor(data[data.length - 1].value);
    p.line.applyOptions({ priceFormat: { type: "price", precision: p.dec, minMove: Math.pow(10, -p.dec) } });
    for (const k of ["proj", "hi", "lo", "xhi", "xlo", "ghost"]) p[k].applyOptions({ priceFormat: { type: "price", precision: p.dec, minMove: Math.pow(10, -p.dec) } });
  }
  p.line.setData(data);
  p.lastT = data.length ? data[data.length - 1].time : 0;
  fit(p);
  paintPrice(p, data.length ? data[data.length - 1].value : null);
}

function paintPrice(p, v) {
  const el = p.root.querySelector(".cp-px");
  if (v != null) el.textContent = "$" + v.toLocaleString("en-US", { minimumFractionDigits: p.dec, maximumFractionDigits: p.dec });
}

/** New points since the last one. */
async function tickSeries(p) {
  if (p.busy) return;
  p.busy = true;
  try {
    const j = await jget("/api/series?asset=" + p.id + "&from=" + (p.lastT * 1000 - 5_000) + "&max=500");
    for (const [t, v] of j.points) {
      const s = Math.floor(t / 1000);
      if (s >= p.lastT && isFinite(v)) { p.line.update({ time: s, value: v }); p.lastT = s; paintPrice(p, v); }
    }
  } catch {} finally { p.busy = false; }
}

/** The 15-minute line (target), the projected path and the call. */
async function tickState(p) {
  const sigEl = p.root.querySelector(".cp-sig");
  const infoEl = p.root.querySelector(".cp-info");
  try {
    const s = await jget("/api/state?asset=" + p.id);
    const c = s.contract;
    const strike = c && (c.strikeGraph ?? (c.market && c.market.strike));
    if (p.strikeLine) { try { p.line.removePriceLine(p.strikeLine); } catch {} p.strikeLine = null; }
    if (strike != null) p.strikeLine = p.line.createPriceLine({ price: strike, color: "#f2b33d", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true, title: "target" });
    const sg = s.signal;
    sigEl.innerHTML = sg && sg.lean ? '<b class="' + (sg.lean === "UP" ? "up" : "down") + '">' + sg.lean + " " + Math.round(Math.max(sg.p, 1 - sg.p) * 100) + "%</b>" : '<span class="dim">no call</span>';
    const left = sg ? sg.secondsToClose : null;
    infoEl.textContent = left != null ? "closes in " + Math.floor(left / 60) + ":" + String(Math.floor(left % 60)).padStart(2, "0") : "";
    const pr = s.projection;
    const pv = s.prevProjection;
    const at = (x) => (x && !x.insufficient && x.pts.length ? x.pts.map((q) => ({ time: Math.floor(x.issuedAt / 1000) + Math.round(q.s), med: q.med, lo: q.lo, hi: q.hi, xlo: q.xlo, xhi: q.xhi })) : []);
    setBand(p, at(pr), at(pv).map((q) => ({ time: q.time, value: q.med })));
    if (pr && !pr.insufficient && pr.stress && pr.stress > 1.15) infoEl.textContent += " · volatility " + pr.stress.toFixed(1) + "× normal";
  } catch {}
}

/** Draw every projection series for one panel (rows already in time order). */
function setBand(p, rows, ghostRows) {
  const clean = (f) => rows.map((q) => ({ time: q.time, value: f(q) })).filter((q, i, a) => isFinite(q.value) && (i === 0 || q.time > a[i - 1].time));
  p.proj.setData(clean((q) => q.med));
  p.hi.setData(clean((q) => q.hi));
  p.lo.setData(clean((q) => q.lo));
  p.xhi.setData(clean((q) => q.xhi));
  p.xlo.setData(clean((q) => q.xlo));
  p.ghost.setData(ghostRows.filter((q, i, a) => i === 0 || q.time > a[i - 1].time));
  const end = rows.length ? rows[rows.length - 1].time : 0;
  const ahead = end && p.lastT ? Math.max(0, end - p.lastT) : 0;
  if (Math.abs(ahead - (p.ahead || 0)) > 20) { p.ahead = ahead; fit(p); } // keep the whole projection in view
}

async function openPanel(id) {
  const p = makePanel(id);
  try { await loadSeries(p); } catch {}
  tickState(p);
}

function removePanel(id) {
  const p = live.get(id);
  if (p) { try { p.chart.remove(); } catch {} p.root.remove(); live.delete(id); }
  panels = panels.filter((x) => x.id !== id);
  save("chartsPanels", panels);
  paintBar();
}

function paintBar() {
  const used = new Set(panels.map((p) => p.id));
  const opts = [...assets.map((a) => [a.symbol, a.symbol + " · " + a.name])].filter(([v]) => !used.has(v));
  $("#cg-add").innerHTML = '<option value="">+ Add a graph…</option>' + opts.map(([v, l]) => '<option value="' + v + '">' + esc(l) + "</option>").join("");
  $("#cg-add").disabled = panels.length >= MAX_PANELS || !opts.length;
  $("#cg-cols").value = String(cols);
  $("#cg-range").value = range;
  $("#cg-count").textContent = panels.length + " of " + MAX_PANELS + " graphs open";
  $("#cg-grid").style.gridTemplateColumns = "repeat(" + cols + ", minmax(0, 1fr))";
  $("#cg-empty").hidden = panels.length > 0;
}

async function start() {
  if (started) return;
  started = true;
  try { assets = (await jget("/api/assets")).assets; } catch {}
  panels = panels.filter((p) => assets.some((a) => a.symbol === p.id)).slice(0, MAX_PANELS);
  paintBar();
  for (const p of panels) await openPanel(p.id);
  timer = setInterval(() => {
    if ($("#view-charts").hidden) return;
    for (const p of live.values()) tickSeries(p);
  }, 2000);
  setInterval(() => { if (!$("#view-charts").hidden) for (const p of live.values()) tickState(p); }, 4000);
}

$("#cg-add").addEventListener("change", async (e) => {
  const id = e.target.value;
  if (!id || panels.length >= MAX_PANELS) return;
  panels.push({ id });
  save("chartsPanels", panels);
  paintBar();
  await openPanel(id);
});
$("#cg-cols").addEventListener("change", (e) => { cols = Number(e.target.value); save("chartsCols", cols); paintBar(); for (const p of live.values()) setTimeout(() => p.chart.applyOptions({ autoSize: true }), 50); });
$("#cg-range").addEventListener("change", async (e) => { range = e.target.value; save("chartsRange", range); for (const p of live.values()) { try { await loadSeries(p); } catch {} } });
$("#cg-all").addEventListener("click", async () => {
  for (const a of assets) {
    if (panels.length >= MAX_PANELS) break;
    if (panels.some((p) => p.id === a.symbol)) continue;
    panels.push({ id: a.symbol });
    await openPanel(a.symbol);
  }
  save("chartsPanels", panels);
  paintBar();
});
$("#cg-clear").addEventListener("click", () => { for (const p of [...panels]) removePanel(p.id); });

window.addEventListener("tabchange", (e) => {
  if (e.detail === "charts") {
    start();
    setTimeout(() => { for (const p of live.values()) { p.chart.applyOptions({ autoSize: true }); fit(p); } }, 60);
  }
});
if (new URLSearchParams(location.search).get("tab") === "charts") start();
