// Drafts and live shell sessions belong to one conversation.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, fileWriter, spyOnFs } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace, quitAfter } = agentFixture("agent-session-commands");
const { ATTACHMENTS_DIR, CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { stageAttachmentFromBytes } = await import("../src/attachments.js");
const { featureToolLocation } = await import("../src/features/index.js");
const { default: shellFeature } = await import("../src/features/shell-session.js");
const { loadSession, saveRecovery, saveSession } = await import("../src/sessions.js");
const { final, recordingProvider } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig + "LEARNING=off\n");
const write = fileWriter(workspace);

async function start(dependencies = {}) {
  const ui = recordingUi({ also: ["restoreInput"] });
  const { api, sent } = recordingProvider(final());
  const agent = quitAfter(createAgent(ui, {
    processHooks: false, executeLlmCall: api, loadCustomTools: async () => [], ...dependencies,
  }));
  await agent.start();
  return { agent, ui, sent };
}

async function stage(agent, name) {
  const original = write(name, `Contents of ${name}`);
  await agent.submit(`/attach "${name}"`);
  const copies = readdirSync(ATTACHMENTS_DIR, { recursive: true }).filter(entry => entry.endsWith(`-${name}`));
  assert.equal(copies.length, 1, name);
  return { original, copy: join(ATTACHMENTS_DIR, copies[0]) };
}

test("/attach clear removes all unsent copies for this agent and leaves other drafts and originals alone", async () => {
  const { agent, ui } = await start();
  const other = await start();
  const first = await stage(agent, "first note.txt");
  const second = await stage(agent, "second.txt");
  const separate = await stage(other.agent, "separate.txt");
  await agent.submit("/attach");
  assert.match(ui.events.at(-1)[2], /first note\.txt[\s\S]*second\.txt/);
  await agent.submit("/attach clear");
  for (const { original, copy } of [first, second]) {
    assert.equal(existsSync(copy), false);
    assert.ok(existsSync(original));
  }
  assert.ok(existsSync(separate.copy));
  await agent.submit("No files");
  assert.equal(agent.conversation[0].attachments, undefined);
});

test("/new keeps the previous draft out of the next conversation", async () => {
  const { agent, sent } = await start();
  const { original, copy } = await stage(agent, "private.txt");
  await agent.submit("/new extra");
  assert.ok(existsSync(copy), "invalid /new leaves the draft intact");
  await agent.submit("/new");
  await agent.submit("A different conversation");
  assert.doesNotMatch(sent[0].messages.find(message => message.role === "user").content, /private\.txt/);
  assert.equal(agent.conversation[0].attachments, undefined);
  assert.equal(existsSync(copy), false);
  assert.ok(existsSync(original));
});

test("a workflow still loading when /new runs cannot take the new conversation's draft", async () => {
  const loading = Promise.withResolvers();
  let wait = false;
  const { agent, sent } = await start({ loadCustomTools: () => wait ? loading.promise : [] });
  wait = true;
  const pending = agent.submit("/skills run create_bot Design a review bot");
  await agent.submit("/new");
  const fresh = await stage(agent, "later.txt");
  loading.resolve([]);
  await pending;
  assert.equal(sent.length, 0);
  await agent.submit("Read my new draft");
  assert.equal(agent.conversation[0].attachments[0].path, fresh.copy);
});

// Give the next agent a shell we can inspect without starting PowerShell.
function captureShellState(t) {
  const state = shellFeature.createState();
  t.mock.method(shellFeature, "createState", () => state, { times: 1 });
  return state;
}

test("/resume releases the draft and shell only after the replacement checkpoint succeeds (#1118)", async t => {
  const state = captureShellState(t);
  let fail = false;
  const { agent, ui } = await start({ saveRecovery(...args) {
    if (fail) throw new Error("fixture checkpoint failed");
    return saveRecovery(...args);
  } });
  const saved = await stage(agent, "saved.txt");
  await agent.submit("Keep this file");
  await agent.submit("/save");
  const id = agent.reopenSessionId;
  await agent.submit("/new");
  const draft = await stage(agent, "draft.txt");
  const session = { location: join(workspace, "old-subfolder"), dispose: t.mock.fn(async () => {}) };
  state.session = session;
  const location = () => featureToolLocation({ [shellFeature.name]: state }, { name: "run_shell", args: { command: "pwd" } });
  fail = true;
  await agent.submit(`/resume ${id}`);
  assert.match(ui.events.at(-1)[2], /fixture checkpoint failed/);
  assert.ok(existsSync(draft.copy));
  assert.equal(state.session, session);
  assert.equal(session.dispose.mock.callCount(), 0);
  assert.equal(location(), process.platform === "win32" ? session.location : undefined);
  await agent.submit("/attach");
  assert.match(ui.events.at(-1)[2], /draft\.txt/);
  fail = false;
  await agent.submit(`/resume ${id}`);
  assert.equal(agent.conversation[0].attachments[0].path, saved.copy);
  assert.equal(existsSync(draft.copy), false);
  assert.equal(state.session, null);
  assert.equal(location(), undefined);
  assert.equal(session.dispose.mock.callCount(), 1);
  await agent.submit("Continue without the draft");
  assert.doesNotMatch(JSON.stringify(agent.conversation), /draft\.txt/);
  await agent.quit();
  assert.equal(session.dispose.mock.callCount(), 1);
  assert.equal(readFileSync(saved.copy, "utf8"), "Contents of saved.txt");
  assert.ok(existsSync(draft.original));
});

for (const same of [true, false]) {
  test(`/resume drops the old shell once with ${same ? "the same" : "a different"} chosen folder (#1118)`, async t => {
    const current = join(workspace, "current");
    const directory = same ? current : join(workspace, "other");
    for (const folder of [current, directory]) mkdirSync(folder, { recursive: true });
    const saved = saveSession({ directory, messages: [{ role: "user", content: "Earlier conversation" }], model: "fixture", toolMode: "native" });
    const state = captureShellState(t);
    const { agent } = await start();
    agent.setDirectory(current);
    await agent.submit("Current conversation");
    const dispose = t.mock.fn(async () => { throw new Error("fixture cleanup failed"); });
    state.session = { location: join(current, "subfolder"), dispose };
    await agent.submit(`/resume ${saved.id}`);
    assert.equal(agent.conversation[0].content, "Earlier conversation");
    assert.equal(agent.directory, directory);
    assert.equal(state.session, null);
    assert.equal(dispose.mock.callCount(), 1);
    await agent.quit();
    assert.equal(dispose.mock.callCount(), 1);
  });
}

test("quit releases an unsent draft, while an exit declined by the host leaves it intact", async () => {
  const { agent, ui } = await start({ requestExit: () => {} });
  const { copy, original } = await stage(agent, "unsent.txt");
  await agent.submit("/exit");
  assert.ok(existsSync(copy));
  await ui.onExit();
  await agent.quit();
  assert.equal(existsSync(copy), false);
  assert.ok(existsSync(original));
});

test("a rejected send preserves the draft for a retry and never takes the host's files", async () => {
  const { agent, sent } = await start();
  const { copy } = await stage(agent, "retry.txt");
  const host = stageAttachmentFromBytes(new Map(), "paste.txt", Buffer.from("pasted"));
  let accepted = 0;
  const onMessageAccepted = () => { accepted++; };
  await agent.submit("Read these", { attachments: [host, { ...host, path: join(workspace, "missing") }], onMessageAccepted });
  assert.equal(sent.length, 0);
  assert.equal(accepted, 0);
  assert.ok(existsSync(copy));
  await agent.submit("/learn", { onMessageAccepted });
  assert.equal(accepted, 1);
  assert.deepEqual(agent.conversation[0].attachments.map(file => file.path), [copy]);
  await agent.submit("/attach clear");
  await agent.quit();
  assert.ok(existsSync(copy));
  assert.equal(readFileSync(host.path, "utf8"), "pasted");
});

test("a provider failure keeps accepted files in history without attaching them again on retry", async () => {
  let calls = 0;
  const { agent } = await start({ executeLlmCall: async () => {
    if (++calls === 1) throw new Error("fixture offline");
    return final();
  } });
  const { copy } = await stage(agent, "accepted.txt");
  await agent.submit("Read the file");
  assert.equal(agent.sessionSnapshot().openTask?.outcome, "Needs attention");
  assert.equal(loadSession(agent.recoveryId).messages[0].attachments[0].path, copy);
  await agent.submit("/continue");
  assert.equal(calls, 2);
  const messages = agent.conversation.filter(message => message.role === "user");
  assert.deepEqual(messages.map(message => message.attachments?.length ?? 0), [1, 0]);
  await agent.submit("/new");
  assert.ok(existsSync(copy));
});

test("quitting mid-request discards the next draft and keeps the files already accepted", async () => {
  const reply = Promise.withResolvers();
  const { agent } = await start({ executeLlmCall: () => reply.promise });
  const active = await stage(agent, "active.txt");
  const host = stageAttachmentFromBytes(new Map(), "host.txt", Buffer.from("host"));
  const request = agent.submit("Read both", { attachments: [host] });
  try {
    assert.deepEqual(agent.conversation[0].attachments.map(file => file.path), [active.copy, host.path]);
    const next = await stage(agent, "next.txt");
    await agent.submit("Busy");
    assert.ok(existsSync(next.copy));
    await agent.quit();
    assert.equal(existsSync(next.copy), false);
    assert.ok(existsSync(active.copy));
    assert.ok(existsSync(host.path));
  } finally {
    reply.resolve(final());
    await request;
  }
});

test("/save keeps a conversation and /sessions labels it consistently with History", async () => {
  const { agent, ui, sent } = await start();
  await agent.submit("Receipt totals");
  await agent.submit("/save");
  const id = agent.reopenSessionId;
  assert.equal(loadSession(id).kept, true);
  await agent.submit("/sessions");
  assert.ok(ui.events.at(-1)[2].includes(id + " [kept]"));
  assert.doesNotMatch(ui.events.at(-1)[2], /\[pinned\]/);
  assert.equal(sent.length, 1, "both commands stay local");
});

for (const kept of [false, true]) test(`a failed /save leaves the conversation ${kept ? "kept" : "eligible for cleanup"}`, async t => {
  const { agent, ui } = await start();
  await agent.submit("A conversation");
  if (kept) await agent.submit("/save");
  const before = agent.reopenSessionId;
  assert.equal(agent.kept, kept);
  assert.equal(loadSession(before).kept, kept);
  const { spy, restore } = spyOnFs(t, "fsyncSync");
  spy.mock.mockImplementationOnce(() => { throw new Error("fixture disk full"); });
  try { await agent.submit("/save"); } finally { restore(); }
  assert.match(ui.events.at(-1)[2], /fixture disk full/);
  assert.equal(agent.kept, kept);
  assert.equal(agent.reopenSessionId, before);
  assert.equal(loadSession(agent.persistConversation()).kept, kept);
});
