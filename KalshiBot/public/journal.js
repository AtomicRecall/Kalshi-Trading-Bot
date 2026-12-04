import { sniperCard } from "/sniper-card.js";
import { copyBtn } from "/copy.js";
import { snapSvg, snapCaption, SHARP_SD, BROAD_MIN } from "/snapchart.js";
import { gateLine, gateRecent, gateState } from "/gate.js";
// Each trader's journal, in its own tab beside "What it is thinking" and "Every decision" (bots.js mounts it): only that trader's trades, newest first:
// what each trade was for, what it cost, what happened, and what to think about next time. Each finished trade also shows its chart snapshot, which can
// be compared with the most similar past trades; the pattern check looks at the late, high-price buys.
//  - Default and Default Gambler: their journals of buys and reviews (/api/learning/state, ?which=gambler for the Gambler's own);
//  - Sniper, Sniper 2, Spicy Sniper: their journals (/api/algo/journal).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toFixed(2));
const sgn = (x) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(Number(x)).toFixed(2));
const cents = (x) => (x == null ? "—" : Math.round(x * 100) + "¢");
const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });

const SN = [["sniper", "Sniper"], ["sniper2", "Sniper 2"], ["spicy", "Spicy Sniper"], ["looker", "The Looker"]];
const whoName = (w) => (w === "paper" ? "Default" : w === "gambler" ? "Default Gambler" : (SN.find(([k]) => k === w) || [w, w])[1]);
let who = (() => { try { return sessionStorage.getItem("hdWho") || "paper"; } catch { return "paper"; } })(); // whose journal
let host = null; // where it is drawn
let shown = false; // on screen (its tab is open)
const learnBy = {}; // Default and Default Gambler: /api/learning/state (the Gambler's with ?which=gambler)
let sn = {}; // Snipers: /api/algo/journal?which=
let err = null;
let last = "";
let timer = 0;
// chart snapshots (they never change once taken), the "similar trades" panels that are open, and the pattern check
const snaps = new Map();
const snapMiss = new Map();
const sims = new Map();
const openSim = new Set();
let study = null;
let studyAt = 0;
let showLosses = false;

async function poll() {
  err = null;
  const k = who;
  try {
    if (k === "paper" || k === "gambler") {
      // the newest 60 entries (as many as it shows), or up to 300 while it looks for a trade that was clicked
      const r = await fetch("/api/learning/state?n=" + (focusReq ? 300 : Math.max(60, keepN)) + (k === "gambler" ? "&which=gambler" : ""), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than this version. Stop it (Ctrl+C) and run npm start again." : "HTTP " + r.status);
      learnBy[k] = await r.json();
    } else {
      const r = await fetch("/api/algo/journal?which=" + k + "&n=" + (focusReq ? 300 : Math.max(60, keepN)), { cache: "no-store" });
      if (r.ok) sn[k] = await r.json();
    }
  } catch (e) { err = e.message; }
  if (Date.now() - studyAt > 60_000) {
    studyAt = Date.now();
    try {
      const r = await fetch("/api/snapshots/study", { cache: "no-store" });
      if (r.ok) study = await r.json();
      for (const s of (study && study.losses) || []) snaps.set(s.id, s);
    } catch {}
  }
  if (k === who) render();
}

/** Fetch the snapshots of these trades that are not loaded yet (one that is not taken yet is asked for again after 30 s). */
async function loadSnaps(ids) {
  const now = Date.now();
  const need = ids.filter((id) => !snaps.has(id) && now - (snapMiss.get(id) || 0) > 30_000).slice(0, 60);
  if (!need.length) return;
  for (const id of need) snapMiss.set(id, now);
  try {
    const r = await fetch("/api/snapshots?ids=" + encodeURIComponent(need.join(",")), { cache: "no-store" });
    if (!r.ok) return;
    const j = await r.json();
    let got = 0;
    for (const s of j.snaps || []) { snaps.set(s.id, s); got++; }
    if (got) render();
  } catch {}
}

async function loadSimilar(id) {
  try {
    const r = await fetch("/api/snapshots/similar?id=" + encodeURIComponent(id) + "&k=12", { cache: "no-store" });
    sims.set(id, r.ok ? await r.json() : { error: "No chart snapshot for this trade yet." });
  } catch { sims.set(id, { error: "Could not reach the server." }); }
  render();
}

const lines = (a) => (a && a.length ? '<ul class="tight small">' + a.map((x) => "<li>" + esc(x) + "</li>").join("") + "</ul>" : '<div class="dim small">—</div>');
const soldWord = (k) => (k === "stop-loss" ? "STOP-LOSS" : k === "take-profit" ? "TAKE-PROFIT" : "SOLD EARLY");

// A loss is the whole cost of the trade: contracts × price + the fee. A trade sold early ends at its sale.
function costBreakdown(j) {
  const st = j.settled;
  const cost = j.contracts * j.avgPrice;
  const fee = j.feeUsd;
  if (!st && !j.sold) return "";
  const total = fee != null ? cost + fee : null;
  const head = '<b>Cost of the trade:</b> ' + j.contracts + " × " + cents(j.avgPrice) + " = " + usd(cost) + (fee != null ? " + " + usd(fee) + " fee = <b>" + usd(total) + "</b>" : " + fee");
  if (j.sold) {
    const s = j.sold;
    return '<div class="small">' + head + ". The " + soldWord(s.kind).toLowerCase() + " sold it at " + cents(s.price) + " (" + j.contracts + " × " + cents(s.price) + " = " + usd(j.contracts * s.price) + ", less its fee): <b class=\"" + (s.pnlUsd >= 0 ? "up" : "down") + '">' + sgn(s.pnlUsd) + "</b> after fees." + (st ? " Held to the end (the window ended " + String(st.result).toUpperCase() + ") it would have " + (st.won ? "won" : "lost") + " " + sgn(st.pnlUsd) + "." : "") + "</div>";
  }
  return '<div class="small">' + head + (st.won ? "" : ". It lost, so the loss is all of it: <b class=\"down\">" + (total != null ? "-" + usd(total) : sgn(st.pnlUsd)) + "</b>") + "</div>";
}

// "What to think about next time before buying": the stop-loss part (if its stop sold it), the take-profit part (if its target sold it), and always the win / loss part
function nextTime(j, en, r, st) {
  const L = j.lesson || {};
  const pats = en && en.patterns && en.patterns.length ? "Pattern it saw: " + en.patterns.map((p) => p.name + " (" + p.horizon + "m chart, strength " + Math.round(p.strength * 100) + "%)").join("; ") + "." : "Pattern it saw: no chart pattern was recorded for this buy.";
  const call = st ? "Its call (" + j.side + ") was " + (st.won ? "RIGHT" : "WRONG") + ": the window ended " + String(st.result || "").toUpperCase() + (j.sold ? " (the trade itself was sold early by its " + soldWord(j.sold.kind).toLowerCase() + ", see above)." : ".") : null;
  return '<div class="small"><b>What to think about next time before buying:</b></div>' +
    (L.stop && L.stop.length ? '<div class="small"><b>🛑 Stop-loss</b></div>' + lines(L.stop) : "") +
    (L.tp && L.tp.length ? '<div class="small"><b>💰 Take-profit</b></div>' + lines(L.tp) : "") +
    '<div class="small"><b>' + (r.verdict === "win" ? "✅ Win" : "❌ Loss") + " / prediction</b></div>" + lines([pats].concat(call ? [call] : [], (r.why || []).map((x) => "Why: " + x), (r.next || []).map((x) => "What to do next time: " + x)));
}

// The trade's chart, its caption, and the "similar trades" panel when open
function simPanel(id) {
  const r = sims.get(id);
  if (!r) return '<div class="small dim">finding the most similar past trades…</div>';
  if (r.error) return '<div class="small dim">' + esc(r.error) + "</div>";
  const t = r.summary;
  if (!t.n) return '<div class="small dim">No finished past trade to compare with yet.</div>';
  const ok = t.winRate != null && t.needs != null && t.winRate >= t.needs;
  return '<div class="small" style="margin-top:6px"><b>The ' + t.n + " most similar past buys</b> <span class=\"dim\">(other windows, one per position: same time left, price, distance from the line, last 5 minutes and move of the other coins)</span>: the call was right in <b>" + t.won + " of " + t.n + "</b> = <b class=\"" + (ok ? "up" : "down") + '">' + Math.round(t.winRate * 100) + "%</b> (at those prices it needs " + (t.needs * 100).toFixed(1) + "%)" + (t.stopped ? " · " + t.stopped + " sold early by the stop-loss" : "") + " · together they made <b class=\"" + (t.pnlUsd >= 0 ? "up" : "down") + '">' + sgn(t.pnlUsd) + "</b></div>" +
    '<div class="snap-grid">' + r.similar.map((s) => '<div class="snap-cell">' + snapSvg(s, { w: 240, h: 72, compact: true }) + snapCaption(s, { compact: true }) + '<div class="small dim">' + et.format(new Date(s.at)) + " ET · " + esc(whoName(s.who)) + "</div></div>").join("") + "</div>";
}
function snapBlock(id, closed) {
  if (!closed) return "";
  const s = snaps.get(id);
  if (!s) return '<div class="snap small dim">📈 chart snapshot: taken about a minute after the window closes and its result is known</div>';
  const open = openSim.has(id);
  return '<div class="snap">' + snapSvg(s) + snapCaption(s) + '<button class="btn sm" data-sim="' + esc(id) + '">' + (open ? "Hide similar trades" : "Compare with similar past trades") + "</button>" + (open ? simPanel(id) : "") + "</div>";
}

function paperCard(j) {
  const st = j.settled;
  const r = j.review;
  const s = j.sold;
  // a trade sold early is decided by its sale; the window's result is what holding would have done
  const badge = s
    ? '<b class="' + (s.pnlUsd >= 0 ? "up" : "down") + '">' + (s.kind === "take-profit" ? "💰 " : "🛑 ") + soldWord(s.kind) + " " + sgn(s.pnlUsd) + "</b>" + (st ? ' <span class="dim small">(window ended ' + String(st.result).toUpperCase() + ": held, it would have " + (st.won ? "won" : "lost") + " " + sgn(st.pnlUsd) + ")</span>" : "")
    : st ? '<b class="' + (st.won ? "up" : "down") + '">' + (st.won ? "✅ WON" : "❌ LOST") + " " + sgn(st.pnlUsd) + "</b>" : '<b class="dim">window still open or awaiting payout</b>';
  const en = j.entry;
  const parts = [
    '<div class="small"><b>What it did:</b> ' + esc(en ? en.did : "Bought " + j.contracts + " " + j.side + " on " + j.asset) + "</div>",
    costBreakdown(j),
    j.snapId ? snapBlock(j.snapId, !!st) : "",
    '<div class="small"><b>Why:</b></div>' + lines(en ? en.why : []),
  ];
  parts.push(copyBtn({ who, mode: j.mode, ticker: j.ticker, side: j.side, contracts: j.contracts, at: j.at, closeMs: j.closeMs, asset: j.asset, price: j.avgPrice ?? j.price ?? j.entry }));
  if (r) parts.push('<div class="small"><b>What happened:</b></div>' + lines(r.happened), '<div class="small"><b>What did not go as planned:</b></div>' + lines(r.notAsPlanned), '<div class="small"><b>Why:</b></div>' + lines(r.why), nextTime(j, en, r, st));
  const bad = s ? s.pnlUsd < 0 : st && !st.won;
  return '<div class="lesson kd ' + (st || s ? (bad ? "bad" : "") : "off") + '"><div class="kd-h">' + badge + " · <b>" + esc(j.asset) + " " + esc(j.side) + "</b> ×" + j.contracts + " @ " + cents(j.avgPrice) + ' <span class="dim small">' + et.format(new Date(j.at)) + " ET · " + (j.mode === "paper" ? "paper" : "real") + "</span></div>" + parts.join("") + "</div>";
}

// Pattern check: the buys at 88¢+ in the last 3 minutes, with and without the warning sign (a sharp move its way just before, or the whole market moving)
function patternBox() {
  if (!study) return "";
  const pct = (t) => (t.n ? Math.round(t.winRate * 100) + "%" : "—");
  const row = (lab, t) => '<tr><td>' + lab + '</td><td class="num">' + t.n + '</td><td class="num">' + t.won + '</td><td class="num"><b class="' + (t.n && t.winRate >= t.needs ? "up" : t.n ? "down" : "dim") + '">' + pct(t) + '</b></td><td class="num">' + (t.needs != null ? (t.needs * 100).toFixed(1) + "%" : "—") + '</td><td class="num"><b class="' + (t.pnlUsd >= 0 ? "up" : "down") + '">' + (t.n ? sgn(t.pnlUsd) : "—") + "</b></td></tr>";
  const o = study.overall, rc = study.recent;
  if (!o.all.n) return '<div class="lesson small">🔎 <b>Pattern check</b>: no finished buy at 88¢+ in the last 3 minutes has a chart snapshot yet. Snapshots are taken from the price feed of the last 72 hours, a minute after each window closes.</div>';
  const sign = "⚠ right after a sharp move its way (" + SHARP_SD + "+ SD in 5 min) or " + BROAD_MIN + "+ other coins moving the same way";
  const table = (t) => '<table class="small tp-table pat-table"><tr><th></th><th class="num">positions</th><th class="num">won</th><th class="num">win rate</th><th class="num">needs</th><th class="num">profit</th></tr>' + row("all of them", t.all) + row(sign, t.sharp) + row("the rest", t.rest) + "</table>";
  const gates = study.gates || {};
  const names = [["paper", "Default"], ...SN, ["gambler", "Default Gambler"]].filter(([k]) => k === who);
  const gateHtml = '<div class="small" style="margin-top:6px"><b>⚠ Warning-sign rule (automatic, per trader)</b>: each trader skips these setups while they lose at the prices it pays, keeps watching every skipped one as if it had bought it, and buys them again once its record says they pay.</div><ul class="tight small">' +
    names.map(([k, n]) => (gates[k] ? "<li>" + gateLine(n, gates[k]) + (gates[k].recent && gates[k].recent.length ? '<details><summary class="dim">its last ' + gates[k].recent.length + " setups</summary>" + gateRecent(gates[k]) + "</details>" : "") + "</li>" : "")).join("") + "</ul>";
  const grid = showLosses ? '<div class="snap-grid">' + study.losses.map((s) => '<div class="snap-cell">' + snapSvg(s, { w: 240, h: 72, compact: true }) + snapCaption(s, { compact: true }) + '<div class="small dim">' + et.format(new Date(s.at)) + " ET · " + esc(whoName(s.who)) + "</div></div>").join("") + "</div>" : "";
  return '<details class="lesson pattern" ' + (showLosses || patOpen ? "open" : "") + ' id="jn-pattern"><summary class="small"><b>🔎 Pattern check: buys at 88¢+ in the last 3 minutes</b> · ' + o.all.n + " positions, won " + pct(o.all) + " (needs " + (o.all.needs * 100).toFixed(1) + "%) · " + study.sharpLosses + " of " + (o.all.n - o.all.won) + " losses came right after a sharp or market-wide move" + (study.gates ? " · rule: " + names.map(([k, n]) => (study.gates[k] ? n + " " + gateState(study.gates[k]) : "")).filter(Boolean).join(" · ") : "") + "</summary>" + gateHtml +
    '<div class="small dim">Each row counts positions (top-ups of one market merged). <b>Needs</b> is the win rate the prices paid need to break even after fees. The charts are in the coin\'s own "one-minute moves", so every coin can be compared with every other.</div>' +
    '<div class="small" style="margin-top:4px"><b>All the snapshots</b></div>' + table(o) +
    (rc.all.n && study.earlier.all.n ? '<div class="small" style="margin-top:4px"><b>Last 48 hours</b></div>' + table(rc) + '<div class="small" style="margin-top:4px"><b>Before that</b></div>' + table(study.earlier) : "") +
    '<div class="small" style="margin-top:6px"><button class="btn sm" data-losses="1">' + (showLosses ? "Hide the losses" : "Show the late losses side by side (" + study.losses.length + ")") + "</button></div>" + grid + "</details>";
}
let patOpen = false;

const tag = (name) => '<div class="small dim" style="margin:10px 0 2px"><b>' + name + "</b></div>";

// ---- "Copy for Claude": each entry, as written in the journal plus its raw data, in one block to paste into a chat
const copyData = new Map(); // entry key -> { who, raw }
const BUTTON_LABELS = /^(📋 Copy for Claude|✅ Copied|Copy with real money|Compare with similar past trades|Hide similar trades)$/;
/** Put the copy button on a journal card and remember the entry's data for it. */
function withCopy(html, key, raw) {
  copyData.set(key, { who, raw });
  // which trade it is (paper / real money, market, time of the buy): a click on a trade elsewhere on the page scrolls here
  const tag = raw ? ` data-jm="${esc(raw.mode)}" data-jt="${esc(raw.ticker)}" data-ja="${Number(raw.at) || 0}"` : "";
  return html.replace(/^(<div class="lesson kd[^"]*")>/, `$1${tag}>`).replace(/^(<div class="lesson kd[^"]*"[^>]*>)/, `$1<button class="btn sm jn-copy" data-jcopy="${esc(key)}" title="Copy everything about this trade, ready to paste to Claude">📋 Copy for Claude</button>`);
}
/** Arrays longer than this are cut in the raw data (price samples and the like add nothing to read). */
const trimArrays = (k, v) => (Array.isArray(v) && v.length > 30 ? [...v.slice(0, 30), `… ${v.length - 30} more`] : v);
function copyText(card, key) {
  const d = copyData.get(key);
  const written = card.innerText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !BUTTON_LABELS.test(l))
    .join("\n");
  return [
    "=== KALSHI BOT TRADE (journal entry) ===",
    "Trader: " + whoName(d ? d.who : who) + " (key: " + (d ? d.who : who) + ")",
    "Copied: " + new Date().toISOString(),
    "",
    "--- As written in the journal ---",
    written,
    "",
    "--- Raw data (JSON) ---",
    d ? JSON.stringify(d.raw, trimArrays, 2) : "(not available)",
    "=== END OF TRADE ===",
  ].join("\n");
}
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // older browsers, or no clipboard permission: the old way
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch {}
    ta.remove();
    return ok;
  }
}

function render() {
  if (!host) return;
  const learn = learnBy[who];
  if (err && (who === "paper" || who === "gambler") && !learn) { host.innerHTML = '<div class="warnbox small">' + esc(err) + "</div>"; return; }
  const items = [];
  const ids = [];
  if ((who === "paper" || who === "gambler") && learn) for (const j of learn.journal || []) {
    items.push({ at: j.at, mode: j.mode, ticker: j.ticker, html: withCopy(paperCard(j), who + ":" + j.mode + ":" + j.ticker + ":" + j.at, j) });
    if (j.settled && j.snapId) ids.push(j.snapId);
  }
  const name = (SN.find(([k]) => k === who) || [])[1];
  if (name && sn[who]) for (const e of sn[who].entries || []) {
    const id = who + ":" + e.mode + ":" + e.ticker + ":" + e.at;
    const closed = e.status !== "open";
    items.push({ at: e.at, mode: e.mode, ticker: e.ticker, html: withCopy(sniperCard(e, snapBlock(id, closed), who), id, e) });
    if (closed) ids.push(id);
  }
  items.sort((a, b) => b.at - a.at);
  // a trade clicked elsewhere: show at least as far down as its entry (the buy itself, or for a sale the buy it closed)
  const fi = focusReq ? findItem(items, focusReq) : -1;
  const showN = Math.max(60, keepN, fi + 1);
  // a Sniper's own requirements and record so far
  let knobs = "";
  if (name && sn[who] && sn[who].summary && sn[who].params) {
    const s = sn[who].summary;
    const p = sn[who].params;
    const minP = who === "spicy" ? Math.min(p.minP, 0.95) : p.minP; // Spicy Sniper never asks the model for more than 95%
    knobs = '<div class="small">' + s.trades + " reviewed (" + s.wins + " good), net <b class=\"" + (s.netUsd >= 0 ? "up" : "down") + '">' + sgn(s.netUsd) + "</b> · needs the model " + Math.round(minP * 100) + "%+ sure</div>";
  }
  const loading = ((who === "paper" || who === "gambler") && !learn) || (name && !sn[who]);
  const html =
    '<div class="hd-warn small">Every trade of this trader, newest first. Profit is what a trade ended for minus what it cost, after fees; a loss is the whole cost: contracts × price + fee.' + (who === "gambler" ? " Default Gambler keeps this journal on its own: it follows Default's lessons but never changes them." : "") + "</div>" +
    (who === "gambler" ? "" : patternBox()) +
    knobs +
    (items.length ? items.slice(0, showN).map((x) => x.html).join("") : '<div class="small dim" style="margin-top:8px">' + (loading ? "loading…" : "No trades yet. Start this trader (FAKE MONEY or REAL MONEY) and each trade appears here.") + "</div>") +
    (learn && learn.saved ? '<div class="small dim" style="margin-top:8px">💾 saved to data/' + esc(learn.saved.rulesFile || "learning.jsonl") + "</div>" : "");
  if (html !== last) { last = html; host.innerHTML = html; }
  void loadSnaps(ids.slice(0, 120));
  if (focusReq) scrollToFocus(items, fi, loading);
}

// ---- open one trade's entry: from a click on a trade in "Every decision" or in the trades list
let focusReq = null; // { mode, ticker, at, tries }
let keepN = 60; // after one was opened, the journal keeps showing down to it (until another trader is picked)
/** The entry of a trade: the buy at that time, or (a sale, or a time a little off) the latest buy of that market at or before it. */
function findItem(items, q) {
  let best = -1;
  for (let i = 0; i < items.length; i++) {
    const x = items[i];
    if (x.ticker !== q.ticker || (q.mode && x.mode !== q.mode)) continue;
    if (Math.abs(x.at - q.at) <= 3000) return i;
    if (x.at <= q.at + 3000 && (best < 0 || x.at > items[best].at)) best = i;
  }
  return best;
}
function scrollToFocus(items, fi, loading) {
  const q = focusReq;
  const it = fi >= 0 ? items[fi] : null;
  const card = it ? [...host.querySelectorAll(".lesson[data-jt]")].find((c) => c.dataset.jt === it.ticker && c.dataset.jm === it.mode && Number(c.dataset.ja) === it.at) : null;
  if (card) {
    focusReq = null;
    keepN = Math.max(keepN, fi + 1);
    // bring it to just below the page's sticky header: first inside a panel that scrolls on its own (on wide screens), then the page
    const head = document.querySelector("header.top");
    const gap = (head ? head.getBoundingClientRect().height : 0) + 12;
    for (let p = card.parentElement; p && p !== document.body; p = p.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight + 5) {
        p.scrollTop += card.getBoundingClientRect().top - p.getBoundingClientRect().top - 8;
        break;
      }
    }
    window.scrollTo({ top: Math.max(0, window.scrollY + card.getBoundingClientRect().top - gap), behavior: "smooth" });
    card.classList.add("jn-focus");
    setTimeout(() => card.classList.remove("jn-focus"), 2600);
    return;
  }
  // not there yet: wait for the journal to load (a few times), then say so
  if (loading || ++q.tries < 4) return;
  focusReq = null;
  const note = document.createElement("div");
  note.className = "warnbox small";
  note.textContent = "That trade has no journal entry here yet (its entry is written when the buy is made, and the journal keeps its newest entries).";
  host.prepend(note);
  const head = document.querySelector("header.top");
  window.scrollTo({ top: Math.max(0, window.scrollY + host.getBoundingClientRect().top - (head ? head.getBoundingClientRect().height : 0) - 12), behavior: "smooth" });
  setTimeout(() => note.remove(), 5000);
}

/** Draw the journal into `el`; bots.js says whose journal to show and whether its tab is open. */
export function mountJournal(el) {
  host = el;
  host.addEventListener("click", async (e) => {
    const c = e.target.closest("button[data-jcopy]");
    if (c) {
      const card = c.closest(".lesson");
      const ok = card ? await copyToClipboard(copyText(card, c.dataset.jcopy)) : false;
      c.textContent = ok ? "✅ Copied" : "Copy failed";
      setTimeout(() => { c.textContent = "📋 Copy for Claude"; }, 1800);
      return;
    }
    const s = e.target.closest("button[data-sim]");
    if (s) {
      const id = s.dataset.sim;
      if (openSim.has(id)) openSim.delete(id);
      else { openSim.add(id); if (!sims.has(id)) void loadSimilar(id); }
      last = "";
      render();
      return;
    }
    if (e.target.closest("button[data-losses]")) { showLosses = !showLosses; patOpen = true; last = ""; render(); }
  });
  host.addEventListener("toggle", (e) => { if (e.target.id === "jn-pattern") patOpen = e.target.open; }, true);
  return {
    /** Scroll to one trade's entry (and briefly highlight it), once the journal has it. */
    focus(q) {
      focusReq = { mode: q.mode || null, ticker: q.ticker, at: Number(q.at) || 0, tries: 0 };
      last = "";
      render();
      if (shown) void poll();
    },
    setTrader(k) {
      if (k === who) return;
      who = k;
      keepN = 60;
      last = "";
      render();
      if (shown) void poll();
    },
    setShown(on) {
      shown = on;
      if (on) {
        last = "";
        render();
        void poll();
        if (!timer) timer = setInterval(() => { if (shown && !document.hidden) void poll(); }, 5000);
      } else if (timer) {
        clearInterval(timer);
        timer = 0;
      }
    },
  };
}
