// Demo <-> real Kalshi switch. Flipping it swaps the whole server-side runtime (data, models, trader, perpetuals) and forgets any API key.
const $ = (s) => document.querySelector(s);
let token = "";
// the server starts on the REAL Kalshi, so the page shows REAL until it hears otherwise
let current = "prod";

function paint() {
  document.body.classList.toggle("real", current === "prod");
  document.querySelectorAll("#envswitch button").forEach((b) => b.classList.toggle("on", b.dataset.e === current));
  $("#realbar").hidden = current !== "prod";
}

async function load() {
  try {
    const j = await fetch("/api/env", { cache: "no-store" }).then((r) => r.json());
    current = j.env;
    token = j.token;
    $("#envswitch").title = `Using ${j.apiBase}`;
    paint();
  } catch {}
}

async function switchTo(env) {
  if (env === current) return;
  let confirmPhrase = "";
  if (env === "prod") {
    const ok = confirm(
      "Switch to the REAL Kalshi (kalshi.com)?\n\n• Live real-market data replaces the demo data.\n• Trading is turned OFF and any API key you entered is forgotten.\n• If you later connect a REAL key and press PUT THE HOUSE DOWN, it will spend REAL money.\n\nContinue?"
    );
    if (!ok) return;
    confirmPhrase = (prompt("Type USE REAL KALSHI to confirm.") || "").trim();
    if (confirmPhrase !== "USE REAL KALSHI") return;
  } else if (!confirm("Switch back to the DEMO (demo.kalshi.co)?\n\nTrading is turned OFF and any API key you entered is forgotten.")) return;
  const btns = document.querySelectorAll("#envswitch button");
  btns.forEach((b) => (b.disabled = true));
  try {
    const r = await fetch("/api/env/switch", { method: "POST", headers: { "content-type": "application/json", "x-trade-token": token }, body: JSON.stringify({ env, confirm: confirmPhrase }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    location.reload(); // everything on the page belongs to the old environment
  } catch (e) {
    alert("Could not switch: " + e.message);
    btns.forEach((b) => (b.disabled = false));
  }
}

$("#envswitch").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-e]");
  if (b) switchTo(b.dataset.e);
});
paint();
load();
