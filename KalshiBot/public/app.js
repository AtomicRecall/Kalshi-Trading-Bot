// HOW? tab: how the bot thinks about one coin: the connection to Kalshi's data (also shown in the header), its prediction horizons, the pattern and
// analog evidence behind them, and the diagnostics. Live charts are in each trader's Live section (Chart view) on the TRADERS tab.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let ASSET = (location.hash.slice(1) || "").toUpperCase();
let DEC = 2; // price decimals, adapted to the asset (BTC 2, XRP 4, DOGE 6)
const decFor = (p) => (p >= 100 ? 2 : p >= 10 ? 3 : p >= 1 ? 4 : p >= 0.1 ? 5 : 6);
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

// ---------------------------------------------------------------- rendering
const last = {};
function setHtml(el, html, key) {
  if (!el) return; // the header signal card was removed; callers may still ask to render into it
  if (last[key] === html) return;
  last[key] = html;
  el.innerHTML = html;
}

function applyPrecision() {} // the chart that needed it was removed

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
  // the page title shows the latest buy and who made it (header.js), not the edge
  const html = `<div class="sh">${esc(g.headline)}</div><div class="small">${esc(sub)}</div>${edgeHtml}
    <details><summary>why · model output, not advice</summary><ul>${g.detail.map((d) => `<li>${esc(d)}</li>`).join("")}<li>edge: ${esc(g.edgeNote)}</li></ul></details>`;
  if (el) el.className = `signal ${cls}${e && e.clear ? " hasedge" : ""}`;
  setHtml(el, html, "signal");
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
    <div><div class="small dim" style="margin-bottom:6px">Detected in the last ${h.horizon / 60} minutes · each row is a shape found in the price, how well it fits, and what usually followed it</div>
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
  renderHorizons(snap);
  renderEvidence(snap);
}

let es = null;
function connect() {
  es = new EventSource(`/api/stream?asset=${ASSET}`);
  const mine = es;
  es.onopen = () => {
    sseOk = true;
  };
  es.addEventListener("snapshot", (e) => {
    if (mine !== es) return;
    snap = JSON.parse(e.data);
    snapAt = Date.now();
    sseOk = true;
    render();
  });
  es.onerror = () => {
    sseOk = false;
    render();
  };
}

/** Which coin the How? tab explains. */
async function switchAsset(sym) {
  if (es) es.close();
  ASSET = sym;
  history.replaceState(null, "", location.search + "#" + sym);
  snap = null;
  snapAt = 0;
  for (const k of Object.keys(last)) delete last[k];
  DEC = 2;
  const sel = $("#how-asset");
  if (sel) sel.value = sym;
  connect();
  loadDiag();
}
$("#how-asset")?.addEventListener("change", (e) => switchAsset(e.target.value));

setInterval(() => snap && renderTop(snap), 1000);
(async () => {
  const info = await fetch("/api/assets").then((r) => r.json());
  const names = {};
  for (const x of info.assets) names[x.symbol] = x.name;
  if (!names[ASSET]) ASSET = info.default;
  const sel = $("#how-asset");
  if (sel) sel.innerHTML = info.assets.map((x) => `<option value="${esc(x.symbol)}">${esc(x.symbol)} · ${esc(x.name)}</option>`).join("");
  switchAsset(ASSET);
})();
