// "What it has learned": the playbook of rules written after past mistakes, plus confidence corrected by real results.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x, d = 2) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "$") + Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const pct = (x) => (x == null || !isFinite(x) ? "—" : Math.round(x * 100) + "%");
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });

let last = "";
let sumLast = "";
function show(html, sum) {
  if (sum !== sumLast) {
    sumLast = sum;
    $("#learn-sum").innerHTML = sum;
  }
  if (html !== last) {
    last = html;
    $("#learn-body").innerHTML = html;
  }
}

async function poll() {
  let s;
  try {
    const r = await fetch("/api/learning/state", { cache: "no-store" });
    if (!r.ok) {
      show(`<div class="warnbox small">${r.status === 404 ? "The running server is an older version without learning. Stop it (Ctrl+C in its window) and run <code>npm start</code> again; the newer version starts learning right away and keeps everything it learns in <code>data/learning.jsonl</code>." : `Learning data is unavailable (HTTP ${r.status}).`}</div>`, "🧠 WHAT IT HAS LEARNED <span class=\"trmode\">restart needed</span>");
      return;
    }
    s = await r.json();
  } catch (e) {
    show(`<div class="warnbox small">Cannot reach the server (${esc(e.message)}). Retrying…</div>`, "🧠 WHAT IT HAS LEARNED");
    return;
  }
  try {
    render(s);
  } catch (e) {
    show(`<div class="warnbox small">Could not display the learning data: ${esc(e.message)}</div>`, "🧠 WHAT IT HAS LEARNED");
  }
}

function render(s) {
  const t = s.trades || { settled: 0, wins: 0, losses: 0, pnlUsd: 0, open: 0 };
  const rules = s.rules || [];
  const active = rules.filter((r) => r.active);
  const sum = `🧠 WHAT IT HAS LEARNED <span class="trmode ${active.length ? "paper" : ""}">${s.windowsLearned || 0} windows · ${active.length} rule${active.length === 1 ? "" : "s"} in force</span>`;
  const cal = s.calibration || { pooled: { n: 0 }, perAsset: [], reliability: [] };
  const perAsset = (cal.perAsset || []).filter((a) => a.applied);
  const calHtml = cal.pooled.n >= 20
    ? `<div class="small">After ${cal.pooled.n} scored snapshots, when the raw model says <b>70%</b> it now says <b>${pct(cal.pooled.at70)}</b>; at <b>90%</b> it now says <b>${pct(cal.pooled.at90)}</b>${cal.pooled.at90 < 0.85 ? " (it was over-confident)" : cal.pooled.at90 > 0.93 ? " (it was under-confident)" : " (about right)"}. ${perAsset.length ? "Own corrections: " + perAsset.map((a) => `${esc(a.asset)} 70%→${pct(a.at70)}`).join(", ") + "." : ""}</div>
       ${cal.quality ? `<div class="small dim">Checked on ${cal.quality.n} windows it was not fitted on: error ${cal.quality.brierRaw.toFixed(3)} before, ${cal.quality.brierCal.toFixed(3)} after (lower is better).</div>` : ""}`
    : `<div class="small dim">Not enough finished windows yet (${cal.pooled.n} of 20). Every window is saved at 10, 5, 3 and 1.5 minutes before close and scored against Kalshi's real result, so this fills in by itself.</div>`;
  const bl = s.blend;
  const blendHtml = bl ? `<div class="small" style="margin-top:6px"><b>Market-price blend</b> (tight markets): on ${bl.n} unseen windows the plain calibrated model scored ${bl.brierCal.toFixed(3)} and the model + market-price blend ${bl.brierBlend.toFixed(3)} (lower is better): <b>${bl.applied ? "in use, it leans on the market where the market has been right more often" : "not used, it did not help"}</b>.</div>` : `<div class="small dim" style="margin-top:6px">Market-price blend: waiting for 60+ finished windows with a tight market price.</div>`;
  const ruleHtml = rules.length
    ? rules.map((r) => {
        const st = r.stats;
        const proof = st.shadowN ? `Since it was written it stopped ${st.shadowN} trade${st.shadowN === 1 ? "" : "s"} that would have averaged ${usd(st.shadowPnl / st.shadowN)} per contract.` : st.applied ? `Applied ${st.applied} time${st.applied === 1 ? "" : "s"}; waiting for those windows to settle to see if it was right.` : "Not triggered yet.";
        return `<div class="lesson ${r.active ? "bad" : "off"}"><div>${r.active ? "⛔" : "💤"} <b>${esc(r.id)}</b> · ${esc(r.text)}</div><div class="small dim">Learned because ${esc(r.because)}${r.strikes > 1 ? ` (happened ${r.strikes} times)` : ""}. ${esc(proof)}${r.active ? "" : ` <b>Retired:</b> ${esc(r.retiredReason || "")}.`}</div></div>`;
      }).join("")
    : `<div class="small dim">No rules yet. When a trade goes wrong, the reason is turned into a rule here and applied to similar situations from then on. Every rule is checked against what would have happened and retired if it blocks winners.</div>`;
  const lessons = (s.lessons || []).length ? `<div class="t small dim" style="margin-top:10px">PATTERNS IN THE NUMBERS (statistical blocks)</div>${s.lessons.slice(0, 6).map((b) => `<div class="lesson bad small">⛔ ${esc(b.label)}: lost ${usd(-b.meanPnl)} per contract over ${b.n} cases (${pct(b.winRate)} won)</div>`).join("")}` : "";
  const sv = s.saved;
  const savedHtml = sv ? `<div class="small dim" style="margin-top:8px">💾 Everything above is saved to <code>data/${esc(sv.file)}</code> as it happens (${Math.max(1, Math.round(sv.bytes / 1024)).toLocaleString()} KB). If the connection drops or the app closes, it is read back at start-up: this run restored ${sv.restored.events.toLocaleString()} saved events (${sv.restored.rules} rules, ${sv.restored.trades} trades)${sv.restored.bad ? `, skipping ${sv.restored.bad} damaged line${sv.restored.bad === 1 ? "" : "s"}` : ""}. ${sv.backups ? `${sv.backups} dated backup cop${sv.backups === 1 ? "y" : "ies"} in <code>data/backups</code>${sv.lastBackup ? ", newest " + etDay.format(new Date(sv.lastBackup)) + " ET" : ""}.` : "A first backup copy is made within the hour."} Perpetual paper trades, their rules and settings are saved the same way in <code>data/${esc(sv.rulesFile)}</code>.</div>` : "";
  const html = `
    <div class="small">Trades settled: <b>${t.settled}</b> (${t.wins} won, ${t.losses} lost, ${t.open} open) · result <b class="${t.pnlUsd >= 0 ? "up" : "down"}">${usd(t.pnlUsd)}</b> after fees · windows still waiting for Kalshi's result: ${s.pendingWindows ?? 0}. The full story of every trade is in the <b>Journal</b> tab of PUT THE HOUSE DOWN.</div>
    <div class="tr-grid" style="margin-top:10px">
      <div class="tr-col"><div class="t small dim">PLAYBOOK: RULES IT WROTE AFTER MISTAKES AND NOW APPLIES</div>${ruleHtml}${lessons}</div>
      <div class="tr-col"><div class="t small dim">CONFIDENCE, CORRECTED BY REAL RESULTS</div>${calHtml}${blendHtml}</div>
    </div>${savedHtml}`;
  show(html, sum);
}

poll();
setInterval(poll, 8000);
