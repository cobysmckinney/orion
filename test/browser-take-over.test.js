// Take over and hand back (#848): the user takes a tab over in the Browser
// panel, Gizmo's operations in that tab wait until they hand it back, and
// the note they hand back with reaches Gizmo in the browser tool's result
// (or, when nothing waited, the tab's chat: onHandBackNote), never
// diagnostics. The manager runs on a stand-in for Electron
// (test/helpers/browser-stand-in.js).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";

const { home: fixture } = fixtureHome("browser-take-over");

const stand = await standInBrowser();
const { skip } = stand;
const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { browserTool } = await import("../src/features/browser.js");
const { statusOf, canTakeOver, browserViewOf } = await import("../src/desktop/renderer/browser-panel-view.js");

function manager(name, options = {}) {
  const browser = stand.createBrowserManager({ profilePath: join(fixture, name), bookmarks: createBookmarkStore({ path: join(fixture, `${name}-bookmarks.json`) }), ...options });
  browser.attachWindow(new stand.StandInWindow());
  browser.showChat("chat-a");
  return browser;
}
const chat = { chat: "chat-a" };
const tabOf = (browser, id) => browser.view().tabs.find((item) => item.id === id);
// Whether a promise has settled by the next few turns of the event loop.
async function settled(promise) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 5; i++) await stand.settle();
  return done;
}
const NOTE = "Book the afternoon instead, the morning is taken";

function teachingSession(t, name) {
  const posted = [];
  const conversation = { agent: { ready: true, conversationId: "local-conversation" } };
  const browser = manager(name, { onHandBackNote: note => posted.push(note),
    chats: { activeChatId: chat.chat, get: () => conversation } });
  t.after(() => browser.dispose());
  const control = tab => tabOf(browser, tab).takenOver;
  function take(tab) {
    assert.equal(browser.user.takeOver(tab), true);
    return browser.user.startTeaching(tab, control(tab).id);
  }
  return { browser, user: browser.user, take, control, posted };
}

const chooseExport = { kind: "step", text: "Choose Export" };
for (const end of ["hand back and retake", "close", "continue without window", "discard"]) {
  test(`a late teaching confirmation after ${end} cannot reach a new draft, a tool or the chat`, { skip }, async t => {
    const { browser, user, take, control, posted } = teachingSession(t, "teach-" + end);
    const { tab } = await browser.run("open", { url: "https://reports.example/" }, chat);
    const original = take(tab);
    const originalControl = control(tab).id;
    const pending = Promise.withResolvers();
    const late = pending.promise.then(step => user.confirmTeachingStep(tab, original, 0, step));
    const waiting = browser.run("scroll", { tab, delta_y: 20 }, chat);
    assert.equal(await settled(waiting), false);
    let fresh;
    if (end === "hand back and retake") {
      user.handBack(tab);
      fresh = take(tab);
      assert.notEqual(control(tab).id, originalControl);
    } else if (end === "close") user.close(tab);
    else if (end === "continue without window") browser.continueWithoutWindow();
    else {
      user.teachingAction(tab, original, "discard");
      assert.equal(control(tab).id, originalControl);
      assert.equal(await settled(waiting), false);
      fresh = user.startTeaching(tab, originalControl);
    }
    pending.resolve(chooseExport);
    await assert.rejects(late, /Teaching changed|not open|take over/i);
    if (fresh) {
      assert.notEqual(fresh, original);
      assert.deepEqual(control(tab).teaching, { id: fresh, phase: "teaching", count: 0 });
      user.handBack(tab);
    }
    const result = await waiting;
    assert.equal(result.taken_over?.note, undefined);
    assert.deepEqual(posted, []);
    assert.doesNotMatch(JSON.stringify([result, diagnosticEvents()]), /Choose Export/);
  });
}

test("only the selected tab can add a confirmed, editable step and discard it without handing back or posting", { skip }, async t => {
  const { browser, user, take, control, posted } = teachingSession(t, "teach-one");
  const { tab } = await browser.run("open", { url: "https://reports.example/" }, chat);
  assert.throws(() => user.startTeaching(tab, "no-control"), /take over/);
  const session = take(tab);
  const confirm = () => user.confirmTeachingStep(tab, session, 0, chooseExport);
  const other = await browser.run("open", { url: "https://other.example/" }, chat);
  user.activate(other.tab);
  assert.throws(confirm, /Select the tab/);
  user.takeOver(other.tab);
  assert.throws(() => user.startTeaching(other.tab, control(other.tab).id), /other tab/);
  assert.throws(() => user.confirmTeachingStep(other.tab, session, 0, chooseExport), /Teaching changed/);
  browser.showChat("chat-b");
  assert.throws(confirm, /not open/);
  browser.showChat("chat-a");
  user.activate(tab);
  assert.equal(await Promise.resolve().then(confirm), 1);
  assert.throws(confirm, /Teaching changed/);
  assert.doesNotMatch(JSON.stringify(browser.view()), /Choose Export/);
  const draft = user.teachingAction(tab, session, "review");
  assert.deepEqual(draft.steps, [chooseExport]);
  assert.throws(() => user.confirmTeachingStep(tab, session, 1, chooseExport), /Teaching changed/);
  draft.steps[0].text = "Choose Export CSV";
  const preview = user.previewTeaching(tab, session, { ...draft, name: "Weekly export", purpose: "Export a report" });
  assert.match(preview.instructions, /Choose Export CSV/);
  user.teachingAction(tab, session, "discard");
  assert.equal(control(tab).teaching, null);
  assert.deepEqual(posted, []);
  user.handBack(tab);
  assert.deepEqual(posted, []);
  assert.doesNotMatch(JSON.stringify(diagnosticEvents()), /Choose Export/);
});

// A two-field form and Save. Hold a DevTools reply after the page received
// the command, so Take over can land between any two input events (#1096).
async function pauseInput(browser, operation, args, pauseAt) {
  const url = "https://forms.example/";
  const { tab } = await browser.run("open", { url }, chat);
  const page = stand.contentsOf(url);
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  const input = [];
  let text = "";
  page.onCommand = async (method, params) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
    if (method === "Runtime.evaluate") {
      const call = /"method":"(\w+)"/.exec(params.expression)?.[1];
      const result = {
        inspectFill: { fields: [{ target: "Name" }, { target: "City" }], submit: { target: "Save" } },
        focusField: { target: "Field" }, fieldValue: { value: text, length: text.length, verified: true, focused: true },
        locate: { x: 10, y: 20, target: "Save" },
      }[call];
      return { result: { value: { result, nextRef: 4 } } };
    }
    if (method.startsWith("Input.")) {
      if (method === "Input.insertText") text = params.text;
      input.push(params.type ?? params.text);
      // The first move aims at Save. The second immediately precedes the press.
      const aiming = params.type === "mouseMoved" && input.at(-2) !== "mouseMoved";
      if (!aiming && input.at(-1) === pauseAt) { reached.resolve(); await resume.promise; }
    }
    return {};
  };
  const action = browser.run(operation, { tab, ...args }, chat);
  const early = await Promise.race([reached.promise, action]);
  assert.equal(early, undefined, `Did not reach ${pauseAt}: ${JSON.stringify(early)}`);
  return { tab, page, input, action, resume: resume.resolve };
}

test("teaching during a pending browser action starts empty, and only the user's separate hand-back note can reach a waiter", { skip }, async t => {
  const { browser, user, take, control, posted } = teachingSession(t, "teach-pending");
  const { tab, action, resume } = await pauseInput(browser, "click", { ref: "e1" }, "mousePressed");
  const session = take(tab);
  const oldControl = control(tab).id;
  resume();
  assert.equal((await action).outcome_unknown, true);
  assert.equal(control(tab).teaching.count, 0);
  const waiting = browser.run("scroll", { tab, delta_y: 15 }, chat);
  assert.equal(await settled(waiting), false);
  user.confirmTeachingStep(tab, session, 0, chooseExport);
  user.handBack(tab, NOTE);
  const result = await waiting;
  assert.equal(result.taken_over.note, NOTE);
  assert.doesNotMatch(JSON.stringify(result), /Choose Export/);
  assert.deepEqual(posted, []);
  user.takeOver(tab);
  assert.throws(() => user.startTeaching(tab, oldControl), /Teaching changed/);
  const next = user.startTeaching(tab, control(tab).id);
  user.confirmTeachingStep(tab, next, 0, chooseExport);
  await user.handBack(tab, NOTE);
  assert.deepEqual(posted, [{ chat: chat.chat, tab, note: NOTE }]);
});

for (const handBack of [false, true]) {
  test(`Take over after typing blocks Enter and leaves new popups with the user${handBack ? " even after an immediate hand-back" : ""}`, { skip }, async t => {
    const browser = manager(`take-over-type-${handBack}`);
    t.after(() => browser.dispose());
    const { tab, page, input, action, resume } = await pauseInput(browser, "type", { ref: "e1", text: "Ada", submit: true }, "Ada");
    const popup = () => {
      const answer = page.openHandler({ url: "https://forms.example/help" });
      assert.equal(answer.action, "allow");
      answer.createWindow({});
      return browser.view().tabs.at(-1);
    };
    assert.equal(browser.user.takeOver(tab), true);
    const during = popup();
    browser.user.activate(tab);
    page.emit("update-target-url", {}, "https://forms.example/help");
    assert.equal(tabOf(browser, tab).link.agent, false);
    page.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "r", control: true });
    if (handBack) browser.user.handBack(tab);
    resume();
    const result = await action;
    assert.deepEqual(input, ["Ada"]);
    assert.equal(result.outcome_unknown, true);
    assert.match(result.error, /user took over/i);
    assert.equal(result.submitted, undefined);
    assert.equal(result.opened_tabs, undefined, "the user's popup is not the interrupted action's");
    assert.equal(result.tab, tab);
    assert.equal(tabOf(browser, tab).agent, false);
    assert.deepEqual(page.reloads, ["reload"], "manual shortcuts work before the driver has finished");
    assert.equal(during.byAgent, false);
    assert.equal(popup().byAgent, false, "no grace period for the interrupted action");
    assert.equal((await browser.run("close_tab", { tab: during.id }, chat)).not_executed, true);
    if (!handBack) browser.user.handBack(tab);
    assert.equal(popup().byAgent, false, "handing back does not revive the old action");
    assert.equal((await browser.run("press", { tab, key: "Tab" }, chat)).ok, true, "a new action can run");
    assert.deepEqual(input, ["Ada", "rawKeyDown", "keyUp"]);
    assert.equal(popup().byAgent, true, "a new action can open its own popup");
  });
}

for (const [pauseAt, expected] of [
  ["Ada", ["Ada"]],
  ["mouseMoved", ["Ada", "Paris", "mouseMoved", "mouseMoved"]],
]) {
  test(`Take over during fill at ${pauseAt} stops before the next input and Save`, { skip }, async t => {
    const browser = manager(`take-over-fill-${pauseAt}`);
    t.after(() => browser.dispose());
    const fields = [{ ref: "e1", text: "Ada" }, { ref: "e2", text: "Paris" }];
    const { tab, input, action, resume } = await pauseInput(browser, "fill", { fields, submit_ref: "e3" }, pauseAt);
    browser.user.takeOver(tab);
    resume();
    const result = await action;
    assert.deepEqual(input, expected);
    assert.equal(result.outcome_unknown, true);
    assert.equal(result.submitted, undefined);
    assert.ok(tabOf(browser, tab).takenOver);
  });
}

for (const [operation, args, pauseAt, expected] of [
  ["press", { key: "Enter" }, "keyDown", ["keyDown", "keyUp"]],
  ["click", { x: 10, y: 20, double: true }, "mousePressed", ["mouseMoved", "mousePressed", "mouseReleased"]],
]) {
  test(`Take over at ${pauseAt} still sends its paired release and nothing else`, { skip }, async t => {
    const browser = manager(`take-over-release-${operation}`);
    t.after(() => browser.dispose());
    const { tab, input, action, resume } = await pauseInput(browser, operation, args, pauseAt);
    browser.user.takeOver(tab);
    resume();
    const result = await action;
    assert.deepEqual(input, expected);
    assert.equal(result.outcome_unknown, true);
  });
}

test("Take over during a navigation leaves the tab open for the user", { skip }, async t => {
  const browser = manager("take-over-open");
  t.after(() => browser.dispose());
  const url = "https://slow.example/";
  const loading = stand.holdNextLoad(url);
  const opening = browser.run("open", { url }, chat);
  await loading;
  const tab = browser.view().activeTabId;
  assert.equal(browser.user.takeOver(tab), true);
  const result = await opening;
  assert.equal(result.outcome_unknown, true);
  assert.equal(result.tab, tab);
  assert.ok(tabOf(browser, tab).takenOver);
  browser.user.navigate(tab, "https://manual.example/");
  await stand.settle(2);
  assert.equal(tabOf(browser, tab).url, "https://manual.example/");
});

test("a hand-off to the user also stops a pending submission", { skip }, async t => {
  const browser = manager("take-over-handoff");
  t.after(() => browser.dispose());
  const { tab, input, action, resume } = await pauseInput(browser, "type", { ref: "e1", text: "Ada", submit: true }, "Ada");
  const handoff = browser.run("show", { tab, reason: "Sign in", wait: true }, chat);
  await stand.settle();
  assert.equal(browser.user.handoff(tab, true), true);
  resume();
  assert.equal((await handoff).handed_back, true);
  assert.equal((await action).outcome_unknown, true);
  assert.deepEqual(input, ["Ada"]);
});

test("Take over wins a race with an agent close still checking the tab", { skip }, async t => {
  const browser = manager("take-over-close");
  t.after(() => browser.dispose());
  const { tab } = await browser.run("open", { url: "https://forms.example/" }, chat);
  const closing = browser.run("close_tab", { tab }, chat);
  browser.user.takeOver(tab);
  assert.equal((await closing).not_executed, true);
  assert.ok(tabOf(browser, tab).takenOver);
});

test("Gizmo's operations in a tab the user took over wait, and the hand-back note reaches the waiting one", { skip }, async () => {
  const browser = manager("take-over");
  try {
    const opened = await browser.run("open", { url: "https://facilities.example/rooms" }, chat);
    assert.equal(browser.user.takeOver(opened.tab), true);
    assert.equal(browser.user.takeOver(opened.tab), false, "already the user's");
    assert.ok(tabOf(browser, opened.tab).takenOver.since > 0);
    assert.equal(tabOf(browser, opened.tab).takenOver.waiting, false);

    const scrolling = browser.run("scroll", { tab: opened.tab, delta_y: 300 }, chat);
    const reading = browser.run("snapshot", { tab: opened.tab }, chat);
    assert.equal(await settled(scrolling), false, "the operation waits");
    assert.equal(await settled(reading), false, "and the one after it");
    assert.equal(tabOf(browser, opened.tab).takenOver.waiting, true, "the panel says Gizmo waits");
    // Other tabs and the chat's other operations go on meanwhile.
    assert.equal((await browser.run("tabs", {}, chat)).ok, true);

    assert.equal(browser.user.handBack(opened.tab, `  ${NOTE}\u0000 `), true);
    const scrolled = await scrolling;
    assert.equal(scrolled.taken_over?.handed_back, true, JSON.stringify(scrolled));
    assert.equal(scrolled.taken_over.note, NOTE, "one plain line");
    assert.equal(scrolled.taken_over.by, "the user");
    assert.ok(scrolled.taken_over.paused_ms >= 0);
    const read = await reading;
    assert.equal(read.taken_over, undefined, "the one queued behind it goes on after it: the note is given once");
    assert.equal(tabOf(browser, opened.tab).takenOver, null);
    assert.equal(browser.user.handBack(opened.tab, "again"), false, "not taken over now");

    const after = await browser.run("scroll", { tab: opened.tab, delta_y: 10 }, chat);
    assert.equal(after.taken_over, undefined, "the note is given once");
    const logged = JSON.stringify(diagnosticEvents());
    assert.equal(logged.includes("afternoon"), false, "the note never reaches diagnostics");
    assert.match(logged, /browser_take_over/);
  } finally { browser.dispose(); }
});

test("a note handed back while no operation waited there goes into the tab's own chat as the user's message, and only there", { skip }, async () => {
  const posted = [];
  // A chat that cannot take a note (it closed meanwhile) throws.
  const browser = manager("take-over-later", { onHandBackNote: (post) => { if (post.note.startsWith("lost")) throw new Error("That chat is closed."); posted.push(post); } });
  try {
    const opened = await browser.run("open", { url: "https://contoso.example/pricing" }, chat);
    browser.user.takeOver(opened.tab);
    await browser.user.handBack(opened.tab, ` ${NOTE}\n`);
    assert.deepEqual(posted, [{ chat: "chat-a", tab: opened.tab, note: NOTE }], "one plain line, to the tab's chat");
    // It is the chat's message now: no browser result carries it as well.
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined);
    assert.equal((await browser.run("status", {}, chat)).taken_over, undefined);

    // Another chat's tab posts to that chat, never to the one that was in view before.
    browser.showChat("chat-b");
    const other = await browser.run("open", { url: "https://b.example/" }, { chat: "chat-b" });
    browser.user.takeOver(other.tab);
    await browser.user.handBack(other.tab, "for chat b only");
    assert.deepEqual(posted.at(-1), { chat: "chat-b", tab: other.tab, note: "for chat b only" });
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined);
    browser.showChat("chat-a");

    // An operation that waits there gets the note instead, and it is not posted too.
    browser.user.takeOver(opened.tab);
    const waiting = browser.run("scroll", { tab: opened.tab, delta_y: 50 }, chat);
    assert.equal(await settled(waiting), false);
    browser.user.handBack(opened.tab, "to the waiting one");
    assert.equal((await waiting).taken_over.note, "to the waiting one");
    assert.equal(posted.length, 2, "not posted as well");

    // A hand-back without a note leaves nothing to tell.
    browser.user.takeOver(opened.tab);
    browser.user.handBack(opened.tab, "");
    assert.equal(posted.length, 2);

    // A rejected note keeps the tab and draft with the user, who can retry without it.
    browser.user.takeOver(opened.tab);
    await assert.rejects(browser.user.handBack(opened.tab, "lost in a closed chat"), /Could not deliver/);
    assert.ok(tabOf(browser, opened.tab).takenOver);
    assert.equal(browser.user.handBack(opened.tab), true);
    assert.equal(tabOf(browser, opened.tab).takenOver, null);
    assert.equal(posted.length, 2);
    assert.equal((await browser.run("tabs", {}, chat)).taken_over, undefined, "and not kept for a result either");
    const logged = JSON.stringify(diagnosticEvents());
    for (const text of [NOTE, "for chat b only", "lost in a closed chat"]) assert.equal(logged.includes(text), false, "never in diagnostics");
  } finally { browser.dispose(); }
});

test("hand-back waits for chat acceptance and a full queue leaves the tab with the user", { skip }, async () => {
  const pending = Promise.withResolvers();
  const browser = manager("take-over-queue", { onHandBackNote: () => pending.promise });
  try {
    const { tab } = await browser.run("open", { url: "https://example.org/" }, chat);
    browser.user.takeOver(tab);
    const handing = browser.user.handBack(tab, NOTE);
    assert.ok(tabOf(browser, tab).takenOver);
    assert.throws(() => browser.user.handBack(tab), /being delivered/);
    pending.reject(Object.assign(new Error("The browser note queue is full."), { code: "NOTE_QUEUE_FULL" }));
    await assert.rejects(handing, /queue is full/);
    assert.ok(tabOf(browser, tab).takenOver);
    assert.equal(browser.user.handBack(tab), true);
    assert.equal(tabOf(browser, tab).takenOver, null);
    assert.equal(JSON.stringify(diagnosticEvents()).includes(NOTE), false);
  } finally { browser.dispose(); }
});

test("the browser's state names the chats with a tab the user has taken over, until it is handed back", { skip }, async () => {
  const browser = manager("take-over-paused");
  try {
    const first = await browser.run("open", { url: "https://a.example/" }, chat);
    const second = await browser.run("open", { url: "https://b.example/" }, chat);
    await browser.run("open", { url: "https://c.example/" }, { chat: "chat-b" });
    assert.deepEqual(browser.view().paused, []);
    browser.user.takeOver(first.tab);
    browser.user.takeOver(second.tab);
    assert.deepEqual(browser.view().paused, ["chat-a"], "each chat once, and only the one whose tab it is");
    // Done by Gizmo holds a taken-over chat as waiting on the user (src/desktop/main.js browserWaiting).
    assert.deepEqual(browser.pausedChats(), ["chat-a"]);
    browser.showChat("chat-b");
    assert.deepEqual(browser.view().paused, ["chat-a"], "whichever chat is in view");
    browser.showChat("chat-a");
    browser.user.handBack(first.tab);
    assert.deepEqual(browser.view().paused, ["chat-a"], "one tab is still the user's");
    browser.user.handBack(second.tab);
    assert.deepEqual(browser.view().paused, []);
    assert.deepEqual(browser.pausedChats(), []);
    const parsed = browserViewOf({ tabs: [], paused: ["chat-aaaaaaaaaaaa", "chat-aaaaaaaaaaaa", "not a chat", 7] });
    assert.deepEqual(parsed.paused, ["chat-aaaaaaaaaaaa"]);
    assert.deepEqual(browserViewOf({ tabs: [] }).paused, []);
  } finally { browser.dispose(); }
});

test("Take over holds the request clock only while waiting, including cancellation and close", { skip }, async () => {
  const browser = manager("take-over-clock");
  const controller = new AbortController();
  let holds = 0;
  const context = { chatId: chat.chat, signal: controller.signal, holdDeadline() { holds++; return () => { holds--; }; } };
  setBrowserHost(browser);
  try {
    const { tab } = await browser.run("open", { url: "https://a.example/" }, chat);
    for (const operation of ["snapshot", "close_tab"]) {
      browser.user.takeOver(tab);
      const work = browserTool({ operation, tab }, context);
      await stand.settle();
      assert.equal(holds, 1);
      browser.user.handBack(tab);
      await work;
      assert.equal(holds, 0);
    }
    const other = await browser.run("open", { url: "https://b.example/" }, chat);
    browser.user.takeOver(other.tab);
    const work = browserTool({ operation: "snapshot", tab: other.tab }, context);
    await stand.settle();
    assert.equal(holds, 1);
    controller.abort(new Error("Stopped"));
    await assert.rejects(work, /Stopped/);
    assert.equal(holds, 0);
  } finally { setBrowserHost(null); browser.dispose(); }
});

test("a pause ends with a refusal when the time runs out, the tab closes or the window closes, and a Stop cancels it", { skip }, async () => {
  const browser = manager("take-over-ends", { handoffLimitMs: 150 });
  try {
    const first = await browser.run("open", { url: "https://a.example/" }, chat);
    browser.user.takeOver(first.tab);
    const timedOut = await browser.run("click", { tab: first.tab, x: 5, y: 5 }, chat);
    assert.equal(timedOut.not_executed, true);
    assert.match(timedOut.error, /did not hand it back within/);
    assert.ok(tabOf(browser, first.tab).takenOver, "the tab stays the user's");

    const closing = browser.run("click", { tab: first.tab, x: 5, y: 5 }, chat);
    await stand.settle();
    browser.user.close(first.tab);
    const closed = await closing;
    assert.deepEqual([closed.not_executed, closed.tab_closed], [true, true]);

    const second = await browser.run("open", { url: "https://b.example/" }, chat);
    browser.user.takeOver(second.tab);
    const stop = new AbortController();
    const stopped = browser.run("scroll", { tab: second.tab, delta_y: 5 }, { ...chat, signal: stop.signal });
    await stand.settle();
    stop.abort(new Error("Stopped"));
    await assert.rejects(stopped, /Stopped/);
    assert.equal(tabOf(browser, second.tab).takenOver.waiting, false, "nothing waits after a Stop");

    const windowGone = browser.run("scroll", { tab: second.tab, delta_y: 5 }, chat);
    await stand.settle();
    browser.continueWithoutWindow();
    const gone = await windowGone;
    assert.equal(gone.not_executed, true);
    assert.match(gone.error, /window closed/);
  } finally { browser.dispose(); }
});

test("closing a tab and showing it wait too; a tab handed to the user cannot be taken over, nor another chat's", { skip }, async () => {
  const browser = manager("take-over-other");
  try {
    const opened = await browser.run("open", { url: "https://a.example/" }, chat);
    browser.user.takeOver(opened.tab);
    const closing = browser.run("close_tab", { tab: opened.tab }, chat);
    assert.equal(await settled(closing), false);
    browser.user.handBack(opened.tab, "close it");
    const closed = await closing;
    assert.equal(closed.closed, opened.tab);
    assert.equal(closed.taken_over.note, "close it");

    const shown = await browser.run("open", { url: "https://b.example/" }, chat);
    const handOff = browser.run("show", { tab: shown.tab, reason: "Sign in", wait: true }, chat);
    await stand.settle();
    assert.equal(browser.user.takeOver(shown.tab), false, "Gizmo already handed it to the user");
    browser.user.handoff(shown.tab, true);
    await handOff;

    browser.showChat("chat-b");
    assert.throws(() => browser.user.takeOver(shown.tab), /not open for this bot/);
    browser.showChat("chat-a");
    assert.throws(() => browser.user.handBack(shown.tab, "x".repeat(501)), /Invalid note/);
  } finally { browser.dispose(); }
});

test("the line under the page: Take over while Gizmo works, Hand back while the user has the tab", () => {
  const view = browserViewOf({ tabs: [
    { id: "t1", url: "https://a.example/", agent: true },
    { id: "t2", url: "https://a.example/", agent: true, takenOver: { since: 1_700_000_000_000, waiting: true }, link: { url: "https://a.example/next", agent: false } },
    { id: "t3", url: "https://a.example/", agent: true, handoff: { reason: "Sign in", waiting: true } },
    { id: "t4", url: "https://a.example/", takenOver: { since: "now" } },
  ] });
  const [working, yours, handedOff, malformed] = view.tabs;
  assert.deepEqual([canTakeOver(working), canTakeOver(yours), canTakeOver(handedOff)], [true, false, false]);
  assert.deepEqual(statusOf(yours), { kind: "yours", since: 1_700_000_000_000, waiting: true, link: { url: "https://a.example/next", host: "a.example", rest: "/next" } });
  assert.equal(malformed.takenOver, null);
});
