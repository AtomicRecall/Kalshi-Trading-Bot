// A trade's chart snapshot, drawn small: the coin against its line over the 15-minute window, where it bought, where it sold, and (faint) the rest
// of the market lined up with it at the buy. The height is in the coin's own "one-minute moves", so any two snapshots can sit side by side.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const cents = (x) => Math.round(x * 100) + "¢";
const money = (x) => (x == null || !isFinite(x) ? "—" : (x < 0 ? "-$" : "+$") + Math.abs(x).toFixed(2));
export const SHARP_SD = 1.5;
export const BROAD_MIN = 3;
export const isSignature = (s) => (s.f.own5m ?? 0) >= SHARP_SD || s.f.broad >= BROAD_MIN;

export function snapSvg(s, o = {}) {
  const W = o.w || 640, H = o.h || 130, padL = 4, padR = 4, padT = 8, padB = o.compact ? 6 : 16;
  const n = s.path.length;
  const vals = [0, ...s.path, ...(s.market || [])].filter((v) => v != null && isFinite(v));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  lo = Math.max(lo, -14);
  hi = Math.min(hi, 14);
  if (hi - lo < 2) { const m = (hi + lo) / 2; lo = m - 1; hi = m + 1; }
  const span = hi - lo;
  lo -= span * 0.08;
  hi += span * 0.08;
  const x = (i) => padL + (i * (W - padL - padR)) / (n - 1);
  const y = (v) => padT + ((hi - Math.max(lo, Math.min(hi, v))) * (H - padT - padB)) / (hi - lo);
  const line = (arr) => {
    let d = "", pen = false;
    arr.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(v).toFixed(1);
      pen = true;
    });
    return d;
  };
  const step = (s.closeMs - s.openMs) / (n - 1);
  const bi = Math.max(0, Math.min(n - 1, Math.round((s.at - s.openMs) / step)));
  const y0 = y(0);
  const winTop = s.side === "YES"; // the winning side of the line is above for YES, below for NO
  const col = s.won == null ? "var(--blue)" : s.won ? "var(--green)" : "var(--red)";
  const parts = [];
  parts.push(`<rect x="${padL}" y="${winTop ? padT : y0}" width="${W - padL - padR}" height="${Math.max(0, winTop ? y0 - padT : H - padB - y0)}" fill="var(--green)" opacity=".07"/>`);
  parts.push(`<line x1="${padL}" x2="${W - padR}" y1="${y0}" y2="${y0}" stroke="var(--dim)" stroke-dasharray="3 3" stroke-width="1"/>`);
  if (s.market && s.market.some((v) => v != null)) parts.push(`<path d="${line(s.market)}" fill="none" stroke="var(--dim)" stroke-width="1" opacity=".55"/>`);
  parts.push(`<path d="${line(s.path)}" fill="none" stroke="${col}" stroke-width="1.6"/>`);
  const bv = s.path[bi];
  parts.push(`<line x1="${x(bi)}" x2="${x(bi)}" y1="${padT}" y2="${H - padB}" stroke="var(--blue)" stroke-dasharray="2 2" opacity=".7"/>`);
  if (bv != null) parts.push(`<circle cx="${x(bi)}" cy="${y(bv)}" r="3" fill="var(--blue)"/>`);
  if (!o.compact) parts.push(`<text x="${Math.min(W - 70, x(bi) + 4)}" y="${padT + 10}" font-size="11" fill="var(--blue)">buy ${cents(s.price)}</text>`);
  if (s.sale) {
    const si = Math.max(0, Math.min(n - 1, Math.round((s.sale.at - s.openMs) / step)));
    const sv = s.path[si];
    if (sv != null) {
      const sx = x(si), sy = y(sv);
      parts.push(`<path d="M${sx - 3} ${sy - 3}L${sx + 3} ${sy + 3}M${sx - 3} ${sy + 3}L${sx + 3} ${sy - 3}" stroke="var(--amber)" stroke-width="1.8"/>`);
      if (!o.compact) parts.push(`<text x="${Math.min(W - 90, sx + 5)}" y="${Math.min(H - padB - 2, sy + 13)}" font-size="11" fill="var(--amber)">${s.sale.kind === "take-profit" ? "take-profit" : s.sale.kind === "stop-loss" ? "stop" : "sold"} ${cents(s.sale.price)}</text>`);
    }
  }
  if (!o.compact) {
    for (const [i, lab] of [[0, "-15m"], [Math.round((n - 1) / 3), "-10m"], [Math.round((2 * (n - 1)) / 3), "-5m"], [n - 1, "close"]]) parts.push(`<text x="${Math.max(0, Math.min(W - 30, x(i) - (i ? 12 : 0)))}" y="${H - 3}" font-size="10" fill="var(--dim)">${lab}</text>`);
    parts.push(`<text x="${W - padR - 26}" y="${y0 - 3}" font-size="10" fill="var(--dim)">line</text>`);
  }
  return `<svg class="snap-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(s.asset + " " + s.side + " chart")}">${parts.join("")}</svg>`;
}

/** What it bought, what the chart looked like before, and how it ended, in one or two lines. */
export function snapCaption(s, o = {}) {
  const warn = isSignature(s);
  const bits = [];
  bits.push(`<b>${esc(s.asset)} ${s.side}</b> ${cents(s.price)} · ${Math.round(s.secsLeft)}s left`);
  if (s.f.own5m != null) bits.push(`${s.f.own5m >= 0 ? "moved its way" : "moved against it"} ${Math.abs(s.f.own5m).toFixed(1)} SD in the 5 min before`);
  if (s.f.broadOf) bits.push(`${s.f.broad}/${s.f.broadOf} other coins moved the same way`);
  const end = s.won == null ? "result unknown" : `call ${s.won ? "RIGHT" : "WRONG"} (ended ${String(s.result).toUpperCase()})`;
  const pnl = s.sale ? `${s.sale.kind === "take-profit" ? "take-profit" : s.sale.kind === "stop-loss" ? "stop-loss" : "sold"} ${cents(s.sale.price)} → ${money(s.pnlUsd)} (held: ${money(s.holdUsd)})` : money(s.pnlUsd);
  return `<div class="small${o.compact ? " dim" : ""}">${warn ? '<b class="down" title="Bought right after a sharp move its way and/or a move of the whole market">⚠</b> ' : ""}${bits.join(" · ")}</div><div class="small"><b class="${s.won ? "up" : s.won === false ? "down" : "dim"}">${end}</b> · ${pnl}</div>`;
}
