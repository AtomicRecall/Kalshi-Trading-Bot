import { test } from "node:test";
import assert from "node:assert/strict";
import { Pages, BYE_GRACE_MS } from "../src/server/pages.ts";

test("closing the last tab stops the server (started from the launcher); a reload or another open tab does not", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = new Pages({ autoExit: true });
  let stopped = 0;
  p.onLastClosed = () => stopped++;

  // a reload: the connection ends, the new page connects before the grace period ends
  const a = p.connect();
  a();
  const a2 = p.connect();
  t.mock.timers.tick(BYE_GRACE_MS + 1);
  assert.equal(stopped, 0);

  // another tab still open
  const b = p.connect();
  a2();
  a2(); // ending twice counts once
  t.mock.timers.tick(BYE_GRACE_MS + 1);
  assert.equal(stopped, 0);
  assert.equal(p.open(), 1);

  // the last tab closes
  b();
  t.mock.timers.tick(BYE_GRACE_MS - 1);
  assert.equal(stopped, 0);
  t.mock.timers.tick(2);
  assert.equal(stopped, 1);
});

test("without the launcher, closing every tab never stops the server", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = new Pages({ autoExit: false });
  let stopped = 0;
  p.onLastClosed = () => stopped++;
  p.connect()();
  t.mock.timers.tick(BYE_GRACE_MS * 10);
  assert.equal(stopped, 0);
});
