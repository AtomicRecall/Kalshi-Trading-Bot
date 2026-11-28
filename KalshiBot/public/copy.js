// "Copy with real money" on every paper trade: one real BUY of exactly the same contract (the same market and the same side). It never buys another
// market or another coin: when that one can't be bought, it says why and buys nothing.
// The server first says what it would do (a dry run); one OK confirms it (nothing to type).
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
  const paid = [t.price, t.avgPrice, t.entry].find((x) => Number.isFinite(x));
  const price = paid !== undefined ? ` data-price="${paid}"` : "";
  return `<button class="btn sm copy-real" data-copy="1" data-ticker="${esc(t.ticker)}" data-side="${t.side}" data-n="${Math.floor(t.contracts)}"${t.who ? ` data-who="${esc(t.who)}"` : ""}${t.asset ? ` data-asset="${esc(t.asset)}"` : ""}${price} title="Buy exactly this contract with real money: ${esc(t.asset || "")} ${t.side} on ${esc(t.ticker)}">Copy with real money</button>`;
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
  // the copy is bought through the trader whose paper trade it is, and counts as that trader's real trade (never another trader's)
  const t = { ticker: b.dataset.ticker, side: b.dataset.side, contracts: Number(b.dataset.n), which: b.dataset.who || "paper" };
  const paidC = b.dataset.price ? Math.round(Number(b.dataset.price) * 100) : null;
  const old = b.textContent;
  b.disabled = true;
  b.textContent = "checking…";
  try {
    const { j: p, env } = await post({ ...t, dryRun: true });
    const real = env.env !== "demo";
    const lines = [
      `COPY WITH REAL MONEY (${real ? "your REAL Kalshi account" : "your Kalshi DEMO account"})`,
      "",
      "The same contract: " + p.side + " on " + p.asset + " (" + p.ticker + ")",
      paidC !== null ? "The paper trade paid " + paidC + "¢; it costs about " + Math.round(p.estAvgPrice * 100) + "¢ now." : null,
      `Buy ${p.contracts} ${p.side}${p.wanted !== p.contracts ? " (the paper trade had " + p.wanted + "; cut to what your cash and the order book allow)" : ""} at about ${Math.round(p.estAvgPrice * 100)}¢ (limit ${Math.round(p.limitPrice * 100)}¢), ${p.secsLeft}s left in its window.`,
      `Cost about ${usd(p.estCostUsd)} + ${usd(p.estFeeUsd)} fee = ${usd(p.estCostUsd + p.estFeeUsd)} of ${usd(p.cashUsd)} cash. If it loses, you lose all of that. If the stop-loss option is on for this trader, it sells this position when the stop is hit (only these contracts).`,
      "",
      "Continue?",
    ];
    // the server must answer with the very contract that was clicked: anything else is refused here too
    if (p.ticker !== t.ticker || p.side !== t.side) return alert("Copy with real money: the server offered " + p.side + " on " + p.ticker + " instead of " + t.side + " on " + t.ticker + ". Nothing was bought.");
    if (!confirm(lines.filter((x) => x !== null).join("\n"))) return;
    // the OK above is the confirmation: no phrase to type (the page sends the server's confirmation words itself)
    b.textContent = "buying…";
    const { j: done } = await post({ ...t, dryRun: false, confirm: "PUT THE HOUSE DOWN", confirmReal: real ? "REAL MONEY" : "" });
    const r = done.result;
    alert(r.filled > 0 ? `Bought ${r.filled} ${done.side} on ${done.ticker} at an average of ${Math.round((r.avgPrice || done.estAvgPrice) * 100)}¢ (${r.status}).` : `Nothing was filled (${r.status}). Your account was not charged.`);
  } catch (err) {
    alert("Copy with real money: " + err.message);
  } finally {
    b.disabled = false;
    b.textContent = old;
  }
});
