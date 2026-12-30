// Exercise the page and the real typing driver together, holding the
// iframe's messages until just before or after a visitor's next click.
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { startDriver } from "../site/demo/driver.js";
import { SCENARIOS } from "../site/demo/scenarios.js";

function element(properties = {}) {
  return Object.assign(new EventTarget(), {
    disabled: false, hidden: false, classList: { toggle() {} },
    click() { if (!this.disabled && !this.hidden) this.dispatchEvent(new Event("click")); },
    setAttribute(name, value) { this[name] = value; },
    querySelector: () => element(), querySelectorAll: () => [], replaceChildren() {},
  }, properties);
}

let pageNumber = 0;
async function replay(t, { width = 800, reduced = false, cached = true, driver = true } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const location = { origin: "https://letgizmo.work" };
  const posts = [], replies = [], submissions = [];
  const message = (data, source, origin = location.origin) => Object.assign(new Event("message"), { data, source, origin });
  const host = Object.assign(new EventTarget(), {
    postMessage(data, origin) {
      assert.equal(origin, location.origin);
      replies.push(data);
    },
  });
  const child = Object.assign(new EventTarget(), {
    parent: host, location, orion: { chats: { taskState: async () => ({ taskId: null }) } },
    postMessage(data, origin) {
      assert.equal(origin, location.origin);
      posts.push(data);
      child.dispatchEvent(message(data, host));
    },
  });
  const input = element({ isConnected: true, value: "" });
  input.addEventListener("keydown", event => {
    assert.equal(event.key, "Enter");
    submissions.push(SCENARIOS.find(scenario => scenario.request === input.value)?.id);
    input.value = "";
  });
  const buttons = Object.fromEntries(SCENARIOS.map(({ id }) => [id, element({ dataset: { scenario: id } })]));
  const frame = element({ clientWidth: width, scrollIntoView() {} });
  const demo = element({ contentWindow: child, contentDocument: { readyState: cached ? "complete" : "loading", URL: "/demo/" } });
  let reloads = 0;
  Object.defineProperty(demo, "src", { get: () => "/demo/", set: () => reloads++ });
  const error = element({ hidden: true });
  const invoices = element({ hidden: true });
  const video = element();
  const nodes = {
    "[data-install]": element(), ".watch": element(),
    ".film": element({ close() {}, querySelector: id => ({ video, ".try-invoices": invoices })[id] ?? element() }),
    "[data-frame]": frame, "[data-demo]": demo, "[data-demo-error]": error,
    '[data-scenario="invoices"]': buttons.invoices,
    ".app-shell": element(), "[data-bot-id=main].selected": { dataset: { chatId: "main" } },
  };
  let observe;
  const globals = {
    window: child, location, navigator: { userAgent: "test" }, addEventListener: host.addEventListener.bind(host),
    document: {
      querySelector: selector => nodes[selector] ?? null,
      querySelectorAll: selector => selector === "[data-scenario]" ? Object.values(buttons) : [],
      createElement: () => element(), getElementById: id => id === "input" ? input : null,
    },
    IntersectionObserver: class { constructor(callback) { observe = callback; } observe() {} },
    matchMedia: () => ({ matches: reduced }),
    KeyboardEvent: class extends Event { constructor(type, init) { super(type, init); this.key = init.key; } },
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  if (driver) startDriver();
  await import(`../site/public/site.js?replay=${++pageNumber}`);
  return {
    buttons, demo, error, posts, replies, submissions,
    reloads: () => reloads,
    visible: (isIntersecting = true) => observe([{ isIntersecting }]),
    fromFilm() { video.dispatchEvent(new Event("ended")); invoices.click(); },
    pressed: () => Object.keys(buttons).filter(id => buttons[id]["aria-pressed"] === "true"),
    deliver: (data = replies.shift(), source = child, origin) => host.dispatchEvent(message(data, source, origin)),
    async finishTyping() {
      for (let i = 0; i < 100 && !replies.length; i++) {
        t.mock.timers.tick(250);
        await setImmediate();
      }
      assert.equal(replies[0]?.busy, false, "the driver finished typing");
      this.deliver();
    },
  };
}

for (const [width, first] of [[539, "schedule"], [540, "research"]]) {
  for (const before of [true, false]) {
    test(`the film queues Invoices once ${before ? "before" : "after"} ${first} autoplay acknowledges its start`, async t => {
      const page = await replay(t, { width });
      page.visible();
      assert.equal(page.posts[0].type, first === "research" ? "visible" : "run");
      assert.deepEqual(page.pressed(), []);
      if (before) page.fromFilm();
      assert.deepEqual(page.pressed(), []);
      page.deliver();
      assert.ok(page.buttons.invoices.disabled);
      if (!before) page.fromFilm();
      assert.equal(page.posts.length, 1);
      assert.deepEqual(page.pressed(), [first]);
      await page.finishTyping();
      assert.deepEqual(page.submissions, [first]);
      assert.equal(page.posts.length, 2);
      assert.equal(page.posts[1].scenario, "invoices");
      assert.deepEqual(page.pressed(), [first], "the invoice start has not been acknowledged yet");
      page.deliver();
      assert.deepEqual(page.pressed(), ["invoices"]);
      await page.finishTyping();
      page.visible();
      assert.equal(page.posts.length, 2);
      assert.deepEqual(page.submissions, [first, "invoices"]);
      assert.ok(!page.buttons.invoices.disabled);
    });
  }
}

test("rapid choices coalesce repeated clicks and keep the last distinct choice until it starts", async t => {
  const page = await replay(t, { reduced: true });
  page.visible();
  assert.equal(page.posts.length, 0);
  for (const id of ["research", "research", "schedule", "invoices", "invoices"]) page.buttons[id].click();
  assert.equal(page.posts.length, 1);
  assert.deepEqual(page.pressed(), []);
  const start = page.replies[0];
  page.deliver(start, new EventTarget());
  page.deliver(start, undefined, "https://example.org");
  page.deliver({ ...start, scenario: "invoices" });
  page.deliver({ ...start, busy: false });
  assert.deepEqual(page.pressed(), []);
  assert.equal(page.posts.length, 1);
  page.deliver();
  assert.deepEqual(page.pressed(), ["research"]);
  await page.finishTyping();
  page.deliver(start);
  page.deliver({ ...start, busy: false });
  assert.deepEqual(page.pressed(), ["research"]);
  assert.equal(page.posts.length, 2);
  page.deliver();
  assert.deepEqual(page.pressed(), ["invoices"]);
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["research", "invoices"]);
});

test("a double click starts a task only once, but the same task can be chosen again after typing", async t => {
  const page = await replay(t);
  page.buttons.invoices.click();
  page.buttons.invoices.click();
  page.deliver();
  await page.finishTyping();
  assert.equal(page.posts.length, 1);
  page.buttons.invoices.click();
  page.deliver();
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["invoices", "invoices"]);
});

test("autoplay waits for a visible, loaded frame and ignores duplicate load events", async t => {
  const page = await replay(t, { cached: false });
  page.visible();
  page.visible(false);
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.posts.length, 0);
  page.visible();
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.posts.length, 1);
  page.deliver();
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["research"]);
});

test("a film choice before the frame loads replaces earlier choices and takes priority over autoplay", async t => {
  const page = await replay(t, { cached: false });
  page.visible();
  page.buttons.research.click();
  page.fromFilm();
  page.demo.contentDocument.URL = "about:blank";
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.posts.length, 0, "the initial empty document cannot accept a task");
  assert.deepEqual(page.pressed(), []);
  page.demo.contentDocument.URL = "/demo/";
  page.demo.dispatchEvent(new Event("load"));
  page.visible();
  assert.equal(page.posts.length, 1);
  page.deliver();
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["invoices"]);
});

test("a failed lazy load leaves the task picker usable and retries only the next choice", async t => {
  const page = await replay(t, { cached: false });
  page.fromFilm();
  assert.equal(page.demo.loading, "eager");
  assert.equal(page.posts.length, 0);
  page.demo.dispatchEvent(new Event("error"));
  assert.equal(page.error.hidden, false);
  assert.deepEqual(page.pressed(), []);
  page.buttons.remember.click();
  assert.equal(page.reloads(), 1);
  page.visible();
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.error.hidden, true);
  assert.equal(page.posts.length, 1);
  page.deliver();
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["remember"]);
});

test("a frame that takes 15 seconds to load plays the chosen task without a second click", async t => {
  const page = await replay(t, { cached: false });
  page.buttons.invoices.click();
  t.mock.timers.tick(15_000);
  assert.equal(page.error.hidden, true);
  page.demo.dispatchEvent(new Event("load"));
  // The answer's own limit starts with the load.
  t.mock.timers.tick(9_000);
  assert.equal(page.error.hidden, true);
  page.deliver();
  await page.finishTyping();
  assert.equal(page.reloads(), 0);
  assert.deepEqual(page.submissions, ["invoices"]);
});

test("a frame that loads after the message was shown appears and plays the chosen task", async t => {
  const page = await replay(t, { cached: false });
  page.buttons.invoices.click();
  t.mock.timers.tick(60_000);
  assert.deepEqual([page.error.hidden, page.demo.hidden], [false, true]);
  page.demo.dispatchEvent(new Event("load"));
  assert.deepEqual([page.error.hidden, page.demo.hidden], [true, false]);
  assert.equal(page.posts.length, 1);
  page.deliver();
  await page.finishTyping();
  assert.equal(page.reloads(), 0);
  assert.deepEqual(page.submissions, ["invoices"]);
});

test("a slow frame that loads but never answers still shows the message", async t => {
  const page = await replay(t, { cached: false, driver: false });
  page.buttons.invoices.click();
  t.mock.timers.tick(15_000);
  page.demo.dispatchEvent(new Event("load"));
  t.mock.timers.tick(10_000);
  assert.deepEqual([page.error.hidden, page.demo.hidden], [false, true]);
  assert.deepEqual(page.pressed(), []);
});

test("an inaccessible frame releases the picker even if the previous example already started", async t => {
  const page = await replay(t);
  page.visible();
  page.deliver();
  assert.ok(page.buttons.invoices.disabled);
  page.fromFilm();
  page.demo.contentDocument = null;
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.error.hidden, false);
  assert.ok(!page.buttons.invoices.disabled);
  assert.deepEqual(page.pressed(), []);
  await page.finishTyping();
  assert.equal(page.posts.length, 1, "an old idle message cannot start a queued task in a failed frame");
});

test("a frame load with no driver times out without a false selection and ignores a late start", async t => {
  const page = await replay(t, { driver: false });
  page.visible();
  page.fromFilm();
  t.mock.timers.tick(30_000);
  assert.equal(page.error.hidden, false);
  assert.deepEqual(page.pressed(), []);
  assert.ok(!page.buttons.invoices.disabled);
  startDriver();
  page.buttons.research.click();
  assert.equal(page.reloads(), 1);
  page.demo.dispatchEvent(new Event("load"));
  assert.equal(page.posts.length, 2);
  page.deliver({ ...page.replies[0], requestId: page.posts[0].requestId });
  assert.deepEqual(page.pressed(), []);
  page.deliver();
  await page.finishTyping();
  assert.deepEqual(page.submissions, ["research"]);
});
