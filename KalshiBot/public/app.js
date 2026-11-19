// Dashboard: renders server snapshots and mirrors the Kalshi BTC chart with incremental updates.
import { planUpdate, toChartPoints } from "./chartstate.js";
const LW = window.LightweightCharts;
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
let ASSET = (location.hash.slice(1) || "").toUpperCase();
let DEC = 2; // price decimals, adapted to the asset (BTC 2, XRP 4, DOGE 6)
const decFor = (p) => (p >= 100 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : 6);
const TITLE = () => `Kalshi ${ASSET} Analyzer`;
const usd = (x, d = DEC) => (x == null || !isFinite(x) ? "—" : "$" + x.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (p, d = 1) => (p == null || !isFinite(p) ? "N/A" : (p * 100).toFixed(d) + "%");
const pp = (x) => (x == null || !isFinite(x) ? "N/A" : (x >= 0 ? "+" : "") + x.toFixed(1) + " pp");
const num = (x, d = 3) => (x == null || !isFinite(x) ? "—" : x.toFixed(d));

const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const etShort = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", hour12: true });
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
const fmtT = (ms) => etTime.format(new Date(ms));
const dur = (sec) => {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60);
  return m ? `${m}m ${String(sec % 60).padStart(2, "0")}s` : `${sec}s`;
};
const ago = (sec) => (sec < 90 ? `${Math.max(0, Math.round(sec))}s ago` : `${Math.round(sec / 60)}m ago`);

let snap = null;
let snapAt = 0;
let sseOk = false;

// ---------------------------------------------------------------- chart
const cssv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const chartEl = $("#chart");
const chart = LW.createChart(chartEl, {
  autoSize: true,
  layout: { background: { type: "solid", color: cssv("--bg") }, textColor: cssv("--dim"), fontSize: 11 },
  grid: { vertLines: { color: "rgba(135,147,160,0.14)", style: LW.LineStyle.Dotted }, horzLines: { color: "rgba(135,147,160,0.14)", style: LW.LineStyle.Dotted } },
  rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } },
  timeScale: {
    borderVisible: false,
    timeVisible: true,
    secondsVisible: true,
    rightOffset: 2,
    tickMarkFormatter: (t, type) => (visibleSpanSec > 1800 ? etShort.format(new Date(t * 1000)) : etTime.format(new Date(t * 1000))),
  },
  crosshair: { mode: LW.CrosshairMode.Normal, vertLine: { color: "rgba(135,147,160,.6)", style: LW.LineStyle.Dashed, labelBackgroundColor: "#2a323c" }, horzLine: { color: "rgba(135,147,160,.6)", style: LW.LineStyle.Dashed, labelBackgroundColor: "#2a323c" } },
  localization: { timeFormatter: (t) => etTime.format(new Date(t * 1000)) + " ET", priceFormatter: (p) => usd(p) },
  handleScroll: true,
  handleScale: true,
});
const line = chart.addLineSeries({
  color: "#F7931A", lineWidth: 2, lineType: LW.LineType.Curved, priceLineVisible: false, lastValueVisible: true, crosshairMarkerRadius: 4,
  // Like Kalshi's chart, keep the TARGET level inside the visible price range.
  autoscaleInfoProvider: (orig) => {
    const r = orig();
    if (r && targetPrice != null) {
      r.priceRange.minValue = Math.min(r.priceRange.minValue, targetPrice);
      r.priceRange.maxValue = Math.max(r.priceRange.maxValue, targetPrice);
    }
    return r;
  },
});
const maLine = chart.addLineSeries({ color: "#5aa2ff", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, visible: false, crosshairMarkerVisible: false });
let targetLine = null;
let targetPrice = null;
let curLine = null;
let curLineColor = null;

function applyChartTheme() {
  chart.applyOptions({ layout: { background: { type: "solid", color: cssv("--bg") }, textColor: cssv("--dim") } });
}
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => setTimeout(applyChartTheme, 50));

const RANGES = { proj: 600, live: 90, "5m": 300, "15m": 900, "1h": 3600, "6h": 21600, "24h": 86400, all: 0 };
let range = "proj";
let following = true;
let visibleSpanSec = 90;
let pts = []; // [sec, value] currently loaded in the chart
let lastSec = 0;
let internalRangeChange = false;
let loadSeq = 0;

function setView() {
  const span = RANGES[range];
  internalRangeChange = true;
  try {
    if (range === "proj") chart.timeScale().setVisibleRange({ from: lastSec - Math.max(90, (projHorizon || 300) * 0.6), to: lastSec + (projHorizon || 300) + 12 });
    else if (!span) chart.timeScale().fitContent();
    else chart.timeScale().setVisibleRange({ from: lastSec - span, to: lastSec + Math.max(3, span * 0.04) });
  } catch {}
  internalRangeChange = false;
  visibleSpanSec = range === "proj" ? (projHorizon || 300) * 1.6 : span || Math.max(1, lastSec - (pts[0]?.[0] ?? lastSec));
}

async function loadRange(r, keepFollowing = true) {
  const seq = ++loadSeq;
  range = r;
  document.querySelectorAll("#ranges button[data-r]").forEach((b) => b.classList.toggle("on", b.dataset.r === r));
  const lastMs = snap?.status?.lastObsT ?? Date.now();
  const span = RANGES[r];
  const needMs = r === "all" ? lastMs : Math.max(3600, span) * 1000;
  const from = r === "all" ? 0 : lastMs - needMs;
  const res = await fetch(`/api/series?asset=${ASSET}&from=${Math.floor(from)}&max=${span > 3600 || r === "all" ? 4000 : 4000}`, { cache: "no-store" }).then((x) => x.json());
  if (seq !== loadSeq) return;
  const cp = toChartPoints(res.points);
  pts = cp.map((p) => [p.time, p.value]);
  line.setData(cp);
  lastSec = pts.length ? pts[pts.length - 1][0] : 0;
  $("#chart-pts").textContent = `${res.raw.toLocaleString()} stored observations in range${res.raw > res.points.length ? ` · drawn as ${res.points.length.toLocaleString()} (bucketed, last value per bucket)` : ""}`;
  if (keepFollowing) following = true;
  $("#golive").hidden = following;
  setView();
  updateMA(true);
}

function updateMA(full = false) {
  const on = $("#ov-ma").checked;
  const ok = RANGES[range] > 0 && RANGES[range] <= 3600;
  maLine.applyOptions({ visible: on && ok });
  $("#ov-note").textContent = on && !ok ? "(overlay available for ranges up to 1H)" : "";
  if (!on || !ok) return;
  const out = [];
  let sum = 0;
  const q = [];
  for (const [t, v] of pts) {
    q.push([t, v]);
    sum += v;
    while (q.length && q[0][0] < t - 300) sum -= q.shift()[1];
    if (q.length > 30) out.push({ time: t, value: sum / q.length });
  }
  maLine.setData(out);
}

function onObs(batch) {
  const plan = planUpdate(lastSec, batch);
  if (plan.kind === 'reload') return loadRange(range, following);
  for (const p of plan.points) {
    if (p.time === lastSec && pts.length) pts[pts.length - 1] = [p.time, p.value];
    else pts.push([p.time, p.value]);
    line.update(p); // incremental: never resets zoom or history
    lastSec = p.time;
  }
  if (following) setView();
  if ($('#ov-ma').checked) updateMA();
}

chart.timeScale().subscribeVisibleTimeRangeChange((r) => {
  if (r) visibleSpanSec = r.to - r.from;
  if (internalRangeChange) return;
  const el = chartEl;
  // User scrolled/zoomed: stop auto-following until "Go live" or a range button is pressed.
  if (el.matches(":hover") || userTouch) {
    following = false;
    $("#golive").hidden = false;
  }
});
let userTouch = false;
["pointerdown", "wheel", "touchstart"].forEach((ev) => chartEl.addEventListener(ev, () => { userTouch = true; setTimeout(() => (userTouch = false), 1200); }, { passive: true }));

chart.subscribeCrosshairMove((p) => {
  const hv = $("#hover");
  const d = p.time && p.seriesData.get(line);
  if (d) hv.innerHTML = `${usd(d.value)} <span class="dim small mono">${etTime.format(new Date(p.time * 1000))} ET</span>`;
  else hv.innerHTML = lastSec ? `${usd(pts[pts.length - 1]?.[1])} <span class="dim small mono">${etTime.format(new Date(lastSec * 1000))} ET</span>` : "";
});

$("#ranges").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "golive") {
    following = true;
    b.hidden = true;
    setView();
    return;
  }
  loadRange(b.dataset.r, true);
});
$("#ov-ma").addEventListener("change", () => updateMA(true));

// ---------------------------------------------------------------- overlays for selected patterns (derived, clearly separate)
function showPatternOverlay(p) {
  const markers = (p.support || []).map((s) => ({ time: Math.floor(s.t / 1000), position: "aboveBar", color: "#5aa2ff", shape: "circle", text: s.label })).sort((a, b) => a.time - b.time);
  line.setMarkers(markers);
  following = false;
  $("#golive").hidden = false;
  internalRangeChange = true;
  try {
    const pad = Math.max(10, (p.to - p.from) / 1000 * 0.15);
    chart.timeScale().setVisibleRange({ from: p.from / 1000 - pad, to: Math.max(p.to / 1000, lastSec) + pad });
  } catch {}
  internalRangeChange = false;
  $("#ov-note").textContent = `showing “${p.name}” support points (derived, not Kalshi data) — `;
  const a = document.createElement("a");
  a.href = "#";
  a.textContent = "clear";
  a.onclick = (e) => { e.preventDefault(); line.setMarkers([]); $("#ov-note").textContent = ""; };
  $("#ov-note").appendChild(a);
  $("#chart").scrollIntoView({ behavior: "smooth", block: "center" });
}

// ---------------------------------------------------------------- rendering
const last = {};
function setHtml(el, html, key) {
  if (!el) return; // the header signal card was removed; callers may still ask to render into it
  if (last[key] === html) return;
  last[key] = html;
  el.innerHTML = html;
}

function applyPrecision() {
  const priceFormat = { type: "price", precision: DEC, minMove: Math.pow(10, -DEC) };
  for (const sr of [line, maLine, med2, hi2, lo2, prev2]) sr.applyOptions({ priceFormat });
}

function renderTop(s) {
  const st = s.status;
  const price = st.lastPrice;
  if (price && decFor(price) !== DEC) {
    DEC = decFor(price);
    applyPrecision();
  }
  const sinceSnap = (Date.now() - snapAt) / 1000;
  const stale = st.lastNewObsAt ? (st.now - st.lastNewObsAt) / 1000 + sinceSnap : null;
  let conn = st.connection;
  if (!sseOk || sinceSnap > 8) conn = "disconnected";
  const pill = $("#conn");
  pill.className = `pill pill-${conn}`;
  pill.querySelector("b").textContent = !sseOk || sinceSnap > 8 ? "SERVER OFFLINE" : conn.toUpperCase();
  $("#last-update").textContent = st.lastObsT ? `last observation ${fmtT(st.lastObsT)} ET${stale != null ? " · received " + ago(stale) : ""}${st.feedLagMs != null ? ` · feed lag ~${(st.feedLagMs / 1000).toFixed(0)}s, poll ${st.pollMs / 1000}s` : ""}` : "no observations yet";
  const banner = $("#banner");
  if (!sseOk || sinceSnap > 8) {
    banner.hidden = false;
    banner.className = "banner err";
    banner.textContent = "Lost connection to the local analyzer server. The chart and estimates below are stale; reconnecting…";
  } else if (conn === "disconnected") {
    banner.hidden = false;
    banner.className = "banner err";
    banner.textContent = `Kalshi data source is unreachable${st.lastError ? " (" + st.lastError + ")" : ""}. Retrying with backoff; displayed values are the last ones received.`;
  } else if (conn === "stale") {
    banner.hidden = false;
    banner.className = "banner";
    banner.textContent = `No new observations for ${Math.round(stale ?? 0)}s. The feed may be paused; estimates may be out of date.`;
  } else banner.hidden = true;
}

function renderHSignals(s) {
  const hs = s.horizonSignals || [];
  const html = hs
    .map((h) => {
      const cls = h.lean === "UP" ? "u" : h.lean === "DOWN" ? "d" : "n";
      const txt = h.lean ? `${h.lean === "UP" ? "▲ UP" : "▼ DOWN"} ${Math.round(Math.max(h.p, 1 - h.p) * 100)}%` : "no answer";
      return `<div class="hs ${cls}${h.validated ? " ok" : ""}" title="${esc(h.note)}"><span class="hl">${h.horizon / 60}m</span><b>${txt}</b><i>${h.validated ? "validated" : "unvalidated"}</i></div>`;
    })
    .join("");
  setHtml($("#hsignals"), html || `<div class="small dim">horizon calls appear once models are trained</div>`, "hsig");
}

function renderSignal(s) {
  const g = s.signal;
  const el = $("#signal");
  if (!g) {
    document.title = TITLE();
    return setHtml(el, `<div class="sh dim">NO ANSWER</div><div class="small dim">waiting for an open contract and data</div>`, "signal");
  }
  const cls = g.lean === "UP" ? "buyup" : g.lean === "DOWN" ? "buydown" : "lean";
  const sub = g.lean
    ? `${(Math.max(g.p, 1 - g.p) * 100).toFixed(0)}% ${g.lean} · ${dur(g.secondsToClose)} left`
    : g.secondsToClose
      ? `leaning ${(g.p * 100).toFixed(0)}% UP · ${dur(g.secondsToClose)} left`
      : "wait for the next window";
  const e = g.edge;
  const liq = e && e.liquidity;
  const liqTxt = liq ? (liq.status === "ok" ? `${liq.fill.requested} fillable @ avg ${liq.fill.avgPrice.toFixed(2)}` : liq.status === "none" ? "no one is selling this side" : liq.status === "thin" ? `only ${+liq.fill.filled.toFixed(1)} of ${liq.fill.requested} available` : "order book unavailable") : "";
  const edgeHtml = e && e.clear
    ? `<div class="edge ${e.strong ? "strong" : ""}">${e.strong ? "★★ STRONG EDGE" : "★ CLEAR EDGE"} · ${e.side} +${e.cents.toFixed(1)}¢</div><div class="small liq ok">${esc(liqTxt)}</div>`
    : e && e.illiquid
      ? `<div class="edge warn">⚠ EDGE BUT NOT BUYABLE · DON'T BUY</div><div class="small liq bad">${esc(liqTxt)}</div>`
      : `<div class="noedge small">no clear edge${liq && liq.status !== "ok" ? " · " + esc(liqTxt) : ""}</div>`;
  document.title = e && e.clear ? `★ EDGE ${e.side} · ${TITLE()}` : TITLE();
  const html = `<div class="sh">${esc(g.headline)}</div><div class="small">${esc(sub)}</div>${edgeHtml}
    <details><summary>why · model output, not advice</summary><ul>${g.detail.map((d) => `<li>${esc(d)}</li>`).join("")}<li>edge: ${esc(g.edgeNote)}</li></ul></details>`;
  if (el) el.className = `signal ${cls}${e && e.clear ? " hasedge" : ""}`;
  setHtml(el, html, "signal");
}

// ---------------------------------------------------------------- projection drawn on the SAME chart/line as the real series
const projStyle = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
const prev2 = chart.addLineSeries({ ...projStyle, color: "rgba(135,147,160,.75)", lineWidth: 1, lineStyle: LW.LineStyle.Dashed });
const hi2 = chart.addLineSeries({ ...projStyle, color: "rgba(90,162,255,.6)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
const lo2 = chart.addLineSeries({ ...projStyle, color: "rgba(90,162,255,.6)", lineWidth: 1, lineStyle: LW.LineStyle.Dotted });
const xhi2 = chart.addLineSeries({ ...projStyle, color: "rgba(240,97,109,.85)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
const xlo2 = chart.addLineSeries({ ...projStyle, color: "rgba(240,97,109,.85)", lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed });
const med2 = chart.addLineSeries({ ...projStyle, color: "#5aa2ff", lineWidth: 2, lineStyle: LW.LineStyle.Dashed, lastValueVisible: true });
let projHorizon = 0;

function renderProjection(s) {
  const pr = s.projection;
  const note = $("#proj-note");
  const sc = s.scorecard;
  setHtml(
    $("#proj-score"),
    sc && sc.n
      ? `Track record of finished projections (n=${sc.n}): direction right ${sc.directionHit == null ? "—" : (sc.directionHit * 100).toFixed(0) + "%"} · closer than “price stays flat” ${(sc.beatFlat * 100).toFixed(0)}% of the time (avg miss ${usd(sc.mae)} vs ${usd(sc.maeFlat)} for flat). Kept in memory; resets on server restart.`
      : "Track record builds as projections finish (kept in memory).",
    "projscore"
  );
  if (!pr || pr.insufficient) {
    med2.setData([]); hi2.setData([]); lo2.setData([]); xhi2.setData([]); xlo2.setData([]); prev2.setData([]);
    projHorizon = 0;
    setHtml(note, `<span class="dim">No projection: ${esc(pr?.note ?? "models still starting up")}. That is a valid outcome: the bot only draws a path when enough similar history exists.</span>`, "projnote");
    return;
  }
  const base = Math.round(pr.issuedAt / 1000);
  med2.setData(pr.pts.map((p) => ({ time: base + p.s, value: p.med })));
  hi2.setData(pr.pts.map((p) => ({ time: base + p.s, value: p.hi })));
  lo2.setData(pr.pts.map((p) => ({ time: base + p.s, value: p.lo })));
  xhi2.setData(pr.pts.map((p) => ({ time: base + p.s, value: p.xhi })));
  xlo2.setData(pr.pts.map((p) => ({ time: base + p.s, value: p.xlo })));
  const pv = s.prevProjection;
  prev2.setData(pv && !pv.insufficient ? pv.pts.map((p) => ({ time: Math.round(pv.issuedAt / 1000) + p.s, value: p.med })) : []);
  const changed = projHorizon !== pr.horizon;
  projHorizon = pr.horizon;
  if (following && (range === "proj" || changed)) setView();
  const end = pr.pts[pr.pts.length - 1];
  const chg = ((end.med - pr.price0) / pr.price0) * 100;
  setHtml(
    note,
    `Blue dashed = live projection from the newest real point for the next ${dur(pr.horizon)}: typical path ends near <b>${usd(end.med)}</b> (${chg >= 0 ? "+" : ""}${chg.toFixed(3)}%), middle-half range ${usd(end.lo)}–${usd(end.hi)}. It is recomputed every ~2 s from the latest data. Dotted = 25–75% band. Red long-dashed = extreme volatility on both sides (the 5th and 95th percentile of the look-alike paths, never narrower than a normal tail and wider when the last minute is wilder than usual: now ${pr.stress ? pr.stress.toFixed(2) + "×" : "1×"}; the price ending outside them is rare). Grey dashed = the projection frozen 1–2 min ago, to compare with what really happened. Built from ${esc(pr.note)}.`,
    "projnote"
  );
}

function renderTargetLines(s) {
  const strike = s.contract?.market?.strike;
  const price = s.status.lastPrice;
  if (strike != null && strike !== targetPrice) {
    if (targetLine) line.removePriceLine(targetLine);
    targetLine = line.createPriceLine({ price: strike, color: "#8793a0", lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: true, title: "TARGET" });
    targetPrice = strike;
  }
  if (strike != null && price != null) {
    const d = (price - strike) / strike;
    const color = d >= 0 ? "#0ac285" : "#f0616d";
    const title = `${d >= 0 ? "+" : ""}${(d * 100).toFixed(3)}%`;
    if (!curLine) {
      curLine = line.createPriceLine({ price, color, lineWidth: 1, lineStyle: LW.LineStyle.LargeDashed, axisLabelVisible: false, title });
      curLineColor = color;
    } else curLine.applyOptions({ price, color, title });
  }
}

function sideCell(label, v) {
  return `<div class="kv"><div>${label}</div><div class="mono">${v}</div></div>`;
}

function liqBlock(c) {
  if (!c.liquidity) return '<div class="dim small">no order book</div>';
  const row = (side) => {
    const l = c.liquidity[side];
    const lad = (c.ladders && c.ladders[side]) || [];
    const st = l.status === "ok" ? '<span class="up">OK</span>' : l.status === "thin" ? '<span style="color:var(--amber)">THIN</span>' : l.status === "none" ? '<span class="down">NONE</span>' : '<span class="dim">?</span>';
    return `${sideCell("Buy " + side, st)}<div class="small dim" style="margin:-2px 0 4px">${lad.length ? lad.slice(0, 3).map((x) => `${+x.size.toFixed(1)} @ ${x.price.toFixed(2)}`).join(" · ") : "no offers"}</div>`;
  };
  return row("YES") + row("NO") + `<div class="small dim">size tested: ${c.liquidity.YES.fill.requested} contracts · book ${c.bookAgeMs != null ? Math.round(c.bookAgeMs / 1000) + "s old" : "n/a"}</div>`;
}

function renderContract(s) {
  const c = s.contract;
  if (!c) return setHtml($("#contract"), `<div class="dim">Waiting for market data…</div>`, "contract");
  const m = c.market;
  if (!m) return setHtml($("#contract"), `<h3 style="margin:0">Kalshi contract</h3><div class="dim">${esc(c.note)}</div>`, "contract");
  const imp = c.implied;
  const mod = c.model;
  const edge = (x) => (x == null ? "N/A" : `<span class="${x > 0 ? "up" : "down"}">${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}¢</span>`);
  const html = `
  <div class="ph"><h3 style="margin:0">Kalshi contract <span class="dim small mono">${esc(m.ticker)}</span></h3><span class="badge">${esc(m.status)}</span></div>
  <div class="small dim" style="margin:4px 0 8px">${esc(m.rulesPrimary)}</div>
  <div class="contract-grid">
    <div>
      <div class="t small dim">QUOTES (YES/NO)</div>
      ${sideCell("YES bid / ask", `${m.yesBid != null ? m.yesBid.toFixed(2) : "—"} / ${m.yesAsk != null ? m.yesAsk.toFixed(2) : "—"}`)}
      ${sideCell("NO bid / ask", `${m.noBid != null ? m.noBid.toFixed(2) : "—"} / ${m.noAsk != null ? m.noAsk.toFixed(2) : "—"}`)}
      ${sideCell("Last trade", m.last != null ? m.last.toFixed(2) : "—")}
      ${sideCell("Spread (YES)", imp.spread != null ? imp.spread.toFixed(2) : "—")}
      ${sideCell("Volume / OI", `${m.volume ?? "—"} / ${m.openInterest ?? "—"}`)}
    </div>
    <div>
      <div class="t small dim">MARKET-IMPLIED</div>
      ${sideCell("P(YES)", `<b>${pct(imp.p)}</b>`)}
      ${sideCell("P(NO)", pct(imp.p == null ? null : 1 - imp.p))}
      <div class="small dim">Method: ${esc(imp.note)}. A quote is a price, not an unbiased probability: thin books and wide spreads distort it.</div>
    </div>
    <div>
      <div class="t small dim">MODEL FOR THIS CONTRACT</div>
      ${mod ? `${sideCell("P(YES)", `<b>${pct(mod.pYes)}</b>`)}${sideCell("P(NO)", pct(1 - mod.pYes))}${sideCell("Model − market", `<span class="${c.diffPp > 0 ? "up" : "down"}">${pp(c.diffPp)}</span>`)}${sideCell("Edge if buy YES at ask", edge(c.edgeYesAsk))}${sideCell("Edge if buy NO at ask", edge(c.edgeNoAsk))}` : `<div class="dim">unavailable</div>`}
    </div>
    <div>
      <div class="t small dim">LIQUIDITY (can you actually buy?)</div>
      ${liqBlock(c)}
    </div>
    <div>
      <div class="t small dim">SITUATION</div>
      ${sideCell("Target (feed / Kalshi official)", `${c.strikeGraph != null ? usd(c.strikeGraph) : "—"} / ${usd(c.strikeOfficial)}`)}
      ${sideCell(ASSET + " vs target (feed)", `${usd(c.distanceToStrike)} (${c.distanceToStrikePct >= 0 ? "+" : ""}${num(c.distanceToStrikePct, 3)}%)`)}
      ${sideCell("Time to close", mod ? dur(mod.secondsToClose) : "—")}
      ${sideCell("Settlement avg known", mod ? `${mod.knownSeconds}/60 s` : "—")}
      ${sideCell("Model sd of final avg", mod ? usd(mod.sdFinal) : "—")}
    </div>
  </div>
  <div class="small dim" style="margin-top:8px">${esc(c.note)} Model: ${esc(mod?.method ?? "")}. Edges are shown against the executable ask, not the mid.</div>`;
  setHtml($("#contract"), html, "contract");
}

function marketBlock(h) {
  const mk = h.market;
  if (!mk) return `<div class="box"><div class="t">Kalshi odds</div><span class="dim">N/A</span></div>`;
  if (!mk.available) return `<div class="box"><div class="t">Kalshi odds</div><b>N/A</b> <span class="dim">${esc(mk.reason)}</span></div>`;
  return `<div class="box"><div class="t">Kalshi odds · ${esc(mk.ticker)}</div>
    YES ${mk.yesBid ?? "—"}/${mk.yesAsk ?? "—"} · NO ${mk.noBid ?? "—"}/${mk.noAsk ?? "—"}<br>
    Implied YES <b>${pct(mk.implied?.p)}</b> <span class="dim">(${esc(mk.implied?.method)})</span> vs contract model <b>${pct(mk.modelPYes)}</b>
    → <span class="${mk.diffPp > 0 ? "up" : "down"}">${pp(mk.diffPp)}</span><br><span class="dim">${esc(mk.note)}</span></div>`;
}

function patRow(p, hist) {
  const dirTxt = p.direction > 0 ? "▲ bullish" : p.direction < 0 ? "▼ bearish" : "◆ neutral";
  const cls = p.direction > 0 ? "up" : p.direction < 0 ? "down" : "dim";
  let h = "";
  if (hist) {
    const f = hist.up / hist.n;
    h = hist.nEff < 30 ? `history: insufficient (~${hist.nEff} independent)` : `after similar: ${(f * 100).toFixed(0)}% UP of ${hist.n.toLocaleString()} samples (~${hist.nEff} independent)`;
  } else h = "history: none recorded";
  return { dirTxt, cls, h };
}

function renderHorizons(s) {
  const root = $("#horizons");
  if (!s.horizons.length) {
    const msg = s.horizonStatus === "training" ? "Training models on the stored history…" : "Collecting history. Models need about 40 minutes of contiguous data (backfill normally provides this at startup).";
    return setHtml(root, `<div class="card"><b>Horizon models not ready.</b><div class="dim">${esc(msg)}</div></div>`, "horizons");
  }
  const price = s.status.lastPrice;
  const html = s.horizons.map((h) => {
    const mins = h.horizon / 60;
    const ok = h.status === "ok";
    const mk = h.market;
    const impUp = mk?.available ? mk.implied?.p : null;
    const bar = ok
      ? `<div class="bar"><div class="u" style="width:${(h.pUp * 100).toFixed(1)}%">UP ${pct(h.pUp)}</div><div class="d" style="width:${(h.pDown * 100).toFixed(1)}%">DOWN ${pct(h.pDown)}</div></div>`
      : `<div class="bar none"><div style="width:100%">Insufficient data — no estimate</div></div>`;
    const dirBadge = ok ? (h.direction === "NONE" ? `<span class="badge">NO CLEAR EDGE</span>` : `<span class="badge ${h.direction === "UP" ? "up" : "down"}">${h.direction === "UP" ? "▲" : "▼"} ${h.direction}</span>`) : `<span class="badge">—</span>`;
    const pats = h.patterns.slice(0, 3).map((p) => {
      const r = patRow(p, p.history);
      return `<div class="pat"><div><b>${esc(p.name)}</b> <span class="${r.cls}">${r.dirTxt}</span></div><div class="dim">${esc(p.status)} · ${(p.strength * 100).toFixed(0)}%</div><div class="strength"><i style="width:${(p.strength * 100).toFixed(0)}%"></i></div><div class="small dim" style="grid-column:1/-1">${esc(r.h)}</div></div>`;
    }).join("") || `<span class="dim">no pattern detected in this window</span>`;
    const an = h.analog;
    const anTxt = an.insufficient
      ? `<span class="dim">insufficient: ${esc(an.note)}</span>`
      : `${an.up} of ${an.n} nearest analogs finished UP, ${an.down} DOWN · mean similarity ${(an.similarity * 100).toFixed(0)}% <span class="dim">(shape score, not a probability)</span><br><span class="dim">analog-only estimate ${pct(an.pUp)} (empirical, uncalibrated)</span>`;
    const v = h.validation;
    const qual = ok
      ? `${h.sampleSize.train.toLocaleString()} train (~${h.sampleSize.trainEff} independent) · ${h.sampleSize.oos.toLocaleString()} out-of-sample`
      : esc(h.statusNote);
    const edgeTxt = h.edge.z > 2 ? "validated" : h.edge.z > 0 ? "weak (z=" + h.edge.z.toFixed(1) + ")" : "none (z=" + h.edge.z.toFixed(1) + ")";
    return `<div class="card">
      <div class="ph"><h3>${mins} minutes</h3>${dirBadge}</div>
      <div class="small dim">${esc(h.outcomeDefinition)}</div>
      ${bar}
      <div class="kv">
        <div>Current ${ASSET}</div><div class="mono">${usd(price)}</div>
        <div>Kalshi implied UP / DOWN</div><div class="mono">${mk?.available ? pct(impUp) + " / " + pct(1 - impUp) : "N/A"}</div>
        <div>Model UP / DOWN</div><div class="mono">${ok ? pct(h.pUp) + " / " + pct(h.pDown) : "N/A"}</div>
        <div>95% interval (UP)</div><div class="mono">${ok ? pct(h.ci95[0]) + " – " + pct(h.ci95[1]) : "N/A"}</div>
        <div>Expected change</div><div class="mono">${ok ? (h.expectedChangePct >= 0 ? "+" : "") + h.expectedChangePct.toFixed(4) + "%" : "N/A"}</div>
        <div>Model vs Kalshi</div><div class="mono">${mk?.available ? `<span class="${mk.diffPp > 0 ? "up" : "down"}">${pp(mk.diffPp)}</span>` : "N/A (no matching contract)"}</div>
        <div>Confidence</div><div class="mono">${ok ? h.confidenceLabel + " (" + (h.confidence * 100).toFixed(0) + "%)" : "—"}</div>
        <div>Validated edge vs base rate</div><div class="mono">${ok ? edgeTxt : "—"}</div>
        <div>Data quality</div><div class="mono small">${qual}</div>
        <div>Model updated</div><div class="mono">${fmtT(h.trainedAt)} ET</div>
      </div>
      ${marketBlock(h)}
      ${ok ? `<div class="box"><div class="t">Why</div><ul class="tight">${h.explanation.map((e) => `<li>${esc(e)}</li>`).join("")}</ul></div>` : ""}
      <div class="box"><div class="t">Strongest patterns (${mins}m window)</div>${pats}</div>
      <div class="box"><div class="t">Historical analogs</div>${anTxt}</div>
      ${ok && v ? `<div class="small dim">Out-of-sample: Brier ${num(v.model.brier)} vs baseline ${num(v.baseline.brier)} · log loss ${num(v.model.logLoss)} vs ${num(v.baseline.logLoss)} · accuracy ${(v.model.accuracy * 100).toFixed(1)}% vs ${(v.baseline.accuracy * 100).toFixed(1)}%</div>` : ""}
    </div>`;
  }).join("");
  setHtml(root, html, "horizons");
}

let evHorizon = 180;
let evPatterns = [];
function renderEvidence(s) {
  const root = $("#evidence");
  if (!s.horizons.length) return setHtml(root, `<span class="dim">Waiting for models…</span>`, "evidence");
  const h = s.horizons.find((x) => x.horizon === evHorizon) ?? s.horizons[0];
  evPatterns = h.patterns;
  const tabs = s.horizons.map((x) => `<button data-h="${x.horizon}" class="${x.horizon === h.horizon ? "on" : ""}">${x.horizon / 60}m</button>`).join("");
  const rows = h.patterns.map((p, i) => {
    const r = patRow(p, p.history);
    return `<tr class="clickable" data-p="${i}"><td><b>${esc(p.name)}</b><div class="small dim">${esc(p.detail)}</div></td><td class="${r.cls}">${r.dirTxt}</td><td class="num">${(p.strength * 100).toFixed(0)}%</td><td>${esc(p.status)}</td><td class="small mono">${etShort.format(new Date(p.from))}–${etTime.format(new Date(p.to))}</td><td class="num">${p.support.length}</td><td class="small">${esc(r.h)}</td></tr>`;
  }).join("");
  const an = h.analog;
  const arows = an.insufficient ? "" : an.matches.slice(0, 12).map((m) => `<tr><td class="mono">${etDay.format(new Date(m.t))}</td><td class="num">${m.distance.toFixed(3)}</td><td class="num">${(m.weight * 100).toFixed(0)}%</td><td class="${m.up ? "up" : "down"}">${m.up ? "UP" : "DOWN"}</td><td class="num">${(m.fwdReturnPct >= 0 ? "+" : "") + m.fwdReturnPct.toFixed(3)}%</td></tr>`).join("");
  const html = `<div class="tabs" id="ev-tabs">${tabs}</div>
  <div class="two">
    <div><div class="small dim" style="margin-bottom:6px">Detected in the last ${h.horizon / 60} minutes · click a row to mark its support points on the chart (derived overlay)</div>
      <table><thead><tr><th>Pattern</th><th>Direction</th><th class="num">Match</th><th>Status</th><th>Interval (ET)</th><th class="num">Pts</th><th>Historical outcome</th></tr></thead><tbody>${rows || `<tr><td colspan="7" class="dim">no patterns detected</td></tr>`}</tbody></table>
      <div class="small dim" style="margin-top:6px">Match score measures geometric/statistical fit, not probability. Historical outcomes come from the same detector applied to stored history (samples overlap; “independent” divides by horizon/stride).</div>
    </div>
    <div><div class="small dim" style="margin-bottom:6px">${an.insufficient ? `Analogs: ${esc(an.note)}` : `Closest past ${h.horizon / 60}-minute trajectories (volatility-normalised returns, banded DTW): ${an.up} UP / ${an.down} DOWN of ${an.n}, from ${an.candidates.toLocaleString()} comparable windows`}</div>
      ${an.insufficient ? "" : `<table><thead><tr><th>Window ended (ET)</th><th class="num">DTW dist</th><th class="num">Weight</th><th>Then</th><th class="num">Change after ${h.horizon / 60}m</th></tr></thead><tbody>${arows}</tbody></table>`}
    </div>
  </div>`;
  const pr = s.patternRefresh;
  const note = pr
    ? `<div class="small dim" style="margin-top:10px">🔄 <b>Pattern memory</b>: after the <span class="mono">${esc(pr.closedTicker.slice(-7, -3))}</span> window closed (${fmtT(pr.at)} ET) it took a fresh snapshot of the whole price history, including that window, and ${pr.status === "done" ? `retrained the pattern models and look-alike index on it by ${fmtT(pr.doneAt)} ET (${pr.trainMs != null ? (pr.trainMs / 1000).toFixed(1) + " s" : ""}${pr.added != null ? ", +" + pr.added.toLocaleString() + " new observations" : ""}). Refreshes this session: ${pr.count}.` : pr.status === "training" ? "is retraining the pattern models on it now…" : "has queued a retrain on it."}</div>`
    : `<div class="small dim" style="margin-top:10px">🔄 <b>Pattern memory</b> refreshes itself at the end of every 15-minute window: it takes a fresh snapshot of the whole price history, including the window that just closed, and retrains the pattern models and look-alike index on it.</div>`;
  setHtml(root, html + note, "evidence");
}
$("#evidence").addEventListener("click", (e) => {
  const b = e.target.closest("#ev-tabs button");
  if (b) { evHorizon = Number(b.dataset.h); last.evidence = null; return snap && renderEvidence(snap); }
  const tr = e.target.closest("tr[data-p]");
  if (tr) showPatternOverlay(evPatterns[Number(tr.dataset.p)]);
});

// ---------------------------------------------------------------- diagnostics
async function loadDiag() {
  if (!$("#diag").open) return;
  try {
    const j = await fetch(`/api/state?asset=${ASSET}`, { cache: "no-store" }).then((r) => r.json());
    const d = j.diagnostics;
    const span = d.firstT && d.lastT ? (d.lastT - d.firstT) / 3600000 : 0;
    const per = d.model.perHorizon.map((m) => {
      const v = m.validation;
      return `<tr><td>${m.horizon / 60}m</td><td>${esc(m.status)}${m.note ? " — " + esc(m.note) : ""}</td><td class="num">${m.samples}</td><td class="num">${m.independent}</td><td class="num">${m.oos}</td><td class="num">${pct(m.baseRate)}</td>
        <td class="num">${v ? num(v.model.brier) + " / " + num(v.baseline.brier) : "—"}</td><td class="num">${v ? num(v.model.logLoss) + " / " + num(v.baseline.logLoss) : "—"}</td><td class="num">${v ? (v.model.accuracy * 100).toFixed(1) + "% / " + (v.baseline.accuracy * 100).toFixed(1) + "%" : "—"}</td><td class="num">${v?.calibrated ? num(v.calibrated.brier) : "—"}</td><td class="num">${num(m.edge.z, 2)}</td><td class="num">${m.edge.weight.toFixed(2)}</td></tr>
        <tr><td></td><td colspan="11" class="small dim">calibration (predicted→observed UP, n): ${v ? v.calibration.map((b) => `${b.meanPred.toFixed(2)}→${b.freqUp.toFixed(2)} (${b.n})`).join(" · ") : "—"}</td></tr>`;
    }).join("");
    const cb = (d.contractBacktest || []).map((r) => `<tr><td>${r.remainingSec}s left</td><td class="num">${r.n}</td><td class="num">${num(r.brier)}</td><td class="num">${num(r.baselineBrier)}</td><td class="num">${num(r.logLoss)}</td><td class="num">${(r.accuracy * 100).toFixed(1)}%</td><td class="dim">${esc(r.note)}</td></tr>`).join("");
    const html = `
      <div class="two">
        <div><div class="kv">
          <div>Data source</div><div class="small">${esc(d.dataSource)}</div>
          <div>Collection interval</div><div class="mono">${d.pollMs} ms (market quotes ${d.marketPollMs} ms)</div>
          <div>Most recent observation</div><div class="mono">${d.lastT ? fmtT(d.lastT) + " ET" : "—"}</div>
          <div>Stored observations</div><div class="mono">${d.stored.toLocaleString()} (${span.toFixed(1)} h)</div>
          <div>Polls / failures</div><div class="mono">${d.stats.polls} / ${d.stats.failures}</div>
          <div>Duplicates skipped / conflicts</div><div class="mono">${d.stats.duplicatesSkipped.toLocaleString()} / ${d.stats.conflicts}</div>
          <div>Missing-data gaps (&gt;2.5 s)</div><div class="mono">${d.gapCount}${d.gaps.length ? " · latest: " + d.gaps.slice(-3).map((g) => `${fmtT(g.from)}+${g.seconds}s`).join(", ") : ""}</div>
          <div>Model version</div><div class="mono">${esc(d.model.version ?? "—")}</div>
          <div>Last model training</div><div class="mono">${d.model.trainedAt ? fmtT(d.model.trainedAt) + " ET (" + d.model.lastTrainMs + " ms)" : "—"}${d.model.training ? " · training now" : ""}</div>
          <div>Last forecast</div><div class="mono">${d.model.lastForecastAt ? fmtT(d.model.lastForecastAt) + " ET" : "—"}</div>
          <div>Training error</div><div class="small">${esc(d.model.error ?? "none")}</div>
        </div></div>
        <div>
          <div class="small dim" style="margin-bottom:4px">Connection / reconnect history</div>
          <table><tbody>${d.connectionHistory.slice(-10).reverse().map((e) => `<tr><td class="mono">${fmtT(e.at)}</td><td>${esc(e.kind)}</td><td class="small dim">${esc(e.detail)}</td></tr>`).join("")}</tbody></table>
          <div class="small dim" style="margin:10px 0 4px">Data ingestion errors (latest)</div>
          <table><tbody>${d.errors.slice(-6).reverse().map((e) => `<tr><td class="mono">${fmtT(e.at)}</td><td class="small">${esc(e.msg)}</td></tr>`).join("") || `<tr><td class="dim">none</td></tr>`}</tbody></table>
        </div>
      </div>
      <h4 style="margin:14px 0 6px">Walk-forward validation (chronological, expanding window, embargo = horizon; model / base-rate baseline)</h4>
      <table><thead><tr><th>H</th><th>Status</th><th class="num">Samples</th><th class="num">~Indep.</th><th class="num">OOS n</th><th class="num">Base UP</th><th class="num">Brier</th><th class="num">Log loss</th><th class="num">Accuracy</th><th class="num">Platt Brier</th><th class="num">Edge z</th><th class="num">Shrink w</th></tr></thead><tbody>${per}</tbody></table>
      <div class="small dim" style="margin-top:4px">Lower Brier / log loss is better. The shrink weight w (0–1) scales how far the published probability departs from the historical base rate; it is 0 when validation shows no edge. Estimates are model outputs, not proven calibrated probabilities.</div>
      <h4 style="margin:14px 0 6px">Contract model replay (settlement-aligned, scored on realised 15-minute windows; no Kalshi price history is available)</h4>
      <table><thead><tr><th>At</th><th class="num">Windows</th><th class="num">Brier</th><th class="num">50% Brier</th><th class="num">Log loss</th><th class="num">Accuracy</th><th></th></tr></thead><tbody>${cb}</tbody></table>`;
    setHtml($("#diag-body"), html, "diag");
  } catch (e) {
    $("#diag-body").textContent = "failed to load diagnostics: " + e;
  }
}
$("#diag").addEventListener("toggle", loadDiag);
setInterval(loadDiag, 5000);

// ---------------------------------------------------------------- data plumbing
function render() {
  if (!snap) return;
  renderTop(snap);
  renderSignal(snap);
  renderHSignals(snap);
  renderProjection(snap);
  renderTargetLines(snap);
  renderContract(snap);
  renderHorizons(snap);
  renderEvidence(snap);
}

let wasDown = false;
let es = null;
function connect() {
  es = new EventSource(`/api/stream?asset=${ASSET}`);
  const mine = es;
  es.onopen = () => {
    sseOk = true;
    if (wasDown) loadRange(range, following); // fill anything missed while disconnected
    wasDown = false;
  };
  es.addEventListener("snapshot", (e) => {
    if (mine !== es) return;
    snap = JSON.parse(e.data);
    snapAt = Date.now();
    sseOk = true;
    render();
  });
  es.addEventListener("obs", (e) => mine === es && onObs(JSON.parse(e.data)));
  es.onerror = () => {
    sseOk = false;
    wasDown = true;
    render();
  };
}

function resetAssetState() {
  snap = null;
  snapAt = 0;
  pts = [];
  lastSec = 0;
  following = true;
  projHorizon = 0;
  line.setData([]);
  line.setMarkers([]);
  maLine.setData([]);
  for (const sr of [prev2, hi2, lo2, med2]) sr.setData([]);
  if (targetLine) line.removePriceLine(targetLine);
  targetLine = null;
  targetPrice = null;
  if (curLine) line.removePriceLine(curLine);
  curLine = null;
  for (const k of Object.keys(last)) delete last[k];
  DEC = 2;
  applyPrecision();
}

function labelAsset() {
  $("#chart-title").textContent = `${ASSET} / 15 MIN · Kalshi chart feed (all analysis uses only this series)`;
  document.title = TITLE();
}

let assetNames = {};
async function switchAsset(sym) {
  if (es) es.close();
  ASSET = sym;
  history.replaceState(null, "", "#" + sym);
  resetAssetState();
  labelAsset();
  renderStrip();
  connect();
  for (let k = 0; k < 50 && !snap; k++) await new Promise((r) => setTimeout(r, 200));
  await loadRange(range, true);
}

// ---------------------------------------------------------------- asset strip (all 15-minute markets at a glance)
let overviewData = [];
function renderStrip() {
  const html = overviewData
    .map((o) => {
      const arrow = o.lean === "UP" ? "▲" : o.lean === "DOWN" ? "▼" : "·";
      const cls = o.lean === "UP" ? "u" : o.lean === "DOWN" ? "d" : "";
      const pctTxt = o.lean && o.p != null ? Math.round(Math.max(o.p, 1 - o.p) * 100) + "%" : "";
      const warn = o.edge && o.edge.illiquid ? `<i class="star warn">!</i>` : "";
      const edge = o.edge && o.edge.clear ? `<i class="star">${o.edge.strong ? "★★" : "★"}</i>` : "";
      const dim = !o.ready || !o.hasMarket ? " off" : "";
      const mini = (o.hs || []).map((h) => `<em class="${h.lean === "UP" ? "u" : h.lean === "DOWN" ? "d" : ""}">${h.lean === "UP" ? "▲" : h.lean === "DOWN" ? "▼" : "·"}</em>`).join("");
      const sub = !o.ready ? "loading" : !o.hasMarket ? "no market" : !o.trained ? "learning" : `${arrow} ${pctTxt}`;
      return `<button data-s="${esc(o.symbol)}" class="chip ${cls}${o.symbol === ASSET ? " on" : ""}${o.edge && o.edge.clear ? " hasedge" : ""}${dim}"><b>${esc(o.symbol)}</b><span>${sub}</span><span class="mini">${mini}</span>${edge}${warn}</button>`;
    })
    .join("");
  setHtml($("#assets"), html, "strip");
}
async function pollOverview() {
  try {
    overviewData = await fetch("/api/overview", { cache: "no-store" }).then((r) => r.json());
    renderStrip();
  } catch {}
}
$("#assets").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-s]");
  if (b && b.dataset.s !== ASSET) switchAsset(b.dataset.s);
});

setInterval(() => snap && renderTop(snap), 1000);
setInterval(pollOverview, 2000);
(async () => {
  const info = await fetch("/api/assets").then((r) => r.json());
  for (const x of info.assets) assetNames[x.symbol] = x.name;
  if (!assetNames[ASSET]) ASSET = info.default;
  labelAsset();
  await pollOverview();
  connect();
  for (let i = 0; i < 50 && !snap; i++) await new Promise((r) => setTimeout(r, 200));
  await loadRange("proj", true);
})();
