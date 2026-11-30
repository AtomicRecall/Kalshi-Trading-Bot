// A trader's "How it learns" panel (TRADERS tab, right side): the more ways it learns from its own bets (src/learning/insights.ts), from /api/insights.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pc = (x) => (x == null ? "—" : Math.round(x * 100) + "%");
const ct = (x) => (x == null ? "—" : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}¢`);
const cls = (x) => (x > 0.0005 ? "up" : x < -0.0005 ? "down" : "dim");
const when = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const sure = (t) => (t >= 2.5 ? "clear" : t >= 1.5 ? "likely" : t >= 0.5 ? "a hint" : "no sign");

export function mountLearn(host) {
  let who = "paper";
  let shown = false;
  let timer = null;
  let last = "";
  async function load() {
    if (!shown) return;
    let j;
    try {
      const r = await fetch("/api/insights?which=" + who, { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 404 ? "The running server is older than this page: restart it (Start Kalshi Bot.cmd)." : "HTTP " + r.status);
      j = await r.json();
    } catch (e) {
      host.innerHTML = `<div class="warnbox small">${esc(e.message)}</div>`;
      return;
    }
    const html = render(j);
    if (html !== last) { last = html; host.innerHTML = html; }
  }
  function render(j) {
    if (j.none) return `<div class="hd-warn small">${esc(j.why)}</div>`;
    const sec = (title, sub, body) => `<section class="ln-sec"><h4>${title}</h4><div class="dim small">${sub}</div>${body}</section>`;
    // 6
    const peers = j.peers.length
      ? `<table class="small ln-t"><tr><th></th><th>Lesson from another trader</th><th>Its bets</th><th>Refusing them would have made</th><th>How sure</th></tr>${j.peers.slice(0, 14).map((u) => `<tr class="${u.borrowed ? "on" : ""}"><td>${u.borrowed ? "<b class='up'>IN USE</b>" : "<span class='dim'>watching</span>"}</td><td>${esc(u.words)}${u.borrowed && u.blocked.n ? `<div class="dim">since then it blocked ${u.blocked.n} bets that would have made ${ct(u.blocked.mean)} a contract</div>` : ""}</td><td>${u.n} (${pc(u.cover)})</td><td class="${cls(u.mean)}">${ct(u.mean)} per $1</td><td>${sure(u.t)}</td></tr>`).join("")}</table>`
      : `<div class="dim small">Nothing yet: each of its buys from now on records what every other trader thought of that market.</div>`;
    // 1
    const checks = j.checks.length
      ? `<table class="small ln-t"><tr><th>Check</th><th>Bets it refused</th><th>They would have made</th><th>Verdict</th></tr>${j.checks.slice(0, 14).map((c) => `<tr><td>${esc(c.step.startsWith("peer:") ? "borrowed: " + c.step.slice(5) : c.step)}</td><td>${c.n}</td><td class="${cls(c.mean)}">${ct(c.mean)} a contract</td><td>${c.n < j.rules.checkMin ? "<span class='dim'>too few yet</span>" : c.mean > 0 && c.t > 1.5 ? "<b class='down'>refuses winners</b>" : c.mean < 0 && c.t < -1.5 ? "<b class='up'>saves money</b>" : "<span class='dim'>about even</span>"}</td></tr>`).join("")}</table>`
      : `<div class="dim small">Nothing scored yet: every market its checks refuse from now on is scored once its window ends.</div>`;
    // 2
    const m = j.model;
    const top = (m.weights || []).slice(1).map((w) => ({ ...w, a: Math.abs(w.w) })).sort((a, b) => b.a - a.a).slice(0, 4);
    const model = `<div class="small">${m.n < m.min ? `Fitted once it has ${m.min} settled bets (it has ${m.n}).` : m.active ? `<b class="up">IN USE</b>: on bets it was not fitted on it predicts better than a flat ${pc(m.rate)} win rate (${m.ll?.toFixed(3)} vs ${m.base?.toFixed(3)}, lower is better). It skips a bet it gives clearly less than the price needs.` : `<b class="dim">NOT USED</b>: on bets it was not fitted on it does no better than a flat ${pc(m.rate)} win rate (${m.ll?.toFixed(3)} vs ${m.base?.toFixed(3)}), so it vetoes nothing.`}</div>${m.vetoTest && m.vetoTest.n ? `<div class="dim small">On those unseen bets it would have skipped ${m.vetoTest.n}, which made ${ct(m.vetoTest.usd)} a contract in all${m.vetoTest.usd < 0 ? " (skipping them would have saved that)" : " (so its vetoes would not have helped)"}.</div>` : ""}${top.length ? `<div class="dim small">What matters most in its record: ${top.map((w) => `${esc(w.name)} (${w.w > 0 ? "more wins" : "more losses"})`).join(", ")}</div>` : ""}`;
    // 3
    const names = { sharp: "After a sharp move its way", close: "Close to the line", clear: "Clear of the line" };
    const dl = Object.keys(j.delays || {}).length
      ? `<table class="small ln-t"><tr><th>Situation</th><th>Waits</th><th>Past buys</th><th>Gain</th></tr>${Object.entries(j.delays).map(([k, d]) => `<tr><td>${names[k] || k}</td><td>${d.d ? `<b>${d.d} s</b>` : "no wait"}</td><td>${d.n}</td><td class="${cls(d.gain)}">${d.d ? ct(d.gain) + " a contract" : "—"}</td></tr>`).join("")}</table>`
      : `<div class="dim small">No chart snapshots of its buys yet (they are made once its trades settle).</div>`;
    // 5
    const st = `<table class="small ln-t"><tr><th>How sure it was</th><th>Bets</th><th>Made per $1</th><th>Stake</th></tr>${j.stake.map((b) => `<tr><td>${Math.round(b.lo * 100)}-${Math.min(100, Math.round(b.hi * 100))}%</td><td>${b.n}</td><td class="${cls(b.mean)}">${b.n ? ct(b.mean) : "—"}</td><td>${b.n < j.rules.stakeMin ? "<span class='dim'>×1 (too few)</span>" : `<b class="${b.m < 1 ? "down" : b.m > 1 ? "up" : ""}">×${b.m}</b>`}</td></tr>`).join("")}</table>`;
    const log = j.log.length ? `<ul class="small ln-log">${j.log.map((l) => `<li><span class="dim">${when(l.at)}</span> ${esc(l.text)}</li>`).join("")}</ul>` : `<div class="dim small">Nothing changed yet.</div>`;
    return (
      `<div class="hd-warn small">How this trader learns from its own bets, beyond its journal's lessons: from the other traders, from the bets it refused, from its own record model, when to enter and how much to bet. Based on ${j.bets.settled} settled bets (${j.bets.withPeers} with the other traders' views).</div>` +
      sec("🤝 From the other traders", `What each other trader thought of the same market when this one bought. A refusal that has clearly been saving money on <b>this trader's</b> bets (at least ${j.rules.peerMin}, and no more than ${pc(j.rules.peerCover)} of them) is put to use; it is dropped again if the bets it blocks would have paid.`, peers) +
      sec("🚫 Bets its checks refused", "Every market one of its checks refused, scored as if it had been bought. A check that keeps refusing winners is loosened where it has a setting (the Snipers' required chance and distance).", checks) +
      sec("📈 Its own record model", "A small model fitted only on this trader's settled bets: how often bets like the one at hand have really won.", model) +
      sec("⏱ When to enter", "Replayed on the chart of each past buy: would waiting 30, 60 or 120 s (and buying only if the setup was still there) have paid more?", dl) +
      sec("💵 How much to bet", "Its record by how sure it was: losing confidence levels get a smaller stake (down to ×0.25), paying ones a little more (up to ×1.5).", st) +
      sec("📝 What changed", "", log)
    );
  }
  return {
    setTrader(w) { if (w !== who) { who = w; last = ""; host.innerHTML = '<span class="dim small">loading…</span>'; load(); } },
    setShown(on) {
      shown = on;
      if (on) { load(); if (!timer) timer = setInterval(() => { if (!document.hidden) load(); }, 10_000); }
      else if (timer) { clearInterval(timer); timer = null; }
    },
  };
}
