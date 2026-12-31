// Starting tools (#1626): the tool groups the user chose for a bot are loaded
// with the first request of its chats and scheduled runs, only while they can
// be used, and grant nothing. Throwaway home, scripted model, no account.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";
import { markup } from "./fixtures/renderer-components.js";

agentFixture("starting-tools");
const { CONFIG_DIR, CONFIG_PATH, SCHEDULE_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { appService } = await import("../src/apps/index.js");
const { sharedGraphConnection } = await import("../src/graph/connection.js");
const { collectFeatureGroups } = await import("../src/features/index.js");
const { parseMachinePolicy } = await import("../src/machine-policy.js");
const { setLab } = await import("../src/labs/store.js");
const { addJob, findJob, readJobs, updateJobs } = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createBot, findBot, updateBot } = await import("../src/bots.js");
const { chooseStartingTool, savedStartingTools, startingTools } = await import("../src/starting-tools.js");
const { setStartingTool, startingToolsView } = await import("../src/desktop/starting-tools.js");
const { botActionFromDesktop } = await import("../src/desktop/bots-data.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
const release64 = await import("./fixtures/schedule-6.4.js");

const useMode = mode => {
  process.env.TOOL_MODE = mode;
  writeFileSync(CONFIG_PATH, `${baseConfig.replace("TOOL_MODE=native", `TOOL_MODE=${mode}`)}LEARNING=off\n`);
};
beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  useMode("native");
});

const signedIn = { signedIn: true, account: { username: "pat@example.invalid", cloud: "global" }, problem: "", persistent: true };
const signedOut = { signedIn: false, account: null, problem: "", persistent: true };
const SLACK = { app: "slack", name: "Slack", actions: [{ name: "list_messages", description: "Messages", required: [], optional: [] }] };
// The accounts of this test. Change them to connect or remove one.
function accounts(t, { microsoft = true, apps = () => [] } = {}) {
  const now = { microsoft, apps };
  t.mock.method(sharedGraphConnection().session, "status", () => now.microsoft ? signedIn : signedOut);
  t.mock.method(appService, "connected", args => now.apps(args));
  return now;
}

const make = (name = "Inbox helper") => createBot({ name, mission: "Look after the mail." });
const withTools = async (...groups) => {
  const bot = make();
  for (const group of groups) await chooseStartingTool(bot.id, group, true);
  return bot;
};

const recorder = (requests, respond) => async (messages, _text, _signal, options) => {
  requests.push({ messages, tools: options.tools ?? [], names: (options.tools ?? []).map(tool => tool.function.name) });
  return respond(requests.length);
};
async function chatWith(t, bot, { respond = () => final(), confirm = async () => false, ...dependencies } = {}) {
  const requests = [], ui = recordingUi();
  ui.confirmTool = confirm;
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], ...dependencies, executeLlmCall: recorder(requests, respond) });
  await agent.start();
  t.after(() => agent.quit());
  if (bot) agent.featureAction("bindBotChat", bot.id);
  return { agent, requests };
}
async function firstRequest(t, bot, text = "Hello", dependencies) {
  const { agent, requests } = await chatWith(t, bot, dependencies);
  await agent.submit(text);
  return requests[0];
}
async function runOnce(job, respond = () => final("All quiet.")) {
  const requests = [];
  const result = await runJobHere(job.id, { notify: async () => ({ ok: true }), createAgent: (ui, dependencies) =>
    createAgent(ui, { ...dependencies, loadCustomTools: async () => [], executeLlmCall: recorder(requests, respond) }) });
  return { result, requests };
}
const has = (request, name) => request.names.includes(name);
const rowOf = (view, id) => view.groups.find(group => group.id === id);

// ---- What loads ----

for (const mode of ["native", "bridge"]) {
  test(`a chosen group is in the first request of the bot's chat in ${mode}, whatever the message says`, async t => {
    useMode(mode);
    accounts(t);
    const bot = await withTools("graph"), other = make("Other");
    // No cue in any of these loads mail tools by itself.
    for (const text of ["Do the usual", "Prüfe bitte meinen Posteingang", "受信トレイを確認して"]) {
      const chosen = await firstRequest(t, bot, text), plain = await firstRequest(t, other, text);
      const loaded = request => mode === "native" ? has(request, "graph_request")
        : /Call the Microsoft Graph REST API as the signed-in user/.test(JSON.stringify(request.messages));
      assert.equal(loaded(chosen), true, text);
      assert.equal(loaded(plain), false, `${text}, a bot without the choice`);
    }
    assert.equal(has(await firstRequest(t, null, "Do the usual"), "graph_request"), false, "Gizmo's own chat");
  });
}

test("the bot's own runs and its tasks start with the chosen group", async t => {
  accounts(t);
  const bot = await withTools("graph"), other = make("Other");
  const task = owner => addJob({ botId: owner.id, name: "Tägliche Übersicht", schedule: "every 6h", prompt: "Fasse alles Neue zusammen." });
  for (const job of [bot, task(bot)]) assert.ok(has((await runOnce(job)).requests[0], "graph_request"), job.name);
  for (const job of [other, task(other)]) assert.ok(!has((await runOnce(job)).requests[0], "graph_request"), job.name);
});

test("with nothing chosen, and after the choice is taken back, a request is the same to the character", async t => {
  accounts(t);
  const bot = make();
  const text = request => JSON.stringify([request.messages, request.tools]).replace(/\d+:\d\d(?::\d\d)?/g, "");
  const before = text(await firstRequest(t, bot, "Do the usual"));
  await chooseStartingTool(bot.id, "documents", true);
  assert.notEqual(text(await firstRequest(t, bot, "Do the usual")), before);
  await chooseStartingTool(bot.id, "documents", false);
  assert.ok(!("starting_tools" in findBot(bot.id)));
  assert.equal(text(await firstRequest(t, bot, "Do the usual")), before);
});

test("a choice counts from the next message of an open chat", async t => {
  const bot = make();
  const { agent, requests } = await chatWith(t, bot);
  await agent.submit("Do the usual");
  await chooseStartingTool(bot.id, "documents", true);
  await agent.submit("And again");
  assert.deepEqual(requests.map(request => has(request, "write_document")), [false, true]);
});

// ---- What does not ----

test("a removed account's tools stop loading, without an error, and come back with the account", async t => {
  const now = accounts(t);
  const bot = await withTools("graph");
  now.microsoft = false;
  const { result, requests } = await runOnce(bot);
  assert.equal(result.outcome, "Finished");
  assert.ok(!has(requests[0], "graph_request"));
  assert.ok(!has(await firstRequest(t, bot), "graph_request"));
  assert.deepEqual(startingTools(bot.id), ["graph"], "the choice stays saved");
  const row = rowOf(startingToolsView(bot.id), "graph");
  assert.deepEqual([row.chosen, row.chats, row.runs, "tokens" in row], [true, false, false, false]);
  now.microsoft = true;
  assert.ok(has(await firstRequest(t, bot), "graph_request"));
});

test("an app this bot may not use, or not when nobody is there, is left out", async t => {
  const bot = make(), other = make("Other");
  accounts(t, { apps: ({ botId, unattended }) => botId === bot.id && !unattended ? [SLACK] : [] });
  for (const { id } of [bot, other]) await chooseStartingTool(id, "apps", true);
  assert.ok(has(await firstRequest(t, bot), "app_read"));
  assert.ok(!has(await firstRequest(t, other), "app_read"));
  assert.ok(!has((await runOnce(bot)).requests[0], "app_read"));
  const row = rowOf(startingToolsView(bot.id), "apps");
  assert.deepEqual([row.chats, row.runs], [true, false]);
  assert.match(markup(StartingToolsList, { groups: [row] }), /Chats only: scheduled tasks can’t use it now/);
});

test("a group this release does not have, or whose Lab is off, is skipped and stays saved", async t => {
  const bot = await withTools("documents", "fax-machine", "checklists");
  const lab = collectFeatureGroups().find(group => group.lab === "stig-checklists");
  assert.equal(lab.id, "checklists", "the group this test names");
  const request = await firstRequest(t, bot);
  assert.ok(has(request, "write_document"));
  assert.ok(!request.names.some(name => lab.tools.includes(name)));
  assert.equal((await runOnce(bot)).result.outcome, "Finished");
  assert.deepEqual(startingTools(bot.id), ["documents", "fax-machine", "checklists"]);
  const page = markup(StartingToolsList, { groups: startingToolsView(bot.id).groups });
  assert.match(page, /fax-machine.*Not available to this bot now, so it’s skipped\. Your choice stays saved\./s);
  // It can still be taken off the list.
  assert.equal(rowOf(await setStartingTool(bot.id, "fax-machine", false), "fax-machine"), undefined);
  await setLab("stig-checklists", true);
  assert.ok((await firstRequest(t, bot)).names.some(name => lab.tools.includes(name)));
});

test("tools the administrator disabled do not load and are not offered", async t => {
  const policy = parseMachinePolicy({ version: 1, disabledTools: ["write_document", "edit_document"] });
  const bot = await withTools("documents");
  assert.ok(!has(await firstRequest(t, bot, "Hello", { machinePolicy: policy }), "write_document"));
  const row = rowOf(startingToolsView(bot.id, { policy }), "documents");
  assert.deepEqual([row.chosen, row.chats, row.runs], [true, false, false]);
  await setStartingTool(bot.id, "documents", false, { policy });
  assert.equal(rowOf(startingToolsView(bot.id, { policy }), "documents"), undefined);
  await assert.rejects(setStartingTool(bot.id, "documents", true, { policy }), /can’t use those tools now/);
  assert.deepEqual(startingTools(bot.id), []);
});

test("loading grants nothing: a send still asks, and is refused when nobody is there", async t => {
  accounts(t);
  const bot = await withTools("graph");
  const send = callsWith("graph_request", { method: "POST", path: "/me/sendMail",
    body: { message: { subject: "Totals", toRecipients: [{ emailAddress: { address: "anna@example.invalid" } }] } } });
  const respond = round => round === 1 ? send : final();
  const refused = requests => assert.match(JSON.stringify(requests[1].messages.filter(message => message.role === "tool")), /not_executed/);
  const asked = [];
  const { agent, requests } = await chatWith(t, bot, { respond, confirm: async tool => { asked.push(tool.name); return false; } });
  await agent.submit("Do the usual");
  assert.deepEqual(asked, ["graph_request"]);
  refused(requests);
  refused((await runOnce(bot, respond)).requests);
});

test("a damaged saved choice or schedule file never stops a message", async t => {
  const bot = make();
  for (const starting_tools of ["graph", 7, null, [1, "../x", {}, "documents", "documents"]]) {
    updateJobs(jobs => jobs.map(job => ({ ...job, starting_tools })));
    assert.deepEqual(startingTools(bot.id), Array.isArray(starting_tools) ? ["documents"] : []);
  }
  assert.deepEqual(startingTools(null), []);
  assert.deepEqual(startingTools("abcdef12"), []);
  const { agent, requests } = await chatWith(t, bot);
  writeFileSync(SCHEDULE_PATH, "{");
  await agent.submit("Hello");
  assert.equal(requests.length, 1);
});

// ---- Saving ----

test("two windows and another process keep each other's changes to the bot", async () => {
  const bot = make();
  updateBot(bot.id, { name: "Renamed" });
  const module = new URL("../src/starting-tools.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `const { chooseStartingTool } = await import(${JSON.stringify(module)}); await chooseStartingTool(${JSON.stringify(bot.id)}, "health", true);`]);
  await Promise.all([setStartingTool(bot.id, "documents", true), setStartingTool(bot.id, "artifacts", true),
    botActionFromDesktop(bot.id, "timing", "every 6h")]);
  const saved = findBot(bot.id);
  assert.deepEqual([...saved.starting_tools].sort(), ["artifacts", "documents", "health"]);
  assert.deepEqual([saved.name, saved.schedule], ["Renamed", "every 6h"]);
  await chooseStartingTool(bot.id, "health", false);
  assert.deepEqual([...savedStartingTools(findBot(bot.id))].sort(), ["artifacts", "documents"]);
});

test("only an existing bot can have starting tools, and only named groups", async () => {
  const task = addJob({ name: "Task", schedule: "every 6h", prompt: "Look." }), bot = make();
  for (const id of [task.id, "abcdef12"]) await assert.rejects(chooseStartingTool(id, "documents", true), /no longer exists/);
  for (const id of [task.id, "abcdef12", "gizmo", null]) assert.throws(() => startingToolsView(id), /no longer exists/);
  for (const group of ["", "../x", "A", 7, null]) await assert.rejects(chooseStartingTool(bot.id, group, true), /Choose a tool group/);
  await assert.rejects(setStartingTool(bot.id, "fax-machine", true), /can’t use those tools now/);
  assert.ok(readJobs().every(job => !("starting_tools" in job)));
});

test("6.4 opens a bot with starting tools and a kept system folder, runs and edits it, and writes both back", async () => {
  const bot = await withTools("graph", "documents");
  updateJobs(jobs => jobs.map(job => ({ ...job, system_folder_ok: "C:\\Windows\\System32" })));
  const ours = findBot(bot.id);
  const read = release64.readJobs().find(job => job.id === bot.id);
  assert.deepEqual([read.name, read.kind, read.prompt, read.starting_tools], [ours.name, "bot", ours.prompt, ["graph", "documents"]]);
  release64.updateBot(bot.id, { name: "Named in 6.4", schedule: "every 2h" });
  release64.queueJobRun(bot.id);
  const queued = findJob(bot.id);
  assert.equal(release64.markStarted(queued, Date.now()), true);
  release64.markFinished(queued, { outcome: "Finished", sessionId: null });
  const back = findBot(bot.id);
  assert.deepEqual([back.name, back.schedule, back.runs, back.last_status], ["Named in 6.4", "every 2h", 1, "Finished"]);
  assert.deepEqual(startingTools(bot.id), ["graph", "documents"]);
  assert.equal(back.system_folder_ok, ours.system_folder_ok);
  assert.equal(back.prompt, ours.prompt);
});

// ---- The settings ----

const { StartingToolsList, StartingTools, startingToolText } = await import("../src/desktop/renderer/StartingTools.jsx");

test("the settings list only what the bot may use, off, with sizes measured from the real requests", async t => {
  const now = accounts(t, { microsoft: false });
  const bot = make();
  const view = startingToolsView(bot.id);
  assert.ok(view.groups.length > 3);
  assert.ok(view.groups.every(group => !group.chosen && group.title && group.about && group.tokens >= 0));
  assert.equal(rowOf(view, "graph"), undefined, "no account, nothing to offer");
  assert.equal(rowOf(view, "checklists"), undefined, "a Lab that is off");
  await assert.rejects(setStartingTool(bot.id, "graph", true), /Check its accounts/);
  now.microsoft = true;
  assert.ok(rowOf(startingToolsView(bot.id), "graph"));
  // What the setting says is what a request of this bot grows by.
  const size = request => JSON.stringify([request.messages, request.tools]).length;
  const plain = size(await firstRequest(t, bot));
  for (const id of ["graph", "documents", "artifacts"]) {
    await setStartingTool(bot.id, id, true);
    const grown = (size(await firstRequest(t, bot)) - plain) / 3.5, { tokens } = rowOf(startingToolsView(bot.id), id);
    assert.ok(Math.abs(grown - tokens) <= Math.max(150, tokens * 0.15), `${id}: said ${tokens}, was ${Math.round(grown)}`);
    await setStartingTool(bot.id, id, false);
  }
});

test("every tool group says what it is for in plain words, which no request carries", async t => {
  const groups = collectFeatureGroups();
  for (const group of groups) {
    assert.match(group.about, /^[A-Z].*\.$/, group.id);
    assert.doesNotMatch(group.about, /_|\bload_tools\b|\bAPI\b/, group.id);
  }
  accounts(t);
  const bot = await withTools("graph", "documents", "artifacts", "apps");
  const sent = JSON.stringify((await firstRequest(t, bot)).messages) + JSON.stringify((await firstRequest(t, bot)).tools);
  for (const group of groups) assert.ok(!sent.includes(group.about), group.id);
});

test("the settings say what each choice adds and that it gives no permission", () => {
  const group = { id: "documents", title: "Documents", about: "Write files.", chosen: true, chats: true, runs: true, tokens: 1200 };
  assert.equal(startingToolText(group), "Write files. Adds about 1,200 tokens to every request.");
  assert.equal(startingToolText({ ...group, tokens: 0 }), "Write files. Adds under 100 tokens to every request.");
  assert.match(startingToolText({ ...group, always: true }), /Always ready in chats\. Adds about 1,200 tokens to each request of its tasks/);
  assert.match(markup(StartingToolsList, { groups: [group, { ...group, id: "apps", tokens: 300 }] }), /Your choices add about 1,500 tokens to every request/);
  assert.match(markup(StartingToolsList, { groups: [{ ...group, chosen: false }] }), /Nothing chosen/);
  assert.match(markup(StartingTools, { api: window.orion, bot: { id: "abcdef12" } }), /It gives no new permission/);
});
