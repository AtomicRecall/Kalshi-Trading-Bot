// TRADERS tab: the trader picker with Stop all and the shared options next to it (the paper balance is in the page header), then one trader at a time: on the left its clock, its FAKE MONEY and REAL MONEY
// buttons, its stop-loss and take-profit, its account, positions and results, next orders and attempts. The API key is connected from the header (key.js).
import { copyBtn } from "/copy.js";
import { gateLine } from "/gate.js";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const NAMES = { paper: "Default", sniper: "Sniper", sniper2: "Sniper 2", spicy: "Spicy Sniper", gambler: "Default Gambler", looker: "The Looker" };
const ORDER = ["paper", "sniper", "sniper2", "spicy", "gambler", "looker"];

let token = "";
let st = null; // /api/trade/state (key, risk, options)
const S = { paper: null, sniper: null, sniper2: null, spicy: null, gambler: null, looker: null }; // /api/algo/state?which=
let paperInfo = null; // /api/paper/state
let who = sessionStorage.getItem("hdWho") || "paper";
// the trades section shows a trader's "paper" or "live" trades. It follows what that trader is running (Real money while it runs on real money,
// else Paper); a toggle you click is kept for that trader only, and only until that trader's mode changes
const secPick = {};
const secFor = (k) => {
  const mode = S[k] ? S[k].mode : "off";
  const p = secPick[k];
  return p && p.mode === mode ? p.sec : mode === "live" ? "live" : "paper";
};

async function api(path, body) {
  const opts = body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "content-type": "application/json", "x-trade-token": token }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
async function envToken() {
  const j = await fetch("/api/env", { cache: "no-store" }).then((r) => r.json());
  return j.token;
}
async function postJson(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-trade-token": await envToken() }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j;
}

const house = document.createElement("div");
house.innerHTML = `
<div class="hd-clock small" id="hd-clock"></div>
<div class="hd-actions" id="hd-buttons">
  <span class="btn-pair" data-k="paper"><button id="m-paper" class="btn">Default (FAKE MONEY)</button><button id="m-paper-real" class="btn live">Default (REAL MONEY)</button></span>
  <span class="btn-pair" data-k="sniper"><button id="m-sniper" class="btn both">Sniper (FAKE MONEY)</button><button id="m-sniper-real" class="btn live">Sniper (REAL MONEY)</button></span>
  <span class="btn-pair" data-k="sniper2"><button id="m-s2" class="btn both">Sniper 2 (FAKE MONEY)</button><button id="m-s2-real" class="btn live">Sniper 2 (REAL MONEY)</button></span>
  <span class="btn-pair" data-k="spicy"><button id="m-sp" class="btn spicy">🌶️ Spicy Sniper (FAKE MONEY)</button><button id="m-sp-real" class="btn live">Spicy Sniper (REAL MONEY)</button></span>
  <span class="btn-pair" data-k="gambler"><button id="m-gb" class="btn">🎲 Default Gambler (FAKE MONEY)</button><button id="m-gb-real" class="btn live">Default Gambler (REAL MONEY)</button></span>
  <span class="btn-pair" data-k="looker"><button id="m-lk" class="btn">👀 The Looker (FAKE MONEY)</button><button id="m-lk-real" class="btn live">The Looker (REAL MONEY)</button></span>
  <button id="m-stop" class="btn stop">■ Stop all</button>
</div>
<div class="hd-sets small">
  <label>Paper balance $ <input id="c-bal" type="number" min="1" step="any" inputmode="decimal" style="width:130px"></label>
  <button id="c-bal-set" class="btn sm">Set</button>
  <span class="dim" id="c-bal-note">the amount a paper account starts with; changing it does not delete trades, use Reset to start the P&amp;L over</span>
  <details class="hd-opts"><summary class="btn">Options</summary>
    <div class="hd-opts-body small">
      <div class="dim">These apply to <b>every</b> trader.</div>
      <label>Risk level <select id="c-risk"><option value="cautious">Cautious</option><option value="balanced">Balanced (default)</option><option value="aggressive">Aggressive</option></select></label>
      <div id="c-risk-note" class="dim"></div>
      <label>Contracts <select id="c-partial"><option value="whole">Whole contracts only</option><option value="partial">Partial contracts (down to 0.01)</option></select></label>
      <label class="chk"><input id="c-autoshard" type="checkbox"> <b>Move cash to Kalshi's crypto shard automatically</b> <span class="dim">(real money: when Kalshi refuses an order because its crypto shard is short of cash, the bot moves the shortfall over from your other shard and sends the order again, as the Kalshi app does by itself; a move inside your own account, nothing leaves it)</span></label>
      <div class="dim">Partial contracts: each buy spends exactly its stake, buying hundredths of a contract (like the Kalshi app), instead of rounding down to whole contracts. Applies to paper and real money alike.</div>
      <div class="dim"><b>Machine Learning</b> mode (top of the page) changes the aim to learning, on paper only.</div>
    </div>
  </details>
</div>
<div id="c-msg" class="small down"></div>
<div class="hd-sets small" id="hd-stopcfg">
  <b id="sc-title">Stop-loss</b>
  <label class="chk"><input id="sc-on" type="checkbox"> <b>on</b></label>
  <label>sell when the bid is <input id="sc-cents" type="number" min="1" max="95" step="1" placeholder="auto" style="width:70px"> ¢ below the price paid</label>
  <label>and stays there <input id="sc-hold" type="number" min="0" max="60" step="1" style="width:60px"> s</label>
  <label class="chk" title="While a hit stop waits to sell: hold off while the chart clearly turns back toward the position's side (at most 30 s, never once the bid is 10¢ under the stop), sell at once while it keeps going against it"><input id="sc-chart" type="checkbox"> watch the chart while a hit stop waits</label>
  <label class="chk" title="Trend stop: instead of the contract's price it watches the coin's chart. It sells when the coin has moved this many of its usual one-minute moves against the position in the last 60 seconds and is still moving that way. While it is on, the price distance on the left is not used."><input id="sc-trend" type="checkbox"> <b>trend stop</b>: sell on the coin's trend instead, when it moves <input id="sc-tmoves" type="number" min="0.3" max="10" step="0.1" style="width:64px"> one-minute moves against it in 60 s</label>
  <span id="sc-thesis"><label class="chk"><input id="sc-th" type="checkbox"> also sell if the price crosses the line by <input id="sc-sd" type="number" min="0.05" max="5" step="0.05" style="width:70px"> SD</label></span>
  <span id="sc-autobox"><label class="chk"><input id="sc-auto" type="checkbox"> automatic width follows what it learned</label></span>
  <button id="sc-save" class="btn sm">Save</button>
  <span class="dim">Blank distance = automatic. Applies at once to open protected buys, paper and real.</span>
  <div id="sc-live" class="tp-live"></div>
</div>
<div class="hd-sets small" id="hd-tpcfg" hidden>
  <b id="tp-title">Take-profit (Default)</b>
  <label class="chk"><input id="tp-on" type="checkbox"> on</label>
  <label class="chk"><input id="tp-auto" type="radio" name="tp-mode" value="auto"> automatic (learned)</label>
  <label class="chk"><input id="tp-manual" type="radio" name="tp-mode" value="manual"> my own</label>
  <input id="tp-cents" type="number" min="5" max="90" step="1" style="width:70px"> ¢ above the price paid
  <button id="tp-save" class="btn sm">Save</button>
  <span class="dim" id="tp-note">Only for buys made in the first 5 minutes of a window. When the contract's bid reaches the target it is sold and the profit taken.</span>
  <div id="tp-live" class="tp-live"></div>
</div>
`;

// ------------------------------------------------------------------ the TRADERS tab: pick a trader, then its account, positions and results, next orders and attempts
// the picker (with Stop all and the shared options next to it) across the top; under it the picked trader on the left and, on the right, what it is
// thinking or every decision it made (bots.js), only ever for that trader
$("#traders-body").innerHTML = `
<div class="tr-pickbar"><div id="hd-who" class="hd-who"></div><div id="tr-global" class="tr-global"></div></div>
<div id="t-msg" class="small down"></div>
<div class="tr-split">
  <div class="tr-left">
    <div id="hd-about" class="hd-about small"></div>
    <div id="trader-ctrl" class="trader-ctrl"></div>
    <div id="hd-stats" class="hd-stats"></div>
    <div id="hd-shard" class="hd-shard small"></div>
    <section id="hd-paperbox" class="hd-paper"><div id="hd-paper-sum" class="hd-paper-sum">📝 PAPER TRADING</div><div id="hd-paper"></div></section>
    <div id="trader-risk" class="trader-ctrl"></div>
  </div>
  <div class="tr-right"><div id="hd-pane"><div id="hd-live"></div></div></div>
</div>`;

// shared settings above the picker: what the traders are, the paper balance and the options, Stop all
{
  const top = $("#traders-top");
  const stopAll = house.querySelector("#m-stop");
  stopAll.title = "Stops every trader at once (real-money stop-losses keep protecting what the bot bought while your key is connected)";
  // Stop all and the shared options sit next to the trader picker
  $("#tr-global").append(stopAll, house.querySelector(".hd-opts"));
  // the paper balance sits in the trader tab, next to its FAKE MONEY / REAL MONEY buttons: the picked trader's own starting amount (or, while the
  // balance is shared, the one shared paper account's)
  const bal = document.createElement("span");
  bal.className = "hd-bal small";
  const lab = house.querySelector("#c-bal").closest("label");
  lab.firstChild.textContent = "📝 Paper starting balance $ ";
  bal.append(lab, house.querySelector("#c-bal-set"));
  // shared: every trader's paper trades draw on one paper account of that amount; off: each trader has its own
  const share = document.createElement("label");
  share.className = "hd-bal-share";
  share.title = "On: every trader's paper (FAKE MONEY) trades draw on ONE paper account, so together they can never spend more than this amount. Off: each trader gets its own paper account of this amount.";
  share.innerHTML = `<input type="checkbox" id="c-bal-shared"> 🤝 Shared by all traders`;
  bal.append(share);
  // while it is shared: keep the picked trader out of it, so it trades on its own paper account (of its own amount) instead
  const solo = document.createElement("label");
  solo.className = "hd-bal-share";
  solo.hidden = true;
  solo.innerHTML = `<input type="checkbox" id="c-bal-solo"> <span id="c-bal-solo-txt">🚪 Keep this trader out of it</span>`;
  bal.append(solo);
  // real money: this trader's own balance, or (empty) it shares the Kalshi account with the other real-money traders
  const own = document.createElement("span");
  own.className = "hd-bal hd-own small";
  own.title = "Give this trader its own real-money balance: it sizes its bets from this amount (plus what its real trades make or lose) and never has more than that at work, whatever the Kalshi account holds. Empty: it shares the account's cash with the other real-money traders.";
  own.innerHTML = `<label>💵 Own real balance $ <input id="c-own" type="number" min="0.01" step="any" inputmode="decimal" placeholder="shared"></label><button id="c-own-set" class="btn sm">Set</button><button id="c-own-clear" class="btn sm" title="Share the Kalshi account with the other real-money traders again">Share</button><span class="dim" id="c-own-left"></span>`;
  // the explanation of the traders now sits in each trader's own tab ("About this trader"); this card only keeps the message line, out of sight
  top.append(house.querySelector("#c-msg"));
  top.hidden = true;
  // the picked trader's own controls: its clock and its two buttons
  const ctrl = $("#trader-ctrl");
  ctrl.append(house.querySelector("#hd-clock"), house.querySelector("#hd-buttons"));
  $("#hd-buttons").append(bal, own);
  // its stop-loss and take-profit sit at the bottom
  $("#trader-risk").append(house.querySelector("#hd-stopcfg"), house.querySelector("#hd-tpcfg"));
}

// ------------------------------------------------------------------ the 15-minute clock (shown in each trader's controls)
const WIN = 900_000;
function tickClock() {
  const now = Date.now();
  const left = Math.max(0, Math.ceil(((Math.floor(now / WIN) + 1) * WIN - now) / 1000));
  const el = $("#hd-clock");
  // the header's countdown: time left, how much of the window has gone, and a warning colour in the last minutes
  const hl = $("#wt-left");
  if (hl) {
    hl.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    const box = $("#win-timer");
    box.classList.toggle("soon", left <= 180 && left > 60);
    box.classList.toggle("last", left <= 60);
    $("#wt-fill").style.width = `${Math.min(100, ((WIN / 1000 - left) / (WIN / 1000)) * 100).toFixed(1)}%`;
    const closeAt = new Date((Math.floor(now / WIN) + 1) * WIN);
    box.title = `This 15-minute window closes at ${closeAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}. Every asset's Kalshi window opens and closes together (:00, :15, :30, :45 on the clock).`;
  }
  if (el) el.innerHTML = `⏱ <b>Shared 15-minute clock</b>: this window closes in <b class="mono">${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}</b> <span class="dim">· every asset opens and closes together; a trader waits for the new market to open and never buys the old one.</span>`;
}
tickClock();
setInterval(tickClock, 1000);

// ------------------------------------------------------------------ key area
// ------------------------------------------------------------------ the stop-loss learning panel (twin of the take-profit one)
function renderStopLive(a, k) {
  const el = $("#sc-live");
  if (!el || !a) return;
  const box = $("#hd-stopcfg");
  const learnsStop = !!(a.tp && a.tp.rules && a.tp.rules.stopLearning);
  $("#sc-autobox").hidden = !learnsStop;
  if (learnsStop) {
    const t = a.tp.stop;
    if (!box.contains(document.activeElement)) $("#sc-auto").checked = !!t.auto;
    const manual = a.stopCfg && a.stopCfg.stopCents != null;
    const ex = t.example.map((x) => "a " + Math.round(x.price * 100) + "¢ buy stops " + x.cents + "¢ below").join(", ");
    const bars = t.learning.table.length ? '<table class="small tp-table"><tr>' + t.learning.table.map((x) => '<td class="' + (Math.abs(x.mult - t.mult) < 0.15 ? "now" : "") + '">×' + x.mult.toFixed(1) + '<br><b class="' + (x.avgCents >= 0 ? "up" : "down") + '">' + (x.avgCents >= 0 ? "+" : "") + x.avgCents.toFixed(1) + "¢</b></td>").join("") + "</tr></table>" : "";
    const done = a.tp.entries.filter((e) => e.result && e.result.stop);
    const rowOf = (e) => {
      const r = e.result.stop;
      return '<div class="small">' + esc(e.asset) + " " + esc(e.side) + " ×" + e.contracts + " @ " + cents(e.entry) + " · <b>" + (r.how === "stopped" ? "stopped out" : r.how === "off" ? "no stop set" : "stop not hit") + '</b> <b class="' + (e.result.netUsd >= 0 ? "up" : "down") + '">' + (e.result.netUsd >= 0 ? "+" : "-") + usd(Math.abs(e.result.netUsd)) + "</b>" + (r.bestMult != null ? ' <span class="dim">· best width would have been ×' + r.bestMult.toFixed(1) + "</span>" : "") + (r.change ? ' <span class="up">· ' + esc(r.change) + "</span>" : "") + '<div class="dim">' + esc(r.happened) + " " + esc(r.next) + "</div></div>";
    };
    el.innerHTML =
      "<div>Right now: " + (manual ? '<b class="tp-now">' + a.stopCfg.stopCents + "¢</b> below the price paid <span class=\"dim\">(your own distance; the learned width is ×" + t.learnedMult.toFixed(1) + ")</span>" : '<b class="tp-now">automatic width ×' + t.mult.toFixed(1) + "</b> " + (t.auto ? '<span class="dim">(learned automatically; starts at ×1, learned value is ×' + t.learnedMult.toFixed(1) + ")</span>" : '<span class="dim">(learning is not applied: basic width)</span>') + ' <span class="dim">· ' + ex + "</span>") + "</div>" +
      '<div class="dim">' + (t.learning.trades >= t.learning.needs ? "Learning from the last " + t.learning.trades + " watched buys: average profit per contract if each had used that stop width (after fees):" : "Watched " + t.summary.watched + " buys, " + t.summary.reviewed + " finished. It starts adjusting after " + t.learning.needs + " finished buys; until then it uses the basic width.") + "</div>" + bars +
      (t.learning.noStopAvgCents != null ? '<div class="dim">With no stop at all: ' + (t.learning.noStopAvgCents >= 0 ? "+" : "") + t.learning.noStopAvgCents.toFixed(1) + "¢ a contract · holding every buy to the end: " + (t.learning.heldAvgCents >= 0 ? "+" : "") + t.learning.heldAvgCents.toFixed(1) + "¢.</div>" : "") +
      (t.log.length ? '<div class="small">Latest changes: ' + t.log.slice(0, 3).map((x) => "×" + x.from.toFixed(1) + "→×" + x.to.toFixed(1) + " (" + esc(x.why) + ")").join(" · ") + "</div>" : "") +
      (done.length ? '<div class="dim small" style="margin-top:6px">Every watched buy (' + done.length + ' finished, newest first; scroll for more):</div><div class="hd-scroll tp-recent">' + done.map(rowOf).join("") + "</div>" : "");
    return;
  }
  const L = a.snLearn;
  if (!L) { el.innerHTML = ""; return; }
  const sm = L.summary;
  const rowOf = (e) => '<div class="small">' + esc(e.asset) + " " + esc(e.side) + " ×" + e.contracts + " @ " + cents(e.entry) + " · <b>" + (e.verdict === "good" ? "good" : "bad") + '</b> <b class="' + (e.netUsd >= 0 ? "up" : "down") + '">' + (e.netUsd >= 0 ? "+" : "-") + usd(Math.abs(e.netUsd)) + "</b>" + (e.changes.length ? ' <span class="up">· ' + e.changes.map(esc).join("; ") + "</span>" : "") + '<div class="dim">' + esc(e.next) + "</div>" + (e.stop && e.how === "stop" ? '<div class="dim"><b>Stop-loss:</b> ' + esc(e.stop.happened) + " " + esc(e.stop.next) + "</div>" : "") + "</div>";
  el.innerHTML =
    "<div>Right now: needs model <b>" + Math.round((a.spicy ? Math.min(L.params.minP, a.spicy.conf) : L.params.minP) * 100) + "%+</b>" + (a.spicy && L.params.minP > a.spicy.conf ? ' <span class="dim">(Sniper\'s brain asks for ' + Math.round(L.params.minP * 100) + "%; " + Math.round(a.spicy.conf * 100) + "% is enough for Spicy)</span>" : "") + ", <b>" + L.params.minFav.toFixed(2) + "×</b> distance from the line, stop width <b class=\"tp-now\">×" + L.params.stopMult + "</b> <span class=\"dim\">(starts at ×" + L.defaults.stopMult + ", " + Math.round(L.defaults.minP * 100) + "%, " + L.defaults.minFav.toFixed(2) + "×)</span></div>" +
    '<div class="dim">' + sm.trades + " trades reviewed, " + sm.wins + " good, net " + (sm.netUsd >= 0 ? "+" : "-") + usd(Math.abs(sm.netUsd)) + ". A loss widens the stop (up to ×2); wins near the threshold relax what it asks for.</div>" +
    (L.changes.length ? '<div class="small">Latest changes: ' + L.changes.slice(0, 3).map((x) => esc(x.asset) + " " + esc(x.side) + ": " + x.changes.map(esc).join("; ")).join(" · ") + "</div>" : "") +
    (L.recent.length ? '<div class="dim small" style="margin-top:6px">Every reviewed trade (' + L.recent.length + ', newest first; scroll for more):</div><div class="hd-scroll tp-recent">' + L.recent.map(rowOf).join("") + "</div>" : "");
}

// ------------------------------------------------------------------ panes
const tierTxt = (t) => (t === "super" ? "very confident" : t === "confident" ? "confident" : t === "no-edge" ? "no price edge" : "");
const mmss = (sec) => (sec == null ? "" : Math.floor(sec / 60) + "m " + String(Math.round(sec % 60)).padStart(2, "0") + "s");
const px = (x) => (x == null || !isFinite(x) ? "—" : Number(x).toLocaleString("en-US", { minimumFractionDigits: x < 10 ? 4 : 2, maximumFractionDigits: x < 10 ? 4 : 2 }));
const cents = (x) => (x == null ? "—" : Math.round(x * 100) + "¢");

const sg = (x) => (x >= 0 ? "+" : "-") + usd(Math.abs(x));
// what an open position is worth right now: the bid, and the profit or loss if sold now, if it wins, if it loses
const bidNowBox = (p) => {
  const b = p.bidNow;
  if (!b) return "";
  return `<div class="bidnow"><div class="small"><b>BID NOW</b> <b class="mono">${b.bid == null ? "—" : cents(b.bid)}</b> <span class="dim">(paid ${cents(p.avgPrice)})</span></div><div class="small">${b.ifSoldUsd == null ? "" : `sell now <b class="${b.ifSoldUsd >= 0 ? "up" : "down"}">${sg(b.ifSoldUsd)}</b> · `}wins <b class="up">${sg(b.ifWinUsd)}</b> · loses <b class="down">${sg(b.ifLoseUsd)}</b> <span class="dim">after fees</span></div></div>`;
};
const costLine = (p) => `${p.contracts} × ${cents(p.avgPrice)} = ${usd(p.costUsd)} + fee`;
// one market can be bought several times; the position card shows their average, so list each buy to match the ledger and the journal
const buysLine = (p) => (p.buys && p.buys.length > 1 ? `<div class="small dim">${p.buys.length} buys: ${p.buys.map((b) => b.contracts + " @ " + cents(b.price)).join(", ")}</div>` : "");
function posCard(p) {
  const html = posCardInner(p);
  const btn = copyBtn({ ...p, who });
  return btn ? html.replace(/<\/div>$/, `<div style="margin-top:6px">${btn}</div></div>`) : html;
}
function posCardInner(p) {
  const head = `<div class="small dim">${esc(p.asset)} · ${p.mode === "paper" ? "paper" : "real"}${p.source === "account" ? " · on your account" : ""}</div><div class="hbig">${p.contracts} <b>${esc(p.side)}</b> <span class="small dim">${p.side === "YES" ? "UP" : "DOWN"}</span></div><div class="small">avg ${p.avgPrice.toFixed(3)} · cost <b>${usd(p.costUsd)}</b> <span class="dim">(${costLine(p)})</span></div>${buysLine(p)}`;
  if (p.sold) {
    const s = p.sold;
    return `<div class="held settled ${p.pnlUsd >= 0 ? "u" : "d"}">${head}<div class="phase settled">${s.kind === "take-profit" ? "💰 TAKE-PROFIT" : s.stop ? "⛔ STOP-LOSS" : "✔ SOLD EARLY"} at ${cents(s.price)} · ${mmss(p.closedAgoSec)} ago · ${esc(s.reason)}</div><div class="small"><b class="${p.pnlUsd >= 0 ? "up" : "down"}">${p.pnlUsd >= 0 ? "+" : "-"}${usd(Math.abs(p.pnlUsd))}</b> after both fees</div></div>`;
  }
  if (p.phase === "open") {
    const sd = p.standing;
    // the waiting stage of a hit stop: held off by the chart check, confirming, or selling now
    const w = p.stop && p.stop.wait;
    const sgn2 = (x) => (x >= 0 ? "+" : "") + x.toFixed(2);
    const waitLine = !w ? "" : `<div class="small stopwait">${w.verdict === "back" && w.heldSec != null ? `⏸ <b>Stop hit, held off</b> ${Math.round(w.heldSec)}s of ${w.maxSec}s: the chart is turning back toward ${esc(p.side)} (${sgn2(w.move)} one-minute moves in 5 s)` : w.verdict === "against" ? "⛔ <b>Stop hit</b>: the chart keeps moving against it, selling now" : `⏳ <b>Stop hit</b>: ${w.confirmSec > w.sinceSec ? "confirming, " + Math.ceil(w.confirmSec - w.sinceSec) + "s to go" : "selling"}${w.move != null ? ` (chart ${sgn2(w.move)} in 5 s)` : ""}`}</div>`;
    const stop = p.stop ? `<div class="small" style="margin-top:4px">${p.stop.stopBid != null ? `<b>STOP-LOSS</b> at <b class="down">${cents(p.stop.stopBid)}</b>` : p.stop.trend ? `<b>TREND STOP-LOSS</b>: sells when the coin moves <b class="down">${p.stop.trend.moves}</b> one-minute moves against ${esc(p.side)} in ${p.stop.trend.secs} s${p.stop.trend.move60 != null ? ` <span class="dim">(now ${p.stop.trend.move60 >= 0 ? "+" : ""}${p.stop.trend.move60.toFixed(2)} ${p.stop.trend.move60 >= 0 ? "with" : "against"} it)</span>` : ""}` : ""}${p.stop.takeBid != null ? ` · <b>TAKE-PROFIT</b> at <b class="up">${cents(p.stop.takeBid)}</b>` : ""} (bought at ${cents(p.stop.entry)}). Bid now: <b>${cents(p.stop.bid)}</b></div>${waitLine}` : "";
    return `<div class="held open ${p.side === "YES" ? "u" : "d"}">${head}<div class="phase open">● OPEN · window running · closes in <b>${mmss(p.secsLeft)}</b></div>${bidNowBox(p)}${sd ? `<div class="small ${sd.ahead ? "up" : "down"}">right now ${sd.ahead ? "AHEAD" : "BEHIND"} by ${px(Math.abs(sd.margin))} (price ${px(sd.price)} vs target ${px(sd.strike)})</div><div class="small dim">not decided: it can still go either way</div>` : `<div class="small dim">outcome not decided yet</div>`}${stop}</div>`;
  }
  if (p.phase === "pending") {
    const o = p.own;
    let body;
    if (o && o.confident) body = `<div class="small"><b>Our own reading: ${o.result.toUpperCase()} won</b> → your ${esc(p.side)} ${p.ownWon ? '<b class="up">WINS</b>' : '<b class="down">LOSES</b>'} · est. <b class="${p.estPnlUsd >= 0 ? "up" : "down"}">${usd(p.estPnlUsd)}</b></div><div class="small dim">${esc(o.note)}</div>`;
    else if (o) body = `<div class="small"><b>Too close to call ourselves</b> (leans ${o.result.toUpperCase()})</div><div class="small dim">${esc(o.note)}</div>`;
    else body = `<div class="small dim">Not enough price data to settle this one ourselves; waiting for Kalshi.</div>`;
    return `<div class="held pending ${p.side === "YES" ? "u" : "d"}">${head}<div class="phase pending">⏳ PENDING · closed ${mmss(p.closedAgoSec)} ago · awaiting Kalshi's payout</div>${body}${p.resolvedByUs ? '<div class="small dim">recorded as resolved by us; Kalshi will confirm or correct it</div>' : ""}</div>`;
  }
  if (p.phase === "settled") {
    return `<div class="held settled ${p.won ? "u" : "d"}">${head}<div class="phase settled">✔ SETTLED · ${mmss(p.closedAgoSec)} ago · ${esc(p.result.toUpperCase())} won</div><div class="small">${p.won ? '<b class="up">WON</b> ' + usd(p.pnlUsd) : '<b class="down">LOST ' + usd(Math.abs(p.pnlUsd)) + "</b> (the whole cost: " + costLine(p) + ")"} · confirmed by Kalshi${p.corrected ? " (our own early reading was wrong)" : ""}</div></div>`;
  }
  return `<div class="held">${head}<div class="phase">looking up this window…</div></div>`;
}

// the positions of one mode that are still undecided (running or awaiting payout); settled ones are rows of the table in the trades section
function posGrid(a, mode) {
  const all = (a.positions || []).filter((p) => p.mode === mode);
  const grp = (phase, title, sub) => {
    const xs = all.filter((p) => p.phase === phase);
    return xs.length ? `<div class="grp-h"><b>${title}</b> <span class="dim small">${xs.length} · ${sub}</span></div><div class="held-grid">${xs.map(posCard).join("")}</div>` : "";
  };
  return grp("open", "OPEN", "the 15-minute window is still running; nothing is decided yet") + grp("pending", "PENDING", "the window has closed and Kalshi has not paid out; we settle these ourselves from the same price feed") + grp("unknown", "LOOKING UP", "");
}

const estMark = (e) => (e.estimated ? ' <span class="lb-est" title="Settled from the bot\'s own price feed the moment the window closed; Kalshi\'s official result replaces it in a few minutes">· estimated</span>' : "");
const paperBadge = (e) => (e.status === "won" ? '<b class="up">WON</b>' + estMark(e) : e.status === "lost" ? '<b class="down">LOST</b>' + estMark(e) : e.status === "open" ? '<span style="color:var(--blue)">open</span>' : '<span style="color:var(--amber)">pending</span>');
// every order this trader sent (paper or real), filled or not, and why: a real order that did not fill shows here and in the Real money list
const ORDER_ST = { filled: '<b class="up">FILLED</b>', partial: '<b class="up">PART FILLED</b>', nofill: '<b style="color:var(--amber)">NOT FILLED</b>', blocked: '<span class="dim">NOT SENT</span>', error: '<b class="down">ERROR</b>' };
function ordersHtml(list, max = 60) {
  if (!list.length) return "";
  return `<div class="hd-scroll"><table class="small"><thead><tr><th>Time (ET)</th><th>Market</th><th>Order</th><th>Result</th><th>Why</th></tr></thead><tbody>${list
    .slice(0, max)
    .map((o) => `<tr><td class="mono">${etTime.format(new Date(o.at))}</td><td><b>${esc(o.asset)}</b> <span class="dim">${o.mode === "paper" ? "paper" : "real"}</span></td><td class="${o.side === "YES" ? "up" : "down"}">${esc(o.side)} ${o.filled > 0 ? `×${o.filled}${o.filled < o.requested ? ` of ${o.requested}` : ""} @ ${Math.round(o.avgPrice * 100)}¢` : `×${o.requested} up to ${Math.round(o.limitPrice * 100)}¢`}</td><td>${ORDER_ST[o.status] || esc(o.status)}</td><td class="dim">${esc(o.note)}</td></tr>`)
    .join("")}</tbody></table></div>`;
}

// ------------------------------------------------------------------ render
let paneKey = "";
const modeLabel = (m) => (m === "live" ? '<b class="down">REAL</b>' : m === "paper" ? '<b class="up">FAKE</b>' : '<span class="dim">off</span>');
// "About this trader": what the picked trader does, in its own tab
const ABOUT_ALL = "Stop-losses work on paper and on real money: a real stop sells only the contracts this trader bought, and it never cancels orders. Real money can be lost. Every trader starts OFF each time the bot starts.";
const ABOUT = {
  paper: `<p><b>📝 Default</b> is the learning trader. It makes a prediction for every coin first (the model's chance, corrected by how its past calls turned out), then buys the side it predicts. It never buys the other side just because it looks cheap.</p>
<ul><li>Bet size follows how sure it is: a token stake near 50/50, rising to its full share of the account for one market when it is 95%+ sure. It tops a market up over several buys until it reaches that amount.</li>
<li>It learns from its losses: a setup that keeps losing is skipped or bought smaller ("lessons").</li>
<li>Before buying it waits for the price to settle after a sudden jump, and it skips late, high-price buys right after a sharp move unless such buys have been paying.</li>
<li>Buys made in the first 5 minutes of a window get a take-profit: sold once the bid reaches a target it learns over time.</li></ul>`,
  sniper: `<p><b>🎯 Sniper</b> waits for the last 5 minutes of a window and only buys a contract that every projection line agrees on.</p>
<ul><li>Every projected path (the typical one, the middle band and the extreme-volatility edge) must stay on the same side of the target, agree with the prediction, and the price must already be on that side.</li>
<li>It only pays 80-99¢. The cheaper the contract, the more obvious the result has to be (how far the coin is from the target); below 87¢ it only buys in the last 2.5 minutes. It needs less as the close gets nearer.</li>
<li>The model must also be sure enough for the time left.</li>
<li>Stake: 1.5× the risk level's share of the account in one market (at most 20%).</li>
<li>Besides the stop-loss it has a thesis stop: it sells if the price clearly crosses to the wrong side of the target. It learns its own stop width and how sure it needs to be.</li></ul>`,
  sniper2: `<p><b>🎯 Sniper 2</b> buys a contract that has reached 85¢ with under 2 minutes left.</p>
<ul><li>The coin must be on the winning side of the target, and the model sure enough of that side: 60% to start, moved between 50% and 90% by what its trades teach it.</li>
<li>Stake: 1.5× the risk level's share of the account in one market (at most 20%).</li>
<li>It puts a stop-loss 20-30¢ below the price paid.</li></ul>`,
  spicy: `<p><b>🌶️ Spicy Sniper</b> has Sniper's brain, but trusts itself to be right 95% of the time.</p>
<ul><li>The same checks as Sniper (every projection line on one side, 80-99¢, obvious enough, last 5 minutes), but it never asks the model for more than 95% sure.</li>
<li>It bets 2.5× Sniper's stake, with more of its account at work at once.</li>
<li>Every buy gets a take-profit (never above 99¢): it banks a win once the bid reaches a target it learns.</li>
<li>Until it has trades of its own it starts from what Sniper has learned; after that it learns only from itself.</li></ul>`,
  gambler: `<p><b>🎲 Default Gambler</b> is an exact copy of Default, except how it buys: Default only buys a contract that is priced right for its prediction; the Gambler bets big on the prediction itself, UP or DOWN, at whatever the price is.</p>
<ul><li>Everything else is Default's: the same prediction, the same checks (clear of 50/50, price on the predicted side unless super sure, settled after a sudden move), Default's lessons, the warning-sign rule, the take-profit on early buys, the stop-loss, and topping a market up over several buys.</li>
<li>The bet: up to twice Default's per-market share of the account (at most 30%), growing with how sure the call is: a quarter of that at a lean, all of it from 80% sure.</li>
<li>Any price up to 98¢, with 3¢ of room for the price to move; never 99¢ or more, where even a right call pays nothing after the fee. No profit-edge limit.</li>
<li>It follows Default's lessons without teaching them: its bets never change Default's lessons.</li></ul>`,
  looker: `<p><b>👀 The Looker</b> hunts the "unlucky" losses of the other traders: a window whose finish looks settled, where the coin turns around right after they buy. It bets on the turn.</p>
<ul><li>It looks during the last 10 minutes of every window, at any coin where one side looks safe (70-97¢) and the other side is cheap (35¢ or less).</li>
<li>Signs of a turn it watches for: the coin snapping back toward the line in the last minute; turning back in the last 30 seconds while other coins had run the same way; turning back after a sharp run its way.</li>
<li>When a sign shows up, it buys the cheap side: a small stake (1% of its account at Cautious, 2% at Balanced, 3% at Aggressive), held to the end. Most of these bets lose; one that wins pays several times its cost.</li>
<li>It only bets on a sign while that sign has been paying: each sign keeps a scorecard of every setup it fired on (bought or only watched), started from the chart snapshots of every past buy of the other traders, and it stops betting a sign whose scorecard turns bad.</li>
<li>Every buy gets a take-profit: when the cheap side's bid climbs to a target above the price paid (5-60¢, it starts at 20¢: a 15¢ buy sells at 35¢), it sells and banks the gain before the turn can fade. The target is learned by replaying each buy at other targets, and moves up where holding to the end paid more.</li>
<li>No stop-loss unless you switch one on: a turn usually comes in the last seconds.</li></ul>`,
};

// rebuilding big panels every refresh is what makes the page feel slow: only write HTML that changed
const setHtml = (el, html) => { if (el && el.__h !== html) { el.__h = html; el.innerHTML = html; } };
function render() {
  if (!st) return;
  token = st.token;
  const modes = ORDER.map((k) => (S[k] ? S[k].mode : "off"));
  const anyLive = modes.includes("live");
  const anyOn = modes.some((m) => m !== "off");
  const overall = anyLive ? "live" : anyOn ? "paper" : "off";
  const pill = $("#armed");
  pill.hidden = overall === "off";
  pill.className = "pill armed " + overall;
  pill.querySelector("b").textContent = anyLive ? (st.realMoney ? "LIVE · REAL MONEY" : "LIVE · DEMO MONEY") : "PAPER TRADING";

  const m = (k) => (S[k] ? S[k].mode : "off");
  // the FAKE MONEY / REAL MONEY buttons: a card with an icon, what it is, and what clicking does now
  const setBtn = (id, on, onText, offText, disabled, title) => {
    const b = $(id);
    const real = id.endsWith("-real");
    const html = `<span class="mb-ic">${real ? "💵" : "📝"}</span><span class="mb-t"><b>${real ? "REAL MONEY" : "FAKE MONEY"}</b><small>${on ? "● RUNNING · click to stop" : disabled ? (real ? "needs your Kalshi key" : "unavailable") : real ? "trades on your Kalshi account" : "paper trading, no risk"}</small></span>`;
    if (b.__h !== html) { b.__h = html; b.innerHTML = html; }
    b.classList.add("mbtn", real ? "real" : "fake");
    b.classList.toggle("on", on);
    b.disabled = !!disabled;
    b.title = title || (on ? onText : offText);
  };
  const learning = !!(S.paper && S.paper.learning);
  const needKey = !st.connected;
  const realTitle = learning ? "Machine Learning mode is paper-only" : needKey ? "connect your Kalshi key first (🔑 button at the top)" : "";
  const realOff = learning || needKey;
  setBtn("#m-paper-real", m("paper") === "live", "● Default (REAL MONEY) running: click to stop", "Default (REAL MONEY)", realOff && m("paper") !== "live", realTitle);
  setBtn("#m-sniper-real", m("sniper") === "live", "● Sniper (REAL MONEY) running: click to stop", "Sniper (REAL MONEY)", realOff && m("sniper") !== "live", realTitle);
  setBtn("#m-paper", m("paper") === "paper", "● Default (FAKE MONEY) running: click to stop", "Default (FAKE MONEY)", false, "");
  setBtn("#m-sniper", m("sniper") === "paper", "● Sniper (FAKE MONEY) running: click to stop", "Sniper (FAKE MONEY)", false, "");
  setBtn("#m-s2-real", m("sniper2") === "live", "● Sniper 2 (REAL MONEY) running: click to stop", "Sniper 2 (REAL MONEY)", realOff && m("sniper2") !== "live", realTitle);
  setBtn("#m-s2", m("sniper2") === "paper", "● Sniper 2 (FAKE MONEY) running: click to stop", "Sniper 2 (FAKE MONEY)", false, "");
  setBtn("#m-sp-real", m("spicy") === "live", "● Spicy Sniper (REAL MONEY) running: click to stop", "Spicy Sniper (REAL MONEY)", realOff && m("spicy") !== "live", realTitle);
  setBtn("#m-sp", m("spicy") === "paper", "● 🌶️ Spicy Sniper (FAKE MONEY) running: click to stop", "🌶️ Spicy Sniper (FAKE MONEY)", false, "");
  setBtn("#m-gb-real", m("gambler") === "live", "● Default Gambler (REAL MONEY) running: click to stop", "Default Gambler (REAL MONEY)", realOff && m("gambler") !== "live", realTitle);
  setBtn("#m-gb", m("gambler") === "paper", "● 🎲 Default Gambler (FAKE MONEY) running: click to stop", "🎲 Default Gambler (FAKE MONEY)", false, "");
  setBtn("#m-lk-real", m("looker") === "live", "● The Looker (REAL MONEY) running: click to stop", "The Looker (REAL MONEY)", realOff && m("looker") !== "live", realTitle);
  setBtn("#m-lk", m("looker") === "paper", "● 👀 The Looker (FAKE MONEY) running: click to stop", "👀 The Looker (FAKE MONEY)", false, "");

  const p = st.riskPreset;
  const risk = $("#c-risk");
  if (risk !== document.activeElement) risk.value = st.risk;
  const autoEl = $("#c-autoshard");
  if (autoEl !== document.activeElement) autoEl.checked = !!st.savedCfg.autoShard;
  const partEl = $("#c-partial");
  if (partEl !== document.activeElement) partEl.value = st.savedCfg.partial ? "partial" : "whole";
  const bal = $("#c-bal");
  // the picked trader's own paper starting amount, or the shared one while the balance is shared
  if (paperInfo && paperInfo.start) {
    const ps = paperInfo.start;
    // kept out of the shared balance: it has its own paper account, as when nothing is shared
    const isSolo = !!ps.shared && (ps.solo || []).includes(who);
    const inShared = !!ps.shared && !isSolo;
    const mine = inShared ? ps.usd : (ps.per && ps.per[who]) || ps.usd;
    const tag = who + ":" + mine + ":" + inShared;
    if (bal !== document.activeElement && bal.dataset.tag !== tag) {
      bal.value = String(mine);
      bal.dataset.tag = tag;
    }
    const labTxt = lab0();
    if (labTxt) labTxt.textContent = inShared ? "📝 Shared paper balance $ " : `📝 ${NAMES[who]}'s paper starting balance $ `;
    const box = bal.closest(".hd-bal");
    if (box) box.title = inShared ? "The one paper (FAKE MONEY) account the sharing traders use starts with this amount. Changing it does not delete trades; use Reset to start the P&L over." : `What ${NAMES[who]}'s paper (FAKE MONEY) account starts with${isSolo ? "; it is kept out of the shared balance" : "; every other trader keeps its own"}. Changing it does not delete trades; use Reset to start the P&L over.`;
    const soloEl = $("#c-bal-solo");
    if (soloEl) {
      const wrap = soloEl.closest("label");
      wrap.hidden = !ps.shared;
      if (soloEl !== document.activeElement) soloEl.checked = isSolo;
      const out = (ps.solo || []).filter((k) => k in NAMES);
      $("#c-bal-solo-txt").textContent = `🚪 Keep ${NAMES[who]} out of it`;
      wrap.title = `On: ${NAMES[who]} does not use the shared balance; it trades on its own paper account (its own starting amount, set in the box) and its trades do not touch the shared one. Off: it shares the balance with the others.${out.length ? ` Kept out now: ${out.map((k) => NAMES[k]).join(", ")}.` : ""}`;
    }
  }
  const shEl = $("#c-bal-shared");
  if (shEl && shEl !== document.activeElement && paperInfo && paperInfo.start) shEl.checked = !!paperInfo.start.shared;
  const spl = S.spicy && S.spicy.spicy;
  $("#c-risk-note").textContent = "Bet size follows confidence: a token stake at a coin flip, rising to " + Math.round(p.perMarket * 100) + "% of the account in one market (1.5x while the account is under $500, at most 20%) at 95%+ sure, and at most " + Math.round(p.deployed * 100) + "% deployed in total." + (spl ? " Spicy Sniper puts up to " + Math.round(spl.perMarket * 100) + "% of its account into one market and up to " + Math.round(spl.deployed * 100) + "% at once." : "");

  setHtml($("#hd-about"), `<div class="hd-about-body">${ABOUT[who] || ""}<p class="dim">${ABOUT_ALL}</p></div>`);
  // only the picked trader's FAKE MONEY / REAL MONEY buttons
  document.querySelectorAll("#hd-buttons .btn-pair").forEach((el) => (el.hidden = el.dataset.k !== who));
  // the paper starting balance only matters on paper: hidden while the picked trader runs on real money
  const balBox = document.querySelector("#hd-buttons .hd-bal");
  if (balBox) balBox.hidden = m(who) === "live";
  // its own real balance only matters on real money: hidden while it runs on paper
  const ownBox = document.querySelector("#hd-buttons .hd-own");
  if (ownBox) {
    ownBox.hidden = m(who) === "paper";
    const sw = S[who];
    const ownUsd = sw ? sw.ownBalanceUsd : null;
    const ownIn = $("#c-own");
    if (ownIn !== document.activeElement && ownIn.dataset.who !== who + ":" + ownUsd) {
      ownIn.value = ownUsd ? String(ownUsd) : "";
      ownIn.dataset.who = who + ":" + ownUsd;
    }
    $("#c-own-clear").hidden = !ownUsd;
    const oa = sw && sw.ownAccount;
    $("#c-own-left").textContent = ownUsd
      ? (oa ? `${usd(oa.cashUsd)} left${oa.deployedUsd > 0.005 ? ` · ${usd(oa.deployedUsd)} at work` : ""}${Math.abs(oa.realizedUsd || 0) > 0.005 ? ` · ${oa.realizedUsd > 0 ? "+" : ""}${usd(oa.realizedUsd)} made` : ""}` : "")
      : "shares the account";
  }
  // the TRADERS tab: which trader its account, positions, results and orders show
  setHtml($("#hd-who"), ORDER.map((k) => `<button data-w="${k}" class="${who === k ? "on" : ""}">${NAMES[k]} ${modeLabel(m(k))}</button>`).join("") + `<span class="small dim"> ← pick a trader to see its account, next orders, positions and results</span>`);

  const sa = S[who];
  const cfgBox = $("#hd-stopcfg");
  if (sa && sa.stopCfg && !cfgBox.contains(document.activeElement)) {
    const c = sa.stopCfg;
    $("#sc-title").textContent = NAMES[who] + " stop-loss";
    $("#sc-on").checked = !!sa.stopLoss;
    $("#sc-cents").value = c.stopCents == null ? "" : String(c.stopCents);
    $("#sc-hold").value = String(c.stopHoldSec || 0);
    $("#sc-chart").checked = c.stopChart !== false;
    $("#sc-trend").checked = !!c.stopTrend;
    $("#sc-tmoves").value = String(c.stopTrendMoves ?? 1.5);
    // the price distance, its confirm time and its chart check belong to the price stop: greyed out while the trend stop is on
    for (const id of ["#sc-cents", "#sc-hold", "#sc-chart"]) $(id).closest("label").style.opacity = c.stopTrend ? "0.45" : "";
    $("#sc-th").checked = !!c.thesisStop;
    $("#sc-sd").value = String(c.thesisSd);
    $("#sc-thesis").hidden = !(who === "sniper" || who === "spicy");
  }
  renderStopLive(sa, who);
  // the trend stop is on: say so above what the price stop has learned (which is not in use meanwhile)
  if (sa && sa.stopCfg && sa.stopCfg.stopTrend && $("#sc-live")) $("#sc-live").insertAdjacentHTML("afterbegin", '<div>Right now: <b class="tp-now">trend stop</b>: it sells when the coin moves ' + sa.stopCfg.stopTrendMoves + ' of its one-minute moves against the position in 60 s and is still moving that way. <span class="dim">The price distance below is not used while this is on.</span></div>');
  // the take-profit panel of a trader that has one: Paper (first-5-minute buys) or Spicy Sniper (every buy, never above 99¢)
  const tpBox = $("#hd-tpcfg");
  tpBox.hidden = !(sa && sa.tp);
  if (!tpBox.hidden) {
    const t = sa.tp;
    const R = t.rules || { earlySecs: 600, cap: 0.97, clamp: false, manualMin: 5, manualMax: 90 };
    const capC = Math.round(R.cap * 100);
    $("#tp-title").textContent = "Take-profit (" + NAMES[who] + ")";
    $("#tp-note").textContent = R.earlySecs ? "Only for buys made in the first 5 minutes of a window. When the contract's bid reaches the target it is sold and the profit taken." : "On every buy. When the contract's bid reaches the target it is sold and the win banked before the window settles; a target above " + capC + "¢ sells at " + capC + "¢.";
    $("#tp-cents").min = String(R.manualMin);
    $("#tp-cents").max = String(R.manualMax);
    if (!tpBox.contains(document.activeElement)) {
      $("#tp-on").checked = !!t.params.on;
      $("#tp-auto").checked = !!t.params.auto;
      $("#tp-manual").checked = !t.params.auto;
      $("#tp-cents").value = String(t.params.manualCents);
    }
    const lv = t.levelCents;
    const row = (c) => t.learning.table.find((x) => x.cents === c);
    const bars = t.learning.table.length ? '<table class="small tp-table"><tr>' + t.learning.table.map((x) => '<td class="' + (Math.abs(x.cents - lv) < 2.5 ? "now" : "") + '">+' + x.cents + '¢<br><b class="' + (x.avgCents >= 0 ? "up" : "down") + '">' + (x.avgCents >= 0 ? "+" : "") + x.avgCents.toFixed(1) + "¢</b></td>").join("") + "</tr></table>" : "";
    void row;
    const rowOf = (e) => {
      const r = e.result;
      const late = e.levelCents === null;
      return '<div class="small">' + esc(e.asset) + " " + esc(e.side) + " ×" + e.contracts + " @ " + cents(e.entry) + " · <b>" + (r.how === "take-profit" ? "took profit" : r.how === "stop-loss" ? "stopped out" : "held to the end") + '</b> <b class="' + (r.netUsd >= 0 ? "up" : "down") + '">' + (r.netUsd >= 0 ? "+" : "-") + usd(Math.abs(r.netUsd)) + "</b>" + (late ? ' <span class="dim">· no take-profit (' + (R.earlySecs && e.secsLeft < R.earlySecs ? "bought with under 5 minutes left" : e.entry >= R.cap ? "no room under " + capC + "¢" : "take-profit off") + ")</span>" : "") + (r.bestCents != null && !late ? ' <span class="dim">· best target would have been +' + r.bestCents + "¢</span>" : "") + (r.change ? ' <span class="up">· ' + esc(r.change) + "</span>" : "") + '<div class="dim">' + esc(r.happened) + " " + esc(r.next) + "</div></div>";
    };
    const done = t.entries.filter((e) => e.result);
    const recent = done.length ? '<div class="dim small" style="margin-top:6px">Every watched buy (' + done.length + ' finished, newest first; scroll for more):</div><div class="hd-scroll tp-recent">' + done.map(rowOf).join("") + "</div>" : "";
    setHtml($("#tp-live"),
      '<div>Right now: <b class="tp-now">+' + lv + "¢</b> above the price paid " + (t.params.on ? (t.params.auto ? '<span class="dim">(learned automatically; started at +' + t.defaults.learnedCents + "¢, learned value is +" + t.params.learnedCents + "¢)</span>" : '<span class="dim">(your own value; the learned one is +' + t.params.learnedCents + "¢)</span>") : '<b class="down">(take-profit is OFF)</b>') + (R.clamp ? (who === "looker" ? " · a 10¢ buy sells at <b>" + Math.min(capC, 10 + lv) + "¢</b>, a 20¢ buy at <b>" + Math.min(capC, 20 + lv) + "¢</b>, a 30¢ buy at <b>" + Math.min(capC, 30 + lv) + "¢</b>.</div>" : " · a 90¢ buy sells at <b>" + Math.min(capC, 90 + lv) + "¢</b>, a 96¢ buy at <b>" + Math.min(capC, 96 + lv) + "¢</b>.</div>") : ' · a 60¢ buy would sell at <b>' + Math.min(99, 60 + lv) + "¢</b>, a 90¢ buy has no room for one.</div>") +
      '<div class="dim">' + (t.learning.trades >= t.learning.needs ? "Learning from the last " + t.learning.trades + " watched buys: average profit per contract if each had sold at that target (after fees):" : "Watched " + t.summary.watched + " buys, " + t.summary.reviewed + " finished. It starts adjusting after " + t.learning.needs + " finished buys; until then it uses +" + t.defaults.learnedCents + "¢.") + "</div>" + bars +
      (t.learning.holdAvgCents != null ? '<div class="dim">Holding every one to the end: ' + (t.learning.holdAvgCents >= 0 ? "+" : "") + t.learning.holdAvgCents.toFixed(1) + "¢ a contract.</div>" : "") +
      (t.log.length ? '<div class="small">Latest changes: ' + t.log.slice(0, 3).map((x) => "+" + x.from + "→+" + x.to + "¢ (" + esc(x.why) + ")").join(" · ") + "</div>" : "") + recent);
  }
  // the TRADERS tab: the picked trader's account, positions and results, next orders and attempts
  const a = S[who];
  if (!a) { $("#hd-stats").innerHTML = '<span class="dim small">loading…</span>'; return; }
  const ac = a.account;
  const sol = a.mode === "live" ? "live" : "paper";
  // real money: how much of the cash is on Kalshi's crypto shard, the only cash a crypto order can use (Kalshi refuses the rest: "insufficient balance")
  const cc = ac && ac.source === "live" && ac.cryptoCashUsd != null ? ac.cryptoCashUsd : null;
  const elsewhere = cc != null ? Math.max(0, Math.floor(((ac.balanceUsd || 0) - cc) * 100) / 100) : 0;
  setHtml($("#hd-shard"), cc == null ? "" : elsewhere >= 0.01
    ? `<div class="shard-warn">⚠ Only <b>${usd(cc)}</b> of your ${usd(ac.balanceUsd)} cash is on Kalshi's <b>crypto shard</b>, the only cash crypto orders can use: orders bigger than that are refused ("insufficient balance"). The other ${usd(elsewhere)} is on another shard. The Kalshi app moves cash over by itself when you place an order there; the bot does too if "Move cash to Kalshi's crypto shard automatically" is on in Options. <button class="btn sm" data-shard-move="${elsewhere.toFixed(2)}">Move ${usd(elsewhere)} to the crypto shard</button></div>`
    : `<div class="dim">All ${usd(cc)} of your cash is on Kalshi's crypto shard, where crypto orders can use it.</div>`);
  setHtml($("#hd-stats"), ac
    ? `<div><span class="dim small">${NAMES[who]} · ${ac.source === "paper" ? "Virtual cash" : "Cash"}</span><b>${usd(ac.cashUsd)}</b></div><div><span class="dim small">Total</span><b>${usd(ac.equityUsd)}</b><span class="dim small">${ac.source === "paper" ? (ac.realizedUsd != null ? usd(ac.startUsd || 1000, 0) + " start " + (ac.realizedUsd >= 0 ? "+ " : "− ") + usd(Math.abs(ac.realizedUsd)) + " earned" : "virtual account") : ac.marked ? "cash + Kalshi's value of positions" : "cash + positions at cost"}</span></div><div><span class="dim small">At work</span><b>${usd(ac.deployedUsd)}</b><span class="dim small">${ac.equityUsd ? Math.round((ac.deployedUsd / ac.equityUsd) * 100) : 0}% of ${Math.round((a.spicy ? a.spicy.deployed : p.deployed) * 100)}% limit</span></div><div><span class="dim small">Open / pending</span><b>${(a.positions || []).filter((x) => x.phase === "open").length} / ${(a.positions || []).filter((x) => x.phase === "pending").length}</b><span class="dim small">running / awaiting payout</span></div>${ac.source === "live" ? `<div><span class="dim small">Updated</span><b>${Math.round(ac.ageMs / 1000)}s ago</b><span class="dim small ${ac.ageMs > 30000 ? "down" : ""}">${ac.ageMs > 30000 ? "stale: not trusting it" : "fresh"}</span></div>` : ""}`
    : `<span class="dim small">${st.connected ? "Reading your account…" : "Connect a key to see your real account; paper uses a virtual account."}</span>`
  );
  void sol;

  // Live is drawn by bots.js (told which trader, and whether it is on screen); Attempts is drawn here
  window.dispatchEvent(new CustomEvent("traderfocus", { detail: { who, on: !$("#view-traders").hidden } }));
  renderPaper();
}

// ------------------------------------------------------------------ the trades section: paper trades, or (while trading real money) the real ones
const paperBox = $("#hd-paperbox");
// These panels are rebuilt by every poll, which would put each scroll box back at the top while it is being read. Remember where every scroll box was
// (per trader and tab) and put it back right after each rebuild, before the browser paints.
function keepScroll(el, keyOf) {
  if (!el) return;
  const seen = new Map();
  const mine = () => { const k = keyOf(); if (!seen.has(k)) seen.set(k, []); return seen.get(k); };
  el.addEventListener("scroll", (e) => {
    const t = e.target;
    if (!t.classList || !t.classList.contains("hd-scroll")) return;
    const i = [...el.querySelectorAll(".hd-scroll")].indexOf(t);
    if (i >= 0) mine()[i] = t.scrollTop;
  }, true);
  new MutationObserver(() => {
    const tops = mine();
    el.querySelectorAll(".hd-scroll").forEach((x, i) => { if (tops[i] && Math.abs(x.scrollTop - tops[i]) > 1) x.scrollTop = tops[i]; });
  }).observe(el, { childList: true, subtree: true });
}
for (const id of ["#sc-live", "#tp-live"]) keepScroll($(id), () => who);
for (const id of ["#hd-pane", "#hd-paper"]) keepScroll($(id), () => who);

let secKey = "";
const soldLabel = (r) => (r.startsWith("take-profit") ? "TAKE-PROFIT" : r.startsWith("stop-loss") ? "STOP-LOSS" : "SOLD EARLY");

function renderPaper() {
  const el = $("#hd-paper");
  const a = S[who];
  if (!el || !st || !a) return;
  const sec = secFor(who);
  const real = sec === "live";
  const envName = st.realMoney ? "REAL Kalshi" : "DEMO";
  const b = a.brief && a.brief[sec];
  paperBox.classList.toggle("real", real);
  const running = a.mode === sec;
  const sumHtml = real
    ? `💵 REAL MONEY — ${NAMES[who]} — ${envName}${b && b.all.trades ? ` <span class="trmode live">${b.all.pnlUsd > 0 ? "+" : ""}${usd(b.all.pnlUsd)} · ${b.all.trades} trades · ${b.all.wins}W–${b.all.losses}L</span>` : ""} ${running ? '<span class="badge down">BUYING WITH REAL MONEY NOW</span>' : ""}`
    : `📝 PAPER TRADING — ${NAMES[who]} — ${envName}${b && b.all.trades ? ` <span class="trmode ${b.all.pnlUsd >= 0 ? "paper" : ""}"><b class="${b.all.pnlUsd >= 0 ? "up" : "down"}">${b.all.pnlUsd > 0 ? "+" : ""}${usd(b.all.pnlUsd)}</b> · ${b.all.trades} trades · ${b.all.wins}W–${b.all.losses}L</span>` : ""} ${running ? '<span class="badge up">RUNNING NOW</span>' : ""}`;
  const sum = $("#hd-paper-sum");
  if (sum.innerHTML !== sumHtml) sum.innerHTML = sumHtml;
  const archived = a.paperReset ? a.paperReset.archived : 0;
  const liveArchived = a.liveReset ? a.liveReset.archived : 0;
  const toggle = `<span class="seg" id="sec-toggle"><button data-sec="paper" class="${!real ? "on" : ""}">Paper</button><button data-sec="live" class="${real ? "on" : ""}">Real money</button></span>`;
  const head = real
    ? `<div class="real-banner small"><b>REAL MONEY.</b> Every row below is an actual order on your ${st.realMoney ? "REAL" : "demo"} Kalshi account. Profit is what Kalshi paid out (or the sale brought in) minus what the contracts cost, after fees; a loss is the whole cost: contracts × price + fee. ${toggle}</div><div class="small" style="margin:4px 0"><button class="btn sm live" data-live-reset="${who}">Reset ${NAMES[who]} real-money P&amp;L</button> ${liveArchived ? `<span class="dim">${liveArchived} earlier real trades set aside since the last reset (still in the log, no longer counted)</span>` : `<span class="dim">starts the real profit and loss count from zero; your Kalshi balance and positions do not change</span>`}</div>`
    : `<div class="dim small">pretend money against the real order book. Each loss is the whole cost of the trade: contracts × price + Kalshi's fee. ${toggle}</div><div class="small" style="margin:4px 0"><button class="btn sm" data-reset="${who}">Reset ${NAMES[who]} paper P&amp;L</button> ${archived ? `<span class="dim">${archived} earlier paper trades set aside since the last reset (still in the log, no longer counted)</span>` : `<span class="dim">starts the paper account again; earlier trades are kept in the log</span>`}</div>`;
  const all = (a.entries || []).filter((e) => e.mode === sec);
  const undecided = posGrid(a, sec);
  // the orders it sent in this mode, filled or not: a real order that does not fill (no cash, price moved) is never a trade, so it would show nowhere else
  const mine = (a.orders || []).filter((o) => o.mode === sec);
  const tried = mine.filter((o) => !(o.filled > 0)).length;
  const ordersBox = mine.length ? `<div class="small" style="margin-top:6px"><div class="grp-h"><b>LATEST ORDERS</b> <span class="dim">${mine.length} sent${tried ? ` · ${tried} not filled or not sent (see why)` : ""}</span></div>${ordersHtml(mine, 30)}</div>` : "";
  if (!all.length && !undecided) {
    const html = head + `<div class="small" style="margin-top:6px">No ${real ? "real-money" : "paper"} trades yet for ${NAMES[who]} on ${envName}.${mine.length ? " Its orders did not fill: why is in the list below." : ` Press <b>${NAMES[who]} (${real ? "REAL MONEY" : "FAKE MONEY"})</b> above.`}</div>` + ordersBox;
    if (html !== secKey) { secKey = html; el.innerHTML = html; }
    return;
  }
  const t = b ? b.all : { trades: 0, pnlUsd: 0, wins: 0, losses: 0, open: 0, pending: 0, winRate: null };
  const today = b ? b.today.pnlUsd : 0;
  const rowOf = (e) => `<tr class="pr-jl" data-jm="${esc(e.mode)}" data-jt="${esc(e.ticker)}" data-ja="${e.at}" title="Open this trade's journal entry"><td class="mono">${etTime.format(new Date(e.at))}</td><td><b>${esc(e.asset)}</b></td><td class="${e.side === "YES" ? "up" : "down"}">${e.side} ×${e.contracts} @ ${Math.round(e.avgPrice * 100)}¢</td><td class="num">${usd(e.costUsd)}<div class="dim small">+${usd(e.feeUsd)} fee</div></td><td>${paperBadge(e)}${e.sold ? `<div class="dim small">${soldLabel(e.sold.reason)} at ${Math.round(e.sold.price * 100)}¢</div>` : e.result ? `<div class="dim small">ended ${e.result.toUpperCase()}</div>` : ""}</td><td class="num"><b class="${e.pnlUsd > 0 ? "up" : e.pnlUsd < 0 ? "down" : "dim"}">${e.pnlUsd == null ? "" : (e.pnlUsd > 0 ? "+" : "") + usd(e.pnlUsd)}</b></td><td>${copyBtn({ who, mode: e.mode, ticker: e.ticker, side: e.side, contracts: e.contracts, at: e.at, closeMs: e.closeMs })}</td></tr>`;
  const WIN = 900000;
  // the market's own close, also for a trade sold early (its closeMs is the sale time, which would put it in a window of its own)
  const winOf = (e) => (Number.isFinite(e.windowCloseMs) ? e.windowCloseMs : (Math.floor(e.at / WIN) + 1) * WIN);
  const rows = (() => {
    let out = "", cur = null, n = 0;
    const groups = [];
    for (const e of all) { const w = winOf(e); if (w !== cur) { groups.push({ w, es: [] }); cur = w; } groups[groups.length - 1].es.push(e); }
    for (const g of groups) {
      const done = g.es.filter((e) => e.pnlUsd != null);
      const sum = done.reduce((x, e) => x + e.pnlUsd, 0);
      out += `<tr class="win-sep"><td colspan="7"><b>Market closing ${etTime.format(new Date(g.w))} ET</b> <span class="dim">· ${g.es.length} trade${g.es.length === 1 ? "" : "s"}</span>${done.length ? ` <b class="${sum > 0 ? "up" : sum < 0 ? "down" : "dim"}">${sum > 0 ? "+" : ""}${usd(sum)}</b>${done.length < g.es.length ? ' <span class="dim">so far</span>' : ""}` : ""}</td></tr>`;
      out += g.es.map(rowOf).join("");
    }
    return out;
  })();
  const more = a.entryTotal > (a.entries || []).length ? ` Showing the newest ${(a.entries || []).length} of ${a.entryTotal}.` : "";
  const html = head + `<div style="display:flex;flex-wrap:wrap;gap:6px 28px;align-items:baseline;margin:6px 0"><span class="big ${t.pnlUsd >= 0 ? "up" : "down"}">${t.pnlUsd > 0 ? "+" : ""}${usd(t.pnlUsd)}</span><span class="small">${real ? "made with real money" : "if these paper trades had been real"}, after fees · <b>${t.trades}</b> trades · <b class="up">${t.wins} won</b> · <b class="down">${t.losses} lost</b> · ${t.open} open · ${t.pending} pending${t.winRate != null ? " · " + Math.round(t.winRate * 100) + "% win rate" : ""} · today <b class="${today >= 0 ? "up" : "down"}">${today > 0 ? "+" : ""}${usd(today)}</b></span></div>${undecided}<div class="grp-h"><b>EVERY TRADE</b> <span class="dim small">newest first; scroll for older ones.${more}</span></div>${rows ? `<div class="hd-scroll"><table class="small"><thead><tr><th>Time (ET)</th><th>Market</th><th>Trade</th><th class="num">Cost</th><th>Result</th><th class="num">Profit / loss</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="dim small">none yet</div>'}${ordersBox}<div class="small dim" style="margin-top:6px">Every trade by market and by day, and the CSV download: <a href="#" id="to-ledger">P&amp;L and balances</a> at the top of this tab.</div>`;
  if (html === secKey) return;
  const old = el.querySelector(".hd-scroll");
  const top = old ? old.scrollTop : 0;
  secKey = html;
  el.innerHTML = html;
  const nu = el.querySelector(".hd-scroll");
  if (nu) nu.scrollTop = top;
  const link = $("#to-ledger");
  if (link) link.onclick = (e) => { e.preventDefault(); document.getElementById("tr-ledger")?.scrollIntoView({ behavior: "smooth" }); };
}
paperBox.addEventListener("click", (e) => {
  // a trade: open its journal entry (not when the click was on a button in the row)
  const tr = e.target.closest("tr.pr-jl");
  if (tr && !e.target.closest("button, a")) {
    window.dispatchEvent(new CustomEvent("openjournal", { detail: { who, mode: tr.dataset.jm, ticker: tr.dataset.jt, at: Number(tr.dataset.ja) } }));
    return;
  }
  const b = e.target.closest("button[data-sec]");
  if (!b) return;
  secPick[who] = { sec: b.dataset.sec, mode: S[who] ? S[who].mode : "off" };
  secKey = "";
  renderPaper();
  window.dispatchEvent(new Event("sectionchange"));
});
// the P&L graph (ledger.js) draws each trader's line from the same trades this section shows for it: its paper trades or its real-money ones
window.__traderSection = secFor;

// ------------------------------------------------------------------ actions
// messages show in both places on the TRADERS tab (the shared settings and the picked trader), whichever the action came from
const say = (m) => { for (const id of ["#c-msg", "#t-msg"]) $(id).textContent = m || ""; };
async function setModes(names, mode, extra = {}) {
  try {
    await postJson("/api/algo/mode", { which: names, mode, ...extra });
    say("");
    // the header shows the change straight away too, not at its next refresh
    window.dispatchEvent(new Event("tradechange"));
    await pollAll();
  } catch (e) { say(e.message); }
}
// real money: one OK/Cancel confirm for everything chosen (nothing to type)
async function startReal(names) {
  if (!st || !st.connected) return say("Connect your Kalshi key first: the 🔑 button at the top of the page.");
  const acct = S.paper && S.paper.account;
  const list = names.map((n) => NAMES[n]).join(" + ");
  const ok = confirm(`REAL MONEY: ${list}\n\nThis starts REAL buying with ${st.realMoney ? "your REAL Kalshi account" : "your Kalshi DEMO account"}${acct ? ` (${usd(acct.equityUsd, 0)} total)` : ""}.\nIt BUYS exactly as it does on paper (the same buys and the same sizes; a buy is cut only when your cash cannot pay for it), and never deploys more than ${Math.round(st.riskPreset.deployed * 100)}% of the account. If stop-losses are on, it will also SELL (only contracts it bought) when a stop is hit, and those stops stay active while your key is connected, even after you press Stop all. It never cancels orders. Contracts bought near 99¢ win only a cent or two but lose almost the whole price if wrong.\n\nContinue?`);
  if (!ok) return;
  // the OK above is the confirmation: no phrase to type (the page sends the server's confirmation words itself)
  setModes(names, "live", { confirm: "PUT THE HOUSE DOWN", confirmReal: st.realMoney ? "REAL MONEY" : "" });
}
const toggle = (name, mode) => {
  const cur = S[name] ? S[name].mode : "off";
  if (cur === mode) return setModes([name], "off");
  if (mode === "live") return startReal([name]);
  return setModes([name], "paper");
};
$("#m-paper").addEventListener("click", () => toggle("paper", "paper"));
$("#m-sniper").addEventListener("click", () => toggle("sniper", "paper"));
$("#m-s2").addEventListener("click", () => toggle("sniper2", "paper"));
$("#m-sp").addEventListener("click", () => toggle("spicy", "paper"));
$("#m-gb").addEventListener("click", () => toggle("gambler", "paper"));
$("#m-lk").addEventListener("click", () => toggle("looker", "paper"));
$("#m-paper-real").addEventListener("click", () => toggle("paper", "live"));
$("#m-sniper-real").addEventListener("click", () => toggle("sniper", "live"));
$("#m-s2-real").addEventListener("click", () => toggle("sniper2", "live"));
$("#m-sp-real").addEventListener("click", () => toggle("spicy", "live"));
$("#m-gb-real").addEventListener("click", () => toggle("gambler", "live"));
$("#m-lk-real").addEventListener("click", () => toggle("looker", "live"));
$("#m-stop").addEventListener("click", async () => {
  try { await postJson("/api/algo/mode", { which: ORDER, mode: "off" }); await api("/api/trade/stop", {}).catch(() => {}); say(""); pollAll(); } catch (e) { say(e.message); }
});
$("#sc-save").addEventListener("click", async () => {
  const cents = $("#sc-cents").value.trim();
  try {
    const sa = S[who];
    if (sa && sa.tp && sa.tp.rules && sa.tp.rules.stopLearning) await postJson("/api/algo/config", { which: who, stopAuto: $("#sc-auto").checked });
    await postJson("/api/algo/config", { which: who, stopCents: cents === "" ? null : Number(cents), stopHoldSec: Number($("#sc-hold").value || 0), stopTrend: $("#sc-trend").checked, stopTrendMoves: Number($("#sc-tmoves").value || 1.5), ...(who === "sniper" || who === "spicy" ? { thesisStop: $("#sc-th").checked, thesisSd: Number($("#sc-sd").value) } : {}) });
    say("Stop-loss settings saved for " + NAMES[who] + ".");
    await pollAll();
  } catch (e) { say(e.message); }
});
$("#tp-save").addEventListener("click", async () => {
  try {
    await postJson("/api/algo/config", { which: who, tpOn: $("#tp-on").checked, tpAuto: $("#tp-auto").checked, tpCents: Number($("#tp-cents").value) });
    say("Take-profit settings saved for " + NAMES[who] + ".");
    await pollAll();
  } catch (e) { say(e.message); }
});
// the switch in the stop-loss panel: the same setting, for the trader picked above it
$("#sc-on").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: who, stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
// the chart check of the trader picked above the panel: applies at once, also to a stop that is waiting right now
$("#sc-chart").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: who, stopChart: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
// the trend stop of the trader picked above the panel: applies at once, also to positions already open
$("#sc-trend").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: who, stopTrend: e.target.checked, stopTrendMoves: Number($("#sc-tmoves").value || 1.5) }); pollAll(); } catch (err) { say(err.message); } });
// links to other tabs
document.addEventListener("click", (e) => {
  const l = e.target.closest("[data-go-tab]");
  if (!l) return;
  e.preventDefault();
  document.querySelector(`#tabs button[data-tab="${l.dataset.goTab}"]`)?.click();
});
$("#c-autoshard").addEventListener("change", async (e) => { try { st = await api("/api/trade/config", { autoShard: e.target.checked }); render(); } catch (err) { say(err.message); } });
$("#c-partial").addEventListener("change", async (e) => { try { st = await api("/api/trade/config", { partial: e.target.value === "partial" }); render(); } catch (err) { say(err.message); } });
$("#c-risk").addEventListener("change", async (e) => { try { st = await api("/api/trade/config", { risk: e.target.value }); render(); } catch (err) { say(err.message); } });
$("#c-bal-set").addEventListener("click", async () => {
  const usdv = Number($("#c-bal").value);
  if (!(usdv > 0)) return say("Type the amount of paper money you want, for example 250.");
  // only the picked trader's paper balance (or the shared one while the balance is shared)
  try { await postJson("/api/paper/start", { usd: usdv, which: who }); say(""); $("#c-bal").dataset.tag = ""; await pollAll(); } catch (e) { say(e.message); }
});
// the label of the paper balance box (its text node), named after the picked trader
function lab0() {
  const l = $("#c-bal") && $("#c-bal").closest("label");
  return l && l.firstChild && l.firstChild.nodeType === 3 ? l.firstChild : null;
}
$("#c-bal").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#c-bal-set").click(); });
$("#c-bal-shared").addEventListener("change", async (e) => {
  try { await postJson("/api/paper/shared", { shared: e.target.checked }); say(""); await pollAll(); } catch (err) { say(err.message); }
});
$("#c-bal-solo").addEventListener("change", async (e) => {
  try { await postJson("/api/paper/solo", { which: who, solo: e.target.checked }); say(""); $("#c-bal").dataset.tag = ""; await pollAll(); } catch (err) { say(err.message); }
});
// real money: the picked trader's own balance
async function setOwn(v) {
  try { await postJson("/api/algo/config", { which: who, ownBalanceUsd: v }); say(""); $("#c-own").dataset.who = ""; await pollAll(); } catch (err) { say(err.message); }
}
$("#c-own-set").addEventListener("click", () => {
  const raw = $("#c-own").value.trim();
  if (raw === "") return setOwn(null);
  const v = Number(raw);
  if (!(v > 0)) return say("Type the real-money amount this trader may use, for example 5, or leave it empty to share the account.");
  setOwn(v);
});
$("#c-own-clear").addEventListener("click", () => setOwn(null));
$("#c-own").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#c-own-set").click(); });
$("#hd-who").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-w]");
  if (!b) return;
  who = b.dataset.w;
  sessionStorage.setItem("hdWho", who);
  paneKey = "";
  secKey = "";
  render();
  pollAll();
});
// move cash to Kalshi's crypto shard: a transfer inside your own Kalshi account, only after you confirm
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-shard-move]");
  if (!b) return;
  e.preventDefault();
  const amt = Number(b.dataset.shardMove);
  if (!(amt >= 0.01)) return;
  if (!confirm(`Move ${usd(amt)} of your Kalshi cash to the crypto shard?\n\nKalshi keeps your cash in separate "shards", one per group of markets, and a crypto order can only use the cash on the crypto shard. This moves cash between shards inside your own Kalshi account: nothing leaves the account, and it is not a trade.\n\nContinue?`)) return;
  b.disabled = true;
  try {
    const r = await postJson("/api/trade/shard-move", { amountUsd: amt, confirm: "MOVE" });
    say(`Moved ${usd(r.moved.movedUsd)} to the crypto shard (from shard ${r.moved.fromShard}). Kalshi shows it within a few seconds.`);
    setTimeout(pollAll, 2500);
  } catch (err) {
    say(err.message);
    b.disabled = false;
  }
});
// the real-money reset: only the bot's own count of real profit and loss starts over
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-live-reset]");
  if (!b) return;
  e.preventDefault();
  const which = b.dataset.liveReset;
  if (!NAMES[which]) return;
  if (!confirm(`Reset the REAL-MONEY P&L for ${NAMES[which].toUpperCase()}?\n\nIts real-money profit and loss start again from zero from now on. Nothing changes on Kalshi: your balance, your positions and your open orders stay exactly as they are, and no trade is deleted (earlier real trades stay in the order log, they just stop counting in this P&L).\n\nContinue?`)) return;
  try { await postJson("/api/live/reset", { which }); pollAll(); } catch (err) { say(err.message); }
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-reset]");
  if (!b) return;
  e.preventDefault();
  const which = b.dataset.reset;
  if (!NAMES[which]) return;
  if (!confirm(`Reset the paper P&L for ${NAMES[which].toUpperCase()}?\n\nIts paper account goes back to the starting balance and its profit and loss start from zero. Earlier paper trades are not deleted (they stay in the order log), they just stop counting. Real-money trades are never affected.`)) return;
  try { await postJson("/api/paper/reset", { which }); pollAll(); } catch (err) { say(err.message); }
});

window.addEventListener("keychange", () => pollAll());
// ------------------------------------------------------------------ polling
// The picked trader (with its full trade list and orders), the shared settings and the paper account are fetched together every 1.5 s. The other
// four come from the header's poll of every trader ("traderstates"), so the page does not ask for the same states twice.
let polling = null;
let again = false;
async function pollOnce() {
  const k = who;
  const [t, a, p] = await Promise.all([
    api("/api/trade/state").catch((e) => { say(e.message); return null; }),
    fetch("/api/algo/state?which=" + k + "&full=1", { cache: "no-store" })
      .then((r) => { if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than this version. Stop it (Ctrl+C) and run npm start again." : "HTTP " + r.status); return r.json(); })
      .catch((e) => { say(e.message); return null; }),
    fetch("/api/paper/state", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  if (t) st = t;
  if (a) S[k] = a;
  paperInfo = p;
  if (st) render();
}
// one refresh at a time; a call while one runs (a click) gets a fresh one right after it
function pollAll() {
  if (polling) { again = true; return polling; }
  polling = pollOnce().finally(() => {
    polling = null;
    if (again) { again = false; pollAll(); }
  });
  return polling;
}
window.addEventListener("traderstates", (e) => {
  let changed = false;
  for (const k of ORDER) {
    const j = e.detail[k];
    if (!j) continue;
    // the picked trader keeps its own full state (trade list and orders): a mode change seen here only asks for a fresh one
    if (k === who) { if (S[k] && S[k].mode !== j.mode) pollAll(); continue; }
    S[k] = j;
    changed = true;
  }
  if (changed && st) render();
});
pollAll();
setInterval(pollAll, 1500);
