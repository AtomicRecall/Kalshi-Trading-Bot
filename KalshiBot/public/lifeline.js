// The link between this tab and the server: one connection kept open for as long as the tab is open.
//  - closing the last tab ends the last connection and the server stops;
//  - when the server stops on purpose (Ctrl+C, its window closed, its tab closed) it says "bye" to every tab first, and this tab closes itself;
//  - when it vanishes without a word (a crash), it is started again by itself (supervise.ts): this tab waits, shows that it is reconnecting, and
//    reloads as soon as the server answers again (up to 3 minutes; after that it gives up and closes like a stopped bot).
//  - if the browser does not let it close (a tab you opened by hand), it says the bot stopped and stays quiet: it does not reconnect by itself,
//    so an old tab never keeps a new run of the bot alive.
let autoExit = false;
let reached = false;
let gone = false;
let checking = false;

const es = new EventSource("/api/page/live");
es.onmessage = (e) => {
  try { autoExit = !!JSON.parse(e.data).autoExit; } catch {}
  reached = true;
};
// the server is stopping (Ctrl+C): close now
es.addEventListener("bye", () => serverGone());
// the bot was opened in a newer tab: this one steps aside, so closing the newer tab still stops the bot
es.addEventListener("replaced", () => replaced());
// the connection dropped: is the server still there? Browsers differ here (Firefox may report one error and give up), so ask the server directly.
es.onerror = () => {
  if (!reached || gone) return;
  void check(es.readyState === EventSource.CLOSED); // closed: the browser itself gave up on the connection
};

async function answers() {
  try {
    const r = await fetch("/api/env", { cache: "no-store", signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
async function check(closed = false) {
  if (checking || gone) return;
  checking = true;
  try {
    // two misses a second apart: a server that is only busy for a moment is not taken for gone
    if (await answers()) {
      if (closed) location.reload(); // the server is fine but the browser dropped the link: start it again
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
    if (!(await answers())) reconnect();
  } finally {
    checking = false;
  }
}

function replaced() {
  if (gone) return;
  gone = true; // nothing more to watch here: the newer tab is the bot's tab now
  es.close(); // this tab no longer counts as open, so it never keeps the server running
  try { window.close(); } catch {}
  setTimeout(() => {
    if (document.getElementById("gone")) return;
    const el = document.createElement("div");
    el.id = "gone";
    el.innerHTML = `<div class="ld-box"><b>The bot is open in another tab</b><div class="dim small">Only one tab shows the bot at a time, so closing it stops the bot. You can close this one.</div><button class="btn sm" id="gone-reload" style="margin-top:10px">Use this tab instead</button></div>`;
    document.body.appendChild(el);
    el.querySelector("#gone-reload").onclick = () => location.reload();
    document.body.classList.add("is-loading");
  }, 300);
}

// the server vanished without saying bye: it is being started again; wait for it, then reload (a fresh page on the new server)
let waiting = false;
async function reconnect() {
  if (gone || waiting) return;
  waiting = true;
  es.close();
  let el = document.getElementById("gone");
  if (!el) {
    el = document.createElement("div");
    el.id = "gone";
    el.innerHTML = `<div class="ld-box"><div class="ld-spin"></div><b>Reconnecting to the bot…</b><div class="dim small">Its server dropped out (Kalshi or the server had a hiccup) and is starting again by itself. This page reloads as soon as it answers. Closing this tab stops the bot.</div></div>`;
    document.body.appendChild(el);
    document.body.classList.add("is-loading");
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 180_000) {
    await new Promise((r) => setTimeout(r, 2000));
    if (await answers()) {
      location.reload();
      return;
    }
  }
  // it did not come back: it was stopped for good
  el.remove();
  waiting = false;
  serverGone();
}

function serverGone() {
  if (gone) return;
  gone = true;
  es.close(); // no reconnecting: the bot opens a fresh tab of its own when it starts again
  // a tab the bot opened has only this page in its history, so the browser lets it close itself
  try { window.close(); } catch {}
  // still open (the browser said no): say so instead
  setTimeout(() => {
    if (document.getElementById("gone")) return;
    const el = document.createElement("div");
    el.id = "gone";
    el.innerHTML = `<div class="ld-box"><b>The bot stopped</b><div class="dim small">Its server was stopped, so this page has nothing to show. You can close this tab.<br>Starting the bot again opens a new tab by itself.</div><button class="btn sm" id="gone-reload" style="margin-top:10px">Reconnect (if you started the bot again)</button></div>`;
    document.body.appendChild(el);
    el.querySelector("#gone-reload").onclick = () => location.reload();
    document.body.classList.add("is-loading");
  }, 300);
}

// a real-money trader is running and closing this tab would stop the bot: the browser asks first
addEventListener("beforeunload", (e) => {
  if (autoExit && !gone && window.__realMoneyRunning) { e.preventDefault(); e.returnValue = ""; }
});
