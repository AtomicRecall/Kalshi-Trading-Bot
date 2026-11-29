// The top tabs: show one view at a time and tell the other scripts which one is showing ("tabchange").
const VIEWS = ["traders", "how"]; // each trader's journal is in its own tab on TRADERS
const tabs = document.querySelector("#tabs");

export function showTab(name) {
  if (!VIEWS.includes(name)) name = "traders";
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

const first0 = new URLSearchParams(location.search).get("tab");
const first = first0 === "journal" ? "traders" : first0; // old links to the journal open TRADERS: each trader has its own Journal tab
if (first && VIEWS.includes(first)) showTab(first);

// the tab bar never scrolls out of view: it sticks right under the header, whose height changes with what it shows
const header = document.querySelector("header.top");
const tabBar = document.getElementById("tabs");
// --hdr-h: the header height (the tab bar sticks under it); --top-h: header and tab bar together (what sticks below them goes under both)
const fitTabs = () => {
  const h = header ? header.offsetHeight : 0;
  document.documentElement.style.setProperty("--hdr-h", h + "px");
  document.documentElement.style.setProperty("--top-h", h + (tabBar ? tabBar.offsetHeight : 0) + "px");
};
if (header && "ResizeObserver" in window) { const ro = new ResizeObserver(fitTabs); ro.observe(header); if (tabBar) ro.observe(tabBar); }
fitTabs();

// the header and the tab bar stay at the top of the window while the page scrolls (they never tuck away)

