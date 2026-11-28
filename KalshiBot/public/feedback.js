// Instant feedback for every button, so a click never looks ignored:
//  - a button shows it was pressed the moment it is clicked;
//  - a button whose click sends something to the server (start, stop, reset, save...) shows a spinner and cannot be clicked again until the
//    server has answered.
let lastBtn = null;
let lastAt = 0;

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.disabled) return;
  lastBtn = b;
  lastAt = performance.now();
  b.classList.remove("pressed");
  void b.offsetWidth; // restart the animation
  b.classList.add("pressed");
  setTimeout(() => b.classList.remove("pressed"), 300);
}, true);

const realFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  const method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
  // a request that changes something, sent because of the button just clicked (a confirm dialog in between can take a while)
  const b = method !== "GET" && lastBtn && performance.now() - lastAt < 60_000 && document.contains(lastBtn) ? lastBtn : null;
  if (!b) return realFetch(input, init);
  lastBtn = null;
  b.classList.add("busy");
  b.setAttribute("aria-busy", "true");
  document.documentElement.classList.add("waiting");
  const done = () => {
    b.classList.remove("busy");
    b.removeAttribute("aria-busy");
    if (!document.querySelector("button.busy")) document.documentElement.classList.remove("waiting");
  };
  return realFetch(input, init).finally(done);
};
