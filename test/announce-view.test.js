// The window's one polite live region (#759, src/desktop/renderer/
// announce-view.js): starts, questions and outcomes are spoken. A
// sidebar row's accessible name carries the chat's current status.
import test from "node:test";
import assert from "node:assert/strict";

const { announcement, chatChange } = await import("../src/desktop/renderer/announce-view.js");
const { botRowLabel, botPresence, orion, otherBotWork } = await import("../src/desktop/renderer/bots-view.js");
const { chatStatusView } = await import("../src/desktop/renderer/chat-store.js");
const { outcomeText } = await import("../src/desktop/attention.js");

const chat = (id, status, extra = {}) => ({ id, title: `Chat ${id}`, status, outcome: null, ...extra });
// Plays lists one after another; returns what was said after each.
function play(lists, selected = "a") {
  let states = null;
  return lists.map((list) => {
    const result = announcement(states, list, selected);
    states = result.states;
    return result.text;
  });
}

test("the first list is remembered, not announced", () => {
  assert.deepEqual(play([[chat("a", "working"), chat("b", "awaiting_approval")]]), [""]);
});

test("the chat in view: started, needs your answer, finished", () => {
  const said = play([
    [chat("a", "idle")],
    [chat("a", "working", { phase: "Thinking" })],
    [chat("a", "working", { phase: "Waiting for response" })],
    [chat("a", "awaiting_approval")],
    [chat("a", "working")],
    [chat("a", "idle", { outcome: "Finished" })],
  ]);
  assert.deepEqual(said, ["", "Started.", "", "Needs your answer.", "", "Finished."]);
});

test("a reply that failed or was stopped says so", () => {
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "idle", { outcome: "Failed" })]]), ["", "Something went wrong."]);
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "idle", { outcome: "Stopped" })]]), ["", "Stopped."]);
  assert.deepEqual(play([[chat("a", "idle")], [chat("a", "error")]]), ["", "Something went wrong."], "a chat that could not start");
});

test("terminal outcomes agree across labels, the live region and notifications", () => {
  const finished = ["Finished", "done", "Finished.", "Review finished.", "Finished."];
  const problem = ["Needs attention", "error", "Something went wrong.", "Review: something went wrong."];
  const cases = new Map([
    [null, finished], ["Finished", finished], ["Verified", finished],
    ["Paused", ["Paused", "warning", "Paused.", "Review paused.", "Paused. Open Gizmo to see why."]],
    ["Partial", ["Partial", "warning", "Partial result.", "Review returned a partial result.",
      "Partial result. Open Gizmo to see what is left."]],
    ["Needs verification", ["Needs verification", "warning", "Needs verification.", "Review needs verification.",
      "Needs verification. Open Gizmo to check the result."]],
    ["Stopped", ["Stopped", "stopped", "Stopped.", "Review stopped.", "Stopped."]],
    ["Needs attention", [...problem, "Stopped with a problem. Open Gizmo to see it."]],
    ["Blocked", [...problem, "An action failed. Open Gizmo to see what happened."]],
    ["Unknown", [...problem, "Ended without knowing whether its last action worked. Open Gizmo to check."]],
    ...["Failed", "Interrupted", "Timed out", "Crashed", "Failed to start", "Missing", "Removed"]
      .map(outcome => [outcome, [...problem, outcome + "."]]),
    ["not an outcome", [...problem, "Something went wrong."]],
  ]);
  for (const [outcome, expected] of cases) {
    const step = status => [chat("a", status, { title: "Review", outcome })];
    const status = expected[1] === "error" ? "error" : "done";
    const { label, tone } = chatStatusView(step(status)[0]);
    const [, shown] = play([step("working"), step("idle")]);
    const [, other, read] = play([step("working"), step(status), step("idle")], "b");
    assert.deepEqual([label, tone, shown, other, outcomeText(outcome)], expected, String(outcome));
    assert.equal(read, "", "reading " + outcome);
  }
});

test("unread warnings keep their label in bot rows and the list of other conversations", () => {
  const bot = { name: "Scout", id: "scout", enabled: true };
  for (const outcome of ["Paused", "Partial", "Needs verification", "Stopped"]) {
    const row = chat("a", "done", { outcome });
    assert.equal(botRowLabel(bot, row, botPresence(bot, row)), "Scout, " + outcome);
    assert.equal(botPresence(orion, row).sub, outcome);
    assert.equal(otherBotWork([row], [], null)[0].label, outcome);
  }
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "error", { outcome: "Finished" })]]), ["", "Something went wrong."]);
  assert.deepEqual(play([[chat("a", "awaiting_approval")], [chat("a", "idle", { outcome: "Partial" })]]), ["", "Partial result."]);
});

test("another chat is named; its start is not announced", () => {
  const said = play([
    [chat("a", "idle"), chat("b", "idle")],
    [chat("a", "idle"), chat("b", "working")],
    [chat("a", "idle"), chat("b", "awaiting_approval", { promptKind: "choice" })],
    [chat("a", "idle"), chat("b", "working")],
    [chat("a", "idle"), chat("b", "done", { outcome: "Finished" })],
  ]);
  assert.deepEqual(said, ["", "", "Chat b needs your answer.", "", "Chat b finished."]);
  assert.deepEqual(play([[chat("b", "working")], [chat("b", "error", { outcome: "Failed" })]]), ["", "Chat b: something went wrong."]);
});

test("reading a finished chat or leaving it idle says nothing", () => {
  assert.deepEqual(play([[chat("a", "done", { outcome: "Finished" })], [chat("a", "idle", { outcome: "Finished" })]]), ["", ""]);
  assert.equal(chatChange({ status: "error" }, { status: "error", outcome: "Failed" }), null);
});

test("a browser that waits on the user counts as needing an answer", () => {
  const said = play([[chat("b", "working")], [chat("b", "working", { browserWait: "handoff" })]]);
  assert.deepEqual(said, ["", "Chat b needs your answer."]);
});

test("two changes at once are said together", () => {
  const said = play([[chat("a", "idle"), chat("b", "working")], [chat("a", "working"), chat("b", "done", { outcome: "Finished" })]]);
  assert.deepEqual(said, ["", "Started. Chat b finished."]);
});

test("a bot's name includes the status, step, time, draft and pin even in the compact sidebar", () => {
  const bot = { name: "Scout", id: "scout", enabled: true, mission: "Compare quotes" };
  const label = (entry, age, draft) => botRowLabel(bot, entry, botPresence(bot, entry, undefined, draft), age);
  assert.equal(label(chat("a", "awaiting_approval", { promptKind: "choice" }), "5m"), "Scout, 5m, Needs your answer");
  assert.equal(label(chat("a", "awaiting_approval", { promptKind: "confirm" })), "Scout, Needs approval");
  assert.equal(label(chat("a", "working", { phase: "Running command" }), "now"), "Scout, now, Running command, Working");
  assert.equal(label(chat("a", "working")), "Scout, Working");
  assert.equal(label(chat("a", "done")), "Scout, New reply");
  assert.equal(label(chat("a", "error")), "Scout, Needs attention");
  assert.equal(label(chat("a", "idle")), "Scout, Compare quotes");
  assert.equal(label(null, "3d", { text: "Send email" }), "Scout, 3d, Draft, Send email");
  const main = chat("b", "awaiting_approval", { promptKind: "choice", kept: true });
  assert.equal(botRowLabel(orion, main, botPresence(orion, main), "1h"), "Gizmo, Main bot, 1h, Needs your answer, Conversation kept in History");
  assert.equal(botRowLabel(orion, main, botPresence(orion, main), "1h", true), "Gizmo, Main bot, Pinned bot, 1h, Needs your answer, Conversation kept in History");
});

test("the arrow keys move through a menu's items, wrapping", async () => {
  const { menuStep } = await import("../src/desktop/renderer/focus-policy.js");
  assert.equal(menuStep("ArrowDown", -1, 3), 0);
  assert.equal(menuStep("ArrowDown", 2, 3), 0);
  assert.equal(menuStep("ArrowUp", 0, 3), 2);
  assert.equal(menuStep("ArrowUp", -1, 3), 2);
  assert.equal(menuStep("Home", 1, 3), 0);
  assert.equal(menuStep("End", 0, 3), 2);
  assert.equal(menuStep("Enter", 0, 3), null);
  assert.equal(menuStep("ArrowDown", -1, 0), null);
});
