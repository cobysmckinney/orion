// Exercise both setup paths against the same host-side authority.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace, quitAfter } = agentFixture("event-setup");
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { createBot, botChatBrief, tasksOf, changeBotComputer } = await import("../src/bots.js");
const { eventPicker } = await import("../src/desktop/event-picker.js");
const { installAutomationHandlers } = await import("../src/desktop/automation-handlers.js");
const { methodForChannel } = await import("../src/desktop/ipc/index.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { readJobs, findJob } = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { recordingProvider, callsWith, final } = await import("./helpers/model-replies.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { default: feature } = await import("../src/features/bots.js");
const { linearFixture, withLinearFixture } = await import("./helpers/linear-watch.js");

const folder = join(workspace, "drop");
const fields = { name: "Check invoices", source: "file", filter: ".pdf", action: "notify" };
const linearFields = { name: "Delivery check", source: "linear", issue: "ENG-42", status: "Done", minutes: 30, action: "notify" };
const make = name => createBot({ name, mission: "Process documents.", workspace });
beforeEach(() => {
  removeTree(CONFIG_DIR);
  removeTree(folder);
  mkdirSync(folder);
});

test("the desktop accepts one host choice and returns a usable task with no cursor, folder identity or account reference", async () => {
  const handlers = new Map();
  installAutomationHandlers({ handle: (name, fn) => handlers.set(name, fn), chooseEventFolder: () => folder, withBackground: view => view });
  const pick = handlers.get("event-source"), create = handlers.get("event-create");
  const bot = make("Billing");
  const selected = await pick(bot.id, "file", null, true);
  assert.equal(selected.label, folder);
  assert.equal(selected.workspace, workspace);
  assert.deepEqual(Object.keys(selected).sort(), ["choice", "label", "ownBrowser", "workspace"]);
  await assert.rejects(create(selected.choice, { ...fields, source: "gmail" }), /source again/);
  for (const extra of [{ path: workspace }, { botId: null }, { approvalMode: "auto" }, { seen: [] }, { allowChanges: true }]) {
    await assert.rejects(create(selected.choice, { ...fields, ...extra }), /Invalid/);
  }
  const view = await create(selected.choice, fields);
  const saved = view.jobs[0];
  assert.equal(saved.kind, "event");
  assert.equal(saved.botId, bot.id);
  assert.equal(saved.event.action, "notify");
  assert.equal(saved.event.label, folder);
  assert.equal(saved.event.filter, ".pdf");
  assert.doesNotMatch(JSON.stringify(saved), /seen|binding|watch_revision|ownerCreated/);
  assert.equal(saved.approvalMode, undefined);
  assert.equal(tasksOf(bot.id).length, 1);
  await assert.rejects(create(selected.choice, fields), /source again/);
  assert.match(botChatBrief(bot), /New file in a folder/);
  writeFileSync(join(folder, "one.pdf"), "");
  assert.match((await runJobHere(saved.id)).reply, /one.pdf/);
  const after = await handlers.get("schedule")();
  assert.ok(after.jobs[0].event.lastMatch);
  assert.equal(after.jobs[0].newResults, 1);
  const action = handlers.get("schedule-action");
  const read = await action(saved.id, "seen", after.jobs[0].runStarts[0]);
  assert.equal(read.jobs[0].newResults, 0);
  assert.equal((await action(saved.id, "pause")).jobs[0].enabled, false);
  assert.equal((await action(saved.id, "resume")).jobs[0].enabled, true);
  assert.deepEqual((await action(saved.id, "remove")).jobs, []);
});

test("a canceled, expired or redirected source is never silently accepted", async () => {
  let time = Date.now();
  const picker = eventPicker({ now: () => time, chooseFolder: () => null });
  assert.equal(await picker.source(null, "file", null, true), null);
  const { choice } = await picker.source(null, "file");
  time += 10 * 60000;
  await assert.rejects(picker.create(choice, fields), /source again/);
  const owner = make("Folders");
  const selected = await picker.source(owner.id, "file");
  await changeBotComputer(owner.id, { ownFolder: true, ownBrowser: false });
  await assert.rejects(picker.create(selected.choice, fields), /working folder changed/);
  const source = methodForChannel("event-source"), create = methodForChannel("event-create");
  for (const args of [[null, "mail"], ["wrong", "file"], [null, "file", "/tmp"], [null, "file", null, folder]]) {
    assert.throws(() => checkArguments(source, args), /Invalid event source/);
  }
  assert.throws(() => checkArguments(create, [choice, []]), /Invalid event trigger/);
  assert.deepEqual(tasksOf(owner.id), []);
});

test("unattended changes require an explicit choice in the editor", async () => {
  const picker = eventPicker();
  for (const allowChanges of [undefined, false, true]) {
    const { choice } = await picker.source(null, "file");
    const job = await picker.create(choice, { ...fields, action: "run", prompt: "Summarize new documents.", allowChanges });
    assert.equal(findJob(job.id).approval_mode, allowChanges ? "auto" : "ask");
  }
});

test("the Linear editor binds only an offered issue and status, then reads a fresh baseline exactly once", async () => {
  const box = linearFixture();
  const picker = eventPicker(box);
  const owner = make("Engineering");
  const source = await picker.source(owner.id, "linear");
  assert.equal(source.label, "Delivery team");
  assert.equal(box.calls.length, 0);
  await assert.rejects(picker.create(source.choice, linearFields), /Choose the Linear issue/);
  await assert.rejects(picker.linearStatuses(source.choice, "https://example.org"), /issue such as/);
  assert.equal(box.calls.length, 0);
  const selected = await picker.linearStatuses(source.choice, "eng-42");
  assert.deepEqual(selected.statuses, ["Open", "Done", "In progress"]);
  assert.equal(selected.issue, "ENG-42");
  assert.doesNotMatch(JSON.stringify([source, selected]), /saved-linear|stable-linear-issue|state-done|title|private-linear-fixture/);
  for (const extra of [{ issue: "ENG-43" }, { status: "Unlisted" }, { binding: {} }, { status: "Done\nrun" },
    { filter: "filter" }, { sender: "a@example.org" }, { minutes: 12 }, { stateId: "state-done" }]) {
    await assert.rejects(picker.create(selected.choice, { ...linearFields, ...extra }));
  }
  box.issue.state = box.states[0];
  const save = () => picker.create(selected.choice, linearFields);
  const [job, replay] = await Promise.allSettled([save(), save()]);
  assert.equal(job.status, "fulfilled");
  assert.equal(replay.status, "rejected");
  assert.deepEqual(box.calls, ["ENG-42", "stable-linear-issue"]);
  assert.equal(job.value.ownerBotId, owner.id);
  assert.equal(job.value.event.binding.stateId, "state-done");
  assert.equal(job.value.event.seen.length, 1);
  box.issue.state = box.states[1];
  assert.match((await runJobHere(job.value.id, { eventSources: box })).reply, /ENG-42.*Done/);
});

test("the Linear picker rejects stale choices, redirected IDs, incomplete reads and disabled access", async () => {
  const box = linearFixture();
  const owner = make("Engineering");
  let now = Date.now();
  const picker = eventPicker({ ...box, now: () => now });
  const method = methodForChannel("event-linear-statuses");
  for (const args of [["x", {}], ["", "ENG-42"], ["x", "A".repeat(65)]]) assert.throws(() => checkArguments(method, args), /Invalid/);
  const { choice } = await picker.source(owner.id, "linear");
  const selected = await picker.linearStatuses(choice, "ENG-42");
  const save = () => picker.create(selected.choice, linearFields);
  const original = structuredClone(box.issue);
  for (const adjust of [
    () => { box.issue.id = "reassigned"; }, () => { box.issue.state = null; },
    () => { box.issue.team.states.nodes[1].id = "different-state"; },
  ]) {
    adjust();
    await assert.rejects(save());
    box.issue = structuredClone(original);
  }
  box.account.ref = "reconnected";
  await assert.rejects(save(), /Linear account/);
  box.account.scheduled = false;
  await assert.rejects(picker.source(owner.id, "linear"), /scheduled reads/);
  now += 10 * 60000;
  await assert.rejects(save(), /event source again/);
  assert.deepEqual(tasksOf(owner.id), []);
});

test("the Linear picker, account review and late responses use the saved trigger owner", async () => {
  const { createAppAccounts } = await import("../src/apps/accounts.js");
  const secrets = new Map();
  const vault = { get: key => secrets.get(key), put: (key, value) => secrets.set(key, value), remove: key => secrets.delete(key) };
  const accounts = createAppAccounts({ vault });
  await accounts.connect("linear", { accessToken: "fixture-only" }, "Delivery team", { remember: true, scheduled: true });
  const box = linearFixture(createAppAccounts({ vault }));
  const picker = eventPicker(box);
  const owner = make("Engineering"), other = make("Dispatch");
  const select = ids => box.service.setBotAccess("linear", ids, box.service.directory().apps[0].connection.accessRevision);
  const lookup = async bot => picker.linearStatuses((await picker.source(bot.id, "linear")).choice, "ENG-42");
  const save = choice => picker.create(choice, linearFields);
  await select([owner.id]);
  await assert.rejects(picker.source(null, "linear"), /scheduled reads/);
  await assert.rejects(lookup(other), /scheduled reads/);
  assert.deepEqual(box.calls, []);
  const { choice } = await lookup(owner);
  await select([other.id]);
  await assert.rejects(save(choice), /scheduled reads/);
  assert.deepEqual(box.calls, ["ENG-42"]);
  await select([owner.id, other.id]);
  box.issue.state = box.states[0];
  const first = await save(choice);
  const second = await save((await lookup(other)).choice);
  const action = await picker.create((await lookup(owner)).choice, { ...linearFields, action: "run", prompt: "Check delivery." });
  const tasks = box.service.directory().tasks;
  for (const job of [first, second, action]) {
    assert.deepEqual(tasks.find(row => row.id === job.id),
      { id: job.id, owner: job.ownerBotId, name: job.name, requires: "linear" });
  }
  box.restart();
  box.issue.state = box.states[1];
  box.beforeResponse = async () => {
    box.beforeResponse = null;
    await select([other.id]);
  };
  const run = job => runJobHere(job.id, { eventSources: box, createAgent: () => assert.fail("A ping needs no model.") });
  const result = await run(first);
  assert.equal(result.outcome, "Partial");
  assert.doesNotMatch(result.reply, /ENG-42|Done|private/i);
  assert.equal(findJob(first.id).enabled, false);
  assert.deepEqual(findJob(first.id).event.seen, first.event.seen);
  assert.match((await run(second)).reply, /ENG-42.*Done/);
  assert.equal((await run(second)).quiet, true);
});

test("an existing action cannot silently inherit a different browser profile", async () => {
  const owner = make("Accounting");
  const picker = eventPicker({ chooseFolder: () => folder });
  const selected = await picker.source(owner.id, "file", null, true);
  assert.equal(selected.ownBrowser, false);
  const run = { ...fields, action: "run", prompt: "Check the receipt against the site.", allowChanges: true };
  const job = await picker.create(selected.choice, run);
  const old = await picker.source(owner.id, "file", null, true);
  await changeBotComputer(owner.id, { ownFolder: false, ownBrowser: true });
  await assert.rejects(picker.create(old.choice, run), /browser profile changed/);
  writeFileSync(join(folder, "receipt.pdf"), "");
  const checked = await runJobHere(job.id, { createAgent: () => assert.fail("wrong browser") });
  assert.equal(checked.outcome, "Partial");
  assert.match(checked.reply, /browser profile changed/);
  assert.equal(findJob(job.id).enabled, false);
});

async function propose(bot, args, respond) {
  const approvals = [];
  const ui = recordingUi({ also: ["toolFinished", "beginRun", "endRun"] });
  ui.confirmTool = async (tool, options) => {
    approvals.push({ tool, options });
    return respond(tool);
  };
  const provider = recordingProvider(callsWith("watch_event", args), final("Reviewed."));
  const agent = quitAfter(createAgent(ui, { processHooks: false, executeLlmCall: provider.api, loadCustomTools: async () => [] }));
  await agent.start();
  agent.featureAction("bindBotChat", bot.id);
  await agent.submit("Watch for the new invoices.");
  return { approvals, provider };
}

test("chat confirms the Linear key, account, status and timing before any issue read and rejects a replaced sign-in", async () => {
  const owner = make("Engineering");
  await withLinearFixture(async box => {
    const denied = await propose(owner, linearFields, () => false);
    assert.equal(denied.approvals.length, 1);
    assert.deepEqual(box.calls, []);
    assert.deepEqual(tasksOf(owner.id), []);
    const replaced = await propose(owner, linearFields, () => { box.account.ref = "new-ref"; return true; });
    assert.equal(replaced.approvals.length, 1);
    assert.deepEqual(box.calls, []);
    assert.deepEqual(tasksOf(owner.id), []);
    const approved = await propose(owner, linearFields, tool => {
      assert.equal(box.calls.length, 0);
      for (const detail of [owner.name, "Linear", "Delivery team", "ENG-42", "Done", "30 minutes", "first check", "No model"]) {
        assert.ok(tool.approval_text.includes(detail), detail);
      }
      return true;
    });
    assert.equal(approved.approvals.length, 1);
    assert.deepEqual(box.calls, ["ENG-42"]);
    const [job] = tasksOf(owner.id);
    assert.equal(job.event.binding.id, box.issue.id);
    assert.equal(job.event.binding.stateId, box.states[1].id);
    assert.equal(job.event.binding.ref, "new-ref");
    const sent = JSON.stringify(approved.provider.sent.at(-1).messages);
    assert.match(sent, /trigger_created/);
    assert.doesNotMatch(sent, /new-ref|stable-linear-issue|state-done|private-linear-fixture/);
  });
});

test("chat explains setup problems without asking for an unusable approval", async () => {
  const owner = make("Invoices");
  const { approvals, provider } = await propose(owner, { ...fields, path: join(folder, "missing") }, () => true);
  assert.deepEqual(approvals, []);
  assert.deepEqual(tasksOf(owner.id), []);
  assert.match(JSON.stringify(provider.sent.at(-1).messages), /Choose an existing folder/);
});

test("chat requires a fresh explicit review even with an allow rule, and stores the displayed source and action", async () => {
  const owner = make("Invoices");
  const args = { ...fields, path: folder, action: "run", prompt: "List totals in my log." };
  addApprovalRule({ tool: "watch_event", decision: "allow" });
  const refused = await propose(owner, args, () => false);
  assert.equal(refused.approvals.length, 1);
  assert.deepEqual(tasksOf(owner.id), []);
  const { approvals, provider } = await propose(owner, args, () => {
    writeFileSync(join(folder, "before-approval.pdf"), "");
    return true;
  });
  assert.equal(approvals.length, 1);
  const { tool, options } = approvals[0];
  assert.equal(options.allowAlways, false);
  assert.equal(tool.reviewRequired, true);
  for (const detail of [owner.name, folder, args.name, args.filter, args.prompt, "five minutes"]) {
    assert.ok(tool.approval_text.includes(detail), detail);
  }
  assert.match(tool.approval_text, /nonempty file.*two checks.*working folder.*automatic checks skip matching files/);
  assert.doesNotMatch(JSON.stringify(provider.sent.at(-1).messages), /automatic checks skip matching files/);
  const [saved] = tasksOf(owner.id);
  assert.ok(saved, provider.sent.at(-1).messages.findLast(message => message.role === "tool")?.content);
  assert.equal(saved.prompt, args.prompt);
  assert.equal(saved.event.action, "run");
  assert.equal(saved.event.binding.path, folder);
  assert.match(JSON.stringify(provider.sent.at(-1).messages), /trigger_created/);
  assert.doesNotMatch(readFileSync(SCHEDULE_PATH, "utf8"), /before-approval/);
  assert.equal((await runJobHere(saved.id)).quiet, true);
});

test("an approval cannot follow a replaced folder, be replayed, or be granted by an unattended run", async () => {
  const owner = make("Logistics");
  const args = { ...fields, path: folder };
  const { approvals } = await propose(owner, args, () => {
    renameSync(folder, join(workspace, "replaced"));
    mkdirSync(folder);
    return true;
  });
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].tool.approval_text, /Name-only alert.*first check.*empty file/);
  assert.deepEqual(tasksOf(owner.id), []);
  const entry = feature.definitions.find(row => row.function.name === "watch_event");
  assert.equal(entry.subagents, false);
  assert.equal(entry.alwaysConfirm, true);
  const handler = feature.handlers.watch_event;
  assert.equal((await handler(args, {})).not_executed, true);
  entry.approvalDetail(args, {});
  assert.equal((await handler(args, { state: { botId: owner.id } })).not_executed, true);
  assert.equal((await handler(args, {})).not_executed, true);
  assert.ok(feature.assess.watch_event(args, { headless: true }).blocked);
  assert.equal((await handler(args, { headless: () => true })).not_executed, true);
  assert.equal(readJobs().length, 1);
});
