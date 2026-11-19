// The header is a fast ledger: account value, profit today and all time (paper and live), and every position still undecided.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const sgn = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(Number(x)).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const cls = (x) => (x > 0.004 ? "up" : x < -0.004 ? "down" : "dim");
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

let st = null; // /api/trade/state
let brief = null; // /api/ledger/brief
const algos = { sniper: null, sniper2: null, spicy: null, market: null, amalgam: null }; // /api/algo/state
const ALGOS = [["sniper", "Sniper"], ["sniper2", "Sniper 2"], ["spicy", "Spicy Sniper"], ["market", "Market Player"], ["amalgam", "Amalgamation"]];
let mlst = null; // /api/ml/state
let last = "";

async function getJson(url) {
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
const pollTrade = () => getJson("/api/trade/state").then((j) => { st = j; paint(); }).catch(() => {});
const pollBrief = () => getJson("/api/ledger/brief").then((j) => { brief = j; paint(); }).catch(() => { brief = null; paint(); });
const pollMl = () => getJson("/api/ml/state").then((j) => { mlst = j; paint(); }).catch(() => {});
const pollAlgos = () => Promise.all(ALGOS.map(([k]) => getJson("/api/algo/state?which=" + k).then((j) => { algos[k] = j; }).catch(() => {}))).then(paint);

function pnlChip(label, m) {
  if (!m || !m.all.trades) return `<span class="fl-c fl-pnl"><span class="dim">${label}</span> <span class="dim">no trades yet</span></span>`;
  const t = m.today;
  return `<span class="fl-c fl-pnl"><span class="dim">${label}</span> today <b class="${cls(t.pnlUsd)}">${sgn(t.pnlUsd)}</b> · all time <b class="${cls(m.all.pnlUsd)}">${sgn(m.all.pnlUsd)}</b> <span class="dim">${m.all.wins}W–${m.all.losses}L${m.all.winRate != null ? " · " + Math.round(m.all.winRate * 100) + "%" : ""}</span></span>`;
}

function chip(p) {
  const tag = p.mode === "paper" ? '<i class="fl-t paper">PAPER</i>' : '<i class="fl-t live">LIVE</i>';
  const what = `<b>${esc(p.asset)}</b> <span class="${p.side === "YES" ? "up" : "down"}">${p.side === "YES" ? "▲" : "▼"}${p.side}</span> ×${p.contracts} @${Math.round(p.avgPrice * 100)}¢${p.buys && p.buys.length > 1 ? `<span class="dim" title="average of ${p.buys.length} buys: ${p.buys.map((b) => b.contracts + ' @ ' + Math.round(b.price * 100) + '¢').join(', ')}"> avg of ${p.buys.length}</span>` : ""}`;
  if (p.phase === "open") {
    const s = p.standing;
    const stand = s ? `<span class="${s.ahead ? "up" : "down"}">${s.ahead ? "ahead" : "behind"} ${usd(Math.abs(s.margin), Math.abs(s.margin) < 10 ? 2 : 0)}</span>` : '<span class="dim">…</span>';
    return `<span class="fl-p open">${tag} ${what} ${stand} <span class="dim mono">${mmss(p.secsLeft || 0)}</span></span>`;
  }
  if (p.phase === "pending") {
    const est = p.estPnlUsd;
    return `<span class="fl-p pend">${tag} ${what} <span class="dim">awaiting payout</span>${est != null ? ` <b class="${cls(est)}">${p.ownWon ? "would win" : "would lose"} ${sgn(est)}</b>` : ""}</span>`;
  }
  if (p.phase === "settled") return `<span class="fl-p ${p.won ? "won" : "lost"}">${tag} ${what} <b class="${p.won ? "up" : "down"}">${p.won ? "✓ won" : "✗ lost"} ${sgn(p.pnlUsd)}</b></span>`;
  return "";
}

// BID NOW: every open position of every trader, the bid it would sell into, and what it makes or loses if sold now / if it wins / if it loses
function bidNowRow() {
  const items = [];
  const add = (label, list, mode) => { for (const p of list || []) if (p.phase === "open" && p.bidNow && (p.mode === mode || !mode)) items.push({ label, p }); };
  if (st) add("Paper", st.positions);
  for (const [k, label] of ALGOS) if (algos[k]) add(label, algos[k].positions);
  if (!items.length) return "";
  const sg = (x) => (x >= 0 ? "+" : "-") + usd(Math.abs(x));
  const chips = items.slice(0, 12).map(({ label, p }) => {
    const b = p.bidNow;
    return `<span class="fl-p open"><i class="fl-t ${p.mode === "paper" ? "paper" : "live"}">${esc(label)}</i> <b>${esc(p.asset)}</b> <span class="${p.side === "YES" ? "up" : "down"}">${p.side}</span> paid ${Math.round(p.avgPrice * 100)}¢ · bid <b>${b.bid == null ? "—" : Math.round(b.bid * 100) + "¢"}</b>${b.ifSoldUsd == null ? "" : ` · sell now <b class="${cls(b.ifSoldUsd)}">${sg(b.ifSoldUsd)}</b>`} · win <b class="up">${sg(b.ifWinUsd)}</b> · lose <b class="down">${sg(b.ifLoseUsd)}</b></span>`;
  }).join("");
  return `<div class="fl-row"><span class="dim small"><b>BID NOW</b> · ${items.length} open</span>${chips}${items.length > 12 ? `<span class="dim small">+${items.length - 12} more</span>` : ""}</div>`;
}

function paint() {
  const el = $("#fl");
  if (!el) return;
  const parts = [];
  if (st) {
    const a = st.account;
    const mode = st.mode;
    const badge = mode === "live" ? (st.realMoney ? '<i class="fl-t live">LIVE · REAL</i>' : '<i class="fl-t live">LIVE · DEMO $</i>') : mode === "paper" ? '<i class="fl-t paper">PAPER</i>' : '<i class="fl-t off">OFF</i>';
    parts.push(`<span class="fl-c">${badge}${a ? ` <span class="dim">cash</span> <b>${usd(a.cashUsd)}</b> <span class="dim">total</span> <b>${usd(a.equityUsd)}</b>${a.source === "live" && a.ageMs > 30000 ? ' <span class="down">stale</span>' : ""}` : ""}</span>`);
  }
  if (mlst && mlst.on) {
    parts.push(`<span class="fl-c"><b>🧠 learning</b> <b>${mlst.lessons.tradeRules}</b> lessons · ${mlst.learning.windows} windows learned from</span>`);
  }
  if (brief) {
    parts.push(pnlChip("📝 paper", brief.paper));
    if (brief.live.all.trades || (st && st.mode === "live")) parts.push(pnlChip("💵 live", brief.live));
  }
  for (const [k, label] of [["sniper", "🎯 Sniper"], ["sniper2", "🎯 Sniper 2"], ["spicy", "🌶️ Spicy Sniper"], ["market", "📈 Market Player"], ["amalgam", "🧬 Amalgamation"]]) {
    const a = algos[k];
    if (!a || !a.account) continue;
    const b = a.mode === "live" ? a.brief.live : a.brief.paper;
    const badge = a.mode === "live" ? '<i class="fl-t live">REAL</i>' : a.mode === "paper" ? '<i class="fl-t paper">PAPER</i>' : '<i class="fl-t off">OFF</i>';
    parts.push(`<span class="fl-c">${badge} <span class="dim">${label}</span> total <b>${usd(a.account.equityUsd)}</b> <span class="dim">today</span> <b class="${cls(b.today.pnlUsd)}">${sgn(b.today.pnlUsd)}</b> <span class="dim">all</span> <b class="${cls(b.all.pnlUsd)}">${sgn(b.all.pnlUsd)}</b></span>`);
  }
  const pos = (st && st.positions ? st.positions : []).filter((p) => p.phase === "open" || p.phase === "pending" || (p.phase === "settled" && p.closedAgoSec < 600));
  const shown = pos.slice(0, 8).map(chip).filter(Boolean);
  const nOpen = pos.filter((p) => p.phase === "open").length;
  const nPend = pos.filter((p) => p.phase === "pending").length;
  const html = `<div class="fl-row">${parts.join("")}</div>${bidNowRow()}<div class="fl-row">${shown.length ? `<span class="dim small">positions · ${nOpen} open · ${nPend} pending</span>${shown.join("")}${pos.length > shown.length ? `<span class="dim small">+${pos.length - shown.length} more</span>` : ""}` : '<span class="dim small">no open or pending positions</span>'}</div>`;
  if (html === last) return;
  last = html;
  el.innerHTML = html;
}

$("#fl").addEventListener("click", (e) => {
  const go = e.target.closest("[data-go]");
  const tab = go ? go.dataset.go : "ledger";
  const b = document.querySelector(`#tabs button[data-tab="${tab}"]`);
  if (b) b.click();
});

pollTrade();
pollBrief();
pollAlgos();
pollMl();
setInterval(pollMl, 5000);
setInterval(pollTrade, 2000);
setInterval(pollBrief, 5000);
setInterval(pollAlgos, 4000);
// the page may be on another environment after a switch: refresh straight away
window.addEventListener("envchange", () => { last = ""; pollTrade(); pollBrief(); pollAlgos(); });
