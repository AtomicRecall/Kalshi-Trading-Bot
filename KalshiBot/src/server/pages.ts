/**
 * The browser tabs that have the dashboard open. Each tab keeps one connection open to the server (/api/page/live); the connection ends the
 * moment the tab is closed. When started from Start Kalshi Bot (AUTO_EXIT=1), closing the last tab stops the server: a few seconds after the
 * last connection ends, if no tab has connected again (as a reloaded tab does), onLastClosed runs.
 */
export const BYE_GRACE_MS = 8_000;

export class Pages {
  readonly autoExit: boolean;
  onLastClosed: () => void = () => {};
  private conns = 0;
  private everOpen = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(opts: { autoExit: boolean }) {
    this.autoExit = opts.autoExit;
  }
  /** A tab connected. Returns what to call when its connection ends (safe to call more than once). */
  connect(): () => void {
    this.conns++;
    this.everOpen = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.conns--;
      if (this.conns > 0 || !this.autoExit || !this.everOpen) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.conns === 0) this.onLastClosed();
      }, BYE_GRACE_MS);
    };
  }
  /** How many tabs are open. */
  open(): number {
    return this.conns;
  }
}
