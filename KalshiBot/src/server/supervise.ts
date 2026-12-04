// Runs the bot's server (index.ts) and starts it again if it ever stops unexpectedly (a crash). It never restarts a server that stopped on purpose:
// closing the bot's browser tab, Ctrl+C, or closing this window all stop the server with exit code 0, and then this ends too.
// A restarted server opens no new tab (the open tab reconnects by itself) and stops on its own if no tab comes back within 2 minutes.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
let child: ChildProcess | null = null;
let stopping = false;
let restarts = 0;
let startedAt = 0;

function run(again: boolean): void {
  startedAt = Date.now();
  child = spawn(process.execPath, [entry], { stdio: "inherit", env: { ...process.env, ...(again ? { NO_BROWSER: "1", RESTARTED: "1" } : {}) } });
  child.on("exit", (code, signal) => {
    child = null;
    // stopped on purpose (its tab was closed, Ctrl+C, its window was closed), or we are stopping: end here too
    if (stopping || code === 0) process.exit(code ?? 0);
    // it ran for a while before failing: this is a fresh failure, not a crash loop
    if (Date.now() - startedAt > 120_000) restarts = 0;
    restarts++;
    const wait = Math.min(10, 2 * restarts);
    console.error(`\nThe bot's server stopped unexpectedly (${signal ?? "exit code " + code}). Starting it again in ${wait} s (restart ${restarts}); the open tab reconnects by itself.\n`);
    setTimeout(() => {
      if (!stopping) run(true);
    }, wait * 1000);
  });
}

// asked to stop: pass it on and wait for the server to finish (it tells its tab to close first)
function stop(sig: NodeJS.Signals): void {
  stopping = true;
  if (!child) process.exit(0);
  // in a console window Ctrl+C reaches both processes at once; elsewhere, pass it on
  setTimeout(() => {
    try { child?.kill(sig); } catch {}
  }, 100);
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGHUP", () => stop("SIGHUP"));

run(false);
