// Bots, tasks and chats saved while Gizmo worked in a system folder (#1627):
// their settings name it and offer the home folder, and nothing changes
// without the user's click. "/" stands in for System32 outside Windows.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { markup } from "./fixtures/renderer-components.js";

const { home, workspace } = agentFixture("system-folder");
const { CONFIG_DIR, CONFIG_PATH, SCHEDULE_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const bots = await import("../src/bots.js");
const { changeBotComputer } = bots;
const { addJob, findJob, readJobs, updateJob, updateJobs } = await import("../src/schedule.js");
const { startScheduler } = await import("../src/scheduler.js");
const saved = await import("../src/saved-folder.js");
const { systemFolderKind, systemFolderLabel } = await import("../src/start-folder.js");
const { windowsSystemTool } = await import("../src/windows-system.js");
const { runInWorkspace } = await import("../src/workspace.js");
const botsData = await import("../src/desktop/bots-data.js");
const data = await import("../src/desktop/data.js");
const { confirmSystemFolder } = await import("../src/desktop/folder-question.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const sessions = await import("../src/sessions.js");
const { final } = await import("./helpers/model-replies.js");

const WINDOWS = process.platform === "win32";
const SYSTEM = WINDOWS ? dirname(windowsSystemTool("reg.exe")) : "/";
const LABEL = systemFolderLabel(SYSTEM);

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, `${baseConfig}LEARNING=off\n`);
});

const shared = { ownBrowser: false, ownFolder: false };
const makeBot = (fields = {}) => bots.createBot({ name: "Inbox helper", mission: "Look after the mail.", schedule: "every 6h", workspace: SYSTEM, ...fields });
const makeTask = (fields = {}) => addJob({ name: "Digest", schedule: "0 9 * * 1", prompt: "Summarize.", workspace: SYSTEM, ...fields });
const botRow = async id => (await botsData.botsViewAsync()).bots.find(bot => bot.id === id);
const taskRow = async id => (await data.scheduleViewAsync()).jobs.find(job => job.id === id);
const without = (job, ...fields) => Object.fromEntries(Object.entries(job).filter(([key]) => !fields.includes(key)));

test("a bot, a repeating task and a one-time task saved in a system folder name it", async () => {
  const bot = makeBot(), repeating = makeTask(), once = makeTask({ schedule: "at 2099-01-02 09:00" }), fine = makeTask({ workspace });
  assert.ok(LABEL);
  assert.equal((await botRow(bot.id)).systemFolder, LABEL);
  for (const { id } of [repeating, once]) assert.equal((await taskRow(id)).systemFolder, LABEL);
  assert.equal("systemFolder" in await taskRow(fine.id), false);
  assert.deepEqual(readJobs().map(job => job.workspace), [SYSTEM, SYSTEM, SYSTEM, workspace], "looking changes nothing");
});

test("Use home folder changes the folder and nothing else", async () => {
  const bot = makeBot(), repeating = makeTask({ notificationMode: "always" }), once = makeTask({ schedule: "at 2099-01-02 09:00" });
  const own = addJob({ botId: bot.id, name: "Its task", schedule: "every 2h", prompt: "Look." });
  updateJobs(jobs => jobs.map(job => ({ ...job, a_later_field: job.name })));
  const before = readJobs();
  assert.equal(findJob(own.id).workspace, SYSTEM);
  const view = await botsData.botActionFromDesktop(bot.id, "home-folder", SYSTEM);
  assert.equal(view.bots.find(item => item.id === bot.id).workspace, home);
  for (const { id } of [repeating, once]) await data.jobActionFromDesktop(id, "home-folder", SYSTEM);
  const after = readJobs();
  assert.deepEqual(after.map(job => job.workspace), [home, home, home, home]);
  assert.deepEqual(after.map(job => without(job, "workspace", "computer")), before.map(job => without(job, "workspace", "computer")));
  assert.equal("systemFolder" in await botRow(bot.id), false);
});

test("staying is remembered for that folder only, and is not asked again", async () => {
  const bot = makeBot(), task = makeTask();
  await botsData.botActionFromDesktop(bot.id, "keep-folder", SYSTEM);
  await data.jobActionFromDesktop(task.id, "keep-folder", SYSTEM);
  assert.equal("systemFolder" in await botRow(bot.id), false);
  assert.equal("systemFolder" in await taskRow(task.id), false);
  assert.equal(findJob(task.id).workspace, SYSTEM);
  updateJob(task.id, { name: "Renamed" });
  assert.equal("systemFolder" in await taskRow(task.id), false);
  updateJobs(jobs => jobs.map(job => ({ ...job, system_folder_ok: join(SYSTEM, "elsewhere") })));
  assert.equal((await taskRow(task.id)).systemFolder, LABEL);
});

test("a click on an old view is refused once the folder is another one", async () => {
  const task = makeTask(), bot = makeBot();
  updateJobs(jobs => jobs.map(job => ({ ...job, workspace })));
  const before = readFileSync(SCHEDULE_PATH, "utf8");
  for (const action of ["home-folder", "keep-folder"]) {
    for (const shown of [SYSTEM, null, 7, undefined]) {
      await assert.rejects(data.jobActionFromDesktop(task.id, action, shown), /The folder changed\. Review it again/);
      await assert.rejects(botsData.botActionFromDesktop(bot.id, action, shown), /The folder changed\. Review it again/);
    }
  }
  await assert.rejects(saved.useHomeFolder("abcdef12", SYSTEM), /no longer exists/);
  assert.equal(readFileSync(SCHEDULE_PATH, "utf8"), before);
});

test("a bot speaks for its tasks, which cannot leave its folder alone", async () => {
  const bot = makeBot(), task = addJob({ botId: bot.id, name: "Its task", schedule: "every 2h", prompt: "Look." });
  assert.equal(saved.savedSystemFolder(findJob(task.id)), null);
  await assert.rejects(saved.useHomeFolder(task.id, SYSTEM), /Change the bot’s folder instead/);
  await assert.rejects(saved.keepSystemFolder(task.id, SYSTEM), /Change the bot’s folder instead/);
});

test("a run in progress, another window and another process keep their changes", async () => {
  const bot = makeBot(), task = addJob({ botId: bot.id, name: "Its task", schedule: "every 2h", prompt: "Look." });
  updateJobs(jobs => jobs.map(job => ({ ...job, next_run_at: job.id === bot.id ? new Date(Date.now() - 1000).toISOString() : job.next_run_at })));
  const running = Promise.withResolvers(), finish = Promise.withResolvers();
  const loop = startScheduler({ intervalMs: 60_000, runJob: async job => { running.resolve(job); await finish.promise; return { outcome: "Finished" }; } });
  try {
    const tick = loop.tick();
    assert.equal((await running.promise).workspace, SYSTEM, "this run ends where it began");
    const module = new URL("../src/bots.js", import.meta.url).href;
    await Promise.all([
      botsData.botActionFromDesktop(bot.id, "home-folder", SYSTEM),
      data.jobActionFromDesktop(task.id, "edit", { name: "Renamed", schedule: "every 3h", prompt: "Look." }),
    ]);
    execFileSync(process.execPath, ["--input-type=module", "-e",
      `const { updateBot } = await import(${JSON.stringify(module)}); updateBot(${JSON.stringify(bot.id)}, { name: "Named elsewhere" });`]);
    finish.resolve();
    await tick;
  } finally { finish.resolve(); loop.stop(); await loop.idle(); }
  const after = findJob(bot.id), own = findJob(task.id);
  assert.deepEqual([after.workspace, after.name, after.runs, after.last_status], [home, "Named elsewhere", 1, "Finished"]);
  assert.deepEqual([own.workspace, own.name, own.schedule], [home, "Renamed", "every 3h"]);
});

test("a trigger moves with the folder it was set up for, but not under a running check", async () => {
  const task = makeTask();
  const as = changes => updateJobs(jobs => jobs.map(job => ({ ...job, kind: "event", event: { action: "run", source: "files", workspace: SYSTEM }, ...changes })));
  as({ last_status: "running" });
  await assert.rejects(saved.useHomeFolder(task.id, SYSTEM), /Wait for the current check to finish/);
  assert.equal(findJob(task.id).workspace, SYSTEM);
  as({ last_status: null });
  assert.equal(saved.savedSystemFolder(findJob(task.id)), LABEL);
  await saved.useHomeFolder(task.id, SYSTEM);
  const { workspace: folder, event } = findJob(task.id);
  assert.deepEqual([folder, event], [home, { action: "run", source: "files", workspace: home }]);
  // A check that only notifies, or runs without a model, does not work in the folder.
  assert.equal(saved.savedSystemFolder({ ...findJob(task.id), workspace: SYSTEM, event: { action: "notify" } }), null);
  assert.equal(saved.savedSystemFolder({ id: "abcdef12", kind: "health", workspace: SYSTEM }), null);
});

// ---- Chosen on purpose ----

test("leaving a bot's separate folder for a system folder needs a yes once", async () => {
  const bot = makeBot({ computer: { ownBrowser: true, ownFolder: true } });
  const row = await botRow(bot.id);
  assert.equal("systemFolder" in row, false, "it works in its own folder now");
  assert.equal(row.locations.originalSystem, LABEL);
  await assert.rejects(changeBotComputer(bot.id, shared), new RegExp(`is ${LABEL}. Confirm`));
  await assert.rejects(changeBotComputer(bot.id, { ...shared, systemFolder: home }), /Confirm that this bot should work there/);
  assert.equal(findJob(bot.id).workspace, bot.workspace);
  await changeBotComputer(bot.id, { ...shared, systemFolder: SYSTEM });
  assert.equal(findJob(bot.id).workspace, SYSTEM);
  assert.equal("systemFolder" in await botRow(bot.id), false, "not asked again");
  await changeBotComputer(bot.id, { ownBrowser: false, ownFolder: true });
  assert.equal("originalSystem" in (await botRow(bot.id)).locations, false);
  await changeBotComputer(bot.id, shared);
  assert.equal(findJob(bot.id).workspace, SYSTEM);
});

test("the home folder can replace the folder a separate one would return to", async () => {
  const bot = makeBot({ computer: { ownBrowser: true, ownFolder: true } });
  await botsData.botActionFromDesktop(bot.id, "home-folder", SYSTEM);
  const moved = findJob(bot.id);
  assert.equal(moved.workspace, bot.workspace, "the separate folder stays in use");
  assert.deepEqual(without(moved.computer, "original"), without(bot.computer, "original"));
  await changeBotComputer(bot.id, shared);
  assert.equal(findJob(bot.id).workspace, home);
});

test("picking a system folder for a chat asks once, defaults to no and does not block", async () => {
  const asked = [];
  const ask = response => async question => { asked.push(question); return { response }; };
  assert.equal(await confirmSystemFolder(workspace, null, ask(0)), true);
  assert.equal(asked.length, 0, "an ordinary folder is not asked about");
  assert.equal(await confirmSystemFolder(SYSTEM, null, ask(0)), false);
  assert.equal(await confirmSystemFolder(SYSTEM, workspace, ask(1)), true);
  assert.equal(asked.length, 2);
  assert.ok(asked[0].message.includes(SYSTEM) && asked[0].detail.includes(LABEL));
  assert.equal(asked[0].buttons[asked[0].defaultId], "Cancel");
  assert.equal(asked[0].buttons[asked[0].cancelId], "Cancel");
  assert.equal(await confirmSystemFolder(SYSTEM, SYSTEM, ask(0)), true);
  assert.equal(asked.length, 2, "the folder the chat already uses is not asked about again");
  const main = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8").split("handle('chats:pick-directory'")[1].split("handle('")[0];
  assert.ok(main.indexOf("confirmSystemFolder(") > 0 && main.indexOf("confirmSystemFolder(") < main.indexOf("chats.setDirectory("));
});

test("a task made in a chat whose user chose the system folder is not asked about", async () => {
  const chosen = await runInWorkspace({ directory: SYSTEM }, async () => addJob({ name: "Chosen", schedule: "every 6h", prompt: "Look." }));
  const other = await runInWorkspace({ directory: workspace }, async () => addJob({ name: "Other", schedule: "every 6h", prompt: "Look.", workspace: SYSTEM }));
  assert.equal(findJob(chosen.id).workspace, SYSTEM);
  assert.equal("systemFolder" in await taskRow(chosen.id), false);
  assert.equal((await taskRow(other.id)).systemFolder, LABEL);
});

// ---- Which folders ----

test("a system folder is recognized in another case, with a trailing slash and by its text alone", () => {
  const options = { platform: "win32", home: "C:\\Users\\me", windows: "C:\\Windows", installs: [], touch: false };
  for (const path of ["C:\\Windows\\System32", "c:\\WINDOWS\\SYSTEM32\\", "C:/windows/system32/"]) assert.equal(systemFolderKind(path, options), "windows", path);
  assert.equal(systemFolderKind("c:\\users\\ME\\", options), null, "the home folder");
  assert.equal(systemFolderKind("Z:\\Projects", options), null);
  assert.equal(systemFolderKind(SYSTEM, { touch: false }), systemFolderKind(SYSTEM));
});

test("a saved folder in another case, with a slash or by its short name is noticed", { skip: !WINDOWS && "Windows only" }, async () => {
  const short = execFileSync(join(SYSTEM, "cmd.exe"), ["/d", "/c", `for %I in ("${SYSTEM}") do @echo %~sI`], { encoding: "utf8", windowsVerbatimArguments: true }).trim();
  for (const folder of [SYSTEM.toUpperCase(), `${SYSTEM}\\`, short]) {
    const task = makeTask({ workspace: folder });
    assert.equal((await taskRow(task.id)).systemFolder, LABEL, folder);
    await data.jobActionFromDesktop(task.id, "home-folder", folder);
    assert.equal(findJob(task.id).workspace, home);
  }
});

// ---- Chats ----

let run = 0, answer;
async function desktop(t, chats, options = {}) {
  answer = async () => final("ok");
  const store = createChatListStore(join(home, `chats-${++run}.json`));
  store.save(chats);
  const manager = createChatManager({ createAgent, send() {}, store,
    agentDependencies: { executeLlmCall: () => answer(), loadCustomTools: async () => [], ...options.agentDependencies }, ...options.manager });
  t.after(() => manager.quitAll());
  const first = manager.start();
  await manager.whenStarted(first);
  for (let i = 0; i < 600 && !manager.configured; i++) await new Promise(resolve => setTimeout(resolve, 5));
  return manager;
}
const session = (fields = {}) => sessions.saveSession({ workspace: SYSTEM, model: "fixture", toolMode: "native",
  messages: [{ role: "user", content: "Remember the blue folder" }, { role: "assistant", content: "I will." }], ...fields });
const empty = { activeChatId: "chat-aaaaaaaaaaaa", chats: [{ id: "chat-aaaaaaaaaaaa" }] };

test("a chat from History that worked in a system folder names it and continues in the home folder", async t => {
  const manager = await desktop(t, empty);
  const old = session();
  await assert.rejects(manager.openSession(old.id), /different workspace/);
  assert.deepEqual(manager.savedSystemFolder(old.id), { folder: SYSTEM, what: LABEL, here: workspace });
  const { id } = await manager.openSession(old.id, { here: "home" });
  assert.equal(manager.get(id).agent.directory, home);
  assert.match(JSON.stringify(manager.get(id).agent.conversation), /blue folder/);
  assert.equal(sessions.loadSession(old.id).workspace, SYSTEM, "the saved conversation is as it was");
  await assert.rejects(manager.openSession(old.id, { here: "elsewhere" }), /Invalid resume option/);
});

test("when Gizmo works in the home folder, the chat continues there without choosing one", async t => {
  process.chdir(home);
  t.after(() => process.chdir(workspace));
  const manager = await desktop(t, empty);
  const old = session();
  assert.deepEqual(manager.savedSystemFolder(old.id), { folder: SYSTEM, what: LABEL });
  const { id } = await manager.openSession(old.id, { here: "home" });
  assert.equal(manager.get(id).agent.directory ?? null, null);
});

test("another folder, and a system folder the user picked for the chat, are not named", async t => {
  const manager = await desktop(t, empty);
  assert.equal(manager.savedSystemFolder(session({ workspace: join(home, "elsewhere") }).id), null);
  assert.equal(manager.savedSystemFolder(session({ workspace: "" }).id), null);
  assert.equal(manager.savedSystemFolder(session({ directory: SYSTEM }).id), null);
  const picked = session({ workspace, directory: SYSTEM });
  assert.equal(manager.savedSystemFolder(picked.id), null);
  const { id } = await manager.openSession(picked.id);
  assert.equal(manager.get(id).agent.directory, SYSTEM);
});

test("a chat shown as a preview names the system folder until the user decides", async t => {
  const old = session(), id = "chat-bbbbbbbbbbbb";
  let failures = 1;
  const manager = await desktop(t, { activeChatId: id, chats: [{ id, sessionId: old.id }] }, { agentDependencies: { saveRecovery: (...args) => {
    if (failures-- > 0) throw new Error("Test checkpoint unavailable");
    return sessions.saveRecovery(...args);
  } } });
  const summary = () => manager.list().chats.find(chat => chat.id === id);
  assert.equal(summary().workspaceMismatch, true);
  assert.deepEqual(summary().systemFolder, { folder: SYSTEM, what: LABEL, here: workspace });
  await manager.openSession(old.id, { here: "home" });
  assert.equal(manager.get(id).agent.directory, home);
  assert.equal("systemFolder" in summary(), false);
});

test("a bot's open chat moves with it, unless it works in a folder of its own or is busy", async t => {
  const bot = makeBot({ computer: shared });
  const manager = await desktop(t, empty, { manager: { bots: { find: bots.findBot, defaultFolder: botsData.botChatDirectory.defaultFolder } } });
  const { id } = manager.openBot(bot.id);
  await manager.whenStarted(id);
  assert.equal(manager.get(id).agent.directory, SYSTEM);
  const change = () => botsData.botActionFromDesktop(bot.id, "home-folder", SYSTEM, manager.folderChange(bot.id));
  const reply = Promise.withResolvers();
  answer = () => reply.promise;
  const { done } = manager.submit(id, "Look at the mail");
  await assert.rejects(change());
  assert.equal(findJob(bot.id).workspace, SYSTEM, "refused while the chat works there");
  reply.resolve(final("ok"));
  await done;
  await change();
  assert.equal(manager.get(id).agent.directory, home);
  updateJobs(jobs => jobs.map(job => ({ ...job, workspace: SYSTEM })));
  manager.setDirectory(id, workspace);
  await change();
  assert.equal(manager.get(id).agent.directory, workspace, "a folder picked for the chat stays");
});

// ---- What the window shows ----

const { ScheduleRow } = await import("../src/desktop/renderer/ScheduleRow.jsx");
const { SystemFolderNotice } = await import("../src/desktop/renderer/SystemFolderNotice.jsx");
const { FolderSettings } = await import("../src/desktop/renderer/FolderSettings.jsx");
const { WorkspacePrompt } = await import("../src/desktop/renderer/Dialogs.jsx");
const NOOP = () => {};

test("the notice names the folder and offers both choices, only while there is something to decide", () => {
  const item = { id: "job", name: "Digest", enabled: true, schedule: "every 2h", workspace: "C:\\Windows\\System32", systemFolder: "a Windows system folder" };
  const row = shown => markup(ScheduleRow, { entry: { type: "task", item: shown }, onAction: NOOP, onFolder: NOOP, onEdit: NOOP });
  assert.match(row(item), /This task works in.*C:\\Windows\\System32.*a Windows system folder.*Switching changes only the folder.*Use home folder.*Keep this folder/s);
  assert.doesNotMatch(row({ ...item, systemFolder: undefined }), /Use home folder/);
  assert.equal(markup(SystemFolderNotice, { item: { ...item, systemFolder: undefined } }), "");
});

test("the question before an old chat continues names the folder and offers the home folder", () => {
  const system = { folder: "C:\\Windows\\System32", what: "a Windows system folder" };
  const prompt = props => markup(WorkspacePrompt, { onCancel: NOOP, onResume: NOOP, ...props });
  assert.match(prompt({ system }), /C:\\Windows\\System32.*Use home folder/s);
  assert.doesNotMatch(prompt({ system }), /Continue here/);
  assert.match(prompt({ system: { ...system, here: "D:\\Work" } }), /Continue here.*Use home folder|Use home folder.*Continue here/s);
  assert.doesNotMatch(prompt({ system: null }), /home folder/);
});

test("the folder settings warn only when the choice leads back to a system folder", () => {
  const locations = { revision: "one", original: SYSTEM, own: "own", originalSystem: LABEL };
  const page = markup(FolderSettings, { api: window.orion, active: true, onSave: NOOP, onFolder: NOOP,
    bot: { id: "abcdef12", name: "Inbox", tasks: [], workspace: "own", computer: { ownFolder: true, ownBrowser: false }, locations } });
  assert.doesNotMatch(page, /bot-system-folder/, "nothing was switched yet");
});
