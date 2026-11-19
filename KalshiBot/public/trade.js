// "PUT THE HOUSE DOWN": auto trading with five traders (Paper, Sniper, Sniper 2, Spicy Sniper, Market Player), each runnable on real money or on paper.
// The API key goes to the local server and is held in memory only.
import { copyBtn } from "/copy.js";
import { gateLine } from "/gate.js";
import { splitKeyFile } from "/keyfile.js";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
const NAMES = { paper: "Paper", sniper: "Sniper", sniper2: "Sniper 2", spicy: "Spicy Sniper", market: "Market Player", amalgam: "Amalgamation" };
const ORDER = ["paper", "sniper", "sniper2", "spicy", "market", "amalgam"];

let token = "";
let st = null; // /api/trade/state (key, risk, options)
const S = { paper: null, sniper: null, sniper2: null, spicy: null, market: null, amalgam: null }; // /api/algo/state?which=
let paperInfo = null; // /api/paper/state
let who = sessionStorage.getItem("hdWho") || "paper";
// the trader whose stop-loss and take-profit the PUT THE HOUSE DOWN panel shows (the TRADERS tab has its own pick, `who`)
let cfgWho = NAMES[sessionStorage.getItem("hdCfgWho")] ? sessionStorage.getItem("hdCfgWho") : "paper";
let tab = sessionStorage.getItem("hdTab") === "log" ? "log" : "plan";
let secMode = null; // the trades section shows "paper" or "live" trades; null follows the trader (live while it trades real money)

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

$("#trade-body").innerHTML = `
<div class="hd-warn small">Five traders, each on real money or on paper: <b>Paper</b> (the learning trader: predicts first, then bets in proportion to how sure it is), <b>Sniper</b> (waits for the last minutes and buys contracts every projection line agrees on), <b>Sniper 2</b> (buys a contract that has reached 85¢ with under 2 minutes left, with a stop-loss 20-30¢ below), <b>🌶️ Spicy Sniper</b> (Sniper's brain, but it trusts itself to be right 95% of the time, bets 2.5× Sniper's stake and banks its wins with a take-profit) and <b>📈 Market Player</b> (no prediction: in the last 5 minutes it buys a contract that is already rising when the coin makes a strong move the same way, and sells at a profit, at a stop-loss, or a minute before the close). Stop-losses work on paper and on real money: a real stop SELLS the contracts the bot bought, and nothing else; the bot never cancels orders. Real money can be lost. Everything starts OFF every launch.</div>
<div class="hd-clock small" id="hd-clock"></div>
<div class="hd-actions" id="hd-buttons">
  <button id="m-house" class="btn house" title="Choose which traders to run on REAL money, together">PUT THE HOUSE DOWN</button>
  <button id="m-paper-real" class="btn live">Paper (REAL MONEY)</button>
  <button id="m-sniper-real" class="btn live">Sniper (REAL MONEY)</button>
  <button id="m-paper" class="btn">Paper (FAKE MONEY)</button>
  <button id="m-sniper" class="btn both">Sniper (FAKE MONEY)</button>
  <button id="m-s2-real" class="btn live">Sniper 2 (REAL MONEY)</button>
  <button id="m-s2" class="btn both">Sniper 2 (FAKE MONEY)</button>
  <button id="m-sp-real" class="btn live">Spicy Sniper (REAL MONEY)</button>
  <button id="m-sp" class="btn spicy">🌶️ Spicy Sniper (FAKE MONEY)</button>
  <button id="m-mk-real" class="btn live">Market Player (REAL MONEY)</button>
  <button id="m-mk" class="btn mkt">📈 Market Player (FAKE MONEY)</button>
  <button id="m-am-real" class="btn live">Amalgamation (REAL MONEY)</button>
  <button id="m-am" class="btn amal">🧬 Amalgamation (FAKE MONEY)</button>
  <button id="m-stop" class="btn stop">■ Stop all</button>
</div>
<div class="hd-sets small">
  <label class="chk"><input id="c-stop-paper" type="checkbox"> <b>Paper: stop-losses</b></label>
  <label class="chk"><input id="c-stop-sniper" type="checkbox"> <b>Sniper: stop-losses</b></label>
  <label class="chk"><input id="c-stop-sniper2" type="checkbox"> <b>Sniper 2: stop-losses</b></label>
  <label class="chk"><input id="c-stop-spicy" type="checkbox"> <b>Spicy Sniper: stop-losses</b></label>
  <label class="chk"><input id="c-stop-market" type="checkbox"> <b>Market Player: stop-losses</b></label>
  <label class="chk"><input id="c-stop-amalgam" type="checkbox"> <b>Amalgamation: stop-losses</b></label>
  <span class="dim">(Switching one off applies at once, also to positions already open: they are held to the end. On real money a stop sells only the contracts the bot bought, and stays active while your key is connected, even after Stop all.)</span>
</div>
<div class="hd-sets small">
  <label>Paper balance $ <input id="c-bal" type="number" min="1" step="any" inputmode="decimal" style="width:130px"></label>
  <button id="c-bal-set" class="btn sm">Set</button>
  <span class="dim" id="c-bal-note">the amount a paper account starts with; changing it does not delete trades, use Reset to start the P&amp;L over</span>
  <details class="hd-opts"><summary class="btn">Options</summary>
    <div class="hd-opts-body small">
      <div class="dim">These apply to <b>every</b> trader and to PUT THE HOUSE DOWN.</div>
      <label>Risk level <select id="c-risk"><option value="cautious">Cautious</option><option value="balanced">Balanced (default)</option><option value="aggressive">Aggressive</option></select></label>
      <div id="c-risk-note" class="dim"></div>
      <label class="chk"><input id="c-req" type="checkbox"> <b>Only buy when profit is expected</b> after Kalshi's fee <span class="dim">(untick to commit to the prediction even with no edge: paper only, real-money buying always requires one)</span></label>
      <div class="dim"><b>Machine Learning</b> mode (top of the page) changes the aim to learning, on paper only.</div>
    </div>
  </details>
</div>
<div id="c-msg" class="small down"></div>
<div id="hd-key" class="hd-key"></div>
<dialog id="hd-choose" class="hd-dialog">
  <form method="dialog">
    <h3 style="margin:0 0 6px">PUT THE HOUSE DOWN</h3>
    <div class="small dim" style="margin-bottom:8px">Which traders should buy with <b>real money</b>? Pick one, or several to run them at the same time. They share the account, the risk level and "only buy when profit is expected".</div>
    <label class="chk"><input type="checkbox" name="who" value="paper" checked> <b>Paper</b> <span class="dim small">(predict first, bet by confidence)</span></label>
    <label class="chk"><input type="checkbox" name="who" value="sniper" checked> <b>Sniper</b> <span class="dim small">(last minutes, every projection line agrees)</span></label>
    <label class="chk"><input type="checkbox" name="who" value="sniper2"> <b>Sniper 2</b> <span class="dim small">(85¢+, under 2 minutes)</span></label>
    <label class="chk"><input type="checkbox" name="who" value="spicy"> <b>🌶️ Spicy Sniper</b> <span class="dim small">(Sniper's brain, 95% sure is enough, 2.5× the stake)</span></label>
    <label class="chk"><input type="checkbox" name="who" value="market"> <b>📈 Market Player</b> <span class="dim small">(buys the market's trend, sells at a profit; no prediction)</span></label>
    <label class="chk"><input type="checkbox" name="who" value="amalgam"> <b>🧬 Amalgamation</b> <span class="dim small">(its own call, bought only when enough of the other traders call it a good trade)</span></label>
    <div class="small" style="margin-top:10px"><button value="go" class="btn house" id="hd-go">Start the chosen traders</button> <button value="cancel" class="btn">Cancel</button></div>
  </form>
</dialog>
<div class="hd-who" id="cfg-who"></div>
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
<div class="hd-sets small" id="hd-amcfg" hidden>
  <b>Amalgamation's council</b>
  <label class="chk"><input id="am-auto" type="checkbox"> the needed agreement follows what it learned</label>
  <label>my own: buy when <input id="am-need" type="number" min="5" max="100" step="5" style="width:64px"> % of the council's trust says good trade</label>
  <button id="am-save" class="btn sm">Save</button>
  <span class="dim">Your own share is used while the box is unticked.</span>
  <div id="am-live" class="tp-live"></div>
</div>
<div class="hd-sets small" id="hd-tpcfg" hidden>
  <b id="tp-title">Take-profit (Paper)</b>
  <label class="chk"><input id="tp-on" type="checkbox"> on</label>
  <label class="chk"><input id="tp-auto" type="radio" name="tp-mode" value="auto"> automatic (learned)</label>
  <label class="chk"><input id="tp-manual" type="radio" name="tp-mode" value="manual"> my own</label>
  <input id="tp-cents" type="number" min="5" max="90" step="1" style="width:70px"> ¢ above the price paid
  <button id="tp-save" class="btn sm">Save</button>
  <span class="dim" id="tp-note">Only for buys made in the first 5 minutes of a window. When the contract's bid reaches the target it is sold and the profit taken.</span>
  <div id="tp-live" class="tp-live"></div>
</div>
<div class="small dim" style="margin-top:8px">Each trader's account, positions and results, next orders and attempts are on the <a href="#" data-go-tab="traders"><b>TRADERS</b> tab</a>.</div>`;

// ------------------------------------------------------------------ the TRADERS tab: pick a trader, then its account, positions and results, next orders and attempts
$("#traders-body").innerHTML = `
<div id="hd-who" class="hd-who"></div>
<div id="t-msg" class="small down"></div>
<div id="hd-stats" class="hd-stats"></div>
<details id="hd-paperbox" class="hd-paper"><summary id="hd-paper-sum">📝 PAPER TRADING</summary><div id="hd-paper"></div></details>
<nav class="hd-tabs" id="hd-tabs">
  <button data-t="plan">Next orders</button><button data-t="log">Attempts</button>
</nav>
<div id="hd-pane"></div>`;

// ------------------------------------------------------------------ the shared 15-minute clock
const WIN = 900_000;
function tickClock() {
  const now = Date.now();
  const left = Math.max(0, Math.ceil(((Math.floor(now / WIN) + 1) * WIN - now) / 1000));
  const el = $("#hd-clock");
  if (el) el.innerHTML = `⏱ <b>Shared 15-minute clock</b>: this window closes in <b class="mono">${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}</b> <span class="dim">· every asset opens and closes together; a trader waits for the new market to open and never buys the old one.</span>`;
}
tickClock();
setInterval(tickClock, 1000);

// ------------------------------------------------------------------ key area
let keyView = "";
function renderKey() {
  const v = [st.connected, st.keyHint, st.realMoney].join("|");
  if (v === keyView) return;
  keyView = v;
  const el = $("#hd-key");
  if (st.connected) {
    el.innerHTML = `<span class="small">🔑 Connected <b class="mono">${esc(st.keyHint)}</b> · ${st.realMoney ? '<b class="down">REAL account</b>' : "demo account"}</span> <button id="k-refresh" class="btn sm">Refresh</button> <button id="k-forget" class="btn sm">Forget key</button> <span class="small dim">held in memory only</span>`;
  } else {
    el.innerHTML = `<details class="hd-conn" open><summary>🔑 Connect your ${st.realMoney ? "REAL" : "demo"} Kalshi API key to trade with real money</summary>
      <div class="hd-conn-body">
        <label class="small">Key ID<input id="k-id" autocomplete="off" spellcheck="false" placeholder="a952bcbe-ec3b-4b5b-b8f9-11dae589608c"></label>
        <label class="small">Private key (PEM)<textarea id="k-pem" rows="3" autocomplete="off" spellcheck="false" placeholder="-----BEGIN RSA PRIVATE KEY-----"></textarea></label>
        <div class="small"><input id="k-file" type="file"> <select id="k-api"><option value="v2">order format: V2 (current)</option><option value="legacy">order format: legacy</option></select></div>
        <button id="k-connect" class="btn">Connect &amp; verify</button> <span id="k-msg" class="small"></span>
      </div></details>`;
  }
  const flash = (id, msg, bad) => { const e = $(id); if (e) { e.textContent = msg; e.className = "small " + (bad ? "down" : "dim"); } };
  $("#k-refresh")?.addEventListener("click", async () => { try { st = await api("/api/trade/refresh", {}); render(); } catch (e) { flash("#c-msg", e.message, true); } });
  $("#k-forget")?.addEventListener("click", async () => { st = await api("/api/trade/disconnect", {}); render(); });
  // one file (or paste) holding the Key ID and the private key fills both boxes
  const fillKey = (text) => {
    const k = splitKeyFile(text);
    if (k.keyId) $("#k-id").value = k.keyId;
    if (k.pem) $("#k-pem").value = k.pem;
    flash("#k-msg", k.pem && k.keyId ? "Key ID and private key filled in. Press Connect & verify." : k.pem ? "Private key filled in; no Key ID was found in that text, type it in." : k.keyId ? "Key ID filled in." : "Could not find a Key ID or a private key in that text.", !k.keyId && !k.pem);
    return !!(k.keyId || k.pem);
  };
  $("#k-file")?.addEventListener("change", async (e) => { const f = e.target.files[0]; if (f) fillKey(await f.text()); });
  for (const id of ["#k-id", "#k-pem"]) {
    $(id)?.addEventListener("paste", (e) => {
      const text = e.clipboardData ? e.clipboardData.getData("text") : "";
      // a whole key file (Key ID + private key) is split between the two boxes; a lone Key ID or lone PEM pastes normally
      if (/-----BEGIN/.test(text) && (/\S\s+-----BEGIN/.test(text) || /-----END[^-]*-----\s*\S/.test(text) || id === "#k-id")) { e.preventDefault(); fillKey(text); }
    });
  }
  $("#k-connect")?.addEventListener("click", async () => {
    flash("#k-msg", "verifying…");
    try {
      st = await api("/api/trade/connect", { keyId: $("#k-id").value, privateKey: $("#k-pem").value, orderApi: $("#k-api").value });
      render();
    } catch (e) { flash("#k-msg", e.message, true); }
  });
}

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

function planPane(a) {
  const mode = a.mode;
  const rows = a.plan || [];
  const stateTxt = { "will-buy": mode === "off" ? "WOULD BUY" : "WILL BUY", ordering: "ORDERING…", cooling: "WILL BUY", "at-target": "full", blocked: "not buying", "no-call": "no call", waiting: "waiting" };
  const buys = rows.filter((r) => ["will-buy", "ordering", "cooling"].includes(r.state));
  const total = buys.reduce((s, r) => s + (r.costUsd || 0), 0);
  if (!rows.length) return `<div class="dim small">No markets yet.</div>`;
  const note = mode === "off" ? "Preview only: nothing is sent while OFF." : mode === "paper" ? "Paper: nothing real is sent." : "Live.";
  const buyHtml = buys.length
    ? buys.map((r) => `<div class="pl-card"><div class="pl-h"><b>${esc(r.asset)}</b> <span class="pill-side ${r.side === "YES" ? "u" : "d"}">${esc(r.side)} · ${r.side === "YES" ? "UP" : "DOWN"}</span> <b class="up">${stateTxt[r.state]}</b></div>
        <div class="pl-nums"><span><b>${r.contracts}</b> contracts</span><span>up to <b>${r.limitPrice.toFixed(2)}</b></span><span>≈ <b>${usd(r.costUsd)}</b></span><span>${esc(a.market ? "trend" : a.amalgam ? "council" : tierTxt(r.tier))}${r.winProb != null ? " " + Math.round(r.winProb * 100) + "%" : ""}</span><span>${Math.round(r.secondsToClose)}s left</span></div>
        <div class="small dim">${esc(r.reason)}</div></div>`).join("") + `<div class="small" style="margin:4px 0 8px"><b>${buys.length}</b> queued, about <b>${usd(total)}</b> in total. One order goes out per second, best opportunity first.</div>`
    : `<div class="dim small" style="margin-bottom:8px">Nothing to buy right now.</div>`;
  const rest = rows.filter((r) => !buys.includes(r));
  const sp = a.spicy;
  const spicyLine = sp ? `<div class="gate-line small">🌶️ <b>Spicy Sniper</b>: Sniper's checks, but the model only has to be <b>${Math.round(sp.conf * 100)}%</b> sure · up to <b>${Math.round(sp.perMarket * 100)}%</b> of its account in one market, up to ${Math.round(sp.deployed * 100)}% at work at once · each bet is a share of its balance, so its winnings go straight back into the next bets</div>` : "";
  const mk = a.market;
  const c2 = (x) => Math.round(x * 100) + "¢";
  const marketLine = mk ? `<div class="gate-line small">📈 <b>Market Player</b>: no prediction. From <b>${Math.round(mk.lastSecs / 60)} minutes</b> down to ${Math.round(mk.minSecs / 60)} minutes before the close it buys the side the coin just moved hard toward (<b>${mk.burst}+</b> one-minute moves in ${mk.burstSecs} s, still moving in the last ${mk.stillSecs} s) when that contract itself rose <b>${c2(mk.rise)}+</b> in about ${Math.round(mk.riseSecs / 60)} minutes, costs <b>${c2(mk.askMin)}-${c2(mk.askMax)}</b> and has a spread of ${c2(mk.maxSpread)} or less · up to <b>${Math.round(mk.perMarket * 100)}%</b> of its account in one market · it sells at its take-profit, its stop-loss, or ${mk.exitSecs}s before the close, and may buy a market again after a take-profit (at most ${mk.maxBuys} buys a window)</div>` : "";
  const am = a.amalgam;
  const amalLine = am ? `<div class="gate-line small">🧬 <b>Amalgamation</b>: its own mind picks a side (the model's chance, nudged by the coin's last-minute trend; it needs <b>${Math.round(am.rules.minP * 100)}%</b>), then it asks every other trader whether that is a good trade. It buys when <b>${Math.round(am.need * 100)}%</b> of the council's trust says yes · trust now: ${am.advisers.map((v) => esc(v.name) + " " + Math.round(v.trust * 100) + "%").join(", ")} · from ${Math.round(am.rules.maxSecs / 60)} minutes to ${Math.round(am.rules.minSecs / 60)} minute before the close, at ${c2(am.rules.askMin)}-${c2(am.rules.askMax)} · up to <b>${Math.round(am.perMarket * 100)}%</b> of its account in one market · held to the end under its stop-loss</div>` : "";
  return `<div class="small dim" style="margin-bottom:6px">${note}</div>${spicyLine}${marketLine}${amalLine}${a.gate ? `<div class="gate-line small">${gateLine(null, a.gate)}</div>` : ""}${buyHtml}
    <details ${buys.length ? "" : "open"}><summary class="small dim">${rest.length} market${rest.length === 1 ? "" : "s"} not being bought, and why</summary>
    <table class="small"><tbody>${rest.map((r) => `<tr><td><b>${esc(r.asset)}</b></td><td class="dim">${stateTxt[r.state]}</td><td class="dim">${esc(r.reason)}</td></tr>`).join("")}</tbody></table></details>`;
}

// the whole cost of a trade: contracts × price + fee. A loss is all of it.
const sg = (x) => (x >= 0 ? "+" : "-") + usd(Math.abs(x));
// the open position's money picture: the bid it would sell into, and what it makes or loses if sold now / if it wins / if it loses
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
  const btn = copyBtn(p);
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
    const stop = p.stop ? `<div class="small" style="margin-top:4px">${p.stop.stopBid != null ? `<b>STOP-LOSS</b> at <b class="down">${cents(p.stop.stopBid)}</b>` : p.stop.trend ? `<b>TREND STOP-LOSS</b>: sells when the coin moves <b class="down">${p.stop.trend.moves}</b> one-minute moves against ${esc(p.side)} in ${p.stop.trend.secs} s${p.stop.trend.move60 != null ? ` <span class="dim">(now ${p.stop.trend.move60 >= 0 ? "+" : ""}${p.stop.trend.move60.toFixed(2)} ${p.stop.trend.move60 >= 0 ? "with" : "against"} it)</span>` : ""}` : ""}${p.stop.takeBid != null ? ` · <b>TAKE-PROFIT</b> at <b class="up">${cents(p.stop.takeBid)}</b>` : ""} (bought at ${cents(p.stop.entry)}). Bid now: <b>${cents(p.stop.bid)}</b>${p.stop.exitSecs != null ? ` · what is left is sold <b>${p.stop.exitSecs}s before the close</b>` : ""}</div>${waitLine}` : "";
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

const paperBadge = (e) => (e.status === "won" ? '<b class="up">WON</b>' : e.status === "lost" ? '<b class="down">LOST</b>' : e.status === "open" ? '<span style="color:var(--blue)">open</span>' : '<span style="color:var(--amber)">pending</span>');
function logPane(a) {
  const es = a.entries || [];
  if (!es.length) return `<div class="dim small">No attempts yet.</div>`;
  return `<table class="small"><thead><tr><th>Time (ET)</th><th>Market</th><th>Side</th><th>Result</th><th class="num">Profit / loss</th><th></th></tr></thead><tbody>${es
    .map((e) => `<tr><td class="mono">${etTime.format(new Date(e.at))}</td><td>${esc(e.asset)} <span class="dim">${e.mode === "paper" ? "paper" : "real"}</span></td><td class="${e.side === "YES" ? "up" : "down"}">${esc(e.side)} ×${e.contracts} @ ${Math.round(e.avgPrice * 100)}¢</td><td>${paperBadge(e)}</td><td class="num"><b class="${e.pnlUsd > 0 ? "up" : e.pnlUsd < 0 ? "down" : "dim"}">${e.pnlUsd == null ? "" : (e.pnlUsd > 0 ? "+" : "") + usd(e.pnlUsd)}</b></td><td>${copyBtn({ mode: e.mode, ticker: e.ticker, side: e.side, contracts: e.contracts, at: e.at, closeMs: e.closeMs })}</td></tr>`)
    .join("")}</tbody></table>`;
}

// ------------------------------------------------------------------ render
let paneKey = "";
const modeLabel = (m) => (m === "live" ? '<b class="down">REAL</b>' : m === "paper" ? '<b class="up">FAKE</b>' : '<span class="dim">off</span>');
function render() {
  if (!st) return;
  token = st.token;
  const modes = ORDER.map((k) => (S[k] ? S[k].mode : "off"));
  const anyLive = modes.includes("live");
  const anyOn = modes.some((m) => m !== "off");
  const overall = anyLive ? "live" : anyOn ? "paper" : "off";
  $("#trade-sum").innerHTML = `PUT THE HOUSE DOWN <span class="trmode ${overall}">${overall === "off" ? "OFF" : overall === "paper" ? "PAPER" : "LIVE"}</span>`;
  const pill = $("#armed");
  pill.hidden = overall === "off";
  pill.className = "pill armed " + overall;
  pill.querySelector("b").textContent = anyLive ? (st.realMoney ? "LIVE · REAL MONEY" : "LIVE · DEMO MONEY") : "PAPER TRADING";
  renderKey();

  const m = (k) => (S[k] ? S[k].mode : "off");
  const setBtn = (id, on, onText, offText, disabled, title) => {
    const b = $(id);
    b.textContent = on ? onText : offText;
    b.classList.toggle("on", on);
    b.disabled = !!disabled;
    b.title = title || "";
  };
  const learning = !!(S.paper && S.paper.learning);
  const needKey = !st.connected;
  const realTitle = learning ? "Machine Learning mode is paper-only" : needKey ? "connect your API key first" : "";
  const realOff = learning || needKey;
  setBtn("#m-house", anyLive, "● BUYING: click to stop the real-money traders", "PUT THE HOUSE DOWN", (realOff && !anyLive), realTitle);
  setBtn("#m-paper-real", m("paper") === "live", "● Paper (REAL MONEY) running: click to stop", "Paper (REAL MONEY)", realOff && m("paper") !== "live", realTitle);
  setBtn("#m-sniper-real", m("sniper") === "live", "● Sniper (REAL MONEY) running: click to stop", "Sniper (REAL MONEY)", realOff && m("sniper") !== "live", realTitle);
  setBtn("#m-paper", m("paper") === "paper", "● Paper (FAKE MONEY) running: click to stop", "Paper (FAKE MONEY)", false, "");
  setBtn("#m-sniper", m("sniper") === "paper", "● Sniper (FAKE MONEY) running: click to stop", "Sniper (FAKE MONEY)", false, "");
  setBtn("#m-s2-real", m("sniper2") === "live", "● Sniper 2 (REAL MONEY) running: click to stop", "Sniper 2 (REAL MONEY)", realOff && m("sniper2") !== "live", realTitle);
  setBtn("#m-s2", m("sniper2") === "paper", "● Sniper 2 (FAKE MONEY) running: click to stop", "Sniper 2 (FAKE MONEY)", false, "");
  setBtn("#m-sp-real", m("spicy") === "live", "● Spicy Sniper (REAL MONEY) running: click to stop", "Spicy Sniper (REAL MONEY)", realOff && m("spicy") !== "live", realTitle);
  setBtn("#m-sp", m("spicy") === "paper", "● 🌶️ Spicy Sniper (FAKE MONEY) running: click to stop", "🌶️ Spicy Sniper (FAKE MONEY)", false, "");
  setBtn("#m-mk-real", m("market") === "live", "● Market Player (REAL MONEY) running: click to stop", "Market Player (REAL MONEY)", realOff && m("market") !== "live", realTitle);
  setBtn("#m-mk", m("market") === "paper", "● 📈 Market Player (FAKE MONEY) running: click to stop", "📈 Market Player (FAKE MONEY)", false, "");
  setBtn("#m-am-real", m("amalgam") === "live", "● Amalgamation (REAL MONEY) running: click to stop", "Amalgamation (REAL MONEY)", realOff && m("amalgam") !== "live", realTitle);
  setBtn("#m-am", m("amalgam") === "paper", "● 🧬 Amalgamation (FAKE MONEY) running: click to stop", "🧬 Amalgamation (FAKE MONEY)", false, "");

  const p = st.riskPreset;
  const risk = $("#c-risk");
  if (risk !== document.activeElement) risk.value = st.risk;
  const reqEl = $("#c-req");
  if (reqEl !== document.activeElement) reqEl.checked = !!st.savedCfg.requireEdge;
  const sp = $("#c-stop-paper");
  if (sp !== document.activeElement && S.paper) sp.checked = !!S.paper.stopLoss;
  const ss = $("#c-stop-sniper");
  if (ss !== document.activeElement && S.sniper) ss.checked = !!S.sniper.stopLoss;
  const ss2 = $("#c-stop-sniper2");
  if (ss2 !== document.activeElement && S.sniper2) ss2.checked = !!S.sniper2.stopLoss;
  const ssp = $("#c-stop-spicy");
  if (ssp !== document.activeElement && S.spicy) ssp.checked = !!S.spicy.stopLoss;
  const smk = $("#c-stop-market");
  if (smk !== document.activeElement && S.market) smk.checked = !!S.market.stopLoss;
  const sam = $("#c-stop-amalgam");
  if (sam !== document.activeElement && S.amalgam) sam.checked = !!S.amalgam.stopLoss;
  const bal = $("#c-bal");
  if (bal !== document.activeElement && paperInfo && paperInfo.start) bal.value = String(paperInfo.start.usd);
  const spl = S.spicy && S.spicy.spicy;
  $("#c-risk-note").textContent = "Bet size follows confidence: a token stake at a coin flip, rising to " + Math.round(p.perMarket * 100) + "% of the account in one market (1.5x while the account is under $500, at most 20%) at 95%+ sure, and at most " + Math.round(p.deployed * 100) + "% deployed in total." + (spl ? " Spicy Sniper puts up to " + Math.round(spl.perMarket * 100) + "% of its account into one market and up to " + Math.round(spl.deployed * 100) + "% at once." : "");

  // the TRADERS tab: which trader its account, positions, results and orders show
  $("#hd-who").innerHTML = ORDER.map((k) => `<button data-w="${k}" class="${who === k ? "on" : ""}">${NAMES[k]} ${modeLabel(m(k))}</button>`).join("") + `<span class="small dim"> ← pick a trader to see its account, next orders, positions and results</span>`;
  // PUT THE HOUSE DOWN: whose stop-loss and take-profit the panels below show
  $("#cfg-who").innerHTML = `<span class="small dim">Stop-loss and take-profit of</span> ` + ORDER.map((k) => `<button data-w="${k}" class="${cfgWho === k ? "on" : ""}">${NAMES[k]} ${modeLabel(m(k))}</button>`).join("");

  const sa = S[cfgWho];
  const cfgBox = $("#hd-stopcfg");
  if (sa && sa.stopCfg && !cfgBox.contains(document.activeElement)) {
    const c = sa.stopCfg;
    $("#sc-title").textContent = NAMES[cfgWho] + " stop-loss";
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
    $("#sc-thesis").hidden = !(cfgWho === "sniper" || cfgWho === "spicy");
  }
  renderStopLive(sa, cfgWho);
  // Amalgamation asks the model for nothing of Sniper's and learns no stop width: its stop is the ordinary one for the price paid
  if (sa && sa.amalgam && sa.snLearn && $("#sc-live").children.length >= 2) {
    const sm = sa.snLearn.summary;
    $("#sc-live").children[0].innerHTML = 'Right now: <b class="tp-now">the ordinary stop</b> for the price paid (35% of the price below it, never closer than 6¢ or further than 30¢), or your own distance above.';
    $("#sc-live").children[1].textContent = sm.trades + " trades reviewed, " + sm.wins + " good, net " + (sm.netUsd >= 0 ? "+" : "-") + usd(Math.abs(sm.netUsd)) + ". Its stop is not learned; what it learns is whom to trust and how much agreement to ask for (the council panel below).";
  }
  // the trend stop is on: say so above what the price stop has learned (which is not in use meanwhile)
  if (sa && sa.stopCfg && sa.stopCfg.stopTrend && $("#sc-live")) $("#sc-live").insertAdjacentHTML("afterbegin", '<div>Right now: <b class="tp-now">trend stop</b>: it sells when the coin moves ' + sa.stopCfg.stopTrendMoves + ' of its one-minute moves against the position in 60 s and is still moving that way. <span class="dim">The price distance below is not used while this is on.</span></div>');
  // Amalgamation's council: how much agreement it needs, how much it trusts each trader, and what its calls taught it
  const amBox = $("#hd-amcfg");
  amBox.hidden = !(sa && sa.amalgam);
  if (!amBox.hidden) {
    const A = sa.amalgam;
    const pc = (x) => Math.round(x * 100) + "%";
    if (!amBox.contains(document.activeElement)) {
      $("#am-auto").checked = !!A.auto;
      $("#am-need").value = String(Math.round(A.manualNeed * 100));
    }
    const verdictTxt = { "good-buy": "bought, won", "bad-buy": "bought, lost", "good-skip": "skipped a loser", "bad-skip": "skipped a winner", unknown: "no result" };
    const trustRows = A.advisers.map((v) => "<tr><td><b>" + esc(v.name) + '</b></td><td><b class="tp-now">' + pc(v.trust) + "</b></td><td class=\"dim\">" + (v.n ? "right " + v.right + " of " + v.n + " answers · said good trade " + v.saidGood + " times" : "no answers scored yet: starts at 50%") + "</td></tr>").join("");
    const bars = A.learning.trades ? '<table class="small tp-table"><tr>' + A.learning.table.map((x) => '<td class="' + (Math.abs(x.need - A.learnedNeed) < 0.02 ? "now" : "") + '">' + pc(x.need) + '<br><b class="' + (x.avgCents >= 0 ? "up" : "down") + '">' + (x.avgCents >= 0 ? "+" : "") + x.avgCents.toFixed(1) + "¢</b></td>").join("") + "</tr></table>" : "";
    const done = A.cases.filter((c) => c.result);
    const caseRow = (c) => '<div class="small">' + esc(c.asset) + " " + esc(c.side) + " @ " + cents(c.ask) + " · " + pc(c.share) + " of the trust (needed " + pc(c.need) + ') · <b class="' + (c.result.verdict === "good-buy" || c.result.verdict === "good-skip" ? "up" : c.result.verdict === "unknown" ? "dim" : "down") + '">' + verdictTxt[c.result.verdict] + "</b>" + (c.result.change ? ' <span class="up">· ' + esc(c.result.change) + "</span>" : "") + '<div class="dim">' + c.result.lines.map(esc).join(" ") + "</div></div>";
    const s = A.summary;
    $("#am-live").innerHTML =
      "<div>Right now: it buys when <b class=\"tp-now\">" + pc(A.need) + "</b> of the council's trust says <b>good trade</b> " + (A.auto ? '<span class="dim">(learned automatically; starts at ' + pc(A.rules.needStart) + ", moves between " + pc(A.rules.needMin) + " and " + pc(A.rules.needMax) + ")</span>" : '<span class="dim">(your own; the learned value is ' + pc(A.learnedNeed) + ")</span>") + "</div>" +
      '<div class="dim">Its own mind first has to be ' + pc(A.rules.minP) + "+ sure of a side (the model's chance, nudged by the coin's last-minute trend). Then every other trader is asked whether that is a good trade; each answer counts for the trust below.</div>" +
      '<table class="small"><tbody>' + trustRows + "</tbody></table>" +
      '<div class="dim">' + (A.learning.trades >= A.learning.needs ? "Learning from its last " + A.learning.trades + " calls: average profit per call (a call it would not have bought counts as 0) at each needed share:" : s.calls + " calls so far, " + s.reviewed + " finished. It starts moving the needed share after " + A.learning.needs + " finished calls; each trader's trust moves with every finished call.") + "</div>" + bars +
      (s.reviewed ? '<div class="small">Bought and won <b class="up">' + s.goodBuys + '</b> · bought and lost <b class="down">' + s.badBuys + '</b> · skipped a loser <b class="up">' + s.goodSkips + '</b> · skipped a winner <b class="down">' + s.badSkips + "</b></div>" : "") +
      (A.log.length ? '<div class="small">Latest changes: ' + A.log.slice(0, 3).map((x) => pc(x.from) + "→" + pc(x.to) + " (" + esc(x.why) + ")").join(" · ") + "</div>" : "") +
      (done.length ? '<div class="dim small" style="margin-top:6px">Every call (' + done.length + ' finished, newest first; scroll for more):</div><div class="hd-scroll tp-recent">' + done.map(caseRow).join("") + "</div>" : "");
  }
  // the take-profit panel of a trader that has one: Paper (first-5-minute buys) or Spicy Sniper (every buy, never above 99¢)
  const tpBox = $("#hd-tpcfg");
  tpBox.hidden = !(sa && sa.tp);
  if (!tpBox.hidden) {
    const t = sa.tp;
    const R = t.rules || { earlySecs: 600, cap: 0.97, clamp: false, manualMin: 5, manualMax: 90 };
    const capC = Math.round(R.cap * 100);
    $("#tp-title").textContent = "Take-profit (" + NAMES[cfgWho] + ")";
    $("#tp-note").textContent = R.earlySecs ? "Only for buys made in the first 5 minutes of a window. When the contract's bid reaches the target it is sold and the profit taken." : "On every buy. When the contract's bid reaches the target it is sold and the win banked before the window settles; a target above " + capC + "¢ sells at " + capC + "¢." + (R.exitSecs ? " What is left is sold " + R.exitSecs + "s before the close." : "");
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
      return '<div class="small">' + esc(e.asset) + " " + esc(e.side) + " ×" + e.contracts + " @ " + cents(e.entry) + " · <b>" + (r.how === "take-profit" ? "took profit" : r.how === "stop-loss" ? "stopped out" : r.how === "time-exit" ? "sold before the close" : "held to the end") + '</b> <b class="' + (r.netUsd >= 0 ? "up" : "down") + '">' + (r.netUsd >= 0 ? "+" : "-") + usd(Math.abs(r.netUsd)) + "</b>" + (late ? ' <span class="dim">· no take-profit (' + (R.earlySecs && e.secsLeft < R.earlySecs ? "bought with under 5 minutes left" : e.entry >= R.cap ? "no room under " + capC + "¢" : "take-profit off") + ")</span>" : "") + (r.bestCents != null && !late ? ' <span class="dim">· best target would have been +' + r.bestCents + "¢</span>" : "") + (r.change ? ' <span class="up">· ' + esc(r.change) + "</span>" : "") + '<div class="dim">' + esc(r.happened) + " " + esc(r.next) + "</div></div>";
    };
    const done = t.entries.filter((e) => e.result);
    const recent = done.length ? '<div class="dim small" style="margin-top:6px">Every watched buy (' + done.length + ' finished, newest first; scroll for more):</div><div class="hd-scroll tp-recent">' + done.map(rowOf).join("") + "</div>" : "";
    $("#tp-live").innerHTML =
      '<div>Right now: <b class="tp-now">+' + lv + "¢</b> above the price paid " + (t.params.on ? (t.params.auto ? '<span class="dim">(learned automatically; started at +' + t.defaults.learnedCents + "¢, learned value is +" + t.params.learnedCents + "¢)</span>" : '<span class="dim">(your own value; the learned one is +' + t.params.learnedCents + "¢)</span>") : '<b class="down">(take-profit is OFF)</b>') + (R.clamp ? (R.exitSecs ? " · a 50¢ buy sells at <b>" + Math.min(capC, 50 + lv) + "¢</b>, an 85¢ buy at <b>" + Math.min(capC, 85 + lv) + "¢</b>.</div>" : " · a 90¢ buy sells at <b>" + Math.min(capC, 90 + lv) + "¢</b>, a 96¢ buy at <b>" + Math.min(capC, 96 + lv) + "¢</b>.</div>") : ' · a 60¢ buy would sell at <b>' + Math.min(99, 60 + lv) + "¢</b>, a 90¢ buy has no room for one.</div>") +
      '<div class="dim">' + (t.learning.trades >= t.learning.needs ? "Learning from the last " + t.learning.trades + " watched buys: average profit per contract if each had sold at that target (after fees):" : "Watched " + t.summary.watched + " buys, " + t.summary.reviewed + " finished. It starts adjusting after " + t.learning.needs + " finished buys; until then it uses +" + t.defaults.learnedCents + "¢.") + "</div>" + bars +
      (t.learning.holdAvgCents != null ? '<div class="dim">Holding every one to the end: ' + (t.learning.holdAvgCents >= 0 ? "+" : "") + t.learning.holdAvgCents.toFixed(1) + "¢ a contract.</div>" : "") +
      (t.log.length ? '<div class="small">Latest changes: ' + t.log.slice(0, 3).map((x) => "+" + x.from + "→+" + x.to + "¢ (" + esc(x.why) + ")").join(" · ") + "</div>" : "") + recent;
  }
  // the TRADERS tab: the picked trader's account, positions and results, next orders and attempts
  const a = S[who];
  if (!a) { $("#hd-stats").innerHTML = '<span class="dim small">loading…</span>'; return; }
  const ac = a.account;
  const sol = a.mode === "live" ? "live" : "paper";
  $("#hd-stats").innerHTML = ac
    ? `<div><span class="dim small">${NAMES[who]} · ${ac.source === "paper" ? "Virtual cash" : "Cash"}</span><b>${usd(ac.cashUsd)}</b></div><div><span class="dim small">Total</span><b>${usd(ac.equityUsd)}</b><span class="dim small">${ac.source === "paper" ? (ac.realizedUsd != null ? usd(ac.startUsd || 1000, 0) + " start " + (ac.realizedUsd >= 0 ? "+ " : "− ") + usd(Math.abs(ac.realizedUsd)) + " earned" : "virtual account") : ac.marked ? "cash + Kalshi's value of positions" : "cash + positions at cost"}</span></div><div><span class="dim small">At work</span><b>${usd(ac.deployedUsd)}</b><span class="dim small">${ac.equityUsd ? Math.round((ac.deployedUsd / ac.equityUsd) * 100) : 0}% of ${Math.round((a.spicy ? a.spicy.deployed : p.deployed) * 100)}% limit</span></div><div><span class="dim small">Open / pending</span><b>${(a.positions || []).filter((x) => x.phase === "open").length} / ${(a.positions || []).filter((x) => x.phase === "pending").length}</b><span class="dim small">running / awaiting payout</span></div>${ac.source === "live" ? `<div><span class="dim small">Updated</span><b>${Math.round(ac.ageMs / 1000)}s ago</b><span class="dim small ${ac.ageMs > 30000 ? "down" : ""}">${ac.ageMs > 30000 ? "stale: not trusting it" : "fresh"}</span></div>` : ""}`
    : `<span class="dim small">${st.connected ? "Reading your account…" : "Connect a key to see your real account; paper uses a virtual account."}</span>`;
  void sol;

  document.querySelectorAll("#hd-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === tab));
  const body = tab === "plan" ? planPane(a) : logPane(a);
  const key = who + "|" + tab + "|" + body;
  if (key !== paneKey) {
    paneKey = key;
    const pane = $("#hd-pane");
    const scroll = pane.scrollTop;
    pane.innerHTML = body;
    pane.scrollTop = scroll;
  }
  renderPaper();
}

// ------------------------------------------------------------------ the trades section: paper trades, or (while trading real money) the real ones
const paperBox = $("#hd-paperbox");
try { paperBox.open = localStorage.getItem("hdPaperOpen") !== "0"; } catch {}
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
for (const id of ["#sc-live", "#tp-live"]) keepScroll($(id), () => cfgWho);
for (const id of ["#hd-pane", "#hd-paper"]) keepScroll($(id), () => who + "|" + tab);

paperBox.addEventListener("toggle", () => { try { localStorage.setItem("hdPaperOpen", paperBox.open ? "1" : "0"); } catch {} });
let secKey = "";
const soldLabel = (r) => (r.startsWith("take-profit") ? "TAKE-PROFIT" : r.startsWith("stop-loss") ? "STOP-LOSS" : "SOLD EARLY");

function renderPaper() {
  const el = $("#hd-paper");
  const a = S[who];
  if (!el || !st || !a) return;
  const sec = secMode || (a.mode === "live" ? "live" : "paper");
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
  const toggle = `<span class="seg" id="sec-toggle"><button data-sec="paper" class="${!real ? "on" : ""}">Paper</button><button data-sec="live" class="${real ? "on" : ""}">Real money</button></span>`;
  const head = real
    ? `<div class="real-banner small"><b>REAL MONEY.</b> Every row below is an actual order on your ${st.realMoney ? "REAL" : "demo"} Kalshi account. Profit is what Kalshi paid out (or the sale brought in) minus what the contracts cost, after fees; a loss is the whole cost: contracts × price + fee. ${toggle}</div>`
    : `<div class="dim small">pretend money against the real order book. Each loss is the whole cost of the trade: contracts × price + Kalshi's fee. ${toggle}</div><div class="small" style="margin:4px 0"><button class="btn sm" data-reset="${who}">Reset ${NAMES[who]} paper P&amp;L</button> ${archived ? `<span class="dim">${archived} earlier paper trades set aside since the last reset (still in the log, no longer counted)</span>` : `<span class="dim">starts the paper account again; earlier trades are kept in the log</span>`}</div>`;
  const all = (a.entries || []).filter((e) => e.mode === sec);
  const undecided = posGrid(a, sec);
  if (!all.length && !undecided) {
    const html = head + `<div class="small" style="margin-top:6px">No ${real ? "real-money" : "paper"} trades yet for ${NAMES[who]} on ${envName}. Press <b>${NAMES[who]} (${real ? "REAL MONEY" : "FAKE MONEY"})</b> in PUT THE HOUSE DOWN (<a href="#" data-go-tab="markets">15-MIN MARKETS</a> tab).</div>`;
    if (html !== secKey) { secKey = html; el.innerHTML = html; }
    return;
  }
  const t = b ? b.all : { trades: 0, pnlUsd: 0, wins: 0, losses: 0, open: 0, pending: 0, winRate: null };
  const today = b ? b.today.pnlUsd : 0;
  const rowOf = (e) => `<tr><td class="mono">${etTime.format(new Date(e.at))}</td><td><b>${esc(e.asset)}</b></td><td class="${e.side === "YES" ? "up" : "down"}">${e.side} ×${e.contracts} @ ${Math.round(e.avgPrice * 100)}¢</td><td class="num">${usd(e.costUsd)}<div class="dim small">+${usd(e.feeUsd)} fee</div></td><td>${paperBadge(e)}${e.sold ? `<div class="dim small">${soldLabel(e.sold.reason)} at ${Math.round(e.sold.price * 100)}¢</div>` : e.result ? `<div class="dim small">ended ${e.result.toUpperCase()}</div>` : ""}</td><td class="num"><b class="${e.pnlUsd > 0 ? "up" : e.pnlUsd < 0 ? "down" : "dim"}">${e.pnlUsd == null ? "" : (e.pnlUsd > 0 ? "+" : "") + usd(e.pnlUsd)}</b></td><td>${copyBtn({ mode: e.mode, ticker: e.ticker, side: e.side, contracts: e.contracts, at: e.at, closeMs: e.closeMs })}</td></tr>`;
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
  const html = head + `<div style="display:flex;flex-wrap:wrap;gap:6px 28px;align-items:baseline;margin:6px 0"><span class="big ${t.pnlUsd >= 0 ? "up" : "down"}">${t.pnlUsd > 0 ? "+" : ""}${usd(t.pnlUsd)}</span><span class="small">${real ? "made with real money" : "if these paper trades had been real"}, after fees · <b>${t.trades}</b> trades · <b class="up">${t.wins} won</b> · <b class="down">${t.losses} lost</b> · ${t.open} open · ${t.pending} pending${t.winRate != null ? " · " + Math.round(t.winRate * 100) + "% win rate" : ""} · today <b class="${today >= 0 ? "up" : "down"}">${today > 0 ? "+" : ""}${usd(today)}</b></span></div>${undecided}<div class="grp-h"><b>EVERY TRADE</b> <span class="dim small">newest first; scroll for older ones.${more}</span></div>${rows ? `<div class="hd-scroll"><table class="small"><thead><tr><th>Time (ET)</th><th>Market</th><th>Trade</th><th class="num">Cost</th><th>Result</th><th class="num">Profit / loss</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="dim small">none yet</div>'}<div class="small dim" style="margin-top:6px">The <a href="#" id="to-ledger">LEDGER tab</a> has the running-profit chart and the CSV download.</div>`;
  if (html === secKey) return;
  const old = el.querySelector(".hd-scroll");
  const top = old ? old.scrollTop : 0;
  secKey = html;
  el.innerHTML = html;
  const nu = el.querySelector(".hd-scroll");
  if (nu) nu.scrollTop = top;
  const link = $("#to-ledger");
  if (link) link.onclick = (e) => { e.preventDefault(); document.querySelector('#tabs button[data-tab="ledger"]').click(); };
}
paperBox.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-sec]");
  if (!b) return;
  secMode = b.dataset.sec;
  secKey = "";
  renderPaper();
});

// ------------------------------------------------------------------ actions
// messages show on both tabs (PUT THE HOUSE DOWN and TRADERS), whichever the action came from
const say = (m) => { for (const id of ["#c-msg", "#t-msg"]) $(id).textContent = m || ""; };
async function setModes(names, mode, extra = {}) {
  try {
    await postJson("/api/algo/mode", { which: names, mode, ...extra });
    say("");
    await pollAll();
  } catch (e) { say(e.message); }
}
// real money: one confirm for everything chosen, then the typed phrase(s)
async function startReal(names) {
  if (!st || !st.connected) return say("Connect your Kalshi API key first.");
  const acct = S.paper && S.paper.account;
  const list = names.map((n) => NAMES[n]).join(" + ");
  const ok = confirm(`PUT THE HOUSE DOWN: ${list}\n\nThis starts REAL buying with ${st.realMoney ? "your REAL Kalshi account" : "your Kalshi DEMO account"}${acct ? ` (${usd(acct.equityUsd, 0)} total)` : ""}.\nIt BUYS, sizes each buy from your cash, and never deploys more than ${Math.round(st.riskPreset.deployed * 100)}% of the account. If stop-losses are on, it will also SELL (only contracts it bought) when a stop is hit, and those stops stay active while your key is connected, even after you press Stop all. It never cancels orders. Contracts bought near 99¢ win only a cent or two but lose almost the whole price if wrong.\n\nContinue?`);
  if (!ok) return;
  const typed = (prompt("Type PUT THE HOUSE DOWN to confirm real-money buying.") || "").trim();
  if (typed !== "PUT THE HOUSE DOWN") return say("Not confirmed: the phrase must be exactly PUT THE HOUSE DOWN.");
  let confirmReal = "";
  if (st.realMoney) {
    confirmReal = (prompt("This is the REAL Kalshi API. Type REAL MONEY to confirm.") || "").trim();
    if (confirmReal !== "REAL MONEY") return say("Not confirmed: the phrase must be exactly REAL MONEY.");
  }
  setModes(names, "live", { confirm: "PUT THE HOUSE DOWN", confirmReal });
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
$("#m-mk").addEventListener("click", () => toggle("market", "paper"));
$("#m-am").addEventListener("click", () => toggle("amalgam", "paper"));
$("#m-paper-real").addEventListener("click", () => toggle("paper", "live"));
$("#m-sniper-real").addEventListener("click", () => toggle("sniper", "live"));
$("#m-s2-real").addEventListener("click", () => toggle("sniper2", "live"));
$("#m-sp-real").addEventListener("click", () => toggle("spicy", "live"));
$("#m-mk-real").addEventListener("click", () => toggle("market", "live"));
$("#m-am-real").addEventListener("click", () => toggle("amalgam", "live"));
$("#m-stop").addEventListener("click", async () => {
  try { await postJson("/api/algo/mode", { which: ORDER, mode: "off" }); await api("/api/trade/stop", {}).catch(() => {}); say(""); pollAll(); } catch (e) { say(e.message); }
});
const dlg = $("#hd-choose");
$("#m-house").addEventListener("click", () => {
  const live = ORDER.filter((k) => S[k] && S[k].mode === "live");
  if (live.length) return setModes(live, "off");
  if (!st || !st.connected) return say("Connect your Kalshi API key first.");
  if (typeof dlg.showModal === "function") dlg.showModal();
  else startReal(["paper", "sniper"]);
});
dlg.addEventListener("close", () => {
  if (dlg.returnValue !== "go") return;
  const names = [...dlg.querySelectorAll("input[name=who]:checked")].map((i) => i.value);
  if (!names.length) return say("Pick at least one trader.");
  startReal(names);
});
$("#sc-save").addEventListener("click", async () => {
  const cents = $("#sc-cents").value.trim();
  try {
    const sa = S[cfgWho];
    if (sa && sa.tp && sa.tp.rules && sa.tp.rules.stopLearning) await postJson("/api/algo/config", { which: cfgWho, stopAuto: $("#sc-auto").checked });
    await postJson("/api/algo/config", { which: cfgWho, stopCents: cents === "" ? null : Number(cents), stopHoldSec: Number($("#sc-hold").value || 0), stopTrend: $("#sc-trend").checked, stopTrendMoves: Number($("#sc-tmoves").value || 1.5), ...(cfgWho === "sniper" || cfgWho === "spicy" ? { thesisStop: $("#sc-th").checked, thesisSd: Number($("#sc-sd").value) } : {}) });
    say("Stop-loss settings saved for " + NAMES[cfgWho] + ".");
    await pollAll();
  } catch (e) { say(e.message); }
});
$("#am-save").addEventListener("click", async () => {
  try {
    await postJson("/api/algo/config", { which: "amalgam", amAuto: $("#am-auto").checked, amNeed: Number($("#am-need").value) });
    say("Amalgamation's council settings saved.");
    await pollAll();
  } catch (e) { say(e.message); }
});
$("#tp-save").addEventListener("click", async () => {
  try {
    await postJson("/api/algo/config", { which: cfgWho, tpOn: $("#tp-on").checked, tpAuto: $("#tp-auto").checked, tpCents: Number($("#tp-cents").value) });
    say("Take-profit settings saved for " + NAMES[cfgWho] + ".");
    await pollAll();
  } catch (e) { say(e.message); }
});
$("#c-stop-paper").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "paper", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
$("#c-stop-sniper").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "sniper", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
$("#c-stop-sniper2").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "sniper2", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
$("#c-stop-spicy").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "spicy", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
$("#c-stop-market").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "market", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
$("#c-stop-amalgam").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: "amalgam", stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
// the switch in the stop-loss panel: the same setting, for the trader picked above it
$("#sc-on").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: cfgWho, stopLoss: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
// the chart check of the trader picked above the panel: applies at once, also to a stop that is waiting right now
$("#sc-chart").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: cfgWho, stopChart: e.target.checked }); pollAll(); } catch (err) { say(err.message); } });
// the trend stop of the trader picked above the panel: applies at once, also to positions already open
$("#sc-trend").addEventListener("change", async (e) => { try { await postJson("/api/algo/config", { which: cfgWho, stopTrend: e.target.checked, stopTrendMoves: Number($("#sc-tmoves").value || 1.5) }); pollAll(); } catch (err) { say(err.message); } });
// whose stop-loss and take-profit the PUT THE HOUSE DOWN panels show
$("#cfg-who").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-w]");
  if (!b) return;
  cfgWho = b.dataset.w;
  sessionStorage.setItem("hdCfgWho", cfgWho);
  render();
});
// links between the PUT THE HOUSE DOWN panel and the TRADERS tab
document.addEventListener("click", (e) => {
  const l = e.target.closest("[data-go-tab]");
  if (!l) return;
  e.preventDefault();
  document.querySelector(`#tabs button[data-tab="${l.dataset.goTab}"]`)?.click();
});
$("#c-req").addEventListener("change", async (e) => { try { st = await api("/api/trade/config", { requireEdge: e.target.checked }); render(); } catch (err) { say(err.message); } });
$("#c-risk").addEventListener("change", async (e) => { try { st = await api("/api/trade/config", { risk: e.target.value }); render(); } catch (err) { say(err.message); } });
$("#c-bal-set").addEventListener("click", async () => {
  const usdv = Number($("#c-bal").value);
  if (!(usdv > 0)) return say("Type the amount of paper money you want, for example 250.");
  try { await postJson("/api/paper/start", { usd: usdv }); say(""); await pollAll(); } catch (e) { say(e.message); }
});
$("#c-bal").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#c-bal-set").click(); });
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
$("#hd-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-t]");
  if (!b) return;
  tab = b.dataset.t;
  sessionStorage.setItem("hdTab", tab);
  paneKey = "";
  render();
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

// ------------------------------------------------------------------ polling
async function pollAll() {
  try { st = await api("/api/trade/state"); } catch (e) { say(e.message); }
  await Promise.all(ORDER.map(async (k) => {
    try {
      const r = await fetch("/api/algo/state?which=" + k + (k === who ? "&full=1" : ""), { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than this version. Stop it (Ctrl+C) and run npm start again." : "HTTP " + r.status);
      S[k] = await r.json();
    } catch (e) { say(e.message); }
  }));
  try {
    const r = await fetch("/api/paper/state", { cache: "no-store" });
    paperInfo = r.ok ? await r.json() : null;
  } catch { paperInfo = null; }
  render();
}
pollAll();
setInterval(pollAll, 3000);
