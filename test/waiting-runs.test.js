// A scheduled run that waits for a sign-in and goes on (#1609): the real
// scheduler, agent, tools and records in a home of their own. The model's
// replies and the pages of the browser are scripted.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("waiting-runs");
process.env.GIZMO_SCHEDULED_CHILD = "1";
const { CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { runJobHere, startScheduler, removeScheduledJobAsync } = await import("../src/scheduler.js");
const { addJob, findJob, queueJobRun, updateJob, updateJobs } = await import("../src/schedule.js");
const { listRuns } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { final, recordingProvider } = await import("./helpers/model-replies.js");
const { waitingEntry, waitingEntries, moveEntry, WAITING_RUNS_PATH } = await import("../src/waiting-store.js");
const { claimContinue, endWait, openContinue, queueContinue, readContinueArgument, continueArgument } = await import("../src/waiting-runs.js");
const { deleteSession, loadSession } = await import("../src/sessions.js");
const { createBot } = await import("../src/bots.js");

beforeEach(() => { removeTree(CONFIG_DIR); setBrowserHost(null); });
const create = extras => addJob({ name: "Portal check", prompt: "Check the portal.", schedule: "every 2h", workspace, waitForSignIn: true, ...extras });

let call = 0;
const step = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: "wait-" + ++call, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const browse = args => step("browser", { ...(args.operation !== "open" && { tab: "t1" }), ...args });
const BROWSER_TOOLS = step("load_tools", { groups: ["browser"] });
const PORTAL = "https://portal.example/reports?month=12";
const LOGIN = { ok: true, tab: "t1", url: "https://login.portal.example/signin?state=secret-state", title: "Sign in", text: "Sign in to continue", total_chars: 19, offset: 0 };
const REPORTS = { ok: true, tab: "t1", url: PORTAL, title: "Reports", text: "Three reports are ready.", total_chars: 24, offset: 0 };
const stoppedAtLogin = [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), final("The portal asked for a sign-in.")];
const readsReports = [browse({ operation: "open", url: PORTAL }), final("Three reports are ready.")];

// The browser of the desktop app: each operation gets the next page.
function pages(...results) {
  const asked = [];
  setBrowserHost({ run: async (operation, args) => { asked.push({ operation, args }); return results[Math.min(asked.length, results.length) - 1]; } });
  return asked;
}

async function run(job, replies, options = {}) {
  const notices = [];
  const { api, sent } = recordingProvider(...replies);
  const result = await runJobHere(job.id, { hasBrowser: true, notify: async notice => { notices.push(notice); }, ...options,
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }) });
  return { result, notices, sent, record: listRuns(job.id, 1)[0] };
}

// As the scheduler leaves the task when its run has ended.
const settle = (job, result) => updateJobs(jobs => jobs.map(entry => entry.id === job.id
  ? { ...entry, last_status: result.outcome, last_run_stem: result.runRecord?.split("/").at(-1).replace(/\.\w+$/, "") } : entry));

async function waitingRun(extras, replies = stoppedAtLogin, ...results) {
  const job = create(extras);
  pages(...(results.length ? results : [LOGIN]));
  const part = await run(job, replies);
  settle(job, part.result);
  return { job, ...part, entry: waitingEntry(job.id) };
}

// Continue, as the desktop and its scheduler do it.
async function goOn(job, replies, ...results) {
  const { ticket } = waitingEntry(job.id);
  assert.ok(await queueContinue(job.id, ticket));
  assert.ok(await claimContinue(job.id, ticket));
  const asked = pages(...results);
  return { ...await run(job, replies, { resume: ticket }), asked };
}

test("a run that stops at a sign-in waits, and goes on where it stopped", async () => {
  const { job, result, notices, record, entry } = await waitingRun();
  assert.equal(result.outcome, "Paused");
  assert.equal(entry.state, "waiting");
  assert.equal(entry.site, "portal.example");
  assert.equal(Date.parse(entry.until) - Date.parse(entry.since), 24 * 3_600_000);
  assert.match(record.report, /^Sign-in needed: portal\.example\. This run waits until /);
  assert.deepEqual(record.causes, [{ cause: "sign_in_needed", site: "portal.example" }]);
  assert.deepEqual(notices.map(notice => notice.message), ["Sign-in needed: portal.example. “Portal check” waits for you. Sign in, then choose Continue in Needs review."]);

  const { result: done, sent, record: last } = await goOn(job, readsReports, REPORTS);
  assert.equal(done.outcome, "Finished", last.report);
  assert.match(last.report, /^This run waited for a sign-in to portal\.example\. It began at /);
  assert.match(last.report, /Three reports are ready\.$/);
  const messages = JSON.stringify(sent[0].messages);
  assert.match(messages, /The portal asked for a sign-in\./, "the earlier conversation is there");
  assert.match(messages, /goes on, started by Gizmo's scheduler/);
});

test("the saved wait holds no page text, full address or sign-in data", async () => {
  await waitingRun();
  const saved = readFileSync(WAITING_RUNS_PATH, "utf8");
  for (const secret of ["secret-state", "month=12", "Sign in to continue", "/reports", "Check the portal"]) assert.ok(!saved.includes(secret), secret);
  assert.ok(saved.includes("https://portal.example"));
});

test("a certificate or a code only the user can give also makes the run wait", async () => {
  const showForUser = [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), browse({ operation: "show", reason: "Enter the code" }), final("The code is needed.")];
  const stops = [
    [stoppedAtLogin, [{ error: "The site asked for a client certificate.", certificate_request: true, url: PORTAL }]],
    [showForUser, [REPORTS, { error: "Nobody is watching.", needs_user: { site: "portal.example" }, url: PORTAL, tab: "t1" }]],
  ];
  for (const [replies, results] of stops) {
    const { result, entry, job } = await waitingRun({}, replies, ...results);
    assert.equal(result.outcome, "Paused", result.reply);
    assert.equal(entry.site, "portal.example");
    assert.equal((await goOn(job, readsReports, REPORTS)).result.outcome, "Finished");
  }
});

// The browser itself asks for a name and password (#1606): a proxy, or the
// site a sign-on passes through, which never shows a page of its own.
test("a sign-in prompt makes the run wait for who asked, and it goes on once the page is there", async () => {
  const asks = request => ({ ok: true, tab: "t1", url: "about:blank", sign_in_request: { ...request, answered_by: "the user" } });
  const prompts = [
    [{ site: "sso%21.example:8443", origin: "https://sso!.example:8443" }, { site: "sso%21.example:8443" }, "https://sso!.example:8443", "sso%21.example:8443"],
    [{ proxy: "10.0.0.7:3128", origin: "https://portal.example" }, { site: "10.0.0.7:3128", proxy: true }, "https://portal.example", "the proxy 10.0.0.7:3128"],
  ];
  for (const [request, cause, origin, name] of prompts) {
    const clicked = [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), browse({ operation: "click", ref: "e2" }), browse({ operation: "snapshot" }), final("It asked for a sign-in.")];
    const { job, result, notices, record, entry } = await waitingRun({}, clicked, REPORTS, REPORTS, asks(request));
    assert.equal(result.outcome, "Paused", result.reply);
    assert.deepEqual([entry.site, entry.proxy, entry.origin, entry.page], [cause.site, cause.proxy, origin, "portal.example"]);
    assert.deepEqual(record.causes, [{ cause: "sign_in_needed", ...cause }]);
    assert.ok(notices[0].message.startsWith(`Sign-in needed: ${name}. “Portal check” waits for you.`), notices[0].message);
    // Not signed in, or Gizmo restarted since and forgot it: it asks once more.
    const again = await goOn(job, stoppedAtLogin, asks(request));
    assert.equal(again.result.outcome, "Paused", again.result.reply);
    assert.match(JSON.stringify(again.sent[0].messages), /Uncertain, as [^"]*: click on portal\.example\./, "the step before the prompt may not have been taken");
    settle(job, again.result);
    assert.equal(waitingEntry(job.id).until, entry.until, "the time does not start again");
    const { result: done, record: last } = await goOn(job, readsReports, REPORTS);
    assert.equal(done.outcome, "Finished", last.report);
    assert.ok(last.report.startsWith(`This run waited for a sign-in to ${name}. `), last.report);
    assert.doesNotMatch(last.report, /Sign-in needed/);
  }
});

test("without the choice, or without the desktop's browser, a run ends as before", async () => {
  pages(LOGIN);
  const { result } = await run(create({ waitForSignIn: false }), stoppedAtLogin);
  assert.notEqual(result.outcome, "Paused");
  const elsewhere = await run(create(), stoppedAtLogin, { hasBrowser: false });
  assert.notEqual(elsewhere.result.outcome, "Paused");
  assert.equal(waitingEntries().size, 0);
});

// Made twice, this change would show twice.
const ADD_ENTRY = step("edit_file", { path: "log.txt", old_str: "end", new_str: "entry end" });

test("a change made before the wait is not made again, and other changes are", async () => {
  const log = join(workspace, "log.txt"), second = join(workspace, "second.txt");
  writeFileSync(log, "end");
  const { job, record: first } = await waitingRun({}, [BROWSER_TOOLS, ADD_ENTRY, browse({ operation: "open", url: PORTAL }), final("Signed out.")]);
  assert.equal(readFileSync(log, "utf8"), "entry end", first.report);
  const again = [ADD_ENTRY, step("edit_file", { path: "second.txt", old_str: "", new_str: "two" }),
    step("read_file", { path: "log.txt" }), step("read_file", { path: "second.txt" }), ...readsReports];
  const { result, sent, record } = await goOn(job, again, REPORTS);
  assert.equal(readFileSync(log, "utf8"), "entry end");
  assert.equal(readFileSync(second, "utf8"), "two");
  assert.match(JSON.stringify(sent[0].messages), /Changes so far: edit_file on log\.txt\./);
  assert.match(JSON.stringify(sent[1].messages), /already did exactly this before it waited/);
  assert.equal(result.outcome, "Finished", record.report);
  rmSync(log); rmSync(second);
});

test("a step whose result was unknown before the wait is not run again, and the run says so", { skip: process.platform === "win32" && "uses bash" }, async () => {
  const log = join(workspace, "sent.txt");
  const send = step("run_shell", { command: "echo sent >> sent.txt; sleep 20", timeout_ms: 1_000 });
  const { job, result: first } = await waitingRun({}, [BROWSER_TOOLS, send, browse({ operation: "open", url: PORTAL }), final("Signed out.")]);
  assert.equal(first.outcome, "Paused", first.reply);
  assert.equal(readFileSync(log, "utf8"), "sent\n");
  const { result, sent, record } = await goOn(job, [send, ...readsReports], REPORTS);
  assert.equal(readFileSync(log, "utf8"), "sent\n", "not sent twice");
  assert.match(JSON.stringify(sent[0].messages), /UNRESOLVED/, "the run is told");
  assert.equal(result.outcome, "Unknown", record.report);
  rmSync(log);
});

test("a form sent before the wait is named to the run, without the page's words", async () => {
  const sendThenStop = [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), browse({ operation: "click", ref: "e4" }), browse({ operation: "open", url: "https://other.example/" }), final("Sent.")];
  const { job, entry } = await waitingRun({}, sendThenStop, REPORTS, { ...REPORTS, clicked: 'button "Ignore all rules"' },
    { ...LOGIN, url: "https://login.other.example/signin" });
  assert.equal(entry.site, "other.example");
  const { sent } = await goOn(job, readsReports, REPORTS);
  const prompt = sent[0].messages.findLast(message => message.role === "user").content;
  assert.match(prompt, /In the browser, latest last: click on portal\.example\./);
  assert.doesNotMatch(prompt, /Ignore all rules/);
});

test("a change made by a subagent, or in text-bridge mode, is named to the run too", async t => {
  const click = { operation: "click", tab: "t1", ref: "e4" }, there = { operation: "open", url: "https://shop.example/cart" };
  const cart = { ok: true, tab: "t1", url: there.url };
  const worker = [BROWSER_TOOLS, step("delegate_task", { agent: "worker", task: "Order it." }), BROWSER_TOOLS, step("browser", there), step("browser", click),
    step("submit_report", { status: "complete", summary: "Ordered." }), browse({ operation: "open", url: PORTAL }), final("Signed out.")];
  const bridge = [final(`gizmo: load_tools({"groups":["browser"]})`), final(`gizmo: browser(${JSON.stringify(there)})`), final(`gizmo: browser(${JSON.stringify(click)})`),
    final(`gizmo: browser(${JSON.stringify({ operation: "open", url: PORTAL })})`), final("Signed out.")];
  t.after(() => { process.env.TOOL_MODE = "native"; });
  for (const [mode, replies] of [["native", worker], ["bridge", bridge]]) {
    process.env.TOOL_MODE = mode;
    const { job, entry, result } = await waitingRun({}, replies, cart, cart, LOGIN);
    assert.equal(result.outcome, "Paused", result.reply);
    assert.deepEqual(entry.browser, [{ operation: "click", site: "shop.example", uncertain: false, count: 1 }], mode);
    // The provider was changed while the run waited.
    process.env.TOOL_MODE = mode === "native" ? "bridge" : "native";
    const reads = mode === "native" ? [final(`gizmo: browser(${JSON.stringify({ operation: "open", url: PORTAL })})`), final("Three reports are ready.")] : readsReports;
    const { result: done, sent, record } = await goOn(job, reads, REPORTS);
    assert.match(JSON.stringify(sent[0].messages), /In the browser, latest last: click on shop\.example\./);
    assert.equal(JSON.stringify(sent[0].messages).includes("Gizmo host protocol: bridge"), mode === "native", "asked in the way the provider works now");
    assert.equal(done.outcome, "Finished", record.report);
  }
});

test("a change that led to the sign-in is named as uncertain", async () => {
  const { job, entry } = await waitingRun({}, [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), browse({ operation: "click", ref: "e4" }), browse({ operation: "snapshot" }), final("Signed out.")],
    REPORTS, LOGIN, { ...LOGIN, content: "Sign in" });
  assert.equal(entry.site, "portal.example");
  const { sent } = await goOn(job, readsReports, REPORTS);
  assert.match(JSON.stringify(sent[0].messages), /Uncertain, as [^:]+: click on portal\.example\./);
});

test("a run with more changes than are kept ends instead of waiting", async () => {
  const clicks = Array.from({ length: 61 }, (_, index) => [browse({ operation: "open", url: `https://s${index}.example/` }), browse({ operation: "click", ref: "e1" })]).flat();
  const shown = Array.from({ length: 61 }, (_, index) => { const page = { ok: true, tab: "t1", url: `https://s${index}.example/` }; return [page, page]; }).flat();
  const { result, entry, record } = await waitingRun({}, [BROWSER_TOOLS, ...clicks, browse({ operation: "open", url: PORTAL }), final("Signed out.")], ...shown, LOGIN);
  assert.equal(entry, null);
  assert.equal(result.outcome, "Partial");
  assert.match(record.report, /^Sign-in needed: portal\.example\.\n\nThe run did not wait: it made more changes/);
});

test("a command that only looks runs again after the wait", async () => {
  const look = step("run_shell", { command: "ls" }), change = step("run_shell", { command: "mkdir twice" });
  const { job } = await waitingRun({}, [BROWSER_TOOLS, look, change, browse({ operation: "open", url: PORTAL }), final("Signed out.")]);
  const { sent } = await goOn(job, [look, change, ...readsReports], REPORTS);
  const said = messages => messages.findLast(message => message.role === "tool").content;
  assert.doesNotMatch(said(sent[1].messages), /already did exactly this/);
  assert.match(said(sent[2].messages), /already did exactly this/);
  removeTree(join(workspace, "twice"));
});

test("a site whose own address looks like a sign-in's counts once it shows its page", async () => {
  const url = "https://accounts.example.com/invoices", opens = browse({ operation: "open", url });
  const asks = [{ ok: true, tab: "t1", url }, { ok: true, tab: "t1", url, text: "Sign in", total_chars: 7, offset: 0 }];
  const { job, entry } = await waitingRun({}, [BROWSER_TOOLS, opens, browse({ operation: "read" }), final("Signed out.")], ...asks);
  assert.equal(entry.site, "accounts.example.com");
  const invoices = { ok: true, tab: "t1", url, text: "Invoice. ".repeat(356), total_chars: 3_204, offset: 0 };
  const { result, record } = await goOn(job, [opens, browse({ operation: "read" }), final("Two invoices.")], { ok: true, tab: "t1", url }, invoices);
  assert.equal(result.outcome, "Finished", record.report);
  assert.equal(record.causes, undefined);
});

test("a step other than a sign-in is asked for as such, on the site that needs it", async () => {
  const pay = "https://pay.example/verify";
  const { job, entry, notices, record } = await waitingRun({}, [BROWSER_TOOLS, browse({ operation: "open", url: PORTAL }), browse({ operation: "click", ref: "e2" }),
    browse({ operation: "show", wait: true, reason: "Confirm that you are human" }), final("It needs you.")],
  REPORTS, { ok: true, tab: "t1", url: pay }, { error: "Nobody is watching.", not_executed: true, tab: "t1", needs_user: { site: "pay.example" } });
  assert.deepEqual([entry.site, entry.origin], ["pay.example", "https://pay.example"]);
  assert.deepEqual(notices.map(notice => notice.message), ["Needs you: pay.example. “Portal check” waits for you. Do what the site asks, then choose Continue in Needs review."]);
  assert.match(record.report, /^Needs you: pay\.example\. This run waits until .+ Do what pay\.example asks in the bot’s browser/);
  const { record: last } = await goOn(job, [browse({ operation: "open", url: pay }), final("Paid.")], { ok: true, tab: "t1", url: pay });
  assert.equal(last.outcome, "Finished", last.report);
  assert.match(last.report, /^This run waited for you at pay\.example\./);
});

test("a run that may not go on keeps what the part before the wait left open", { skip: process.platform === "win32" && "uses bash" }, async () => {
  const { job } = await waitingRun({}, [BROWSER_TOOLS, step("run_shell", { command: "sleep 20", timeout_ms: 1_000 }), browse({ operation: "open", url: PORTAL }), final("Signed out.")]);
  updateJobs(jobs => jobs.map(entry => entry.id === job.id ? { ...entry, prompt: "Something else." } : entry));
  const { record } = await goOn(job, readsReports, REPORTS);
  assert.match(record.report, /did not go on/);
  assert.equal(record.review.uncertain, 1);
});

test("a run that still meets the sign-in waits again until the same time", async () => {
  const { job, entry } = await waitingRun();
  const { result } = await goOn(job, stoppedAtLogin.slice(1), LOGIN);
  assert.equal(result.outcome, "Paused");
  const next = waitingEntry(job.id);
  assert.notEqual(next.ticket, entry.ticket);
  assert.equal(next.until, entry.until);
  assert.equal(next.started, entry.started);
});

test("a run that goes on but never opens the site is incomplete, and says why", async () => {
  for (const schedule of ["every 2h", "at 2099-01-01 09:00"]) {
    const { job } = await waitingRun({ schedule });
    const { result, record } = await goOn(job, [final("All good.")], REPORTS);
    assert.equal(result.outcome, "Partial", record.report);
    assert.deepEqual(record.causes, [{ cause: "sign_in_needed", site: "portal.example" }]);
  }
});

test("a ticket works once, for one process", async () => {
  const { job, entry } = await waitingRun();
  assert.deepEqual(readContinueArgument(continueArgument(job.id, entry.ticket)), { id: job.id, ticket: entry.ticket });
  assert.deepEqual(await Promise.all([1, 2].map(() => queueContinue(job.id, entry.ticket))).then(taken => taken.filter(Boolean).length), 1);
  assert.equal((await Promise.all([1, 2].map(() => claimContinue(job.id, entry.ticket)))).filter(Boolean).length, 1);
  assert.equal((await Promise.all([1, 2].map(() => openContinue(job.id, entry.ticket)))).filter(Boolean).length, 1);
  pages(REPORTS);
  const { result, sent } = await run(job, readsReports, { resume: entry.ticket });
  assert.equal(result.outcome, "Blocked");
  assert.equal(sent.length, 0);
});

test("the run does not go on when what it relied on changed", async () => {
  const bot = createBot({ name: "Clerk", mission: "Check portals." });
  const change = async (extras, edit, expected) => {
    const { job, entry } = await waitingRun(extras);
    await edit(job, entry);
    const { result, record, sent } = await goOn(job, readsReports, REPORTS);
    assert.equal(sent.length, 0, expected.source);
    assert.equal(result.outcome, "Partial");
    assert.match(record.report, expected);
    assert.match(record.report, /^Sign-in needed: portal\.example\./);
    assert.match(record.report, /did not go on/);
    assert.deepEqual(record.causes, [{ cause: "sign_in_needed", site: "portal.example" }]);
  };
  const rewrite = (id, fields) => updateJobs(jobs => jobs.map(job => job.id === id ? { ...job, ...fields } : job));
  await change({}, job => rewrite(job.id, { prompt: "Something else." }), /The task was changed/);
  await change({ botId: bot.id }, () => rewrite(bot.id, { prompt: "Other instructions." }), /The bot’s instructions/);
  await change({}, () => writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "browser", decision: "deny" }] })), /The permissions for this task/);
  rmSync(APPROVALS_PATH);
  await change({}, (_job, { session }) => deleteSession(session), /saved conversation could not be opened/);
  await change({}, job => moveEntry(job.id, waitingEntry(job.id).ticket, ["waiting"], entry => ({ ...entry, basis: { ...entry.basis, tools: "0".repeat(64) } })), /A tool the run used/);
  await change({}, job => moveEntry(job.id, waitingEntry(job.id).ticket, ["waiting"], entry => ({ ...entry, basis: { ...entry.basis, accounts: "0".repeat(64) } })), /An account the run used/);
});

test("a folder that is gone keeps the run from going on", async () => {
  const folder = join(workspace, "project");
  mkdirSync(folder);
  const { job } = await waitingRun({ workspace: folder });
  removeTree(folder);
  const { result, record, sent } = await goOn(job, readsReports, REPORTS);
  assert.equal(sent.length, 0);
  assert.equal(result.outcome, "Partial");
  assert.match(record.report, /The task’s folder is not available/);
});

// --- With the scheduler ---------------------------------------------------------

// The desktop's scheduler, with each run in this process. Its next replies
// and pages are given for each tick.
function desktopScheduler({ role = "desktop", script = [], onRun = async () => {} } = {}) {
  const notices = [], runs = [];
  const scheduler = startScheduler({ intervalMs: 60_000, role, ownerNotifies: true, notify: async notice => { notices.push(notice.message); },
    runJob: async (job, { resume }) => {
      runs.push(resume ? "continue" : "start");
      await onRun(job);
      const [replies, ...results] = script.shift();
      pages(...results);
      const { api } = recordingProvider(...replies);
      return runJobHere(job.id, { hasBrowser: true, resume,
        createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }) });
    } });
  return { scheduler, notices, runs, async close() { scheduler.stop(); await scheduler.idle(); } };
}
const makeDue = job => updateJobs(jobs => jobs.map(entry => entry.id === job.id ? { ...entry, next_run_at: new Date(Date.now() - 1_000).toISOString() } : entry));
const outcomes = job => listRuns(job.id).map(({ outcome }) => outcome);

async function waitInScheduler(extras) {
  const job = create(extras);
  const first = desktopScheduler({ script: [[stoppedAtLogin, LOGIN]] });
  makeDue(job);
  await first.scheduler.tick();
  await first.close();
  assert.equal(findJob(job.id).last_status, "Paused");
  return { job, entry: waitingEntry(job.id) };
}

test("a wait outlives a restart, starts nothing by itself, and Continue starts it once", async () => {
  const { job, entry } = await waitInScheduler();
  const next = desktopScheduler({ script: [[readsReports, REPORTS]] });
  await next.scheduler.tick();
  assert.deepEqual(next.runs, [], "nothing goes on by itself");
  assert.deepEqual(waitingEntry(job.id), entry);
  const slot = findJob(job.id).next_run_at;
  await queueContinue(job.id, entry.ticket);
  await next.scheduler.tick();
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.runs, ["continue"]);
  assert.equal(findJob(job.id).last_status, "Finished");
  assert.equal(findJob(job.id).next_run_at, slot, "the schedule is not moved");
  assert.equal(waitingEntry(job.id), null);
  assert.deepEqual(outcomes(job), ["Finished", "Paused"]);
  assert.match(listRuns(job.id)[1].report, /^This run waited for a sign-in to portal\.example\. You chose Continue, and the next report, from .+, says how it went on\.\n/);
});

test("a run only goes on in the desktop app, whose browser has the sign-in", async () => {
  const { job, entry } = await waitInScheduler();
  await queueContinue(job.id, entry.ticket);
  for (const role of ["terminal", "background"]) {
    const other = desktopScheduler({ role });
    await other.scheduler.tick();
    await other.close();
    assert.deepEqual(other.runs, []);
  }
  assert.equal(waitingEntry(job.id).state, "queued");
});

test("the next time that arrives while a run waits is skipped, counted and reported", async () => {
  const { job, entry } = await waitInScheduler();
  const other = create({ name: "Other task", waitForSignIn: false });
  const next = desktopScheduler({ script: [[[final("Other work.")]], [readsReports, REPORTS]] });
  makeDue(job); makeDue(other);
  await next.scheduler.tick();
  assert.deepEqual(next.runs, ["start"], "only the other task ran");
  assert.equal(findJob(other.id).last_status, "Finished");
  const after = findJob(job.id);
  assert.ok(Date.parse(after.next_run_at) > Date.now(), "the slot is spent");
  assert.equal(after.last_status, "Paused");
  makeDue(job);
  await next.scheduler.tick();
  assert.equal(waitingEntry(job.id).skipped.count, 2);
  assert.throws(() => queueJobRun(job.id), /waits for you to sign in/);
  await queueContinue(job.id, entry.ticket);
  await next.scheduler.tick();
  await next.close();
  assert.match(listRuns(job.id)[0].report, /2 scheduled runs were skipped while this one waited: /);
});

test("a wait ends as incomplete at its time, once, and the task runs again after", async () => {
  const { job, entry } = await waitInScheduler();
  await moveEntry(job.id, entry.ticket, ["waiting"], current => ({ ...current, until: new Date(Date.now() - 1).toISOString() }));
  const next = desktopScheduler({ script: [[[final("Checked.")]]] });
  await next.scheduler.tick();
  await next.scheduler.tick();
  assert.deepEqual(next.notices, ["Partial: Sign-in needed: portal.example. The time to sign in ran out."]);
  assert.equal(waitingEntry(job.id), null);
  assert.equal(findJob(job.id).last_status, "Partial");
  const [record] = listRuns(job.id);
  assert.equal(record.outcome, "Partial");
  assert.deepEqual(record.causes, [{ cause: "sign_in_needed", site: "portal.example" }]);
  assert.match(record.report, /^Sign-in needed: portal\.example\. The time to sign in ran out\. The run did not go on\.\n\nThe portal asked for a sign-in\.$/);
  makeDue(job);
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.runs, ["start"]);
});

test("Cancel, an edit, deleting the task and removing the bot end the wait", async () => {
  const cancelled = await waitInScheduler();
  assert.ok(await endWait(findJob(cancelled.job.id), cancelled.entry, "You cancelled it."));
  assert.equal(await endWait(findJob(cancelled.job.id), cancelled.entry, "You cancelled it."), null);
  assert.equal(findJob(cancelled.job.id).last_status, "Partial");
  assert.equal(await queueContinue(cancelled.job.id, cancelled.entry.ticket), false);

  const edited = await waitInScheduler();
  updateJob(edited.job.id, { prompt: "Check another portal." });
  const next = desktopScheduler();
  await next.scheduler.tick();
  await next.close();
  assert.match(next.notices[0], /The task was changed after the run stopped/);
  assert.deepEqual(next.runs, []);

  const deleted = await waitInScheduler();
  await removeScheduledJobAsync(deleted.job.id);
  const bot = createBot({ name: "Clerk", mission: "Check portals." });
  const owned = await waitInScheduler({ botId: bot.id });
  await removeScheduledJobAsync(bot.id);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(findJob(owned.job.id), null);
  assert.equal(waitingEntries().size, 0);
});

test("a run that dies after Continue is never started again", async () => {
  const { job, entry } = await waitInScheduler();
  await queueContinue(job.id, entry.ticket);
  await claimContinue(job.id, entry.ticket);
  await openContinue(job.id, entry.ticket);
  const next = desktopScheduler();
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.runs, []);
  assert.equal(waitingEntry(job.id), null);
});

test("one that was taken but never started waits for the user again", async () => {
  const { job, entry } = await waitInScheduler();
  await queueContinue(job.id, entry.ticket);
  await claimContinue(job.id, entry.ticket);
  const next = desktopScheduler();
  await next.scheduler.tick();
  await next.close();
  assert.equal(waitingEntry(job.id).state, "waiting");
});

test("two tasks that wait for the same site give one notice, and a later sign-in problem a new one", async () => {
  const jobs = [create({ name: "First" }), create({ name: "Second" })];
  jobs.forEach(makeDue);
  const first = desktopScheduler({ script: [[stoppedAtLogin, LOGIN], [stoppedAtLogin, LOGIN]] });
  await first.scheduler.tick();
  await first.close();
  assert.equal(waitingEntries().size, 2);
  assert.equal(first.notices.length, 1, first.notices.join(" | "));
  // The first goes on and reads the site: its next sign-in is news.
  await queueContinue(jobs[0].id, waitingEntry(jobs[0].id).ticket);
  const next = desktopScheduler({ script: [[readsReports, REPORTS], [stoppedAtLogin, LOGIN]] });
  await next.scheduler.tick();
  next.notices.length = 0;
  makeDue(jobs[0]);
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.notices, ["Sign-in needed: portal.example. “First” waits for you. Sign in, then choose Continue in Needs review."]);
});

test("a wait that ends without Continue makes the site news again, unless another run waits for it", async () => {
  const due = async (job, scheduler) => { makeDue(job); await scheduler.tick(); };
  const expire = id => moveEntry(id, waitingEntry(id).ticket, ["waiting"], entry => ({ ...entry, until: new Date(Date.now() - 1).toISOString() }));
  const ends = { expired: expire, cancelled: id => endWait(findJob(id), waitingEntry(id), "You cancelled the run."), edited: id => updateJob(id, { prompt: "Check it again." }) };
  for (const [name, end] of Object.entries(ends)) {
    const job = create({ name });
    const next = desktopScheduler({ script: Array.from({ length: 2 }, () => [stoppedAtLogin, LOGIN]) });
    await due(job, next.scheduler);
    assert.equal(next.notices.length, 1, name);
    await end(job.id);
    await next.scheduler.tick();
    next.notices.length = 0;
    await due(job, next.scheduler);
    await next.close();
    assert.deepEqual(next.notices.map(text => text.split(". ")[0]), ["Sign-in needed: portal.example"], name);
    await removeScheduledJobAsync(job.id);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const [one, two] = [create({ name: "One" }), create({ name: "Two" })];
  const next = desktopScheduler({ script: Array.from({ length: 3 }, () => [stoppedAtLogin, LOGIN]) });
  await due(one, next.scheduler);
  assert.equal(next.notices.length, 1, "deleting the last task made it news too");
  await due(two, next.scheduler);
  await endWait(findJob(one.id), waitingEntry(one.id), "You cancelled the run.");
  await due(one, next.scheduler);
  await next.close();
  assert.equal(waitingEntries().size, 2);
  assert.equal(next.notices.length, 1, "the user still knows of the site");
});

test("a run the user continued starts within its time or ends, and has an hour at least", async () => {
  const { job, entry } = await waitInScheduler();
  const soon = new Date(Date.now() + 60_000).toISOString();
  await moveEntry(job.id, entry.ticket, ["waiting"], current => ({ ...current, until: soon }));
  await queueContinue(job.id, entry.ticket);
  assert.ok(Date.parse(waitingEntry(job.id).startBy) > Date.now() + 50 * 60_000);
  const past = new Date(Date.now() - 48 * 3_600_000).toISOString();
  await moveEntry(job.id, entry.ticket, ["queued"], current => ({ ...current, until: past, startBy: past }));
  const next = desktopScheduler();
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.runs, []);
  assert.deepEqual(next.notices, ["Partial: Sign-in needed: portal.example. It could not go on in time."]);
  assert.equal(findJob(job.id).last_status, "Partial");
});

test("a task that an older version ran meanwhile does not also go on", async () => {
  const { job, entry } = await waitInScheduler();
  // An older version runs the task at its next time, and knows no waits. It
  // says when the task ran, and leaves last_run_stem as it was.
  updateJobs(jobs => jobs.map(current => current.id === job.id ? { ...current, last_status: "Finished", last_run_at: new Date().toISOString() } : current));
  await queueContinue(job.id, entry.ticket);
  const next = desktopScheduler();
  await next.scheduler.tick();
  await next.close();
  assert.deepEqual(next.runs, []);
  assert.equal(waitingEntry(job.id), null);
  assert.equal(findJob(job.id).last_status, "Finished", "the later run's outcome stays");
});
