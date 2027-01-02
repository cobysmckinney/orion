// Runs that wait for a sign-in, in the desktop app (#1609): Needs review, the
// task's choice, Continue and Cancel, and two processes at once.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { markup } from "./fixtures/renderer-components.js";

const { workspace, home } = agentFixture("waiting-runs-desktop");
const { BROWSER_PROFILE_DIR, CONFIG_DIR } = await import("../src/constants.js");
const { addJob, findJob, readJobs, updateJobs, convertJobToBot } = await import("../src/schedule.js");
const { writeRunRecord, runStem, readRun } = await import("../src/run-records.js");
const { startScheduler } = await import("../src/scheduler.js");
const { newEntry, startWaiting, taskBasis, botBasis, ownerJob, queueContinue, claimContinue, digest } = await import("../src/waiting-runs.js");
const { moveEntry, waitingEntry, waitingEntries } = await import("../src/waiting-store.js");
const { waitingRows, decideWaiting, endChangedWaits, waitingEvent } = await import("../src/desktop/waiting-runs.js");
const { reviewList } = await import("../src/desktop/run-review.js");
const { createJobFromDesktop, jobActionFromDesktop, scheduleView } = await import("../src/desktop/data.js");
const { createBot } = await import("../src/bots.js");
const { installAutomationHandlers } = await import("../src/desktop/automation-handlers.js");
const { windowsSystemTool } = await import("../src/windows-system.js");
const { BRIEF_SCOPE } = await import("../src/daily-brief.js");
const { reportSite } = await import("../src/sign-in-notices.js");
const { TaskEditor } = await import("../src/desktop/renderer/BotEditor.jsx");
const { ReviewPage } = await import("../src/desktop/renderer/ReviewPage.jsx");
const { botStatus } = await import("../src/desktop/renderer/bots-view.js");
const { setClearsOnQuit } = await import("../src/browser/clear-on-quit.js");
const { createBrowserProfiles } = await import("../src/desktop/browser-profiles.js");
const { borrowProfile } = await import("../src/browser/profile-owner.js");

beforeEach(() => removeTree(CONFIG_DIR));

const started = "2026-12-30T10:00:00.000Z";
async function waitingTask(fields) {
  const job = addJob({ name: "Portal check", prompt: "Check it.", schedule: "every 2h", workspace, waitForSignIn: true, ...fields });
  const stem = runStem(started);
  updateJobs(jobs => jobs.map(entry => entry.id === job.id ? { ...entry, last_status: "Paused", last_run_at: started, last_run_stem: stem } : entry));
  const saved = findJob(job.id);
  await startWaiting(saved, newEntry({ stem, ran: started, started, site: "portal.example", origin: "https://portal.example", session: "saved", used: { tools: [], accounts: [] },
    basis: { task: taskBasis(saved), bot: botBasis(ownerJob(saved, readJobs())), approvals: digest(1), allowed: [], tools: digest(1), accounts: digest(1) }, done: [], earlier: {} }));
  writeRunRecord(saved, { started, finished: started, outcome: "Paused", reply: "The portal asked for a sign-in.", errors: [], causes: [{ cause: "sign_in_needed", site: "portal.example" }] });
  return { job: saved, stem, entry: waitingEntry(job.id) };
}
// The desktop's scheduler holds the lock; its own runs are not started here.
async function withScheduler(t, role = "desktop") {
  const scheduler = startScheduler({ intervalMs: 60_000, role, runJob: async () => ({ outcome: "Finished" }) });
  await scheduler.tick();
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
}

test("Needs review lists the waiting run by its site, apart from the issues", async () => {
  const bot = createBot({ name: "Clerk", mission: "Check portals." });
  const { job, entry } = await waitingTask({ botId: bot.id });
  const { items, waiting } = await reviewList();
  assert.deepEqual(items, []);
  const [row] = waiting;
  assert.deepEqual([row.id, row.ticket, row.task, row.owner, row.bot, row.site, row.origin, row.state, row.skipped],
    [job.id, entry.ticket, "Portal check", bot.id, "Clerk", "portal.example", "https://portal.example", "waiting", 0]);
  assert.equal(row.until, Date.parse(entry.until));
  const page = markup(ReviewPage, { review: { data: { items: [], unreadable: 0, waiting: [{ ...row, skipped: 2 }] }, openSite() {}, reload() {} }, handlers: {} });
  assert.match(page, /Waiting now/);
  assert.match(page, /Sign-in needed: <bdi>portal\.example<\/bdi>/);
  assert.match(page, /ends as incomplete at /);
  assert.match(page, /2 scheduled runs skipped since/);
  for (const label of ["Open browser", "Continue", "Cancel run"]) assert.ok(page.includes(`aria-label="${label}: Portal check"`), label);
  assert.match(page, /<section aria-label="Waiting now">/);
  assert.doesNotMatch(page, /caught up/);
  assert.match(page, /Sign in to the site in Clerk’s browser/);
  await moveEntry(job.id, entry.ticket, ["waiting"], current => ({ ...current, site: "10.0.0.7:3128", proxy: true }));
  const behind = markup(ReviewPage, { review: { data: { items: [], unreadable: 0, waiting: waitingRows() }, openSite() {}, reload() {} }, handlers: {} });
  assert.match(behind, /Sign-in needed: the proxy <bdi>10\.0\.0\.7:3128<\/bdi>/);
  assert.match(behind, /Sign in to the proxy in Clerk’s browser/);
  assert.deepEqual(waitingEvent(job, entry), { type: "open-waiting", jobId: job.id, ticket: entry.ticket });
  const view = scheduleView().jobs[0];
  assert.equal(botStatus(view).label, "Waiting for you");
});

test("a run that needs something else than a sign-in says so, and nothing waiting is no landmark", async () => {
  const { job, entry } = await waitingTask();
  await moveEntry(job.id, entry.ticket, ["waiting"], current => ({ ...current, cause: "needs_user" }));
  const list = waiting => markup(ReviewPage, { review: { data: { items: [], unreadable: 0, waiting }, openSite() {}, reload() {} }, handlers: {} });
  const page = list(waitingRows());
  assert.match(page, /Needs you: <bdi>portal\.example<\/bdi>/);
  assert.match(page, /Do what the site asks in Gizmo’s browser, then choose Continue/);
  assert.doesNotMatch(page, /Sign-in needed|sign-in/);
  assert.doesNotMatch(list([]), /Waiting now/);
});

test("sign-ins set to go when Gizmo quits go although a run waits for one; it keeps waiting and says so (#1607)", async () => {
  const { job, entry } = await waitingTask();
  const page = () => markup(ReviewPage, { review: { data: { items: [], unreadable: 0, waiting: waitingRows() }, openSite() {}, reload() {} }, handlers: {} });
  assert.equal(waitingRows()[0].clearsOnQuit, false);
  assert.doesNotMatch(page(), /clears its sign-ins/);
  await setClearsOnQuit(null, true);
  assert.equal(waitingRows()[0].clearsOnQuit, true);
  assert.match(page(), /This browser clears its sign-ins when Gizmo quits\. If you quit before the run goes on, sign in again\./);
  // The user signed in, then quit before the run went on.
  mkdirSync(BROWSER_PROFILE_DIR, { recursive: true });
  writeFileSync(join(BROWSER_PROFILE_DIR, "Cookies"), "session");
  await createBrowserProfiles({ root: BROWSER_PROFILE_DIR, visits: {}, claim() {}, borrow: work => borrowProfile(BROWSER_PROFILE_DIR, work), open: assert.fail }).clearAtQuit();
  assert.equal(existsSync(join(BROWSER_PROFILE_DIR, "Cookies")), false);
  assert.deepEqual(waitingEntry(job.id), entry);
});

test("Use home folder ends the wait at once, and Keep this folder leaves it", async () => {
  const SYSTEM = process.platform === "win32" ? dirname(windowsSystemTool("reg.exe")) : "/";
  const handlers = {};
  installAutomationHandlers({ handle: (name, run) => { handlers[name] = run; }, chats: { folderChange: () => ({}) }, specialties: { view: view => view, saved() {}, cancel() {} }, withBackground: view => view });
  const bot = createBot({ name: "Clerk", mission: "Check portals.", workspace: SYSTEM });
  const tasks = [[(await waitingTask({ workspace: SYSTEM })), "schedule-action"], [(await waitingTask({ botId: bot.id })), "bot-action"]];
  for (const [{ job, stem, entry }, action] of tasks) {
    const id = job.ownerBotId ?? job.id;
    assert.equal(job.workspace, SYSTEM);
    await handlers[action](id, "keep-folder", SYSTEM);
    assert.deepEqual(waitingEntry(job.id), entry, "keeping it changes nothing the run relied on");
    await queueContinue(job.id, entry.ticket);
    await handlers[action](id, "home-folder", SYSTEM);
    assert.equal(findJob(job.id).workspace, home);
    assert.equal(waitingEntry(job.id), null, "also one that was about to go on");
    assert.equal(findJob(job.id).last_status, "Partial");
    assert.match(readRun(job.id, stem).report, /^Sign-in needed: portal\.example\. The (task was|bot’s instructions, folder, browser or permissions were) changed/);
  }
});

test("a run that is going on keeps its folder", async () => {
  const SYSTEM = process.platform === "win32" ? dirname(windowsSystemTool("reg.exe")) : "/";
  const { job, entry } = await waitingTask({ workspace: SYSTEM });
  await queueContinue(job.id, entry.ticket);
  await claimContinue(job.id, entry.ticket);
  updateJobs(jobs => jobs.map(item => item.id === job.id ? { ...item, last_status: "running" } : item));
  await assert.rejects(jobActionFromDesktop(job.id, "home-folder", SYSTEM), /Portal check is running\. Try again when the run ends/);
  assert.equal(findJob(job.id).workspace, SYSTEM);
});

test("Continue queues the run for this app's scheduler and lets the site be news again", async t => {
  const { job, entry } = await waitingTask();
  assert.equal(await reportSite("portal.example", null, async () => {}), true);
  assert.equal(await reportSite("portal.example", null, async () => {}), false);
  let ticks = 0;
  await assert.rejects(decideWaiting(job.id, entry.ticket, "continue", () => { ticks++; }), /Another Gizmo runs your scheduled tasks/);
  assert.equal(waitingEntry(job.id).state, "waiting", "nothing is lost");
  await withScheduler(t);
  assert.deepEqual(await decideWaiting(job.id, entry.ticket, "continue", () => { ticks++; }), { ended: null });
  assert.equal(ticks, 1);
  assert.equal(waitingEntry(job.id).state, "queued");
  await assert.rejects(decideWaiting(job.id, entry.ticket, "continue", () => { ticks++; }), /no longer waiting/);
  await assert.rejects(decideWaiting(job.id, randomUUID(), "cancel", () => {}), /no longer waiting/);
  assert.equal(await reportSite("portal.example", null, async () => {}), true);
});

test("Cancel ends the run as incomplete and lists it as an issue", async () => {
  const { job, stem, entry } = await waitingTask();
  assert.deepEqual(await decideWaiting(job.id, entry.ticket, "cancel", () => assert.fail("nothing starts")), { ended: "You cancelled the run." });
  const run = readRun(job.id, stem);
  assert.equal(run.outcome, "Partial");
  assert.match(run.report, /^Sign-in needed: portal\.example\. You cancelled the run\. The run did not go on\.\n\nThe portal asked for a sign-in\.$/);
  const { items, waiting } = await reviewList();
  assert.equal(waiting, undefined);
  assert.equal(items.length, 1);
});

test("a task changed since does not go on, and editing it ends the wait at once", async t => {
  await withScheduler(t);
  const first = await waitingTask();
  updateJobs(jobs => jobs.map(job => job.id === first.job.id ? { ...job, prompt: "Else." } : job));
  assert.deepEqual(await decideWaiting(first.job.id, first.entry.ticket, "continue", () => assert.fail("nothing starts")), { ended: "The task was changed after the run stopped." });
  const second = await waitingTask({ name: "Second" });
  await jobActionFromDesktop(second.job.id, "edit", { name: "Second", schedule: "every 2h", prompt: "Check it.", waitForSignIn: false });
  await endChangedWaits();
  assert.equal(waitingEntries().size, 0);
  const third = await waitingTask({ name: "Third" });
  await jobActionFromDesktop(third.job.id, "edit", { name: "Third", schedule: "every 2h", prompt: "Check it.", waitForSignIn: true });
  await endChangedWaits();
  assert.equal(waitingEntries().size, 1, "saving it unchanged is no change");
  convertJobToBot(third.job.id);
  await endChangedWaits();
  assert.equal(waitingEntries().size, 0);
  assert.equal(findJob(third.job.id).wait_for_sign_in, undefined);
});

test("the choice is off unless it is made, saved per task, and refused where it cannot work", async () => {
  const fields = { name: "Portal", schedule: "every 2h", prompt: "Check it." };
  await createJobFromDesktop(fields, workspace);
  await createJobFromDesktop({ ...fields, name: "Waits", waitForSignIn: true }, workspace);
  assert.deepEqual(readJobs().map(job => job.wait_for_sign_in), [undefined, true]);
  const views = scheduleView().jobs;
  assert.deepEqual(views.map(job => job.waitForSignIn), [false, true]);
  await jobActionFromDesktop(readJobs()[1].id, "edit", { ...fields, name: "Waits", waitForSignIn: false });
  assert.equal(readJobs()[1].wait_for_sign_in, undefined);
  await assert.rejects(createJobFromDesktop({ ...fields, waitForSignIn: "yes" }, workspace), /Invalid choice/);
  await assert.rejects(createJobFromDesktop({ ...fields, scope: BRIEF_SCOPE, briefSource: "microsoft", waitForSignIn: true }, workspace), /can’t wait/);

  const owner = { id: "main", name: "Gizmo" }, host = { scheduler: { running: true, here: true, role: "desktop" } };
  const input = html => /<input[^>]*id="task-wait-sign-in"[^>]*>/.exec(html)[0];
  const editor = markup(TaskEditor, { entry: { type: "task", item: views[1] }, owner, host });
  assert.match(input(editor), /checked/);
  assert.match(editor, /up to 24 hours.*Works only while the Gizmo app runs your tasks\./);
  assert.doesNotMatch(input(markup(TaskEditor, { owner, host })), /checked|disabled/);
  assert.match(markup(TaskEditor, { owner, host: { scheduler: { running: true, here: false, role: "background" } } }), /without its browser, so runs won’t wait/);
  const mission = markup(TaskEditor, { entry: { type: "bot", id: "b", item: { id: "b", name: "B", mission: "M", schedule: null } }, owner, host });
  assert.match(input(mission), /disabled/);
  assert.match(mission, /Not available for a bot’s own instructions/);
});

test("of two processes, one takes the continued run", async t => {
  const { job, entry } = await waitingTask();
  await queueContinue(job.id, entry.ticket);
  await claimContinue(job.id, entry.ticket);
  const script = fileURLToPath(new URL("./helpers/take-waiting-run.js", import.meta.url));
  const children = [1, 2, 3].map(() => fork(script, [], { stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: [] }));
  t.after(() => children.forEach(child => child.kill()));
  await Promise.all(children.map(child => once(child, "message")));
  const answers = children.map(child => once(child, "message"));
  for (const child of children) child.send({ id: job.id, ticket: entry.ticket });
  const taken = (await Promise.all(answers)).map(([answer]) => answer.taken);
  assert.equal(taken.filter(Boolean).length, 1);
});
