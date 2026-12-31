// The task flow of one chat: ask_user (a question that does not end the
// task, #220), what counts as an unfinished task (#221), continuing one with
// a plain message (#222), and the request's time budget (#224).
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { home, workspace } = agentFixture("task-flow");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { default: shellFeature } = await import("../src/features/shell-session.js");
const { PIPE_PREFIX, PowerShellSession } = await import("../src/ps-session.js");
const { runShellTool } = await import("../src/shell.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { subagentDefinitions } = await import("../src/agent/subagents.js");
const { BUILT_IN_SUBAGENTS } = await import("../src/subagents/profiles.js");
const { normalizeQuestion, ASK_USER_NAME } = await import("../src/agent/ask-user.js");
const { createRequestDeadline } = await import("../src/agent/request.js");
const { createTaskEvidence, taskOutcome, openActions, uncheckedActions, describeAction } = await import("../src/task-evidence.js");
const { canonicalPath } = await import("../src/paths.js");
const { validOpenTask } = await import("../src/agent/continuation.js");
const { isFailure } = await import("../src/outcomes.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { saveSession, loadSession, saveRecovery, sessionPath } = await import("../src/sessions.js");
const { readBuiltInSkills } = await import("../src/extensions.js");
const { applyChatEvent, createChat } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR);

const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\n";
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => { config(); process.env.TOOL_MODE = "native"; });

function mockUi() {
  const ui = recordingUi({ recordReset: true, also: ["setPlan"] });
  ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name]); return true; };
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  ui.setContinuation = (value) => ui.events.push(["continuation", value]);
  return ui;
}
let callSerial = 0;
function calls(...specs) {
  return finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) => ({
    id: `call-${++callSerial}`, type: "function", function: { name, arguments: JSON.stringify(args) },
  })) }, "tool_calls");
}
const call = (name, args) => calls([name, args]);
function custom(name, execute, effect = "mutating") {
  return { name, execute, definition: { type: "function", effect, function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
async function agentWith(api, { tools = [], ui = mockUi(), deps = {} } = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...deps });
  await agent.start();
  return { agent, ui };
}
const toolResult = (agent, index = -1) => JSON.parse(agent.conversation.filter((message) => message.role === "tool").at(index).content);
const endRuns = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
const skillName = readBuiltInSkills()[0].name;

// Pause the final recovery write without blocking the event loop. A
// synchronous save made by a concurrent command must still work normally.
async function savingTurn(t) {
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let writes = 0;
  const ui = mockUi();
  ui.followUp = event => ui.events.push(["followUp", event]);
  const { agent } = await agentWith(async () => final("Last reply."), { ui, deps: {
    saveRecovery(state, id, owner) {
      writes++;
      if (writes !== 1) return saveRecovery(state, id, owner);
      entered.resolve();
      return waiting.promise.then(() => agent.recoveryId !== id || !agent.busy ? { superseded: true } : saveRecovery(state, id, owner));
    },
  } });
  t.after(() => { waiting.resolve(); return agent.quit(); });
  const done = agent.submit("Save the final reply.");
  await entered.promise;
  assert.equal(agent.busy, true);
  assert.deepEqual(endRuns(ui), []);
  return { agent, ui, done, waiting, writes: () => writes };
}

test("a final checkpoint that changed files is reused on quit and remains the reopen target", async t => {
  let writes = 0;
  const reopened = [];
  const { agent } = await agentWith(async () => final("Last reply."), { deps: {
    saveRecovery(...args) {
      writes++;
      return saveRecovery(...args);
    },
    onReopenSessionChanged() { reopened.push(agent.reopenSessionId); },
  } });
  t.after(() => agent.quit());
  await agent.submit("First message.");
  const old = agent.recoveryId;
  unlinkSync(sessionPath(old));
  await agent.submit("Save a second message.");
  const fresh = agent.recoveryId;
  assert.notEqual(fresh, old);
  assert.equal(reopened.at(-1), fresh);
  assert.equal(loadSession(fresh).messages.at(-1).content, "Last reply.");
  const afterTurn = writes;
  assert.equal(agent.persistConversation({ unsavedOnly: true }), fresh);
  assert.equal(writes, afterTurn, "quit should reuse the completed write under the new id");
  assert.equal(existsSync(sessionPath(old)), false);
  await agent.quit();
  const { agent: next } = await agentWith(async () => final());
  t.after(() => next.quit());
  await next.submit(`/resume ${fresh}`);
  assert.equal(next.conversation.at(-1).content, "Last reply.");
});

test("a final checkpoint finishes before Ready, can be reused on quit and hands late steering back", async t => {
  const { agent, ui, done, waiting, writes } = await savingTurn(t);
  await agent.submit("/update Check the other invoice.");
  assert.ok(ui.events.some(([kind, event]) => kind === "followUp" && event.status === "cancelled" && event.text === "Check the other invoice."));
  waiting.resolve();
  await done;
  assert.equal(endRuns(ui).length, 1);
  assert.equal(agent.busy, false);
  assert.equal(agent.persistConversation({ unsavedOnly: true }), agent.recoveryId);
  assert.equal(writes(), 1);
  assert.equal(loadSession(agent.recoveryId).messages.at(-1).content, "Last reply.");
});

test("changing a title during final persistence saves the latest choice before ending the run", async t => {
  const { agent, done, waiting } = await savingTurn(t);
  agent.updateConversation({ title: "Latest title", kept: true });
  waiting.resolve();
  await done;
  const saved = loadSession(agent.recoveryId);
  assert.equal(saved.title, "Latest title");
  assert.equal(saved.kept, true);
});

test("a learning notice arriving during the final save stays with the reply", async t => {
  const { agent, done, waiting } = await savingTurn(t);
  const { id } = agent.sessionSnapshot().replyRecords.at(-1);
  assert.ok(agent.changeReply(id, { learned: { status: "applied", kind: "memory", action: "created", name: "totals", version: 1 } }));
  waiting.resolve();
  await done;
  const saved = loadSession(agent.recoveryId);
  assert.equal(saved.replyRecords.at(-1).actions.at(-1)?.name, "totals");
});

for (const operation of ["/new", "quit"]) test(operation + " during a final save releases the latest state without late UI events", async t => {
  const { agent, ui, done, waiting } = await savingTurn(t);
  const oldId = agent.recoveryId;
  if (operation === "quit") await agent.quit();
  else await agent.submit("/new");
  const events = ui.events.length;
  waiting.resolve();
  await done;
  const saved = loadSession(oldId);
  assert.equal(saved.messages.at(-1).content, "Last reply.");
  assert.equal(saved.owner, null);
  assert.equal(ui.events.length, events);
  if (operation === "/new") {
    assert.equal(agent.busy, false);
    assert.deepEqual(agent.conversation, []);
  }
});

// ------------------------------------------------------------- ask_user --

test("ask_user is a read-only core tool kept out of subagents and task evidence", () => {
  const definition = TOOL_DEFINITIONS.find((item) => item.function.name === ASK_USER_NAME);
  assert.equal(definition.effect, "read-only");
  assert.equal(definition.evidence, false);
  for (const profile of BUILT_IN_SUBAGENTS) {
    assert(!subagentDefinitions(profile, TOOL_DEFINITIONS).definitions.some((item) => item.function?.name === ASK_USER_NAME), profile.name);
  }
  assert.deepEqual(normalizeQuestion({ question: "  Which one?  ", options: [" A ", "A", "", "B", 3, "C", "D", "E", "F", "G"] }),
    { question: "Which one?", options: ["A", "B", "C", "D", "E", "F"] });
});

test("an answered question comes back as the call's result in the same request, plan and workflow intact", async () => {
  let round = 0;
  const asked = [];
  const ui = mockUi();
  ui.askUser = async ({ question, options }) => { asked.push({ question, options }); return "The second contact"; };
  const { agent } = await agentWith(async () => {
    round++;
    if (round === 1) return call("update_plan", { items: [{ text: "Find the contact", status: "in_progress" }, { text: "Send the note", status: "pending" }] });
    if (round === 2) return call("use_skill", { name: skillName });
    if (round === 3) return call("ask_user", { question: "Which of the two contacts?", options: ["The first contact", "The second contact"] });
    return final("Using the second contact.");
  }, { ui });
  await agent.submit("Email my contact");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(asked, [{ question: "Which of the two contacts?", options: ["The first contact", "The second contact"] }]);
  assert.deepEqual(toolResult(agent), { action: "answered", answered: true, answer: "The second contact" });
  assert.equal(round, 4);
  // One request: one run, one outcome.
  assert.deepEqual(endRuns(ui), ["Finished"]);
  const snapshot = agent.sessionSnapshot();
  assert.equal(snapshot.taskEvidence.taskId, taskId);
  assert.deepEqual(snapshot.plan.map((item) => item.text), ["Find the contact", "Send the note"]);
  assert.deepEqual(snapshot.activeSkills, [skillName]);
  // The answer is not task evidence.
  assert.deepEqual(snapshot.taskEvidence.actions, []);
  assert(ui.events.some((event) => event[0] === "setState" && event[1] === "Waiting for your answer"));
});

test("a dismissed question and an unattended run both return a non-error 'not answered' result", async () => {
  let round = 0;
  const ui = mockUi();
  ui.askUser = async () => null;
  const { agent } = await agentWith(async () => (++round === 1 ? call("ask_user", { question: "Which folder?" }) : final("Assumed Documents.")), { ui });
  await agent.submit("Tidy a folder");
  const dismissed = toolResult(agent);
  assert.equal(dismissed.answered, false);
  assert.equal(dismissed.error, undefined);
  assert.match(dismissed.note, /closed the question/);
  assert.deepEqual(endRuns(ui), ["Finished"]);

  let headlessRound = 0;
  const headless = createHeadlessUI();
  let askedHeadless = false;
  headless.askUser = async () => { askedHeadless = true; return "never"; };
  const { agent: unattended } = await agentWith(async () => (++headlessRound === 1 ? call("ask_user", { question: "Which folder?" }) : final("Reported the gap.")),
    { ui: headless, deps: { headless: true } });
  await unattended.submit("Tidy a folder");
  const nobody = toolResult(unattended);
  assert.equal(nobody.answered, false);
  assert.equal(nobody.error, undefined);
  assert.match(nobody.note, /Nobody can answer/);
  assert.equal(askedHeadless, false);
  assert.equal(headless.outcome, "Finished");
  await unattended.quit();
});

test("the desktop shows ask_user as a 'question' prompt answered through the existing answer path", async () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  const answer = ui.askUser({ question: "Which one?", options: ["A", "B"] });
  const prompt = sent.find((event) => event.type === "prompt");
  assert.equal(prompt.kind, "question");
  assert.equal(prompt.label, "Which one?");
  assert.deepEqual(prompt.items, [{ key: "A", label: "A" }, { key: "B", label: "B" }]);
  assert.equal(ui.prompting, true);
  assert.equal(ui.answer(prompt.id, "B"), true);
  assert.equal(await answer, "B");

  const controller = new AbortController();
  const stopped = ui.askUser({ question: "Still there?", signal: controller.signal });
  controller.abort();
  assert.equal(await stopped, null);
  assert.equal(ui.prompting, false);
  ui.close();
});

// --------------------------------------------- the UI contract (#685) --

test("a finished tool reaches the UI through toolFinished only, and the UIs carry no method the engine never calls (#685)", async () => {
  const lookUp = () => custom("look_up", () => ({ ok: true }), "read-only");
  const run = async (ui) => {
    let round = 0;
    const { agent } = await agentWith(async () => (++round === 1 ? call("look_up") : final()), { tools: [lookUp()], ui });
    await agent.submit("Look it up");
    assert.deepEqual(toolResult(agent), { ok: true });
    return ui;
  };
  // The UI is told once, with the call and its result...
  const finished = [];
  const telling = mockUi();
  telling.toolFinished = (tool, result) => finished.push([tool.name, result]);
  await run(telling);
  assert.deepEqual(finished, [["look_up", { ok: true }]]);
  // ...and a UI without the method gets no "TOOL" message in its place.
  const plain = await run(mockUi());
  assert.deepEqual(plain.events.filter((event) => event[0] === "message").map((event) => event[1]).filter((role) => role === "TOOL"), []);

  const sent = [];
  for (const ui of [createDesktopUI((event) => sent.push(event)), createHeadlessUI()]) {
    for (const name of ["clearActivity", "hideActivity", "collapsed", "waitForClose"]) assert.equal(name in ui, false, name);
    for (const name of ["toggleActivity", "toggleCollapsed", "showStatus", "toolFinished"]) assert.equal(typeof ui[name], "function", name);
  }
  // The renderer: 'activity-visible' is the one drawer hint, and it carries no value.
  createDesktopUI((event) => sent.push(event)).toggleActivity();
  assert.deepEqual(sent.filter((event) => event.type === "activity-visible").map(({ type, visible }) => ({ type, visible })), [{ type: "activity-visible", visible: undefined }]);
  const chat = applyChatEvent({ ...createChat("chat-a"), hydrated: true }, { type: "activity", text: "Retry", seq: 1 });
  assert.equal(applyChatEvent(chat, { type: "clear-activity", seq: 2 }), chat, "not an event of the protocol");
});

// ------------------------------------------------- unfinished tasks (#221) --

function evidenceWith(...steps) {
  const evidence = createTaskEvidence("task-221", null, "objective");
  for (const [name, args, result] of steps) evidence.record(name, args, result, "mutating");
  return evidence;
}

test("changes nothing can verify finish the task; failed, unknown and unread edits keep it open", () => {
  const shell = evidenceWith(["run_shell", { command: "echo hi" }, { exit_code: 0, stdout: "hi" }], ["memory_save", { name: "x" }, { action: "memory_saved" }]);
  assert.equal(taskOutcome(shell), "Finished");
  assert.equal(openActions(shell).length, 0);
  assert.deepEqual(uncheckedActions(shell).map(describeAction), ["a shell command", "memory_save"]);

  const file = join(workspace, "report.txt");
  const edited = evidenceWith(["edit_file", { path: file }, { revision: "a".repeat(64) }]);
  assert.equal(taskOutcome(edited), "Partial");
  assert.equal(describeAction(openActions(edited)[0]), "edit_file on report.txt");

  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "x" }, { exit_code: 1 }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "x" }, { outcome_unknown: true }])), "Unknown");
});

test("a failed step that a later call of the same tool carried out no longer blocks the task", () => {
  const fixed = evidenceWith(["run_shell", { command: "broken" }, { exit_code: 1 }], ["run_shell", { command: "fixed" }, { exit_code: 0 }]);
  assert.equal(taskOutcome(fixed), "Finished");
  assert.equal(openActions(fixed).length, 0);
  assert.equal(fixed.unresolved().filter((action) => action.state === "failed").length, 1, "the failure stays on record");

  // Order matters, and so do the tool and the target.
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 0 }], ["run_shell", { command: "b" }, { exit_code: 1 }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 1 }], ["memory_save", { name: "x" }, { action: "memory_saved" }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 1 }], ["run_shell", { command: "b" }, { exit_code: 1 }])), "Blocked");
  const first = join(workspace, "first.txt");
  const second = join(workspace, "second.txt");
  assert.equal(taskOutcome(evidenceWith(["delete_path", { path: first }, { error: "busy" }], ["delete_path", { path: second }, { ok: true }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["delete_path", { path: first }, { error: "busy" }], ["delete_path", { path: first }, { ok: true }])), "Finished");
});

test("a different request through the same tool cannot erase a denial, even after recovery", () => {
  for (const [tool, denied, other] of [
    ["graph_request", { method: "POST", path: "/me/sendMail" }, { method: "PATCH", path: "/me/messages/x" }],
    ["run_remote", { hosts: ["first"], command: "Get-Date" }, { hosts: ["second"], command: "Get-Date" }],
    ["change_apply", { id: "one" }, { id: "two" }],
    ["memory_save", { name: "first" }, { name: "second" }],
  ]) {
    const task = evidenceWith([tool, denied, { denied: true }], [tool, other, { ok: true }]);
    assert.equal(taskOutcome(task), "Blocked", tool);
    const restored = createTaskEvidence(task.taskId, task.snapshot());
    assert.equal(taskOutcome(restored), "Blocked", tool);
    restored.record(tool, denied, { ok: true }, "mutating");
    assert.equal(taskOutcome(restored), "Finished", tool);
  }
});

for (const name of ["move_path", "copy_path", "write_document", "create_artifact"]) {
  test(`${name} on B leaves A open across resume until a retry on A (#1098)`, async t => {
    config("CONFIRM_TOOLS=0\n");
    const transfer = name === "move_path" || name === "copy_path";
    const extension = transfer ? ".out" : name === "write_document" ? ".docx" : ".html";
    const source = letter => `${name}-${letter}`;
    const output = letter => join(workspace, source(letter) + extension);
    const step = (letter, retry = false) => {
      if (transfer) return call(name, { source: (retry ? "./" : "") + source(letter), destination: output(letter) });
      // An extensionless artifact path and an explicit one name the same file.
      const path = name === "create_artifact" && !retry ? source(letter) : output(letter);
      const content = name === "write_document" ? { markdown: "Document" } : { type: "html", title: "Page", html: "<p>Page</p>" };
      return call(name, { path, ...content, ...(retry && { overwrite: true }) });
    };
    if (transfer) writeFileSync(source("B"), "B");
    else writeFileSync(output("A"), "Original");
    const first = [step("A"), step("B"), final()];
    const { agent, ui } = await agentWith(async () => first.shift() ?? final());
    t.after(() => agent.quit());
    await agent.submit("Work on files A and B");
    assert.match(toolResult(agent, 0).error, transfer ? /source does not exist/i : /already exists/i);
    assert.ok(existsSync(output("B")));
    assert.deepEqual(endRuns(ui), ["Blocked"]);
    const id = agent.persistConversation();
    await agent.quit();

    if (transfer) writeFileSync(source("C"), "C");
    const next = [step("C"), final(), step("A", true), final()];
    const resumed = await agentWith(async () => next.shift() ?? final());
    t.after(() => resumed.agent.quit());
    await resumed.agent.submit(`/resume ${id}`);
    const saved = resumed.agent.sessionSnapshot().taskEvidence;
    const open = openActions(createTaskEvidence(saved.taskId, saved));
    assert.deepEqual(open.map(action => action.target), [canonicalPath(output("A"))]);
    assert.equal(saved.actions[1].target, canonicalPath(output("B")));
    await resumed.agent.submit("Do C too.");
    assert.ok(existsSync(output("C")));
    assert.deepEqual(endRuns(resumed.ui), ["Blocked"]);
    if (transfer) writeFileSync(source("A"), "A");
    else assert.equal(readFileSync(output("A"), "utf8"), "Original");
    await resumed.agent.submit("Retry A now. Replace the existing output if necessary.");
    const done = resumed.agent.sessionSnapshot().taskEvidence;
    assert.equal(done.taskId, saved.taskId);
    assert.equal(done.actions.length, 4);
    assert.equal(done.actions.at(-1).target, canonicalPath(output("A")));
    assert.equal(toolResult(resumed.agent).error, undefined);
    assert.ok(existsSync(output("A")));
    assert.deepEqual(openActions(createTaskEvidence(done.taskId, done)), []);
    assert.deepEqual(endRuns(resumed.ui), ["Blocked", "Finished"]);
  });
}

test("/task lists open actions by number, and /scope-drop takes a number or all", async () => {
  let round = 0;
  const ui = mockUi();
  const tools = [custom("first_change", () => ({ outcome_unknown: true })), custom("second_change", () => ({ error: "refused" }))];
  const { agent } = await agentWith(async () => (++round === 1 ? call("first_change") : round === 2 ? call("second_change") : final()), { tools, ui });
  await agent.submit("Make two changes");
  assert.deepEqual(endRuns(ui), ["Unknown"]);
  assert(ui.events.some((event) => event[0] === "message" && /^Effect unknown: first_change\./.test(String(event[2]))));
  await agent.submit("/task");
  const listing = String(ui.events.filter((event) => event[0] === "message" && event[1] === "TASK").at(-1)[2]);
  assert.match(listing, /1\. first_change \(effect unknown\)\n {2}2\. second_change \(failed\)/);
  agent.persistConversation();
  await agent.submit("/scope-drop 2");
  assert.equal(agent.sessionSnapshot().taskEvidence.excludedActionIds.length, 1);
  const reopened = agent.persistConversation({ unsavedOnly: true });
  assert.deepEqual(loadSession(reopened).taskEvidence.excludedActionIds, agent.sessionSnapshot().taskEvidence.excludedActionIds);
  assert.equal(agent.persistConversation({ unsavedOnly: true }), reopened);
  await agent.submit("/scope-drop all");
  assert.equal(agent.sessionSnapshot().taskEvidence.excludedActionIds.length, 2);
  await agent.submit("/scope-drop 9");
  assert(ui.events.some((event) => event[0] === "message" && /Nothing changed/.test(String(event[2]))));
});

// ------------------------------------------------ continuation (#222) --

test("after the round limit a plain message continues the task with its plan, workflow and id", async () => {
  config("MAX_TOOL_ROUNDS=2\n");
  let round = 0;
  const ui = mockUi();
  const { agent } = await agentWith(async (messages) => {
    round++;
    if (round === 1) return call("update_plan", { items: [{ text: "Step one", status: "in_progress" }, { text: "Step two", status: "pending" }, { text: "Step three", status: "pending" }] });
    if (round === 2) return call("use_skill", { name: skillName });
    if (round === 3) return call("task_notes", { action: "add", text: "still going" });
    return final(JSON.stringify(messages).includes("go on") ? "Carried on." : "done");
  }, { ui });
  await agent.submit("A long task");
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
  const before = agent.sessionSnapshot();
  assert.deepEqual(ui.events.filter((event) => event[0] === "continuation").at(-1)[1], { objective: "A long task", outcome: "Needs attention" });
  await agent.submit("go on");
  const after = agent.sessionSnapshot();
  assert.equal(after.taskEvidence.taskId, before.taskEvidence.taskId);
  assert.equal(after.taskEvidence.objective, "A long task");
  assert.deepEqual(after.plan.map((item) => item.text), ["Step one", "Step two", "Step three"]);
  assert.deepEqual(after.activeSkills, [skillName]);
  assert.equal(endRuns(ui).at(-1), "Finished");
  // Finished: the next message starts a new task.
  assert.equal(ui.events.filter((event) => event[0] === "continuation").at(-1)[1], null);
  await agent.submit("Something else");
  assert.notEqual(agent.sessionSnapshot().taskEvidence.taskId, before.taskEvidence.taskId);
  assert.deepEqual(agent.sessionSnapshot().plan, []);
});

test("a stopped task continues with a plain message; /task new starts a new one instead", async () => {
  let started = false;
  const ui = mockUi();
  const tools = [custom("slow_step", (_args, { signal }) => new Promise((resolve) => { started = true; signal.addEventListener("abort", () => resolve({ cancelled: true })); }), "read-only")];
  let slow = true;
  const { agent } = await agentWith(async () => (slow ? call("slow_step") : final()), { tools, ui });
  async function submitAndStop(text) {
    started = false;
    const running = agent.submit(text);
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    agent.cancel(false, "/stop");
    await running;
  }
  await submitAndStop("Research the vendors");
  assert.deepEqual(endRuns(ui), ["Stopped"]);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(agent.sessionSnapshot().openTask, { taskId, outcome: "Stopped" });
  // A plain message picks it up again, whatever its text says.
  await submitAndStop("Something unrelated-sounding");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.equal(agent.sessionSnapshot().taskEvidence.objective, "Research the vendors");
  // /task new: the next message starts a new task.
  agent.persistConversation();
  await agent.submit("/task new");
  assert.equal(agent.sessionSnapshot().openTask, null);
  assert.equal(loadSession(agent.persistConversation({ unsavedOnly: true })).openTask ?? null, null);
  slow = false;
  await agent.submit("Continue, but about something else");
  assert.notEqual(agent.sessionSnapshot().taskEvidence.taskId, taskId);
});

test("quitting retries a failed checkpoint once and reuses a current one", async () => {
  config("RECOVERY_ENABLED=1\n");
  let fail = false, writes = 0;
  const { agent } = await agentWith(async () => final(), { deps: {
    saveRecovery(...args) {
      writes++;
      if (fail) throw new Error("temporary write failure");
      return saveRecovery(...args);
    },
  } });
  await agent.submit("First turn");
  const previous = writes;
  agent.persistConversation({ unsavedOnly: true });
  assert.equal(writes, previous);
  fail = true;
  agent.updateConversation({ title: "Edited title" });
  assert.notEqual(loadSession(agent.recoveryId).title, "Edited title");
  fail = false;
  const saved = agent.persistConversation({ unsavedOnly: true });
  assert.equal(loadSession(saved).title, "Edited title");
  assert.equal(agent.persistConversation({ unsavedOnly: true }), saved);
  assert.equal(writes, previous + 2);
});

test("legacy recovery settings cannot suppress a checkpoint", async () => {
  config("RECOVERY_ENABLED=1\n");
  const { agent } = await agentWith(async () => final());
  await agent.submit("First turn");
  const id = agent.recoveryId;
  const first = loadSession(id);
  config();
  await agent.submit("Second turn");
  assert.notDeepEqual(loadSession(id).messages, first.messages);
  assert.deepEqual(loadSession(id).messages, agent.conversation);
  config("RECOVERY_ENABLED=1\n");
  assert.equal(agent.persistConversation({ unsavedOnly: true }), id);
  assert.deepEqual(loadSession(id).messages, agent.conversation);
});

for (const recovery of [false, true]) {
  test(`quitting saves an idle folder change with legacy RECOVERY_ENABLED=${Number(recovery)}`, async () => {
    if (recovery) config("RECOVERY_ENABLED=1\n");
    const { agent } = await agentWith(async () => final());
    await agent.submit("Work in this chat");
    agent.persistConversation();
    agent.setDirectory(home);
    const saved = agent.persistConversation({ unsavedOnly: true });
    assert.equal(loadSession(saved).directory, home);
    assert.equal(agent.persistConversation({ unsavedOnly: true }), saved);
  });
}

test("/continue works without an id, with the active id, and refuses another task's id", async () => {
  let round = 0;
  const seen = [];
  const { agent, ui } = await agentWith(async (messages) => { round++; seen.push(JSON.stringify(messages.at(-1))); return final(); });
  await agent.submit("First task");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit("/continue keep going");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.match(seen.at(-1), /keep going/);
  await agent.submit(`/continue ${taskId} and then this`);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.match(seen.at(-1), /and then this/);
  await agent.submit("/continue");
  assert.match(seen.at(-1), /Continue\./);
  const rounds = round;
  await agent.submit("/continue 00000000-0000-4000-8000-000000000000 something");
  assert.equal(round, rounds);
  assert(ui.events.some((event) => event[0] === "message" && /not the active task's ID/.test(String(event[2]))));
});

test("the open task is saved with the session and only for its own task", () => {
  assert.deepEqual(validOpenTask({ taskId: "t1", outcome: "Stopped" }, "t1"), { taskId: "t1", outcome: "Stopped" });
  assert.equal(validOpenTask({ taskId: "t1", outcome: "Finished" }, "t1"), null);
  assert.equal(validOpenTask({ taskId: "t1", outcome: "Stopped" }, "t2"), null);
  const evidence = createTaskEvidence("open-task-session", null, "objective").snapshot();
  const saved = saveSession({ messages: [{ role: "user", content: "objective" }], toolMode: "native", taskEvidence: evidence,
    openTask: { taskId: "open-task-session", outcome: "Partial" } });
  assert.deepEqual(loadSession(saved.id).openTask, { taskId: "open-task-session", outcome: "Partial" });
  const other = saveSession({ messages: [{ role: "user", content: "objective" }], toolMode: "native", taskEvidence: evidence,
    openTask: { taskId: "someone-else", outcome: "Partial" } });
  assert.equal(loadSession(other.id).openTask, undefined);
});

for (const followUp of ["/continue", "Which invoices need a reply?", "/task new"]) {
  test(`a report leaves a blocked task available for explicit resume after restart (${followUp})`, async () => {
    const taskId = "vendor-check";
    const objective = "Check the vendor list";
    const source = saveSession({ messages: [{ role: "user", content: objective }, { role: "assistant", content: "Waiting for access." }],
      toolMode: "native", taskEvidence: createTaskEvidence(taskId, null, objective).snapshot(), openTask: { taskId, outcome: "Blocked" } });
    let fail = false;
    const { agent, ui } = await agentWith(async () => final(), { deps: { saveRecovery(...args) {
      if (fail) throw new Error("disk full");
      return saveRecovery(...args);
    } } });
    const chip = () => ui.events.findLast(([event]) => event === "continuation")?.[1];
    const post = { label: "RUN REPORT", note: "Inbox check", text: "Two invoices need a reply." };
    try {
      await agent.submit(`/resume ${source.id}`);
      assert.deepEqual(chip(), { objective, outcome: "Blocked" });
      fail = true;
      assert.equal(agent.postMessage(post), false);
      assert.deepEqual(chip(), { objective, outcome: "Blocked" });
      fail = false;
      assert.equal(agent.postMessage(post), true);
      assert.deepEqual(chip(), { objective, outcome: "Blocked", manual: true });
      const saved = agent.reopenSessionId;
      await agent.submit("/new");
      assert.equal(chip(), null);
      await agent.submit(`/resume ${saved}`);
      assert.deepEqual(chip(), { objective, outcome: "Blocked", manual: true });
      await agent.submit(followUp);
      assert.equal(chip(), null);
      if (followUp === "/continue") assert.match(agent.conversation.at(-2).content, /previous task from before the posted reports/);
      if (followUp === "/task new") assert.equal(agent.sessionSnapshot().openTask, null);
      else assert.equal(agent.sessionSnapshot().taskEvidence.taskId === taskId, followUp === "/continue");
    } finally { await agent.quit(); }
  });
}

test("the renderer keeps the continuation chip's state from its event", () => {
  const chat = applyChatEvent(createChat("c1"), { type: "continuation", continuation: { objective: "Book the trip", outcome: "Stopped" } });
  assert.deepEqual(chat.continuation, { objective: "Book the trip", outcome: "Stopped" });
  const manual = { ...chat.continuation, manual: true };
  assert.deepEqual(applyChatEvent(chat, { type: "continuation", continuation: manual }).continuation, manual);
  assert.equal(applyChatEvent(chat, { type: "continuation", continuation: null }).continuation, null);
});

// ---------------------------------------------- request deadline (#224) --

test("the deadline counts only working time, expires softly, then aborts after the grace", () => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller, 1000, { graceMs: 500, now: () => clock });
    const advance = (ms) => { clock += ms; mock.timers.tick(ms); };
    advance(600);
    const release = deadline.hold();
    advance(10_000);
    assert.equal(deadline.expired, false, "time waiting on the user does not count");
    release();
    advance(399);
    assert.equal(deadline.expired, false);
    advance(1);
    assert.equal(deadline.expired, true);
    assert.equal(controller.signal.aborted, false, "expiry asks for a wrap-up first");
    advance(499);
    assert.equal(controller.signal.aborted, false);
    advance(1);
    assert.equal(controller.signal.aborted, true);
    assert.equal(controller.signal.reason.name, "TimeoutError");
  } finally { mock.timers.reset(); }
});

test("an approval that waits longer than the deadline does not end the request", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  await askBefore("make_change");
  const ui = mockUi();
  let approve;
  ui.confirmTool = () => new Promise((resolve) => { approve = resolve; });
  let round = 0, ran = 0;
  const sent = [];
  const { agent } = await agentWith(async (messages) => { sent.push(JSON.stringify(messages)); return ++round === 1 ? call("make_change") : final("Changed."); },
    { tools: [custom("make_change", () => { ran++; return { ok: true }; })], ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Change it");
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(40 * 60_000);
    approve(true);
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(ran, 1);
  assert.deepEqual(endRuns(ui), ["Finished"]);
  assert(!sent.some((text) => text.includes("time budget")));
});

test("the /models picker left open past the deadline still applies the model picked", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let pick;
  ui.pickModel = () => new Promise((resolve) => { pick = resolve; });
  const { agent } = await agentWith(async () => final(), { ui, deps: { fetchAvailableModels: async () => ["fixture", "picked-late"] } });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("/models");
    while (!pick) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(40 * 60_000);
    pick("picked-late");
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(process.env.MODEL, "picked-late");
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "ERROR"));
  agent.quit();
});

test("a long read keeps its result but skips a later change in the same reply at the deadline", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  await askBefore("make_change");
  const ui = mockUi();
  let release;
  const sent = [];
  let round = 0, changes = 0;
  const tools = [
    custom("long_read", () => new Promise((resolve) => { release = resolve; }), "read-only"),
    custom("make_change", () => { changes++; return { ok: true }; }),
  ];
  const { agent } = await agentWith(async (messages, _onText, _signal, options) => {
    sent.push({ text: JSON.stringify(messages), options });
    return ++round === 1 ? calls(["long_read"], ["make_change"]) : final("Here is what I found, and what remains.");
  }, { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Research for a long time");
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(61_000);
    release({ ok: true, text: "findings" });
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(round, 2);
  assert.equal(changes, 0);
  assert.equal(ui.events.some(([kind]) => kind === "approval"), false);
  assert.equal(toolResult(agent, 0).text, "findings");
  assert.equal(toolResult(agent, 1).not_executed, true);
  assert.match(toolResult(agent, 1).error, /time budget/);
  assert.match(sent[1].text, /findings/);
  assert.match(sent[1].text, /used its time budget \(REQUEST_DEADLINE_MS\)/);
  assert.equal(sent[1].options.toolChoice, "none");
  // The budget, not the model, ended the work: Partial, and the next plain
  // message continues the task, as the wrap-up note told the model.
  assert.deepEqual(endRuns(ui), ["Partial"]);
  assert.equal(ui.events.filter((event) => event[0] === "continuation").at(-1)[1]?.outcome, "Partial");
  assert(!ui.events.some((event) => event[0] === "message" && /ERROR/.test(event[1])));
});

test("a change that throws after the deadline stays unknown and later calls never start", async t => {
  config("REQUEST_DEADLINE_MS=60000\nCONFIRM_TOOLS=0\n");
  const ran = [], choices = [];
  const tools = [
    custom("send_invoice", () => {
      ran.push("send");
      t.mock.timers.tick(61_000);
      throw new Error("Receipt lost");
    }),
    custom("confirm_invoice", () => { ran.push("confirm"); return { ok: true }; }, "read-only"),
    custom("next_change", () => { ran.push("change"); return { ok: true }; }),
  ];
  const { agent, ui } = await agentWith(async (_messages, _stream, _signal, options) => {
    choices.push(options.toolChoice);
    return choices.length === 1 ? calls(["send_invoice"], ["confirm_invoice"], ["next_change"]) : final("No receipt.");
  }, { tools });
  t.after(() => agent.quit());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await agent.submit("Send the invoice and confirm it");
  assert.deepEqual(ran, ["send"]);
  assert.equal(toolResult(agent, 0).outcome_unknown, true);
  for (const index of [1, 2]) {
    assert.equal(toolResult(agent, index).not_executed, true);
    assert.match(toolResult(agent, index).error, /time budget/);
  }
  assert.deepEqual(choices, [undefined, "none"]);
  assert.deepEqual(endRuns(ui), ["Unknown"]);
  const { taskEvidence } = loadSession(agent.recoveryId);
  assert.deepEqual(taskEvidence.actions.map(action => action.state), ["outcome_unknown"]);
  assert.equal(createTaskEvidence(taskEvidence.taskId, taskEvidence).unknownFor("send_invoice", {})?.id, taskEvidence.actions[0].id);
});

test("a change that runs out of time during its checkpoint is recorded as not executed", async t => {
  config("REQUEST_DEADLINE_MS=60000\n");
  await askBefore("make_change");
  let changes = 0, checkpoints = 0;
  const choices = [];
  const { agent, ui } = await agentWith(async (_messages, _stream, _signal, options) => {
    choices.push(options.toolChoice);
    return choices.length === 1 ? call("make_change") : final("No change made.");
  }, {
    tools: [custom("make_change", () => { changes++; return { ok: true }; })],
    deps: { async saveRecovery(state, ...args) {
      if (state.taskEvidence?.actions[0]?.state === "outcome_unknown") {
        checkpoints++;
        t.mock.timers.tick(61_000);
      }
      return saveRecovery(state, ...args);
    } },
  });
  t.after(() => agent.quit());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await agent.submit("Make a change");
  assert.equal(checkpoints, 1);
  assert.equal(changes, 0);
  assert.equal(ui.events.some(([kind]) => kind === "approval"), false);
  assert.equal(toolResult(agent).not_executed, true);
  assert.match(toolResult(agent).error, /time budget/);
  assert.equal(loadSession(agent.recoveryId).taskEvidence.actions[0].state, "not_executed");
  assert.deepEqual(choices, [undefined, "none"]);
  assert.deepEqual(endRuns(ui), ["Blocked"]);
});

test("a slow approval preview cannot start a prompt or change before the deadline timer catches up", async t => {
  config("REQUEST_DEADLINE_MS=60000\n");
  await askBefore("make_change");
  let clock = 0, changes = 0, requests = 0;
  const tool = custom("make_change", () => { changes++; return { ok: true }; });
  tool.definition.approvalDetail = () => { clock += 61_000; return { approval_text: "Make a change" }; };
  const { agent, ui } = await agentWith(async () => ++requests === 1 ? call("make_change") : final("Skipped."), { tools: [tool] });
  t.after(() => agent.quit());
  t.mock.method(performance, "now", () => clock);
  await agent.submit("Make a change");
  assert.equal(clock, 61_000);
  assert.equal(ui.events.some(([kind]) => kind === "approval"), false);
  assert.equal(changes, 0);
  assert.equal(toolResult(agent).not_executed, true);
  assert.match(toolResult(agent).error, /time budget/);
  assert.equal(requests, 2);
});

test("a malformed bridge request in the deadline wrap-up cannot start another round", async () => {
  process.env.TOOL_MODE = "bridge";
  config("REQUEST_DEADLINE_MS=60000\n");
  let requests = 0;
  const tools = [custom("probe", () => ({ ok: true }), "read-only")];
  const { agent, ui } = await agentWith(async () => {
    if (++requests === 1) {
      mock.timers.tick(61_000);
      return final("orion: probe({})");
    }
    return final("orion: missing_tool({})");
  }, { tools });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try { await agent.submit("Probe"); } finally { mock.timers.reset(); }
  assert.equal(requests, 2);
  assert.ok(ui.events.some(([event, kind, text]) => event === "message" && kind === "ERROR" && /used its .*time budget/.test(text)));
  agent.quit();
});

for (const mode of ["native", "bridge"]) {
  test(`a follow-up during the timed wrap-up stays in the chat without another ${mode} request`, async () => {
    process.env.TOOL_MODE = mode;
    config("REQUEST_DEADLINE_MS=60000\n");
    const sent = [];
    const tools = [custom("probe", () => ({ ok: true }), "read-only")];
    const { agent, ui } = await agentWith(async messages => {
      sent.push(JSON.stringify(messages));
      if (sent.length === 1) {
        mock.timers.tick(61_000);
        return mode === "native" ? call("probe") : final("orion: probe({})");
      }
      if (sent.length === 2) await agent.submit("/update Check the additional folder");
      return final("Here is what I found.");
    }, { tools });
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try { await agent.submit("Probe"); } finally { mock.timers.reset(); }
    assert.equal(sent.length, 2);
    assert.equal(agent.conversation.at(-1).content, "Check the additional folder");
    assert.deepEqual(endRuns(ui), ["Needs attention"]);
    assert.ok(ui.events.some(([event, kind, text]) => event === "message" && kind === "ERROR" && /time budget.+continue/.test(text)));
    await agent.submit("Continue");
    assert.match(sent.at(-1), /Check the additional folder/);
    agent.quit();
  });
}

test("a request the round limit wrapped up is Partial and continues with a plain message; one that finishes in time is not", async () => {
  config("MAX_TOOL_ROUNDS=2\n");
  const ui = mockUi();
  let wrapUp = true;
  const tools = [custom("probe", () => ({ ok: true }), "read-only")];
  const { agent } = await agentWith(async (messages) => {
    const lastRound = messages.some((message) => String(message.content ?? "").includes("last reply allowed"));
    if (lastRound) return final("Read two files; the third is still to do.");
    return wrapUp ? call("probe") : final("All three read.");
  }, { tools, ui });
  await agent.submit("Read the three files");
  assert.deepEqual(endRuns(ui), ["Partial"]);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(agent.sessionSnapshot().openTask, { taskId, outcome: "Partial" });
  wrapUp = false;
  await agent.submit("go on");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId, "the plain message continued the task");
  assert.deepEqual(endRuns(ui), ["Partial", "Finished"]);
  agent.quit();
});

test("a step that never returns is still ended by the hard backstop", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let started = false;
  const tools = [custom("stuck", () => { started = true; return new Promise(() => {}); }, "read-only")];
  const { agent } = await agentWith(async () => call("stuck"), { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Do the stuck thing");
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await running;
  } finally { mock.timers.reset(); }
  // Nobody stopped it: the run failed, and is shown and counted as failed (#645).
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
  assert.equal(isFailure(endRuns(ui)[0]), true);
  assert(ui.events.some((event) => event[0] === "message" && event[1] === "ERROR" && /deadline \(REQUEST_DEADLINE_MS\)/.test(String(event[2]))));
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "CANCELLED"));
  assert.deepEqual(ui.events.filter((event) => event[0] === "continuation").at(-1)[1]?.outcome, "Needs attention", "the next message continues the task");
});

test("a request the user stops still ends Stopped, also once its deadline has passed (#645)", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let started = false;
  const tools = [custom("stuck", () => { started = true; return new Promise(() => {}); }, "read-only")];
  const { agent } = await agentWith(async () => call("stuck"), { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Do the stuck thing");
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    // Past the budget, inside the grace: the user stops it before the backstop does.
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    await agent.submit("/stop");
    await running;
    mock.timers.tick(60_000);
  } finally { mock.timers.reset(); }
  assert.deepEqual(endRuns(ui), ["Stopped"]);
  assert.equal(isFailure("Stopped"), false);
  assert(ui.events.some((event) => event[0] === "message" && event[1] === "CANCELLED"));
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "ERROR"));
});

test("/update during a request that is not a task turn is refused, not queued and dropped (#393)", async () => {
  const ui = mockUi();
  let pick;
  ui.pickModel = () => new Promise((resolve) => { pick = resolve; });
  const sent = [];
  const { agent } = await agentWith(async (messages) => { sent.push(JSON.stringify(messages)); return final("Done."); },
    { ui, deps: { fetchAvailableModels: async () => ["fixture", "other"] } });
  await agent.submit("Tidy the notes");
  const running = agent.submit("/models");
  while (!pick) await new Promise((resolve) => setImmediate(resolve));
  await agent.submit("/update use staging");
  pick("fixture");
  await running;
  const said = JSON.stringify(ui.events);
  assert.match(said, /Update requires a running task[^"]*Nothing queued/);
  assert.doesNotMatch(said, /Follow-up queued/);
  await agent.submit("/task");
  assert.match(JSON.stringify(ui.events.slice(-3)), /Update: none/);
  agent.quit();
});

test("the deadline stops only while every unit of work in flight waits on a prompt (#392)", () => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller, 1000, { graceMs: 500, now: () => clock });
    const advance = (ms) => { clock += ms; mock.timers.tick(ms); };
    const asking = deadline.work();
    const sibling = deadline.work();
    const prompt = deadline.hold();
    advance(999);
    assert.equal(deadline.expired, false);
    advance(1);
    assert.equal(deadline.expired, true, "a sibling still working keeps the clock running");
    sibling();
    advance(10_000);
    assert.equal(controller.signal.aborted, false, "only the prompt's own caller is left, waiting on the user");
    prompt();
    asking();
    advance(499);
    assert.equal(controller.signal.aborted, false);
    advance(1);
    assert.equal(controller.signal.aborted, true);
  } finally { mock.timers.reset(); }
});

test("an open ask_user does not stop the clock while a subagent beside it keeps working (#392)", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let answer, stuckSignal;
  ui.askUser = () => new Promise((resolve) => { answer = resolve; });
  const tools = [custom("slow_lookup", (_args, context) => {
    stuckSignal = context.signal;
    return new Promise((resolve) => { stuckSignal.addEventListener("abort", () => resolve({ ok: false }), { once: true }); stuckSignal.release = resolve; });
  }, "read-only")];
  const api = async (messages) => {
    const text = JSON.stringify(messages);
    if (text.includes("GIZMO SUBAGENT: worker")) return messages.some((message) => message.role === "tool") ? call("submit_report", { status: "complete", summary: "Looked up." }) : call("slow_lookup");
    if (messages.some((message) => message.role === "tool")) return final("Done.");
    return calls(["ask_user", { question: "Which folder?" }], ["delegate_task", { agent: "worker", task: "Look it up" }]);
  };
  const { agent } = await agentWith(api, { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let aborted;
  try {
    const running = agent.submit("Ask me and look it up");
    while (!answer || !stuckSignal) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    aborted = stuckSignal.aborted;
    // Let a run that was not stopped finish, so the test ends either way.
    stuckSignal.release({ ok: true });
    answer("Documents");
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(aborted, true, "the subagent's hung step is ended by the backstop");
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
});

test("a config that cannot be read when a request starts is set aside, its last good copy used and the problem shown (#390, #773)", async () => {
  const ui = mockUi();
  let rounds = 0;
  const { agent } = await agentWith(async () => { rounds++; return final("Answered."); }, { ui });
  writeFileSync(CONFIG_PATH, baseConfig + "oops-no-equals\n");
  await agent.submit("Hello");
  assert.equal(rounds, 1, "the request runs on the last good copy");
  assert.equal(agent.busy, false);
  assert(ui.events.some((event) => event[0] === "activity" && /Configuration warning: .*could not be read \(Invalid configuration at .*:\d+\. Expected KEY=value\.\).*config\.unreadable-/.test(String(event[1]))),
    "the hand edit's problem and where the file is kept are shown");
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /oops-no-equals/, "the good copy is back in place");
  config();
  await agent.submit("Hello again");
  assert.equal(rounds, 2);
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "Busy"));
  assert.equal(endRuns(ui).at(-1), "Finished");
});

// The desktop lists the config's problems in Settings (#756) and the chat no
// longer shows them; the terminal still says each once in the chat.
test("a problem in the config: listed in Settings by the desktop, said once in a terminal chat", async () => {
  config("CONTEXT_TOKENS=lots\n");
  const terminal = mockUi();
  const { agent: inTerminal } = await agentWith(async () => final("Answered."), { ui: terminal });
  await inTerminal.submit("Hello");
  await inTerminal.submit("Hello again");
  const said = terminal.events.filter((event) => event[0] === "message" && event[1] === "SYSTEM" && /CONTEXT_TOKENS/.test(String(event[2])));
  assert.equal(said.length, 1, "once, not on every request");

  const desktop = mockUi();
  const lists = [];
  desktop.configWarnings = (warnings) => lists.push(warnings);
  const { agent: inDesktop } = await agentWith(async () => final("Answered."), { ui: desktop });
  await inDesktop.submit("Hello");
  assert(desktop.events.some((event) => event[0] === "activity" && /Configuration warning: .*CONTEXT_TOKENS/.test(String(event[1]))), "still in the Activity log");
  assert(!desktop.events.some((event) => event[0] === "message" && event[1] === "SYSTEM" && /CONTEXT_TOKENS/.test(String(event[2]))), "not in the chat");
  assert(lists.length >= 1 && lists.at(-1).some((warning) => /CONTEXT_TOKENS/.test(warning)));
  // Fixed: the next request sends a list without it.
  config();
  await inDesktop.submit("Hello again");
  assert(!lists.at(-1).some((warning) => /CONTEXT_TOKENS/.test(warning)), lists.at(-1).join("\n"));
});

// ------------------------------------------- a record that stays saveable --

test("a call with an over-long path does not make the rest of the task unsaveable (#644)", async () => {
  config("RECOVERY_ENABLED=1\nCONFIRM_TOOLS=0\n");
  const ui = mockUi();
  const replies = [call("edit_file", { path: "a".repeat(5000), old_str: "", new_str: "text" }), call("make_directory", { path: "made-644" }), final(),
    call("make_directory", { path: "made-644-next" }), final()];
  const { agent } = await agentWith(async () => replies.shift(), { ui });
  await agent.submit("Write the file and make the folder");
  assert.equal(toolResult(agent).not_executed, undefined, JSON.stringify(toolResult(agent)));
  assert.equal(existsSync(join(workspace, "made-644")), true);
  await agent.submit("One more folder");
  assert.equal(existsSync(join(workspace, "made-644-next")), true);
  assert(!ui.events.some((event) => event[0] === "message" && /RECOVERY ERROR/i.test(String(event[1]))), "no checkpoint failed");
  assert(!JSON.stringify(agent.conversation).includes("pre-dispatch recovery checkpoint failed"));
  agent.quit();
});

test("/author-skill with a very long description still lets the task change things (#644)", async () => {
  config("RECOVERY_ENABLED=1\nCONFIRM_TOOLS=0\nMAX_CONTEXT_CHARS=400000\n");
  const ui = mockUi();
  const replies = [call("make_directory", { path: "made-644-skill" }), final()];
  const { agent } = await agentWith(async () => replies.shift(), { ui });
  await agent.submit(`/author-skill weekly-report ${"d".repeat(49400)}`);
  assert.equal(existsSync(join(workspace, "made-644-skill")), true, JSON.stringify(toolResult(agent)));
  assert.equal(agent.sessionSnapshot().taskEvidence.objective.length, 50000);
  agent.quit();
});

// --------------------------------------------- an effect with no receipt --

for (const [scenario, receipt] of [
  ["an oversized result (#646)", () => ({ ok: true, receipts: Array.from({ length: 2000 }, (_, id) => ({ id, sent: true, note: "x".repeat(40) })) })],
  ["a synchronous exception (#1107)", () => { throw new Error("Receipt lost"); }],
  ["a rejected promise (#1107)", () => Promise.reject(new Error("Receipt lost"))],
]) {
  test(`a changing call is not run again by a blind retry after ${scenario}`, async t => {
    let sent = 0;
    const invoices = custom("send_invoices", () => ++sent === 1 ? receipt() : { ok: true });
    // A retry in the same reply would be skipped by the sequence rule.
    const replies = [call("send_invoices"), call("send_invoices"), final()];
    const { agent, ui } = await agentWith(async () => replies.shift() ?? final(), { tools: [invoices] });
    t.after(() => agent.quit());
    await agent.submit("Send the invoices");
    assert.equal(sent, 1, "the retry is held back until the effect has been looked at");
    assert.equal(toolResult(agent, 0).outcome_unknown, true);
    assert.ok(toolResult(agent, 0).error);
    assert.equal(toolResult(agent, 1).not_executed, true);
    assert.equal(toolResult(agent, 1).blocked_by_unknown, true);
    assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions.map(action => action.state), ["outcome_unknown"]);
    assert.deepEqual(endRuns(ui), ["Unknown"]);
  });
}

test("a lost receipt still blocks a blind retry on resume and permits a user-directed retry after inspection (#1107)", async t => {
  let sent = 0;
  const tools = [
    custom("send_invoices", async () => {
      if (++sent === 1) throw new Error("Receipt lost");
      return { ok: true };
    }),
    custom("inspect_invoices", () => ({ copies: sent }), "read-only"),
  ];
  const first = [call("send_invoices"), final()];
  const { agent } = await agentWith(async () => first.shift() ?? final(), { tools });
  await agent.submit("Send the invoices once");
  const id = agent.persistConversation();
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.quit();
  const next = [call("send_invoices"), final(), call("inspect_invoices"), final(), call("send_invoices"), final()];
  const resumed = await agentWith(async () => next.shift() ?? final(), { tools });
  t.after(() => resumed.agent.quit());
  await resumed.agent.submit(`/resume ${id}`);
  await resumed.agent.submit("Check what happened.");
  assert.equal(sent, 1);
  assert.equal(toolResult(resumed.agent).blocked_by_unknown, true);
  await resumed.agent.submit("Inspect the number of copies.");
  assert.equal(toolResult(resumed.agent).copies, 1);
  await resumed.agent.submit("I want a second copy. Send it again.");
  assert.equal(sent, 2);
  assert.equal(toolResult(resumed.agent).ok, true);
  const evidence = resumed.agent.sessionSnapshot().taskEvidence;
  assert.equal(evidence.taskId, taskId);
  assert.deepEqual(evidence.actions.map(action => action.state), ["outcome_unknown", "submitted"]);
});

// A host that accepts the real session request and exits after writing the
// given receipt. Omitting the stderr marker makes exit race the pipe drain.
const encoded = value => Buffer.from(JSON.stringify(value)).toString("base64");
const marker = (id, payload) => `\n\u0001EDITH-END:${id}:${payload}\n`;
function shellWithReceipt(t, { payload, stderrMarker = false, closeBeforeSend = false }) {
  function launcher({ pipeName, token }) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const socket = connect(PIPE_PREFIX + pipeName, () => {
      socket.write(token + "\n");
      stdout.write(marker(token, encoded({ ready: true })));
    });
    createInterface({ input: socket }).once("line", line => {
      const { id } = JSON.parse(Buffer.from(line, "base64").toString());
      stdout.write("10 rows saved");
      if (stderrMarker) stderr.write(marker(id, ""));
      if (payload !== undefined) stdout.write(marker(id, payload));
      socket.end();
    });
    return {
      stdout, stderr, exited: new Promise(resolve => socket.once("close", resolve)), kill: async () => socket.destroy(),
      onConnected(pipe) { if (closeBeforeSend) pipe.destroy(); },
    };
  }
  const session = new PowerShellSession({ cwd: workspace, launcher, onStartFailure(error) { throw error; } });
  t.after(() => session.dispose());
  return session;
}

function signalledShell(args, context) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const result = runShellTool(args, context, { spawn: () => child });
  child.stdout.end("10 rows saved");
  child.emit("exit", null, "SIGTERM");
  child.emit("close", null, "SIGTERM");
  return result;
}

for (const [reason, receipt] of [
  ["the host exited before its receipt", {}],
  ["the host exited with a malformed receipt", { payload: "!" }],
  ["both markers arrived without a result", { payload: encoded({}), stderrMarker: true }],
  ["the exit code was missing", { payload: encoded({ exit_code: null, stopped: false }) }],
  ["the exit code was not numeric", { payload: encoded({ exit_code: "0" }) }],
  ["the receipt contradicted itself", { payload: encoded({ exit_code: 0, stopped: true }) }],
  ["the host reported an internal error", { payload: encoded({ error: "host error" }) }],
  ["a one-off process ended by signal", null],
]) {
  test(`a shell change is held for inspection when ${reason} (#1117)`, async t => {
    const session = receipt && shellWithReceipt(t, receipt);
    const run = t.mock.method(shellFeature.handlers, "run_shell", session ? session.run.bind(session) : signalledShell);
    const args = { command: "echo saved" };
    const replies = [call("run_shell", args), call("run_shell", args), final()];
    const { agent, ui } = await agentWith(async () => replies.shift());
    t.after(() => agent.quit());
    await agent.submit("Save the rows");
    const first = toolResult(agent, 0);
    assert.equal(first.stdout, "10 rows saved");
    assert.equal(first.exit_code, null);
    assert.ok(first.error);
    assert.equal(first.outcome_unknown, true);
    if (!session) assert.equal(first.terminated_by_signal, "SIGTERM");
    assert.equal(run.mock.callCount(), 1);
    assert.equal(toolResult(agent, 1).blocked_by_unknown, true);
    assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions.map(action => action.state), ["outcome_unknown"]);
    assert.deepEqual(endRuns(ui), ["Unknown"]);
  });
}

test("a valid shell exit code survives host exit while stderr drains (#1117)", async t => {
  for (const exitCode of [0, 7]) {
    const session = shellWithReceipt(t, { payload: encoded({ exit_code: exitCode, stopped: false }) });
    const result = await session.run({ command: "echo saved" });
    assert.equal(result.exit_code, exitCode);
    assert.equal(result.error, undefined);
    assert.equal(result.outcome_unknown, undefined);
  }
});

test("a lost session pipe before dispatch leaves the command unexecuted (#1117)", async t => {
  const session = shellWithReceipt(t, { closeBeforeSend: true });
  const result = await session.run({ command: "echo saved" });
  assert.equal(result.not_executed, true);
  assert.equal(result.outcome_unknown, undefined);
  assert.equal(result.stdout, "");
});

// ------------------------------------------- an edit that changes nothing --

test("repeating an edit that leaves the file as it is does not hide the real edit (#647)", async () => {
  config("CONFIRM_TOOLS=0\n");
  const path = join(workspace, "noop-647.txt");
  const run = async (name, ...steps) => {
    writeFileSync(path, "old text\n");
    const ui = mockUi();
    const replies = [...steps, final(), final()];
    const { agent } = await agentWith(async () => {
      const reply = replies.shift() ?? final();
      return typeof reply === "function" ? reply() : reply;
    }, { ui });
    await agent.submit(name);
    return { agent, ui };
  };
  const edit = () => call("edit_file", { path, old_str: "old", new_str: "new" });
  const noop = () => call("edit_file", { path, old_str: "new", new_str: "new" });
  const read = () => call("read_file", { path });
  const unread = await run("Edit and repeat", edit(), noop());
  assert.equal(toolResult(unread.agent).action, "unchanged");
  assert.deepEqual(endRuns(unread.ui), ["Verified"], "Gizmo looked at the file itself");
  // Something else changed the file after the edit: the edit still shows.
  const changed = await run("Edit, repeat, then changed elsewhere", edit(), noop(), () => { writeFileSync(path, "other text\n"); return final(); });
  assert.deepEqual(endRuns(changed.ui), ["Partial"]);
  assert(changed.ui.events.some((event) => event[0] === "message" && /Not checked yet: edit_file on noop-647\.txt/.test(String(event[2]))));
  const checked = await run("Edit, repeat and read back", edit(), noop(), read());
  assert.deepEqual(endRuns(checked.ui), ["Verified"]);
});
