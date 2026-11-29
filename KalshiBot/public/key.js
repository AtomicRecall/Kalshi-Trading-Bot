// The Kalshi API key, from the header: a button that says whether a key is connected, and opens a dialog to connect, refresh or forget it.
// The key is checked by Kalshi before it is accepted and is held in the server's memory only (it is gone after a restart or an environment switch).
import { splitKeyFile } from "/keyfile.js";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let st = null; // /api/trade/state (it carries the token the key routes need)
const btn = $("#key-btn");
const dlg = $("#key-dlg");

async function poll() {
  try {
    const r = await fetch("/api/trade/state", { cache: "no-store" });
    if (r.ok) st = await r.json();
  } catch {}
  paintBtn();
}
async function post(path, body) {
  if (!st) await poll();
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-trade-token": st ? st.token : "" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  st = j;
  paintBtn();
  window.dispatchEvent(new CustomEvent("keychange"));
  return j;
}

function paintBtn() {
  if (!btn) return;
  const on = !!(st && st.connected);
  btn.classList.toggle("on", on);
  btn.innerHTML = on ? `🔑 Key <b class="mono">${esc(st.keyHint)}</b>` : "🔑 Connect Kalshi key";
  btn.title = on ? `Connected to your ${st.realMoney ? "REAL" : "demo"} Kalshi account. Click to refresh or forget the key.` : "Connect your Kalshi API key to trade with real money";
}

function flash(msg, bad) {
  const e = $("#k-msg");
  if (e) {
    e.textContent = msg;
    e.className = "small " + (bad ? "down" : "dim");
  }
}

function paintDlg() {
  const body = $("#key-body");
  if (!body) return;
  if (st && st.connected) {
    body.innerHTML = `<div class="small">Connected: key <b class="mono">${esc(st.keyHint)}</b> on your ${st.realMoney ? '<b class="down">REAL</b>' : "demo"} Kalshi account. It is held in memory only.</div>
      <div class="small" style="margin-top:8px"><button id="k-refresh" class="btn sm">Refresh account</button> <button id="k-forget" class="btn sm">Forget key</button> <span id="k-msg" class="small"></span></div>`;
  } else {
    body.innerHTML = `<div class="small dim">Your ${st && st.realMoney ? "<b>REAL</b>" : "demo"} Kalshi API key. Kalshi checks it before it is used, and it is held in the server's memory only (gone after a restart).</div>
      <div class="hd-conn-body">
        <label class="small">Key ID<input id="k-id" autocomplete="off" spellcheck="false" placeholder="a952bcbe-ec3b-4b5b-b8f9-11dae589608c"></label>
        <label class="small">Private key (PEM)<textarea id="k-pem" rows="4" autocomplete="off" spellcheck="false" placeholder="-----BEGIN RSA PRIVATE KEY-----"></textarea></label>
        <div class="small"><input id="k-file" type="file"> <select id="k-api"><option value="v2">order format: V2 (current)</option><option value="legacy">order format: legacy</option></select></div>
        <div><button id="k-connect" class="btn">Connect &amp; verify</button> <span id="k-msg" class="small"></span></div>
      </div>`;
  }
  $("#k-refresh")?.addEventListener("click", async () => { try { await post("/api/trade/refresh", {}); flash("Account read again."); } catch (e) { flash(e.message, true); } });
  $("#k-forget")?.addEventListener("click", async () => { try { await post("/api/trade/disconnect", {}); paintDlg(); } catch (e) { flash(e.message, true); } });
  // one file (or paste) holding the Key ID and the private key fills both boxes
  const fillKey = (text) => {
    const k = splitKeyFile(text);
    if (k.keyId) $("#k-id").value = k.keyId;
    if (k.pem) $("#k-pem").value = k.pem;
    flash(k.pem && k.keyId ? "Key ID and private key filled in. Press Connect & verify." : k.pem ? "Private key filled in; no Key ID was found in that text, type it in." : k.keyId ? "Key ID filled in." : "Could not find a Key ID or a private key in that text.", !k.keyId && !k.pem);
    return k;
  };
  // a key chosen from a file connects and is verified at once: no button to press. The Key ID comes from the file, or from the file's name (Kalshi
  // names a downloaded key after its Key ID); if neither has it, it connects the moment you type the Key ID in.
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  let fromFile = false;
  const ready = () => UUID.test($("#k-id").value.trim()) && /-----BEGIN[\s\S]+-----END/.test($("#k-pem").value);
  $("#k-file")?.addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    fillKey(await f.text());
    if (!UUID.test($("#k-id").value.trim())) {
      const m = UUID.exec(f.name);
      if (m) $("#k-id").value = m[0];
    }
    fromFile = true;
    if (ready()) return connect();
    if (/-----BEGIN/.test($("#k-pem").value)) flash("Private key read from the file. Type the Key ID: it connects as soon as you do.");
  });
  $("#k-id")?.addEventListener("input", () => { if (fromFile && ready()) connect(); });
  for (const id of ["#k-id", "#k-pem"]) {
    $(id)?.addEventListener("paste", (e) => {
      const text = e.clipboardData ? e.clipboardData.getData("text") : "";
      // a whole key file (Key ID + private key) is split between the two boxes; a lone Key ID or lone PEM pastes normally
      if (/-----BEGIN/.test(text) && (/\S\s+-----BEGIN/.test(text) || /-----END[^-]*-----\s*\S/.test(text) || id === "#k-id")) { e.preventDefault(); fillKey(text); }
    });
  }
  let connecting = false;
  async function connect() {
    if (connecting) return;
    connecting = true;
    flash("verifying…");
    try {
      await post("/api/trade/connect", { keyId: $("#k-id").value, privateKey: $("#k-pem").value, orderApi: $("#k-api").value });
      paintDlg();
      flash("Connected.");
    } catch (e) {
      flash(e.message, true);
    } finally {
      connecting = false;
    }
  }
  $("#k-connect")?.addEventListener("click", connect);
}

btn?.addEventListener("click", async () => {
  await poll();
  paintDlg();
  if (typeof dlg.showModal === "function") dlg.showModal();
  else dlg.setAttribute("open", "");
});
$("#key-close")?.addEventListener("click", () => dlg.close());
window.addEventListener("envchange", () => { st = null; poll(); });

poll();
setInterval(poll, 5000);
