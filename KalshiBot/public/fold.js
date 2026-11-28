// The P&L and balances section of the TRADERS tab can be closed and opened again: a slim bar above each one ("▾ name" open, "▸ name" closed). What is closed is
// remembered in this browser. The page's own scripts keep filling a closed part; it just is not shown.
// only the P&L and balances section opens and closes; everything inside a trader tab is always shown
const PARTS = [
  ["#tr-ledger", "P&L and balances"],
];
const key = (sel) => "fold:" + sel;
const isClosed = (sel) => {
  try { return localStorage.getItem(key(sel)) === "1"; } catch { return false; }
};
const remember = (sel, closed) => {
  try { localStorage.setItem(key(sel), closed ? "1" : "0"); } catch {}
};

function bar(name) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "fold-h";
  b.innerHTML = `<i class="fold-ic"></i><span>${name}</span><em class="fold-hint"></em>`;
  return b;
}

function setup([sel, name, inside]) {
  const el = document.querySelector(sel);
  if (!el || el.dataset.fold) return;
  el.dataset.fold = "1";
  const b = bar(name);
  // a part that keeps its place in a layout (the right-hand column) gets its bar inside it; the others are wrapped with their bar
  const box = inside ? el : document.createElement("div");
  if (inside) el.prepend(b);
  else {
    box.className = "fold-wrap";
    el.parentNode.insertBefore(box, el);
    box.append(b, el);
  }
  box.classList.add("fold-box");
  const paint = (closed) => {
    box.classList.toggle("folded", closed);
    b.setAttribute("aria-expanded", String(!closed));
    b.querySelector(".fold-hint").textContent = closed ? "closed · click to open" : "";
    b.title = closed ? `Open ${name}` : `Close ${name}`;
  };
  paint(isClosed(sel));
  b.addEventListener("click", () => {
    const closed = !box.classList.contains("folded");
    remember(sel, closed);
    paint(closed);
    // the charts inside a part that opens again need to measure their size again
    if (!closed) window.dispatchEvent(new Event("resize"));
  });
}

// the parts are made by trade.js and ledger.js, which run before this script; anything still missing is tried again shortly
const run = () => PARTS.forEach(setup);
run();
setTimeout(run, 1500);
