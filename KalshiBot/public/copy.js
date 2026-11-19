// "Copy with real money" on every paper trade: one real BUY of the same contract, or of the cheapest same-side contract that can be filled.
// The server first says what it would do (a dry run); you confirm that, then type the confirmation phrases.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (x) => "$" + Number(x).toFixed(2);

const WIN = 900_000;
/** A market that has closed (or closes in a few seconds) can't be bought any more. closeMs when known, else the 15-minute window the trade was made in. */
export function stillBuyable(t, now = Date.now()) {
  const close = Number.isFinite(t.closeMs) ? t.closeMs : Number.isFinite(t.at) ? (Math.floor(t.at / WIN) + 1) * WIN : null;
  return close !== null && close - now > 5000;
}

/** The button, for a paper trade whose market is still open (anything else gets no button). */
export function copyBtn(t) {
  if (!t || t.mode !== "paper" || !t.ticker || !(t.contracts >= 1) || (t.side !== "YES" && t.side !== "NO")) return "";
  if (!stillBuyable(t)) return "";
  return `<button class="btn sm copy-real" data-copy="1" data-ticker="${esc(t.ticker)}" data-side="${t.side}" data-n="${Math.floor(t.contracts)}" title="Buy this with real money: the same contract, or the cheapest one of the same side that can be filled">Copy with real money</button>`;
}

async function post(body) {
  const env = await fetch("/api/env", { cache: "no-store" }).then((r) => r.json());
  const r = await fetch("/api/copy-real", { method: "POST", headers: { "content-type": "application/json", "x-trade-token": env.token }, body: JSON.stringify({ ...body, realMoney: env.env }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return { j, env };
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-copy]");
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  const t = { ticker: b.dataset.ticker, side: b.dataset.side, contracts: Number(b.dataset.n) };
  const old = b.textContent;
  b.disabled = true;
  b.textContent = "checking…";
  try {
    const { j: p, env } = await post({ ...t, dryRun: true });
    const real = env.env !== "demo";
    const lines = [
      `COPY WITH REAL MONEY (${real ? "your REAL Kalshi account" : "your Kalshi DEMO account"})`,
      "",
      p.kind === "exact" ? "Same contract: " + p.ticker : "The same contract can't be filled, so it would buy the cheapest " + p.side + " contract that can be: " + p.asset + " (" + p.ticker + ")",
      `Buy ${p.contracts} ${p.side}${p.wanted !== p.contracts ? " (the paper trade had " + p.wanted + "; cut to what your cash and the order book allow)" : ""} at about ${Math.round(p.estAvgPrice * 100)}¢ (limit ${Math.round(p.limitPrice * 100)}¢), ${p.secsLeft}s left in its window.`,
      `Cost about ${usd(p.estCostUsd)} + ${usd(p.estFeeUsd)} fee = ${usd(p.estCostUsd + p.estFeeUsd)} of ${usd(p.cashUsd)} cash. If it loses, you lose all of that. If the stop-loss option is on for Paper, it sells this position when the stop is hit (only these contracts).`,
      "",
      "Continue?",
    ];
    if (!confirm(lines.join("\n"))) return;
    const typed = (prompt("Type PUT THE HOUSE DOWN to confirm this real-money buy.") || "").trim();
    if (typed !== "PUT THE HOUSE DOWN") return alert("Not confirmed: the phrase must be exactly PUT THE HOUSE DOWN.");
    let confirmReal = "";
    if (real) {
      confirmReal = (prompt("This is the REAL Kalshi API. Type REAL MONEY to confirm.") || "").trim();
      if (confirmReal !== "REAL MONEY") return alert("Not confirmed: the phrase must be exactly REAL MONEY.");
    }
    b.textContent = "buying…";
    const { j: done } = await post({ ...t, dryRun: false, confirm: "PUT THE HOUSE DOWN", confirmReal });
    const r = done.result;
    alert(r.filled > 0 ? `Bought ${r.filled} ${done.side} on ${done.ticker} at an average of ${Math.round((r.avgPrice || done.estAvgPrice) * 100)}¢ (${r.status}).` : `Nothing was filled (${r.status}). Your account was not charged.`);
  } catch (err) {
    alert("Copy with real money: " + err.message);
  } finally {
    b.disabled = false;
    b.textContent = old;
  }
});
