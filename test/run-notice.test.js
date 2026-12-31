// The desktop's notification of a run says whether the system showed it.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRunNotices } from "../src/desktop/run-notice.js";

const text = { title: "Gizmo", message: "Partial: Sign-in expired: Microsoft 365." };

// Electron's Notification, whose show() returns before Windows answers.
function fixture({ answer, fallback = async () => ({ ok: true }), confirmMs = 5_000 } = {}) {
  const made = [], fallbacks = [], clicks = [];
  class Notification extends EventEmitter {
    constructor(options) { super(); this.options = options; made.push(this); }
    show() { if (answer) setImmediate(() => this.emit(answer, {}, "0x803E0111")); }
  }
  const notices = createRunNotices({ Notification, confirmMs, onClick: event => clicks.push(event), fallback: args => { fallbacks.push(args); return fallback(args); } });
  return { notices, made, fallbacks, clicks };
}

test("a notification counts as shown once the system shows it, and a click opens its run", async () => {
  const { notices, made, fallbacks, clicks } = fixture({ answer: "show" });
  assert.deepEqual(await notices.show(text, { type: "open-run", run: 1 }), { ok: true });
  assert.deepEqual(made[0].options, { title: text.title, body: text.message });
  made[0].emit("click");
  assert.deepEqual([clicks, fallbacks], [[{ type: "open-run", run: 1 }], []]);
});

test("one that Windows reports as failed returns what the other kind did", async () => {
  const worked = fixture({ answer: "failed" });
  assert.deepEqual(await worked.notices.show(text), { ok: true });
  assert.deepEqual(worked.fallbacks, [text]);
  assert.deepEqual(await fixture({ answer: "failed", fallback: async () => ({ error: "Unavailable." }) }).notices.show(text), { error: "Unavailable." });
  assert.deepEqual(await fixture({ answer: "failed", fallback: () => { throw new Error("gone"); } }).notices.show(text), { error: "gone" });
});

test("a system that says nothing does not hold up the scheduler", async () => {
  const { notices, made, fallbacks } = fixture({ confirmMs: 10 });
  const shown = notices.show(text);
  const alive = setTimeout(() => {}, 1_000);
  assert.deepEqual(await shown, { ok: true, unconfirmed: true });
  clearTimeout(alive);
  made[0].emit("failed");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fallbacks.length, 1, "a late failure is still shown another way");
});
