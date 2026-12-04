// Each trader's "Live" section in the TRADERS tab (it was the BOTS LIVE tab): what that trader is thinking right now, in three views,
//  - Simple: every coin, how close it is to being bought, why not now and what comes next;
//  - Decision tree: the checks a market goes through before this trader buys it, with every coin sitting at the step that stopped it
//    (click a coin to follow its path);
//  - Chart: a coin's live chart with every trader's decisions drawn on it (one chart, several charts, or every coin on one chart);
// and under them, every decision this trader made: bought, or stopped and why, and what came of each order. Refreshed every 1.5 s while shown.
// trade.js says which trader is picked and whether this section is on screen with the "traderfocus" event.
import { simpleHtml } from "/bots-simple.js";
import { mountBotsChart } from "/bots-chart.js";
import { mountJournal } from "/journal.js";
import { mountLearn } from "/learnpane.js";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x) => (x == null ? "—" : "$" + Number(x).toFixed(2));
const cents = (x) => (x == null ? "—" : Math.round(x * 100) + "¢");
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

let data = null;
let focus = (() => { try { return sessionStorage.getItem("hdWho") || "paper"; } catch { return "paper"; } })(); // the trader whose tab is open
let shown = false; // the Live section is on screen
let picked = null; // the coin followed through the tree
let timer = null;
let lastHtml = "";
let view = "simple";
// the right-hand panel shows one of three things: what the trader is thinking right now, every decision it made, or its journal
let pane = "think";
try { const p0 = localStorage.getItem("btPane"); if (p0 === "log" || p0 === "journal" || p0 === "learn") pane = p0; } catch {}
try {
  const v0 = localStorage.getItem("btView");
  view = v0 === "trees" || v0 === "chart" ? v0 : "simple";
} catch {}

const root = document.getElementById("hd-live");
root.innerHTML = `<nav class="hd-tabs" id="bt-pane"><button data-pane="think">🧠 What it is thinking</button><button data-pane="log">📜 Every decision</button><button data-pane="journal">📓 Journal</button><button data-pane="learn">🧪 How it learns</button></nav>
  <div id="bt-think"><div id="bt-top" class="bt-head small"></div>
  <div id="bt-body"><span class="dim small">loading…</span></div>
  <div id="bt-chart-root" hidden></div></div>
  <section id="bt-log-card" class="bt-logcard">
    <div class="bt-log-bar small">
      <b>Every decision</b>
      <label>Coin <select id="bt-f-coin"><option value="">all</option></select></label>
      <span class="seg" id="bt-f-out"><button data-out="all" class="on">All</button><button data-out="no">Rejected</button><button data-out="buy">Bought</button></span>
      <label class="chk"><input id="bt-f-pause" type="checkbox"> pause</label>
      <span class="dim" id="bt-log-count"></span>
    </div>
    <div class="dim small" style="margin:4px 0">Every time this trader's decision about a market changes, it is written here: the step of its tree that stopped it and why, or a buy, and then what came of each order. A decision that stays the same is one row (from its first second to its last). The newest 4,000 decisions are kept until the server restarts.</div>
    <div class="hd-scroll"><table class="small bt-log"><thead><tr><th>Time</th><th>Coin</th><th>Outcome</th><th>Step</th><th>Why</th></tr></thead><tbody id="bt-log-body"><tr><td colspan="5" class="dim">loading…</td></tr></tbody></table></div>
  </section>
  <div id="bt-journal" hidden></div>
  <div id="bt-learn" class="bt-learn" hidden></div>`;
const $ = (s) => root.querySelector(s);
// this trader's journal (journal.js): only refreshed while its tab is open
const journal = mountJournal(root.querySelector("#bt-journal"));
journal.setTrader(focus);
// how this trader learns from its own bets (learnpane.js): only refreshed while that panel is open
const learn = mountLearn(root.querySelector("#bt-learn"));
learn.setTrader(focus);
function showPane() {
  root.querySelectorAll("#bt-pane button").forEach((b) => b.classList.toggle("on", b.dataset.pane === pane));
  $("#bt-think").hidden = pane !== "think";
  $("#bt-log-card").hidden = pane !== "log";
  $("#bt-journal").hidden = pane !== "journal";
  journal.setShown(shown && pane === "journal");
  $("#bt-learn").hidden = pane !== "learn";
  learn.setShown(shown && pane === "learn");
}
showPane();
root.querySelector("#bt-pane").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-pane]");
  if (!b) return;
  pane = b.dataset.pane;
  try { localStorage.setItem("btPane", pane); } catch {}
  showPane();
  if (pane === "log") { logHtml = ""; loadLog(); } else { lastHtml = ""; render(); }
});

function viewBar() {
  return `<span class="seg" id="bt-view"><button data-view="simple" class="${view === "simple" ? "on" : ""}">Simple</button><button data-view="trees" class="${view === "trees" ? "on" : ""}">Decision tree</button><button data-view="chart" class="${view === "chart" ? "on" : ""}">Chart</button></span>`;
}
function modeBadge(m) {
  return m === "live" ? '<span class="lm live">REAL</span>' : m === "paper" ? '<span class="lm paper">PAPER</span>' : '<span class="bt-off">OFF</span>';
}
function votesHtml(r) {
  if (!r.votes || !r.votes.length) return "";
  return '<div class="bt-votes">' + r.votes.map((v) => `<div>${v.good ? '<b class="up">✓</b>' : '<b class="down">✗</b>'} <b>${esc(v.name)}</b> <span class="dim">(trusted ${Math.round(v.trust * 100)}%)</span>: ${esc(v.why)}</div>`).join("") + "</div>";
}
const coinsOf = () => (data ? [...new Set(data.bots.flatMap((b) => b.plan.map((r) => r.asset)))].filter((c) => c !== "ALL").sort() : []);
const bot = () => (data ? data.bots.find((b) => b.key === focus) || data.bots[0] : null);

// ---- the decision tree of this trader
function stops(b) {
  const idx = new Map(b.tree.map((s, i) => [s.id, i]));
  return b.plan.map((r) => ({ ...r, i: idx.has(r.step) ? idx.get(r.step) : 0 }));
}
function chip(r) {
  const cls = r.step === "buy" ? (r.state === "ordering" ? "go" : "buy") : r.state === "waiting" ? "wait" : r.state === "at-target" ? "held" : "no";
  const side = r.side ? ` <span class="${r.side === "YES" ? "up" : "down"}">${r.side}</span>` : "";
  return `<button class="bt-chip ${cls}${picked === r.asset ? " picked" : ""}" data-coin="${esc(r.asset)}" title="${esc(r.reason)}">${esc(r.asset)}${side}</button>`;
}
function treeHtml(b) {
  const rows = stops(b);
  const mine = picked ? rows.find((r) => r.asset === picked) : null;
  const last = b.tree.length - 1;
  const steps = b.tree.map((s, i) => {
    const here = rows.filter((r) => r.i === i);
    const passed = rows.filter((r) => r.i > i).length;
    const reached = rows.filter((r) => r.i >= i).length;
    const mark = !mine ? "" : mine.i > i ? '<b class="up">✓</b>' : mine.i === i ? (i === last ? '<b class="up">●</b>' : '<b class="down">✗</b>') : '<span class="dim">·</span>';
    const state = mine ? (mine.i > i ? "pass" : mine.i === i ? (i === last ? "buy" : "stop") : "never") : reached ? "" : "never";
    const why = mine && mine.i === i ? `<div class="bt-why small">${esc(mine.reason)}${votesHtml(mine)}</div>` : "";
    const count = i === last ? "" : `<span class="bt-count dim">${reached ? passed + " of " + reached + " through" : ""}</span>`;
    return `<li class="bt-step ${i === last ? "bt-buy " : ""}${state}"><div class="bt-row">${mark ? `<span class="bt-mark">${mark}</span>` : ""}<span class="bt-label">${esc(s.label)}</span>${count}</div>${here.length ? `<div class="bt-chips">${here.map(chip).join("")}</div>` : ""}${why}</li>`;
  });
  return `<ol class="bt-tree">${steps.join("")}</ol>`;
}
function eventsHtml(b) {
  if (!b.events.length) return '<div class="dim small">Nothing bought or sold yet this run.</div>';
  return '<div class="bt-events small">' + b.events.map((e) => {
    const what = e.kind === "sell" ? `<b>SOLD</b> ${e.contracts} ${e.side} @ ${cents(e.price)} <b class="${e.pnlUsd >= 0 ? "up" : "down"}">${e.pnlUsd >= 0 ? "+" : "-"}${usd(Math.abs(e.pnlUsd))}</b>` : e.contracts > 0 ? `<b>BOUGHT</b> ${e.contracts} ${e.side} @ ${cents(e.price)}` : `<b>${esc(String(e.status).toUpperCase())}</b> ${e.side}`;
    return `<div title="${esc(e.note)}"><span class="mono dim">${clock.format(new Date(e.at))}</span> <span class="lm ${e.mode}">${e.mode === "live" ? "REAL" : "PAPER"}</span> <b>${esc(e.asset)}</b> ${what}</div>`;
  }).join("") + "</div>";
}

// ---- the three views; the chart is built once and then only fed the newest data
let chartView = null;
function render() {
  const b = bot();
  if (!b) return;
  const secs = data.bots.flatMap((x) => x.plan.map((r) => r.secondsToClose)).filter((x) => x != null && x > 0);
  const left = secs.length ? Math.round(Math.min(...secs)) : null;
  const top = `${viewBar()} <span>Live as of <b class="mono">${clock.format(new Date(data.at))}</b>${left != null ? ` · this window closes in <b class="mono">${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}</b>` : ""}${data.learning ? ' · <b class="down">Machine Learning mode</b>' : ""}</span>`;
  if ($("#bt-top").innerHTML !== top) $("#bt-top").innerHTML = top;
  const body = $("#bt-body");
  const chartRoot = $("#bt-chart-root");
  if (view === "chart") {
    body.hidden = true;
    chartRoot.hidden = false;
    // only this trader's decisions: what the other traders think is not shown in its tab
    if (!chartView) chartView = mountBotsChart(chartRoot, { only: b.key });
    chartView.update({ ...data, bots: data.bots.filter((x) => x.key === b.key) });
    lastHtml = "";
    return;
  }
  chartRoot.hidden = true;
  body.hidden = false;
  if (chartView) { chartView.destroy(); chartView = null; chartRoot.innerHTML = ""; }
  let html;
  if (view === "simple") html = simpleHtml(data, b.key, { modeBadge, votesHtml, noPick: true });
  else {
    const coins = coinsOf();
    html = `<div class="bt-pick small" style="margin:4px 0 8px">Follow a coin: ${coins.map((c) => `<button class="bt-chip pick${picked === c ? " picked" : ""}" data-coin="${esc(c)}">${esc(c)}</button>`).join("")}${picked ? ' <button class="btn sm" data-coin="">Show all</button>' : ""}</div>
      <div class="dim small" style="margin-bottom:8px">The checks a market goes through before ${esc(b.name)} buys it, top to bottom. A coin sits at the step that stopped it (hover it for why); coins at <b>BUY</b> got through every check. ${picked ? `Following <b>${esc(picked)}</b>: ✓ passed, ✗ stopped it here, · never got that far.` : "Click a coin to follow its path."} While OFF it still shows what it would do.</div>
      <section class="bt-card ${b.mode}">${treeHtml(b)}<div class="bt-sub small dim">Latest buys and sales</div>${eventsHtml(b)}</section>`;
  }
  if (html !== lastHtml) {
    lastHtml = html;
    body.innerHTML = html;
  }
}

async function load() {
  try {
    const r = await fetch("/api/bots/live", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    data = await r.json();
    if (pane === "think") render();
    fillCoins();
    if (pane === "log") loadLog();
  } catch (e) {
    if (!data) $("#bt-body").innerHTML = `<span class="down small">Could not load what the trader is thinking: ${esc(e.message)}</span>`;
  }
}
function setShown(on) {
  shown = on;
  journal.setShown(on && pane === "journal");
  learn.setShown(on && pane === "learn");
  if (on && !timer) {
    load();
    timer = setInterval(() => { if (!document.hidden && shown) load(); }, 1500);
  } else if (!on && timer) {
    clearInterval(timer);
    timer = null;
  }
}
window.addEventListener("traderfocus", (e) => {
  const { who, on } = e.detail;
  if (who !== focus) {
    focus = who;
    journal.setTrader(who);
    learn.setTrader(who);
    lastHtml = "";
    logHtml = "";
    // the chart shows only its own trader: build it again for the new one
    if (chartView) { chartView.destroy(); chartView = null; $("#bt-chart-root").innerHTML = ""; }
    if (data) { render(); loadLog(); }
  }
  setShown(on);
});

// another top tab: stop refreshing; back on TRADERS: refresh again if the Live section is the one showing
window.addEventListener("tabchange", (e) => setShown(e.detail === "traders" && !root.hidden));

root.addEventListener("click", (e) => {
  const v = e.target.closest("#bt-view [data-view]");
  if (v) {
    view = v.dataset.view;
    try { localStorage.setItem("btView", view); } catch {}
    lastHtml = "";
    return render();
  }
  const b = e.target.closest("#bt-body [data-coin]");
  if (!b) return;
  const c = b.dataset.coin;
  picked = !c || picked === c ? null : c;
  // following a coin in the tree also shows only its decisions in the log
  logF.coin = picked || "";
  logHtml = "";
  render();
  fillCoins();
  loadLog();
});

// ---- the decision log of this trader: every decision (bought, or stopped and why), every order and every sale, newest first
const logF = { coin: "", out: "all" };
let logHtml = "";
let trees = null;
const OUT = {
  buy: '<b class="up">BUY</b>',
  filled: '<b class="up">ORDER FILLED</b>',
  partial: '<b class="up">ORDER PART-FILLED</b>',
  nofill: '<b class="down">ORDER NOT FILLED</b>',
  error: '<b class="down">ORDER ERROR</b>',
  blocked: '<b class="down">ORDER SKIPPED</b>',
};
function outcomeOf(r) {
  if (r.kind === "sell") return `<b>SOLD</b> <b class="${r.pnlUsd >= 0 ? "up" : "down"}">${r.pnlUsd >= 0 ? "+" : "-"}${usd(Math.abs(r.pnlUsd))}</b>`;
  if (r.kind === "order") return OUT[r.status] || esc(r.status);
  if (r.step === "buy") return OUT.buy;
  return r.state === "waiting" ? '<span class="dim">WAITING</span>' : r.state === "at-target" ? '<span class="dim">ALREADY TRADED</span>' : '<b class="down">REJECTED</b>';
}
function stepLabel(r) {
  if (r.kind !== "decision") return r.kind === "sell" ? "sale" : "order";
  const t = trees && trees[r.bot];
  const s = t && t.find((x) => x.id === r.step);
  return s ? esc(s.label) : r.step ? esc(r.step) : '<span class="dim">account</span>';
}
function logRow(r) {
  const lasted = r.until - r.at;
  const when = clock.format(new Date(r.at)) + (lasted >= 2000 ? ` <span class="dim">for ${lasted >= 60000 ? Math.floor(lasted / 60000) + "m " : ""}${Math.round((lasted % 60000) / 1000)}s</span>` : "");
  const side = r.side ? ` <span class="${r.side === "YES" ? "up" : "down"}">${r.side}</span>` : "";
  const what = r.kind === "order" ? ` ${r.contracts || 0}/${r.requested} @ ${r.price != null ? cents(r.price) : "limit " + cents(r.limitPrice)}` : r.kind === "sell" ? ` ${r.contracts} @ ${cents(r.price)}` : r.step === "buy" && r.contracts ? ` ${r.contracts} up to ${cents(r.limitPrice)}` : "";
  const mode = r.mode === "live" ? ' <span class="lm live">REAL</span>' : r.mode === "paper" ? ' <span class="lm paper">PAPER</span>' : "";
  // a trade (a buy that filled, or a sale) opens its journal entry when clicked
  const jl = (r.kind === "order" && (r.contracts || 0) > 0) || r.kind === "sell" ? ` data-jm="${esc(r.mode || "")}" data-jt="${esc(r.ticker || "")}" data-ja="${Number(r.at) || 0}" title="Open this trade's journal entry"` : "";
  return `<tr class="bt-lr ${r.kind}${jl ? " bt-jl" : ""}"${jl}><td class="mono">${when}${mode}</td><td><b>${esc(r.asset)}</b>${side}</td><td>${outcomeOf(r)}${what}</td><td>${stepLabel(r)}</td><td>${esc(r.reason)}${r.votes ? votesHtml(r) : ""}</td></tr>`;
}
async function loadLog() {
  if ($("#bt-f-pause").checked) return;
  try {
    const q = new URLSearchParams({ which: focus, outcome: logF.out, limit: "300", ...(logF.coin ? { coin: logF.coin } : {}) });
    const r = await fetch("/api/bots/decisions?" + q, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    trees = j.trees;
    $("#bt-log-count").textContent = j.total > j.rows.length ? `newest ${j.rows.length} of ${j.total}` : `${j.total} rows`;
    const html = j.rows.length ? j.rows.map(logRow).join("") : '<tr><td colspan="5" class="dim">No decisions yet. They appear as soon as the server has market data (a trader that is OFF still decides what it would do).</td></tr>';
    if (html !== logHtml) {
      logHtml = html;
      $("#bt-log-body").innerHTML = html;
    }
  } catch (e) {
    $("#bt-log-count").textContent = "could not load: " + e.message;
  }
}
function fillCoins() {
  const sel = $("#bt-f-coin");
  const coins = coinsOf();
  const have = [...sel.options].map((o) => o.value).slice(1);
  if (have.join() !== coins.join()) sel.innerHTML = '<option value="">all</option>' + coins.map((c) => `<option>${esc(c)}</option>`).join("");
  sel.value = logF.coin;
}
// open a trade's journal entry: the Journal tab of this panel, scrolled to it
function openJournal(q) {
  if (q.who && q.who !== focus) window.dispatchEvent(new CustomEvent("traderfocus", { detail: { who: q.who, on: true } }));
  pane = "journal";
  try { localStorage.setItem("btPane", pane); } catch {}
  showPane();
  journal.focus(q); // the journal scrolls to the entry itself once it has it
}
$("#bt-log-body").addEventListener("click", (e) => {
  const tr = e.target.closest("tr.bt-jl");
  if (tr) openJournal({ mode: tr.dataset.jm, ticker: tr.dataset.jt, at: Number(tr.dataset.ja) });
});
window.addEventListener("openjournal", (e) => openJournal(e.detail || {}));
$("#bt-f-coin").addEventListener("change", (e) => { logF.coin = e.target.value; picked = logF.coin || null; logHtml = ""; lastHtml = ""; render(); loadLog(); });
$("#bt-f-out").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-out]");
  if (!b) return;
  logF.out = b.dataset.out;
  root.querySelectorAll("#bt-f-out button").forEach((x) => x.classList.toggle("on", x === b));
  logHtml = "";
  loadLog();
});
