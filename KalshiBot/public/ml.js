// MACHINE LEARNING mode: only paper trading runs, and the aim is lessons, not profit.
// Outside it the aim is steady profit (a bet needs positive expected profit after fees).
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let ml = null;
let last = "";

async function poll() {
  try {
    const r = await fetch("/api/ml/state", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than Machine Learning mode. Stop it (Ctrl+C) and run npm start again." : "HTTP " + r.status);
    ml = await r.json();
  } catch (e) {
    ml = { error: e.message };
  }
  paint();
}

function paint() {
  const btn = $("#ml-btn");
  const el = $("#ml-banner");
  if (!btn || !el || !ml) return;
  if (ml.error) { el.hidden = false; el.className = "ml-banner off"; el.innerHTML = '<span class="down">' + esc(ml.error) + "</span>"; return; }
  document.body.classList.toggle("ml", ml.on);
  btn.textContent = ml.on ? "🧠 MACHINE LEARNING: ON" : "🧠 MACHINE LEARNING";
  btn.classList.toggle("on", ml.on);
  const l = ml.lessons;
  const t = ml.learning.trades || { settled: 0, wins: 0, losses: 0 };
  const html = ml.on
    ? '<b>🧠 MACHINE LEARNING MODE</b> <span class="dim">paper only: paper trading runs on its own and the aim is <b>lessons, not profit</b>. Bets are small, and also made where no profit is expected, to produce outcomes to learn from. The real-money buttons are off.</span>' +
      '<div class="ml-stats"><span><b>' + l.tradeRules + "</b> lessons in force</span>" +
      "<span><b>" + ml.learning.windows + "</b> windows learned from · " + t.settled + " paper trades settled (" + t.wins + "W–" + t.losses + "L)</span></div>" +
      (ml.latest.length ? '<div class="small dim">Newest lessons: ' + ml.latest.map((x) => "<b>" + esc(x.kind) + ":</b> " + esc(x.text)).join(" · ") + "</div>" : "")
    : '<span class="dim"><b>Focus: steady profit.</b> A bet is made only when its expected profit after Kalshi\'s fee is positive, however small, sized by confidence: not chasing fast or big wins, just profit over time. Turn on <b>Machine Learning</b> to focus on lessons instead (paper only).</span>';
  if (html !== last) { last = html; el.hidden = false; el.className = "ml-banner " + (ml.on ? "on" : "off"); el.innerHTML = html; }
}

$("#ml-btn").addEventListener("click", async () => {
  if (!ml || ml.error) return;
  const on = !ml.on;
  if (on && !confirm("Turn on MACHINE LEARNING mode?\n\n• Only paper trading runs.\n• The aim is lessons, not profit: small paper bets, also where no profit is expected.\n• Real-money trading (PUT THE HOUSE DOWN) is switched off.\n\nTurn it off any time to go back to the profit focus.")) return;
  try {
    const j = await fetch("/api/env", { cache: "no-store" }).then((r) => r.json());
    const r = await fetch("/api/ml", { method: "POST", headers: { "content-type": "application/json", "x-trade-token": j.token }, body: JSON.stringify({ on }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || "HTTP " + r.status);
    ml = out;
    last = "";
    paint();
  } catch (e) { alert(e.message); }
});

poll();
setInterval(poll, 4000);
