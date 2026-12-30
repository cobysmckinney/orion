// Daily brief decisions are a private view over existing reports. The
// scheduler tests use a disposable workspace and scripted model responses.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

process.env.TZ = "America/Los_Angeles";
const { workspace } = agentFixture("brief-decisions");
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { createBriefDecisions } = await import("../src/brief-decisions.js");
const { briefExpiry, FOLLOW_UP_SCOPE } = await import("../src/daily-brief.js");
const { briefDecisionLabel, briefItemKey, briefParts, briefFollowUp, tomorrowLocal } = await import("../src/desktop/renderer/briefing.js");
const { addJob, findJob, readJobs, updateJob, removeJob, jobRunMode } = await import("../src/schedule.js");
const { createJobFromDesktop, jobActionFromDesktop } = await import("../src/desktop/data.js");
const { installAutomationHandlers } = await import("../src/desktop/automation-handlers.js");
const { checkArguments } = await import("../src/desktop/ipc/contract.js");
const { methodForChannel } = await import("../src/desktop/ipc/index.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { final, callsWith, recordingProvider } = await import("./helpers/model-replies.js");
const { createDemoBackend } = await import("../site/demo/backend.js");

const messages = [
  "## Decide today",
  "- Confirm [private delivery](https://mail.google.com/mail/u/0/#inbox/abc123) at 10:45 · Checked 2027-03-12 08:00",
  "  Draft: Private fixture draft",
  "## Meeting prep", "- Review the supplier brief at 12:30 · Checked 2027-03-12 08:00",
  "## Waiting on others", "- None", "## Could not check", "- A calendar was unavailable.",
].join("\n");
const items = report => briefParts(report).filter(part => part.item);
const [original, meeting] = items(messages);
const id = await briefItemKey(null, original);
const next = await briefItemKey(null, meeting);
const path = join(CONFIG_DIR, "brief-decisions.json");
beforeEach(() => removeTree(CONFIG_DIR));

test("reordered items and later checks retain a decision, while a material change resurfaces the item", async () => {
  const refreshed = messages.replaceAll("2027-03-12 08:00", "2027-03-15 21:45")
    .replace("Confirm", "**Confirm**   ").replace("Private fixture draft", "Reworded suggestion")
    .replace("## Decide today", "## Decide today\n- Another item");
  assert.equal(await briefItemKey(null, items(refreshed)[1]), id);
  assert.notEqual(await briefItemKey("aaaa1111", original), id);
  assert.notEqual(await briefItemKey(null, { ...original, section: "Meeting prep" }), id);
  for (const replacement of [["10:45", "11:15"], ["abc123", "abc234"], ["Confirm", "Cancel"], ["2027-03-12", "2027-02-30"]]) {
    assert.notEqual(await briefItemKey(null, items(messages.replace(...replacement))[0]), id);
  }
  // A meeting without a check suffix still has a real identity.
  assert.notEqual(await briefItemKey(null, { item: "First" }), await briefItemKey(null, { item: "Second" }));
  assert.equal(items(messages).length, 2, "coverage warnings cannot be dismissed");
});

test("hide survives a later check and restart alongside legacy labels. Undo affects only that revision locally", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("network not allowed"); });
  let time = Date.parse("2027-03-12T08:00");
  const now = () => time;
  const store = createBriefDecisions({ now });
  const report = messages.replace("## Meeting prep", "## Meeting prep\n- Check the contract · Checked 2027-03-12 08:00");
  const keys = text => Promise.all(items(text).map(part => briefItemKey(null, part)));
  const [, contract] = await keys(report);
  const dismissed = await store.change(null, contract, "dismiss", "", null);
  const resolved = await store.change(null, next, "resolve", "", null);
  const hidden = await store.change(null, id, "hide", "", null);
  assert.equal(dismissed.action, "dismiss");
  assert.equal(resolved.action, "resolve");
  assert.deepEqual(hidden, { action: "dismiss", hideUntilChanged: true, until: null, revision: hidden.revision });
  for (const file of [path, path + ".bak"]) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /delivery|draft|abc123|google|supplier|contract|calendar|https|08:00/i);
    assert.equal(text.includes(id), false);
  }
  time += 100 * 86400_000;
  const restart = createBriefDecisions({ now });
  const checkedAgain = report.replaceAll("Checked 2027-03-12 08:00", "Checked 2027-06-20 09:00");
  const unchanged = await keys(checkedAgain);
  const saved = restart.status(null, unchanged);
  const legacy = { [contract]: dismissed, [next]: resolved };
  assert.deepEqual(saved, { [id]: hidden, ...legacy });
  assert.deepEqual(restart.status(null, [next]), { [next]: resolved });
  assert.deepEqual(unchanged.map(key => briefDecisionLabel(saved[key])), ["Hidden until changed", "Dismissed", "Resolved"]);
  assert.deepEqual(restart.status(null, await keys(checkedAgain.replace("10:45", "11:15"))), legacy);
  assert.deepEqual(restart.status(null, await keys(checkedAgain.replace("/u/0/", "/u/1/"))), legacy);
  assert.equal(await restart.change(null, id, "undo", "", hidden.revision), null);
  assert.deepEqual(store.status(null, unchanged), legacy);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(readJobs(), []);
});

test("owners stay separate and competing actions and obsolete undo requests are rejected by the lock", async () => {
  const owner = addJob({ kind: "bot", name: "Sky", prompt: "Check deliveries" });
  const a = createBriefDecisions(), b = createBriefDecisions();
  const attempts = await Promise.allSettled([a.change(null, id, "dismiss", "", null), b.change(null, id, "resolve", "", null)]);
  assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
  assert.match(attempts.find(attempt => attempt.status === "rejected").reason.message, /changed/);
  const current = a.status(null, [id])[id];
  assert.deepEqual(a.status(owner.id, [id]), {});
  const other = await b.change(owner.id, id, "dismiss", "", null);
  assert.deepEqual(a.status(owner.id, [id]), { [id]: other });
  await a.change(null, id, "undo", "", current.revision);
  const latest = await b.change(null, id, "resolve", "", null);
  await assert.rejects(() => a.change(null, id, "undo", "", current.revision), /changed/);
  assert.deepEqual(a.status(null, [id]), { [id]: latest });
  removeJob(owner.id);
  await assert.rejects(() => a.change(owner.id, id, "undo", "", other.revision), /bot/);
});

test("snooze wakes at the local time across DST, ignores expired rows on read and prunes on the next save", async () => {
  for (const [start, action, date, wake] of [
    ["2027-03-12T10:00", "today", "", "2027-03-12T13:00"],
    ["2027-03-12T23:55", "today", "", "2027-03-13T00:00"],
    ["2027-03-13T10:00", "tomorrow", "", "2027-03-14T08:00"],
    ["2027-11-06T10:00", "date", "2027-11-07", "2027-11-07T08:00"],
  ]) {
    let time = Date.parse(start);
    const now = () => time;
    const decision = await createBriefDecisions({ now }).change(null, id, action, date, null);
    assert.equal(decision.until, Date.parse(wake));
    time = decision.until - 1;
    const reopened = createBriefDecisions({ now });
    assert.deepEqual(reopened.status(null, [id]), { [id]: decision });
    time++;
    assert.deepEqual(reopened.status(null, [id]), {});
  }
  await createBriefDecisions({ now: () => Date.parse("2028-01-01T08:00") }).change(null, next, "resolve", "", null);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).items.length, 1);
  assert.equal(tomorrowLocal(Date.parse("2027-12-31T23:59")), "2028-01-01");
  for (const date of ["", "2027-02-29", "2026-10-01", "2027-1-09", "2027-04-31", "2099-00-00", "2027-12-12T00:00"]) {
    assert.throws(() => briefExpiry("date", date, Date.parse("2027-01-01T10:00")), /date/);
  }
});

test("the desktop contract and main guard the operation, item keys, batch size and owner", async () => {
  const channels = new Map();
  installAutomationHandlers({ handle: (name, action) => channels.set(name, action) });
  const call = (channel, ...args) => channels.get(channel)(...checkArguments(methodForChannel(channel), args));
  assert.throws(() => call("brief-status", null, Array(101).fill(id)), /Invalid/);
  assert.throws(() => call("brief-status", null, ["untrusted text"]), /Invalid/);
  assert.throws(() => call("brief-status", "not-a-bot", [id]), /Invalid/);
  assert.throws(() => call("brief-change", null, id, "send", "", null), /Invalid/);
  await assert.rejects(() => call("brief-change", null, "x".repeat(64), "dismiss", "", null), /Invalid/);
  await assert.rejects(() => call("brief-change", null, id, "tomorrow", "2028-01-01", null), /date/);
  await assert.rejects(() => call("brief-change", null, id, "hide", "2028-01-01", null), /date/);
  assert.equal(existsSync(path), false);
  const choice = await call("brief-change", null, id, "resolve", "", null);
  const hidden = await call("brief-change", null, next, "hide", "", null);
  assert.equal(hidden.action, "dismiss");
  assert.equal(hidden.hideUntilChanged, true);
  assert.deepEqual(call("brief-status", null, [id, next]), { [id]: choice, [next]: hidden });
});

test("a 6.4 edit preserves a follow-up's read-only scope without restoring a queued run", async () => {
  const { queueJobRun, setJobEnabled } = await import("../src/schedule.js");
  const owner = addJob({ kind: "bot", name: "Scout", prompt: "Read reports.", workspace });
  const task = { name: "Follow up", prompt: "Summarize the shipping report.", schedule: "at 2099-03-14 09:00",
    botId: owner.id, scope: FOLLOW_UP_SCOPE };
  const job = (await createJobFromDesktop(task, workspace)).jobs[0];
  queueJobRun(job.id);
  const { jobs } = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.doesNotMatch(JSON.stringify(jobs), /shipping report/);
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  const restored = findJob(job.id);
  assert.equal(restored.scope, FOLLOW_UP_SCOPE);
  assert.equal(restored.enabled, false);
  assert.equal(restored.next_run_at, null);
  assert.equal(restored.run_now_at, undefined);
  assert.equal(restored.pause_after_run, undefined);
  assert.equal(restored.ownerBotId, owner.id);
  assert.equal(jobRunMode(restored), "ask");
  assert.equal(setJobEnabled(job.id, true).recovered_paused, undefined);
  assert.equal(findJob(job.id).scope, FOLLOW_UP_SCOPE);
});

test("a follow-up is an editable local draft until saved. Its read-only scope survives edits and allow rules", async () => {
  const before = readJobs();
  const draft = briefFollowUp(original, Date.parse("2027-03-13T16:30"));
  assert.equal(draft.at, "2027-03-14T09:00");
  assert.match(draft.name, /^Check again later/);
  assert.doesNotMatch(draft.name, /https|Checked/);
  assert.match(draft.instructions, /context only/);
  assert.doesNotMatch(draft.instructions, /Private fixture draft|Checked/);
  assert.deepEqual(readJobs(), before);
  const task = { name: draft.name, prompt: draft.instructions, schedule: "at 2099-03-14 09:00", scope: FOLLOW_UP_SCOPE };
  const owner = addJob({ kind: "bot", name: "Scout", prompt: "Read reports.", workspace });
  const scheduled = await createJobFromDesktop({ ...task, botId: owner.id, approvalMode: "auto" }, workspace);
  const job = scheduled.jobs[0];
  assert.equal(job.scope, FOLLOW_UP_SCOPE);
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.equal(stored.briefFollowUps[0].id, job.id);
  assert.equal(JSON.stringify(stored.jobs).includes(job.id), false, "an older scheduler cannot run a follow-up");
  assert.equal(jobRunMode(findJob(job.id)), "ask");
  await jobActionFromDesktop(job.id, "edit", { ...task, prompt: "Try to modify a file.", scope: null });
  assert.equal(updateJob(job.id, { approvalMode: "auto" }).approval_mode, "ask");
  const file = join(workspace, "source.txt");
  writeFileSync(file, "preserved");
  for (const tool of ["edit_file", "graph_request"]) addApprovalRule({ tool, decision: "allow" });
  const provider = recordingProvider(callsWith("edit_file", { path: file, old_str: "preserved", new_str: "changed" }),
    callsWith("graph_request", { method: "POST", path: "/me/messages", body: { subject: "test" } }), final("Could not change anything."));
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall: provider.api }),
  });
  assert.equal(result.outcome, "Partial");
  assert.match(JSON.stringify(provider.sent[0].messages), /Leave the notebook and memory unchanged/);
  assert.match(JSON.stringify(provider.sent.at(-1).messages), /read-only/);
  assert.equal(readFileSync(file, "utf8"), "preserved");
  assert.doesNotMatch(result.reply, /Mail unconfigured|Calendar unconfigured/);
});

test("the demo simulates brief actions in memory only", async () => {
  const recording = { data: {}, scenarios: [], recordedAt: "2026-01-01T00:00:00Z" };
  const { api } = createDemoBackend(recording);
  const choice = await api.brief.change(null, id, "hide", "", null);
  assert.equal(briefDecisionLabel(choice), "Hidden until changed");
  assert.deepEqual(await api.brief.status(null, [id]), { [id]: choice });
  assert.deepEqual(await createDemoBackend(recording).api.brief.status(null, [id]), {});
  assert.equal(await api.brief.change(null, id, "undo", "", choice.revision), null);
  assert.equal(existsSync(path), false);
});
