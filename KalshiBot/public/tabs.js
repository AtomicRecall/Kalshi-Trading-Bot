// The top tabs: show one view at a time and tell the other scripts which one is showing ("tabchange").
const VIEWS = ["markets", "traders", "charts", "journal", "ledger"];
const tabs = document.querySelector("#tabs");

export function showTab(name) {
  if (!VIEWS.includes(name)) name = "markets";
  for (const v of VIEWS) {
    const el = document.querySelector("#view-" + v);
    if (el) el.hidden = v !== name;
  }
  tabs.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  window.dispatchEvent(new CustomEvent("tabchange", { detail: name }));
}

tabs.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (b) showTab(b.dataset.tab);
});

const first = new URLSearchParams(location.search).get("tab");
if (first && VIEWS.includes(first)) showTab(first);
