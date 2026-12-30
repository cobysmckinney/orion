// A running agent queues recovery cleanup on a worker. Give it its own
// fixture so it cannot take the undo lock while the store tests inspect
// the backup directory or replace it with a junction.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { workspace, quitAfter } = agentFixture("file-undo-agent");
const { CONFIG_PATH, CONFIG_DIR, FILE_UNDO_DIR } = await import("../src/constants.js");
const { listFileChanges, undoFileChange } = await import("../src/file-undo.js");
const { createBot, deleteBotAsync } = await import("../src/bots.js");
const { saveSession } = await import("../src/sessions.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");

mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);

test("a real turn associates private changes with evidence, and only this conversation can undo", async () => {
  const agent = quitAfter(createAgent(approvingUi({ also: ["beginRun", "endRun"] }), {
    executeLlmCall: scripted(
      callsWith("edit_file", { path: "proposal.txt", old_str: "old", new_str: "new" }),
      callsWith("move_path", { source: "proposal.txt", destination: "ready.txt" }), final()),
    loadCustomTools: async () => [],
  }));
  writeFileSync("proposal.txt", "A private line not in the request\nold");
  await agent.start();
  await agent.submit("Update and move the proposal.");
  const owner = { botId: null, conversationId: agent.conversationId };
  const entries = await listFileChanges(owner);
  assert.deepEqual(entries.map(entry => entry.kind), ["move", "edit"]);
  assert.deepEqual(entries.map(entry => entry.actionId), agent.sessionSnapshot().taskEvidence.actions.map(action => action.id).reverse());
  assert.equal(entries[0].originalPath, join(workspace, "proposal.txt"));
  assert.equal(entries[0].path, join(workspace, "ready.txt"));
  const other = { botId: null, conversationId: "sample-chat" };
  assert.deepEqual(await listFileChanges(other), []);
  await assert.rejects(undoFileChange(other, entries[0].id), /unavailable|no longer/);
  assert.doesNotMatch(JSON.stringify([entries, agent.sessionSnapshot(), diagnosticEvents()]), /A private line|\.before"/);
  for (const entry of entries) await undoFileChange(owner, entry.id);
  assert.equal(readFileSync("proposal.txt", "utf8"), "A private line not in the request\nold");
  assert.equal(existsSync("ready.txt"), false);
  await agent.quit();
});

test("a scheduled specialist leaves no unreachable undo copy, while Gizmo's own run can be reopened and undone", async t => {
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const bot = createBot({ name: "Reports", mission: "Edit reports." });
  t.after(() => deleteBotAsync(bot.id));
  async function run(scheduledBot, path) {
    const job = { scheduledJob: "12345678", scheduledBot };
    const agent = quitAfter(createAgent(createHeadlessUI(), {
      ...job, headless: true, loadCustomTools: async () => [],
      executeLlmCall: scripted(callsWith("edit_file", { path, old_str: "old", new_str: "new" }),
        callsWith("move_path", { source: path, destination: "ready-" + path }), final()),
    }));
    writeFileSync(path, "old");
    await agent.start();
    await agent.submit("Edit and move the report.");
    assert.equal(readFileSync("ready-" + path, "utf8"), "new");
    const snapshot = agent.sessionSnapshot();
    assert.equal(snapshot.taskEvidence.actions.length, 2);
    assert.ok(!snapshot.botChat);
    const saved = saveSession(snapshot, job);
    await agent.quit();
    return { id: saved.id, conversationId: snapshot.conversationId };
  }
  const specialist = await run(bot.id, "specialist.txt");
  for (const botId of [bot.id, null]) {
    assert.deepEqual(await listFileChanges({ botId, conversationId: specialist.conversationId }), []);
  }
  assert.ok(!existsSync(FILE_UNDO_DIR) || !readdirSync(FILE_UNDO_DIR).some(name => name.endsWith(".before")));

  const main = await run(null, "ordinary.txt");
  const reopened = quitAfter(createAgent(approvingUi(), { loadCustomTools: async () => [] }));
  await reopened.start();
  await reopened.submit(`/resume ${main.id}`);
  assert.equal(reopened.conversationId, main.conversationId);
  const owner = { botId: null, conversationId: reopened.conversationId };
  const changes = await listFileChanges(owner);
  assert.deepEqual(changes.map(change => change.kind), ["move", "edit"]);
  for (const change of changes) await undoFileChange(owner, change.id);
  assert.equal(readFileSync("ordinary.txt", "utf8"), "old");
  await reopened.quit();
});
