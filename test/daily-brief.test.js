// Real scheduler, frame dispatcher and report store in a disposable profile.
// The model, browser host and Microsoft 365 transport are all offline.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("daily-brief");
process.env.ORION_SCHEDULED_CHILD = "1";
const { APPROVALS_PATH, CONFIG_DIR, CONFIG_PATH, SCHEDULE_PATH } = await import("../src/constants.js");
const { BRIEF_REQUEST, BRIEF_SCOPE, INBOX_REQUEST, MAIL_ONLY, MAIL_AND_CALENDAR, briefFields } = await import("../src/daily-brief.js");
const { createBriefingRun } = await import("../src/briefing-run.js");
const { sharedGraphConnection } = await import("../src/graph/connection.js");
const { cloudNamed } = await import("../src/graph/clouds.js");
const { addJob, findJob, readJobs, jobRunMode, updateJob } = await import("../src/schedule.js");
const { updateBot } = await import("../src/bots.js");
const { runJobHere } = await import("../src/scheduler.js");
const { addApprovalRule } = await import("../src/approvals.js");
const { lastRun } = await import("../src/run-records.js");
const { needsReview } = await import("../src/run-outcome.js");
const { taskHistory } = await import("../src/task-continuity.js");
const { observeTask } = await import("../src/task-observations.js");
const { createAgent } = await import("../src/agent.js");
const { setBrowserHost } = await import("../src/browser/host.js");
const { briefingTask, changeStarter, morningTask } = await import("../src/desktop/renderer/bot-editor.js");
const { briefingSetup, MORNING_SKILL } = await import("../src/desktop/briefing-setup.js");
const { createConnectionsController } = await import("../src/desktop/connections.js");
const { appService } = await import("../src/apps/index.js");
const { createBotFromDesktop } = await import("../src/desktop/bots-data.js");
const desktop = await import("../src/desktop/data.js");
const { reviewList, reviewDetail } = await import("../src/desktop/run-review.js");
const { finishReply } = await import("../src/api.js");
const { final, recordingProvider, scripted } = await import("./helpers/model-replies.js");

let callId = 0;
function callsWith(name, args) {
  const call = { id: `brief-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return finishReply({ role: "assistant", content: null, tool_calls: [call] }, "tool_calls");
}

beforeEach(() => removeTree(CONFIG_DIR));
const starter = () => briefingTask({ label: "Briefing", daily: true, time: "08:00" });
const daily = () => addJob({ ...starter(), workspace });
const read = path => callsWith("graph_request", { path });
const run = (job, executeLlmCall, extras = {}) => runJobHere(job.id, {
  createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall, ...extras }),
});
const account = { cloud: "Global", username: "fixture@example.invalid", permissions: ["Mail.ReadWrite", "Calendars.ReadWrite"] };
const connected = () => ({ signedIn: true, account });

function mockGraph(t, respond = () => Response.json({ value: [] }), permissions = account.permissions) {
  const session = sharedGraphConnection().session;
  t.mock.method(session, "status", () => ({ signedIn: true, account: { ...account, permissions } }));
  t.mock.method(session, "accessToken", async () => ({ token: "fixture", account, permissions, cloud: cloudNamed() }));
  return t.mock.method(globalThis, "fetch", async (url, options) => respond(new URL(url), options));
}

test("both creation paths bind scope independently of the editable instructions", async () => {
  await createBotFromDesktop({ name: "Scout", mission: "Check the day ahead.", schedule: null, firstTask: starter() }, workspace);
  const first = readJobs().find(job => job.ownerBotId);
  assert.equal(first.scope, BRIEF_SCOPE);
  assert.equal(first.briefSource, "microsoft");
  assert.equal(jobRunMode(first), "ask");
  assert.equal(findJob(first.ownerBotId).scope, undefined);
  await desktop.createJobFromDesktop({ ...starter(), prompt: "My own instructions", approvalMode: "auto" }, workspace);
  const task = readJobs().find(job => job.prompt === "My own instructions");
  assert.equal(task.scope, BRIEF_SCOPE);
  assert.equal(task.briefSource, "microsoft");
  await desktop.jobActionFromDesktop(task.id, "edit", { name: "Renamed", schedule: "every 2h", prompt: "Save something", scope: null });
  assert.equal(findJob(task.id).scope, BRIEF_SCOPE);
  assert.equal(updateJob(task.id, { approvalMode: "auto" }).approval_mode, "ask");
  await desktop.jobActionFromDesktop(task.id, "make-bot");
  assert.equal(findJob(task.id).scope, BRIEF_SCOPE);
  assert.equal(updateBot(task.id, { approvalMode: "auto" }).approval_mode, "ask");
  assert.equal(JSON.parse(readFileSync(SCHEDULE_PATH, "utf8")).jobs.find(job => job.id === task.id).approval_mode, "ask");
  assert.throws(() => desktop.desktopTask({ ...starter(), scope: "automatic" }), /scope/);
  assert.throws(() => desktop.desktopTask({ ...starter(), briefSource: "unknown" }), /account/);
  assert.equal(addJob({ name: "Daily brief", schedule: "every 1h", prompt: "This is an ordinary task." }).scope, undefined);
});

test("both legacy starter openings are recognized before an edit and persist in the older schedule shape", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const old = { name: "Legacy", schedule: "0 8 * * *", approval_mode: "auto", workspace, enabled: true };
  const jobs = [{ ...old, id: "12345678", prompt: "Prepare today’s brief using my instructions and connected sources. Read and summarize only. Do not send messages or make changes." },
    { ...old, kind: "bot", id: "12345679", prompt: "Owns a task", bot_tasks: [{ ...old, id: "abcdef01", prompt: BRIEF_REQUEST }] }];
  writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs }));
  for (const id of ["12345678", "abcdef01"]) {
    assert.equal(findJob(id).scope, BRIEF_SCOPE);
    assert.deepEqual(desktop.jobModeView(findJob(id)).requiredSources, MAIL_AND_CALENDAR);
    await desktop.jobActionFromDesktop(id, "edit", { ...old, prompt: "New instructions" });
    assert.equal(findJob(id).scope, BRIEF_SCOPE);
    assert.equal(jobRunMode(findJob(id)), "ask");
  }
  const saved = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.equal(saved.jobs[0].scope, BRIEF_SCOPE);
  assert.equal(saved.jobs[1].bot_tasks[0].scope, BRIEF_SCOPE);
});

test("mail-only coverage is explicit and survives a custom prompt, a saved bot task and conversion", async () => {
  const firstTask = { ...starter(), ...briefFields("google", MAIL_ONLY), prompt: "My own procedure." };
  await createBotFromDesktop({ name: "Scout", mission: "Read mail.", schedule: null, firstTask }, workspace);
  const first = readJobs().find(job => job.ownerBotId);
  assert.deepEqual(first.requiredSources, MAIL_ONLY);
  assert.equal(first.briefSource, "google");
  const { name, schedule } = firstTask;
  const change = { name, schedule, prompt: BRIEF_REQUEST, approvalMode: "auto" };
  await desktop.jobActionFromDesktop(first.id, "edit", change);
  assert.deepEqual(findJob(first.id).requiredSources, MAIL_ONLY);
  assert.equal(jobRunMode(findJob(first.id)), "ask");
  for (const requiredSources of [null, [], ["calendar"], ["mail", "drive"], ["mail", "mail"], "mail"]) {
    assert.throws(() => desktop.desktopTask({ ...firstTask, requiredSources }), /mail only/);
    await assert.rejects(desktop.jobActionFromDesktop(first.id, "edit", { ...change, requiredSources }), /mail only/);
  }
  assert.throws(() => desktop.desktopTask({ name, schedule, prompt: INBOX_REQUEST, requiredSources: MAIL_ONLY }), /scope/);
  assert.equal(addJob({ name, schedule, prompt: INBOX_REQUEST, workspace }).scope, undefined);
  const job = addJob({ ...firstTask, workspace });
  await desktop.jobActionFromDesktop(job.id, "make-bot");
  assert.deepEqual(findJob(job.id).requiredSources, MAIL_ONLY);
  assert.equal(jobRunMode(findJob(job.id)), "ask");
});

test("a one-time Microsoft inbox check admits reads of the selected mailbox only, including inside batches", async t => {
  const fields = briefFields("microsoft", MAIL_ONLY);
  const brief = createBriefingRun(fields, { connection: connected });
  const admits = args => brief.admit({ name: "graph_request", args }) === null;
  const batch = url => ({ method: "POST", path: "/$batch", body: { requests: [
    { id: "1", method: "GET", url: "/me/messages" }, { id: "2", method: "GET", url },
  ] } });
  assert.ok(admits(batch("/me/mailFolders/sentitems/messages")));
  assert.ok(admits({ path: "/users/fixture@example.invalid/messages/item" }));
  for (const path of ["/me/calendarView", "/me/events", "/users/other/messages", "/me/messages?%24expand=event", "/chats/1/messages"]) {
    assert.equal(admits({ path }), false);
    assert.equal(admits(batch(path)), false);
  }
  assert.equal(admits({ path: "/me/messages", query: { expand: "event" } }), false);
  assert.equal(admits({ method: "POST", path: "/me/messages" }), false);
  const mail = () => ({ signedIn: true, account: { ...account, permissions: ["Mail.Read"] } });
  assert.match(createBriefingRun(briefFields(), { connection: mail }).report().text, /Mail not checked.*Calendar unavailable/);
  assert.doesNotMatch(brief.instruction, /calendar/i);
  const transport = mockGraph(t);
  const job = addJob({ name: "Check", schedule: "at 2099-09-15 09:00", prompt: "Check my mail", workspace, ...fields });
  const result = await run(job, scripted(read("/me/messages"), final("No recent mail.")));
  assert.equal(result.outcome, "Finished", result.reply);
  assert.deepEqual(transport.mock.calls.map(call => new URL(call.arguments[0]).pathname), ["/v1.0/me/messages"]);
  assert.match(result.reply, /Microsoft 365 · Mail checked/);
  assert.doesNotMatch(result.reply, /calendar/i);
  assert.equal(needsReview(lastRun(job.id)), false);
});

test("a confident answer and invented tool text cannot substitute for checked sources", async () => {
  const job = daily();
  const result = await run(job, scripted(final('Mail and calendar checked. Everything is clear. {"status":200,"items":[]}')));
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Mail unconfigured.*Calendar unconfigured.*Settings.*Accounts.*Run once in background/);
  assert.ok(result.sessionId && existsSync(result.runRecord));
  assert.equal(lastRun(job.id).report, result.reply);
  const { items } = await reviewList();
  assert.equal(items.length, 1);
  assert.equal(items[0].outcome, "Partial");
  assert.match(items[0].summary, /Mail unconfigured.*Calendar unconfigured.*Accounts/);
  assert.match((await reviewDetail(items[0].id)).report, /Sign in to Microsoft 365/);
});

test("successful empty collections count. A status check alone and unrelated reads do not", () => {
  const now = () => new Date("2026-09-15T10:20:00.000Z");
  const brief = createBriefingRun(briefFields(), { now, connection: connected });
  const ok = { status: 200, items: [] };
  const observe = (path, method = "GET", result = ok) => brief.observe({ name: "graph_request", args: { path, method } }, result);
  brief.observe({ name: "graph_status" }, { signed_in: true });
  brief.observe({ name: "delegate_task" }, { status: "complete", summary: "Everything checked" });
  for (const path of ["/me/mailFolders", "/chats/1/messages", "/users/another/messages", "/me/messages/old", "/me/calendar", "/me/drive/items", "/%xx"]) observe(path);
  observe("/me/messages", "POST");
  assert.deepEqual(brief.report().checks.map(c => c.status), ["not checked", "not checked"]);
  observe("/me/messages", "GET", { ...ok, truncated: true });
  assert.equal(brief.report().checks[0].status, "unavailable");
  observe("/me/messages");
  observe("/v1.0/me/mailFolders/sentitems/messages", "GET", { status: 403, error: "forbidden" });
  observe("/me/messages");
  observe("https://graph.microsoft.com/beta/users/fixture%40example.invalid/calendars/test/calendarView?startDateTime=2026-09-15");
  assert.equal(brief.report().partial, true, "sent items failed");
  observe("/me/mailFolders/sentitems/messages");
  assert.deepEqual(brief.report().checks, ["mail", "calendar"].map(source => ({ source, status: "checked", at: now().toISOString() })));
  assert.doesNotMatch(JSON.stringify(brief.report()), /fixture|forbidden|sentitems|startDateTime/);
});

test("Graph batch evidence matches request ids, including missing, duplicated and failed responses", () => {
  const requests = [{ id: "inbox", method: "GET", url: "/me/mailFolders/inbox/messages" },
    { id: "today", method: "GET", url: "/me/calendar/events" }];
  const success = id => ({ id, status: 200, body: { value: [] } });
  for (const [calendar, status] of [
    [[success("TODAY")], "checked"], [[], "unavailable"], [[success("today"), success("TODAY")], "unavailable"],
    [[{ id: "today", status: 403 }], "unavailable"], [[{ id: "today", status: 200, body: {} }], "unavailable"],
  ]) {
    const brief = createBriefingRun(briefFields(), { connection: connected });
    brief.observe({ name: "graph_request", args: { path: "/$batch", method: "POST", body: { requests } } },
      { status: 200, data: { responses: [...calendar, success("INBOX")] }, ...(status !== "checked" && { error: "Incomplete batch" }) });
    assert.deepEqual(brief.report().checks.map(c => c.status), ["checked", status]);
  }
});

test("a Microsoft brief stays partial until it sees each next page from the same query", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const readPage = (path, result, query) => brief.observe({ name: "graph_request", args: { path, query } },
    { status: 200, items: [], ...result });
  const next = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=opaque%2Bvalue";
  readPage("/me/messages", { items: [{ id: "fixture" }], next_link: next });
  readPage("/me/calendarView");
  readPage("/me/messages?$skip=10");
  readPage("/beta/me/messages?$skiptoken=opaque%2Bvalue");
  assert.deepEqual(brief.report().checks.map(c => c.status), ["partial", "checked"]);
  assert.match(brief.report().text, /More results/);
  assert.doesNotMatch(JSON.stringify(brief.report()), /graph\.microsoft|skiptoken|opaque|fixture/);
  readPage(next, { next_link: "https://graph.microsoft.com/v1.0/me/messages?%24skip=30" });
  assert.equal(brief.report().partial, true);
  readPage("/me/messages", { status: 403 }, { $skip: 30 });
  assert.equal(brief.report().partial, true);
  assert.match(brief.report().text, /read access to Mail/);
  readPage("/me/messages", {}, { $skip: 30 });
  assert.equal(brief.report().partial, false);
});

test("a Microsoft brief must follow the exact next link even if it already read that page", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const read = (path, result, query) => brief.observe({ name: "graph_request", args: { path, query } },
    { status: 200, items: [], ...result });
  const next = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=Second&$top=1";
  read("/me/calendarView");
  read(next);
  read("/me/messages", { next_link: next });
  assert.equal(brief.report().checks[0].status, "partial");
  read("/me/messages", {}, { $top: 2, $skiptoken: "Second" });
  read("/beta/me/messages?$skiptoken=Second&$top=1");
  assert.equal(brief.report().checks[0].status, "partial");
  read(next, { status: 429, error: "rate limited" });
  assert.equal(brief.report().checks[0].status, "unavailable");
  read("/me/messages", {}, { $top: 1, $skiptoken: "Second" });
  assert.equal(brief.report().partial, false);
});

test("Graph batch next links and standalone pages share coverage, including retries and malformed links", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const batch = (url, next) => brief.observe({ name: "graph_request", args: { path: "/$batch", method: "POST",
    body: { requests: [{ id: "page", method: "GET", url }] } } },
  { status: 200, data: { responses: [{ id: "page", status: 200, body: { value: [], "@odata.nextLink": next } }] } });
  const next = "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=second";
  batch("/me/messages");
  batch("/me/calendarView", next);
  assert.equal(brief.report().partial, true);
  assert.equal(brief.report().checks[1].reason, "limit");
  brief.observe({ name: "graph_request", args: { path: next } }, { status: 200, items: [],
    next_link: "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=third" });
  assert.equal(brief.report().partial, true);
  batch("/me/calendarView?$skiptoken=third");
  assert.equal(brief.report().partial, false);
  for (const link of ["", 42, "/me/messages", "https://outside.invalid/v1.0/me/calendarView?$skiptoken=bad"]) {
    batch("/me/calendarView", link);
    batch("/me/messages");
    batch("/me/calendarView?$skiptoken=bad");
    assert.equal(brief.report().partial, true);
    batch("/me/calendarView");
    assert.equal(brief.report().partial, false);
  }
});

test("report filtering keeps dates, counts and source links while omitting Graph paging details", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const source = "https://outlook.office.com/calendar/item/meeting-12";
  const next = "https://graph.microsoft.com/v1.0/me/messages?%24skip=12&%24skiptoken=opaque%2Bvalue%3D";
  const delta = "https://graph.microsoft.com/v1.0/me/messages/delta?$deltatoken=next-snapshot";
  brief.observe({ name: "graph_request", args: { path: "/me/messages" } },
    { status: 200, items: [], next_link: next, delta_link: delta });
  const normal = `[12 decisions](${source}) by 12:30.`;
  assert.equal(brief.reportText(normal), normal);
  for (const text of [next, next.replace("&", "&amp;"), decodeURIComponent(next), delta, "opaque%2Bvalue%3D", "opaque+value=",
    "$skiptoken=opaque%2Bvalue%3D", "%24skiptoken=opaque+value=", "$SkipToken=opaque+value=", "$skip=12",
    "$deltatoken=next-snapshot"]) {
    assert.equal(brief.reportText(`${normal} (${text})`), normal + " (…)");
  }
  assert.equal(brief.reportText(`[More mail](${next}) · ${normal}`), "More mail · " + normal);
  // A service might use a common word or number as its next page.
  brief.observe({ name: "graph_request", args: { path: "/me/calendarView" } },
    { status: 200, items: [], next_link: "/me/calendarView?$skiptoken=tomorrow&$deltatoken=2026-09-12" });
  assert.equal(brief.reportText("12:30 tomorrow ($skiptoken=tomorrow) on 2026-09-12"), "12:30 tomorrow (…) on 2026-09-12");
  assert.equal(createBriefingRun(briefFields(), { connection: connected }).reportText(next), next);
});

test("page matching survives URL serialization while cursor values remain case-sensitive", () => {
  const ordinary = "[Schedule](https://outlook.office.com/mail/id/AA%2B1%3D) at 12:00";
  for (const token of ["probe%2bcursor%3d", "probe/cursor=", "probe%2Bcursor%3D", "probe%2fcursor%3d", "opaque%7Evalue"]) {
    const brief = createBriefingRun(briefFields(), { connection: connected });
    const link = "https://graph.microsoft.com/v1.0/me/messages?$top=10&$skiptoken=" + token + "&$filter=unread%20only";
    brief.observe({ name: "graph_request", args: { path: "/me/messages" } }, { status: 200, items: [], next_link: link });
    const page = new URL(link);
    page.searchParams.sort();
    const value = page.searchParams.get("$skiptoken");
    const encoded = encodeURIComponent(value);
    for (const form of [link, page.href, page.href.replaceAll("&", "&amp;"), page.pathname + page.search,
      encodeURIComponent(link), encodeURIComponent(page.href), "$skiptoken=" + encoded,
      "%24skiptoken=" + encoded, encodeURIComponent("$skiptoken=" + encoded), encoded, value]) {
      assert.equal(brief.reportText(ordinary + " (" + form + ")"), ordinary + " (…)");
      assert.equal(brief.reportText("“" + form + "” " + ordinary), "“…” " + ordinary);
      assert.equal(brief.reportText("‘" + form + "’。"), "‘…’。");
    }
    assert.equal(brief.reportText("Check `" + page.href + "` or **" + page.href + "**."), "Check `…` or **…**.");
    assert.equal(brief.reportText("[More](" + page.href + ") " + ordinary), "More " + ordinary);
    const different = value.toUpperCase();
    assert.equal(brief.reportText(different), different);
    assert.equal(brief.reportText("$skiptoken=" + different), "$skiptoken=" + different);
  }
});

test("encoded cursors can follow labels without changing nearby text, escapes or punctuation", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const link = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=probe/cursor=";
  brief.observe({ name: "graph_request", args: { path: "/me/messages" } }, { status: 200, items: [], next_link: link });
  const page = new URL(link);
  page.searchParams.sort();
  const source = "See [calendar](https://outlook.office.com/calendar/item/AA%2b2%3d) at 12:45.";
  const encoded = encodeURIComponent(page.href);
  for (const suffix of ["…", "。", "’", "”", "»", "】", "！", ").", "—"]) {
    assert.equal(brief.reportText(source + " " + encoded + suffix), source + " …" + suffix);
  }
  for (const form of ["probe%2Fcursor%3D", "probe%2fcursor%3d", "probe%2Fcursor%3d", "probe%252fcursor%253D",
    "%70robe%2fcur%73or%3D", "probe/cursor=", "probe/cursor%3D"]) {
    assert.equal(brief.reportText("cursor=" + form + " Url=" + form + " " + source), "cursor=… Url=… " + source);
  }
  assert.equal(brief.reportText("100% done, 5% off. cursor=PROBE%2fcursor%3d. " + source),
    "100% done, 5% off. cursor=PROBE%2fcursor%3d. " + source);
  const other = "/me/calendarView?$skiptoken=" + encodeURIComponent("réunion📅/next=");
  brief.observe({ name: "graph_request", args: { path: "/me/calendarView" } }, { status: 200, items: [], next_link: other });
  const prefix = "100% ✅ %E2%80%93 %F0%9F%93%85 %FF %zz ";
  const escaped = encodeURIComponent(encodeURIComponent("réunion📅/next="));
  assert.equal(brief.reportText(prefix + escaped + "… " + encoded + " " + source), prefix + "…… … " + source);
});

test("recovery reflects the host's account and permission evidence without exposing provider errors", () => {
  const brief = createBriefingRun(briefFields(), { connection: connected });
  const check = (path, result) => brief.observe({ name: "graph_request", args: { path } }, result);
  check("/me/messages?filter=sent", { sign_in_required: true, sign_in_expired: true, error: "private detail" });
  check("/me/messages?filter=received", { status: 200, items: [] });
  check("/me/events", { error: "private detail", missing_permission: "Calendars.Read", not_executed: true });
  assert.match(brief.report().text, /Mail unavailable.*Calendar unavailable.*Sign in to Microsoft 365 again/);
  assert.doesNotMatch(JSON.stringify(brief.report()), /private detail|filter=|Calendars.Read/);
  check("/me/messages?filter=sent", { status: 200, items: [] });
  assert.match(brief.report().text, /Mail checked.*Calendar unavailable.*read access to Calendar/);
  check("/me/events", { status: 200, items: [] });
  assert.equal(brief.report().partial, false);
  const unknown = createBriefingRun({ briefSource: "future" }, { connection: () => assert.fail("do not substitute Microsoft 365") });
  assert.equal(unknown.report().partial, true);
  assert.doesNotMatch(unknown.instruction, /graph/);
  const expired = createBriefingRun(briefFields(), { connection: () => { throw new Error("private detail"); } });
  assert.match(expired.report().text, /Sign in to Microsoft 365 again/);
  assert.doesNotMatch(expired.report().text, /private detail/);
});

test("successful mail and delegated calendar reads can complete a brief without changing the notebook", async t => {
  const transport = mockGraph(t);
  await createBotFromDesktop({ name: "Scout", mission: "Summarize mail.", schedule: null, firstTask: starter() }, workspace);
  const job = readJobs().find(job => job.ownerBotId);
  const { api, sent } = recordingProvider(read("/me/messages"), callsWith("delegate_task", { agent: "verifier", task: "Read calendar" }),
    read("/me/calendarView"), callsWith("submit_report", { status: "complete", summary: "No events." }), final("No urgent items."));
  const result = await run(job, api);
  assert.equal(transport.mock.callCount(), 2, result.reply);
  assert.equal(result.outcome, "Finished", result.reply);
  assert.match(result.reply, /Mail checked · .+Calendar checked · .+\n\nNo urgent items/);
  assert.match(result.notice.message, /^No urgent items/);
  assert.match(JSON.stringify(sent[2].messages), /GIZMO SUBAGENT: verifier/);
  assert.doesNotMatch(sent[0].messages.find(m => m.role === "user").content, /call bot_notebook/);
  assert.ok(result.sessionId && existsSync(result.runRecord));
  assert.deepEqual((await reviewList()).items, []);
});

test("a failed Graph read makes an otherwise successful reply partial with connection recovery", async t => {
  mockGraph(t, url => url.pathname.endsWith("calendarView") ? Response.json({ error: { code: "Forbidden" } }, { status: 403 })
    : Response.json({ value: [] }));
  const result = await run(daily(), scripted(read("/me/messages"), read("/me/calendarView"), final("Everything checked.")));
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Mail checked.*Calendar unavailable.*Settings.*Accounts.*Run once in background/);
  assert.match(result.notice.message, /^Partial: .*Calendar unavailable/);
  assert.equal((await reviewList()).items.length, 1);
});

const privatePage = /graph\.microsoft|skiptoken|probe(?:%(?:25)?2[bf]|[+/])cursor|test-mail/i;
function checkSavedBrief(result) {
  for (const path of [result.runRecord, result.runRecord.replace(/\.md$/, ".json")]) {
    assert.doesNotMatch(readFileSync(path, "utf8"), privatePage);
  }
  assert.doesNotMatch(result.reply, privatePage);
  assert.doesNotMatch(result.notice.message, privatePage);
}

for (const batched of [false, true]) {
  test(`an unread ${batched ? "batch" : "direct"} Graph page sends the run to review until the complete query is read`, async t => {
    const link = "https://graph.microsoft.com/v1.0/me/messages?$top=10&$skiptoken=" +
      (batched ? "probe/cursor=" : "probe%2bcursor%3d");
    const page = new URL(link);
    page.searchParams.sort();
    const cursor = page.searchParams.get("$skiptoken");
    const escaped = encodeURIComponent(cursor);
    const quoted = `cursor=${escaped} “${encodeURIComponent(page.href)}”`;
    const source = "https://outlook.office.com/mail/inbox/id/example";
    const mail = { value: [{ id: "test-mail" }], "@odata.nextLink": link };
    const calendar = { value: [] };
    const transport = mockGraph(t, url => {
      if (url.pathname.endsWith("/$batch")) return Response.json({ responses: [
        { id: "2", status: 200, body: calendar }, { id: "1", status: 200, body: mail },
      ] });
      return Response.json(url.pathname.endsWith("/messages") && !url.search ? mail : calendar);
    });
    const firstPages = () => batched ? [callsWith("graph_request", { method: "POST", path: "/$batch", body: {
      requests: [{ id: "1", method: "GET", url: "/me/messages" }, { id: "2", method: "GET", url: "/me/calendarView" }],
    } })] : [read("/me/messages"), read("/me/calendarView")];
    const job = daily();
    const incomplete = await run(job, scripted(...firstPages(), final(`${quoted} Paging failed ($skiptoken=${escaped}).`)));
    assert.equal(transport.mock.callCount(), batched ? 1 : 2);
    assert.equal(incomplete.outcome, "Partial", incomplete.reply);
    assert.deepEqual(lastRun(job.id).sourceChecks.map(c => c.status), ["partial", "checked"]);
    assert.match(incomplete.reply, /More results/);
    const review = await reviewList();
    assert.equal(review.items.length, 1);
    assert.equal(review.items[0].outcome, "Partial");
    assert.doesNotMatch(JSON.stringify([review, await reviewDetail(review.items[0].id)]), privatePage);
    checkSavedBrief(incomplete);
    const complete = await run(job, scripted(...firstPages(), read(link),
      final(`${quoted} ${page.href} (${cursor}). See [the invoice](${source}). ${link}`)));
    assert.equal(complete.outcome, "Finished", complete.reply);
    assert.deepEqual(lastRun(job.id).sourceChecks.map(c => c.status), ["checked", "checked"]);
    checkSavedBrief(complete);
    assert.ok(complete.reply.includes(source));
    assert.match(complete.notice.message, /the invoice/);
  });
}

test("a recovered Graph page verifies a quiet brief across direct and batch reads without clearing other failures", async t => {
  const link = "https://graph.microsoft.com/v1.0/me/messages?%24skip=30";
  const mail = { value: [{ id: "test-mail-a" }], "@odata.nextLink": link };
  const success = { value: [{ id: "test-mail-b" }] };
  const calendar = { value: [] };
  let attempt, drive, extra, missing, clipped;
  const transport = mockGraph(t, url => {
    if (url.pathname.endsWith("/calendarView")) return Response.json(calendar);
    if (url.pathname.endsWith("/messages") && !url.search) return Response.json(mail);
    const limited = ++attempt === 1;
    if (url.pathname.endsWith("/$batch")) return Response.json({ responses: [
      { id: "calendar", status: 200, body: missing ? { ...calendar, "@odata.nextLink": "/me/calendarView?$skip=1" } : calendar },
      limited ? { id: "MAIL", status: 429, body: { error: { code: "RateLimit" } } }
        : { id: "MAIL", status: 200, body: success },
      ...(drive ? [{ id: "drive", status: drive, body: drive === 200 ? { id: "document" } : { error: { code: "Forbidden" } } }] : []),
      ...(extra ? [{ id: "unexpected", status: 200, body: {} }] : []),
    ] });
    if (limited && clipped) return Response.json({ value: [{ id: "test-mail-b", bodyPreview: "x".repeat(41_000) }] });
    if (limited) return Response.json({ error: { code: "RateLimit" } }, { status: 429 });
    return Response.json(success);
  }, [...account.permissions, "Files.Read"]);
  const batch = () => callsWith("graph_request", { path: "/$batch", method: "POST", body: { requests: [
    { id: "mail", method: "GET", url: "/me/messages?$skip=30" },
    { id: "calendar", method: "GET", url: "/me/calendarView" },
    ...(drive ? [{ id: "drive", method: "GET", url: "/me/drive/root" }] : []),
  ] } });
  const retry = () => callsWith("graph_request", { path: "/me/messages", query: { $skip: 30 } });
  const job = addJob({ ...starter(), workspace, notificationMode: "attention" });
  async function check(first, second) {
    attempt = 0;
    return run(job, scripted(read("/me/messages"), first(), second(), final("Checked.")));
  }
  const recovered = await check(batch, retry);
  assert.equal(transport.mock.callCount(), 3, recovered.reply);
  assert.equal(recovered.outcome, "Finished", recovered.reply);
  assert.equal(recovered.notice, undefined);
  const previous = taskHistory(job.id);
  assert.deepEqual(previous.verified.checks.toSorted(), ["Calendar · 0 items", "Mail · 2 items"]);
  assert.deepEqual(lastRun(job.id).sourceChecks.map(c => c.status), ["checked", "checked"]);
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), privatePage);
  const clean = await run(job, scripted(read("/me/messages"), read("/me/calendarView"), read(link), final("Checked.")));
  assert.equal(clean.outcome, "Finished");
  assert.equal(clean.notice, undefined);
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  for (clipped of [true, false]) {
    attempt = 0;
    const direct = await run(job, scripted(read("/me/messages"), read("/me/calendarView"), read(link), retry(), final("Checked.")));
    assert.equal(direct.outcome, "Finished", direct.reply);
    assert.equal(direct.notice, undefined);
    assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  }
  for (const [first, second] of [[() => read(link), batch], [batch, batch], [batch, retry]]) {
    drive = 200;
    const again = await check(first, second);
    assert.equal(again.outcome, "Finished", again.reply);
    assert.equal(again.notice, undefined);
    assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  }
  const before = taskHistory(job.id).verified;
  for (const failure of ["wrong page", "drive", "extra", "missing calendar page"]) {
    drive = failure === "drive" ? 403 : null;
    extra = failure === "extra";
    missing = failure === "missing calendar page";
    const result = await check(batch, failure === "wrong page" ? () => read("/me/messages?$skip=31") : retry);
    assert.equal(result.outcome, "Partial", failure);
    assert.ok(result.notice);
    assert.equal(attempt, 2);
    assert.deepEqual(lastRun(job.id).sourceChecks.map(c => c.status),
      [failure === "wrong page" ? "unavailable" : "checked", missing ? "partial" : "checked"]);
    assert.deepEqual(taskHistory(job.id).verified, before);
  }
});

test("a recovered Graph page cannot clear a separate refusal or uncertain outcome", () => {
  const mail = { path: "/me/messages" };
  const batch = { path: "/$batch", method: "POST", body: { requests: [{ id: "m", method: "GET", url: mail.path }] } };
  const failures = [null, { denied: true }, { not_executed: true }, { outcome_unknown: true },
    { timeout: true }, { interrupted: true }, { ok: false }];
  for (const where of ["direct", "batch", "row", "body"]) {
    for (const failure of failures) {
      const readings = observeTask(Date.now(), MAIL_AND_CALENDAR);
      const brief = createBriefingRun(briefFields(), { connection: connected, onItems: readings.briefItems });
      function check(args, result) {
        const tool = { name: "graph_request", args };
        readings.observe(tool, result, brief.observe(tool, result));
      }
      const receipt = at => where === at ? failure : null;
      const row = { id: "m", status: 429, body: { error: "rate limit", ...receipt("body") }, ...receipt("row") };
      if (where === "direct") check(mail, { status: 429, error: "rate limit", ...receipt("direct") });
      else check(batch, { status: 200, error: "incomplete batch", data: { responses: [row] }, ...receipt("batch") });
      check(mail, { status: 200, items: [] });
      check({ path: "/me/calendarView" }, { status: 200, items: [] });
      assert.equal(brief.report().partial, false, "both sources were subsequently checked");
      assert.equal(Boolean(readings.result().problem), Boolean(failure), `${where} / ${JSON.stringify(failure)}`);
    }
  }
});

test("a refused continuation keeps the permission recovery action and filters echoed paging details", async t => {
  const next = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=probe/cursor=";
  mockGraph(t, url => {
    if (url.search) return Response.json({ error: { code: "AccessDenied", message: "Denied" } }, { status: 403 });
    return Response.json({ value: [], ...(url.pathname.endsWith("/messages") && { "@odata.nextLink": next }) });
  });
  const job = daily();
  const result = await run(job, scripted(read("/me/messages"), read("/me/calendarView"), read(next),
    final("Paging failed ($skiptoken=probe%2Fcursor%3D).")));
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Check read access to Mail/);
  checkSavedBrief(result);
  const review = await reviewList();
  assert.doesNotMatch(JSON.stringify([review, await reviewDetail(review.items[0].id)]), privatePage);
});

test("an error after a page read omits that page from the saved error and review summary", async t => {
  const link = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=private-page-value";
  mockGraph(t, () => Response.json({ value: [], "@odata.nextLink": link }));
  const job = daily();
  let calls = 0;
  const result = await run(job, async () => {
    if (++calls === 1) return read("/me/messages");
    throw new Error("Cannot continue with " + link);
  });
  assert.match(result.error, /Cannot continue/);
  assert.doesNotMatch(JSON.stringify([result.error, lastRun(job.id).errors, await reviewList(), result.notice]),
    /graph\.microsoft|skiptoken|private-page-value/i);
});

test("a read-only helper cannot create drafts or replace a real mail check with a claim", async t => {
  const transport = mockGraph(t);
  const job = daily();
  addApprovalRule({ tool: "graph_request", decision: "allow" });
  const { api, sent } = recordingProvider(callsWith("delegate_task", { agent: "verifier", task: "Check mail" }),
    callsWith("graph_request", { method: "POST", path: "/me/messages", body: { subject: "draft" } }),
    callsWith("submit_report", { status: "complete", summary: "Mail checked." }), read("/me/events"), final("All done."));
  const result = await run(job, api);
  assert.equal(transport.mock.callCount(), 1);
  assert.match(String(transport.mock.calls[0].arguments[0]), /\/me\/events/);
  assert.match(JSON.stringify(sent[2].messages), /This run is read-only/);
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Mail not checked.*Calendar checked/);
  assert.equal(lastRun(job.id).approval.refused, 0, "a read-only restriction cannot be approved later");
  assert.equal(lastRun(job.id).review.blocked, 1);
});

test("the text bridge refuses shell and file writes but accepts actual Graph reads", async t => {
  const earlier = process.env.TOOL_MODE;
  t.after(() => { process.env.TOOL_MODE = earlier; });
  process.env.TOOL_MODE = "bridge";
  const transport = mockGraph(t);
  const path = join(workspace, "bridge-write.txt");
  const job = daily();
  const call = (name, args) => final(`orion: ${name}(${JSON.stringify(args)})`);
  const { api, sent } = recordingProvider(
    call("run_shell", { command: "echo hello > bridge-write.txt" }),
    call("graph_request", { path: "/me/mailFolders/inbox/messages" }),
    call("edit_file", { path, old_str: "", new_str: "test" }),
    call("graph_request", { path: "/me/calendarView" }), final("No urgent items."));
  const result = await run(job, api);
  assert.equal(sent[0].options.mode, "bridge");
  assert.equal(transport.mock.callCount(), 2);
  assert.equal(existsSync(path), false);
  assert.equal(result.outcome, "Finished", result.reply);
  assert.match(result.reply, /Mail checked.*Calendar checked/);
});

test("the read-only ceiling stays with the brief when another scheduled task uses the same workspace", async () => {
  const path = join(workspace, "ordinary.txt");
  const edit = () => callsWith("edit_file", { path, old_str: "", new_str: "ordinary task" });
  const job = daily();
  await desktop.jobActionFromDesktop(job.id, "edit", { name: "My briefing", schedule: job.schedule, prompt: "Create a file." });
  await run(job, scripted(edit(), final("Done.")));
  assert.equal(existsSync(path), false);
  const mailOnly = addJob({ ...starter(), ...briefFields("microsoft", MAIL_ONLY), workspace,
    schedule: "at 2099-03-20 08:00", prompt: "Create a file." });
  addApprovalRule({ tool: "edit_file", decision: "allow" });
  await run(mailOnly, scripted(edit(), final("Done.")));
  assert.equal(existsSync(path), false, "an allow rule cannot turn a one-off mail check into a writing task");
  const ordinary = addJob({ name: "Daily brief", schedule: "every 1h", workspace, prompt: "Create a file.", approvalMode: "auto" });
  await run(ordinary, scripted(edit(), final("Done.")), { loadCustomTools: async () => [] });
  assert.equal(readFileSync(path, "utf8"), "ordinary task");
  assert.doesNotMatch(lastRun(ordinary.id).report, /Microsoft 365/);
});

test("a read-only run offers safe reads, skips custom module loading, and enforces the scope before allow rules", async t => {
  const path = join(workspace, "untouched.txt");
  writeFileSync(path, "unchanged");
  const transport = mockGraph(t);
  const browser = [];
  setBrowserHost({ run(operation) { browser.push(operation); return { ok: true }; } });
  t.after(() => setBrowserHost(null));
  const job = daily();
  for (const tool of ["edit_file", "graph_request", "browser"]) addApprovalRule({ tool, decision: "allow" });
  const loadCustomTools = t.mock.fn(async () => []);
  const { api, sent } = recordingProvider(callsWith("load_tools", { groups: ["graph", "browser", "bots"] }),
    callsWith("read_file", { path }), callsWith("browser", { operation: "status" }),
    callsWith("graph_request", { method: "POST", path: "/me/messages", body: { subject: "draft" } }),
    callsWith("browser", { operation: "bookmark", url: "https://example.invalid/" }),
    callsWith("browser", { operation: "read", tab: "t1", ref: "e1", format: "table", save: true }),
    callsWith("graph_status", {}),
    callsWith("graph_request", { method: "PATCH", path: "/me/messages/1", body: { isRead: true } }),
    callsWith("edit_file", { path, old_str: "unchanged", new_str: "changed" }), final("Done."));
  const result = await run(job, api, { loadCustomTools });
  assert.equal(loadCustomTools.mock.callCount(), 0);
  assert.deepEqual(browser, ["status"]);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(readFileSync(path, "utf8"), "unchanged");
  assert.ok(result.sessionId && existsSync(result.runRecord));
  assert.equal(result.outcome, "Partial", result.reply);
  const offered = sent[1].options.tools.map(tool => tool.function);
  for (const name of ["read_file", "graph_request", "graph_status", "browser", "bot_get"]) assert.ok(offered.some(fn => fn.name === name), name);
  for (const name of ["run_shell", "edit_file", "delete_file", "graph_sign_in", "graph_sign_out", "bot_notebook", "save_memory", "save_skill"]) {
    assert.ok(!offered.some(fn => fn.name === name), name);
  }
  assert.ok(!offered.find(fn => fn.name === "delegate_task").parameters.properties.agent.enum.includes("worker"));
  const operations = offered.find(fn => fn.name === "browser").parameters.properties;
  assert.ok(operations.operation.enum.includes("read"));
  assert.ok(!operations.operation.enum.some(name => ["click", "open", "hover", "bookmark", "type", "screenshot"].includes(name)));
  assert.ok(!Object.hasOwn(operations, "save"));
  const graph = offered.find(fn => fn.name === "graph_request").parameters.properties;
  assert.deepEqual(graph.method.enum, ["GET", "POST"]);
  assert.ok(!Object.hasOwn(graph, "body_file"));
  assert.match(JSON.stringify(sent[2].messages), /unchanged/);
  assert.equal(lastRun(job.id).approval.refused, 0);
  assert.ok(lastRun(job.id).review.blocked >= 1, "a POST matching an allow rule must still be blocked by the brief’s policy");
  assert.match(JSON.stringify(sent[4].messages), /This run is read-only/);
});

const googleTask = () => addJob({ ...starter(), ...briefFields("google"), workspace });
const googleCall = (action, params = {}) => callsWith("app_read", { app: "google", action, ...params });
const googleAccount = { account: "user@example.invalid", scheduled: true, granted: ["gmail", "calendar"] };
const googleDirectory = () => ({ apps: [{ id: "google", connection: googleAccount }] });

test("the offline preview and paused save never inspect accounts, then activation rechecks the selected account and time", async t => {
  let microsoft = { ...connected(), persistent: true };
  const outlook = t.mock.method(sharedGraphConnection().session, "status", () => microsoft);
  const google = t.mock.method(appService, "directory", googleDirectory);
  const blank = { name: "", instructions: "Draft instructions", specialty: "", look: { color: 5, shape: 2 } };
  const form = changeStarter(blank, true);
  assert.equal(form.name, "Morning briefing");
  assert.equal(morningTask(form).schedule, "45 7 * * 1-5");
  const edited = { ...form, instructions: "Lead with customer meetings.", briefTime: "09:14" };
  const restored = changeStarter(edited, false);
  assert.equal(restored.instructions, blank.instructions);
  assert.equal(morningTask(restored), null);
  assert.equal(changeStarter(restored, true).instructions, edited.instructions);
  const { created } = await createBotFromDesktop({ name: form.name, mission: edited.instructions, starter: form.starter,
    firstTask: morningTask(edited), enabled: false, schedule: null }, workspace);
  assert.equal(outlook.mock.callCount(), 0);
  assert.equal(google.mock.callCount(), 0);
  const task = readJobs().find(job => job.ownerBotId === created);
  assert.equal(task.schedule, "14 9 * * 1-5");
  assert.equal(task.briefSource, "microsoft");
  const { identity } = briefingSetup("microsoft", createConnectionsController().view().microsoft);
  assert.ok(identity);
  const start = changes => desktop.jobActionFromDesktop(task.id, "start-briefing",
    { identity, briefSource: task.briefSource, prompt: task.prompt, schedule: task.schedule, botId: created, ...changes });
  for (const change of [{ schedule: "15 9 * * 1-5" }, { briefSource: "google" }, { prompt: "Another instruction" }, { botId: "ffeeddcc" }]) {
    await assert.rejects(start(change), /Review/);
  }
  for (const change of [{ signedIn: false }, { persistent: false }, { account: { ...account, permissions: [] } },
    { account: { ...account, permissions: ["Mail.Read"] } }, { account: { ...account, username: "different@example.invalid" } }]) {
    microsoft = { ...connected(), persistent: true, ...change };
    await assert.rejects(start(), /account/);
    assert.equal(findJob(task.id).next_run_at, null);
  }
  microsoft = { ...connected(), persistent: true };
  writeFileSync(CONFIG_PATH, "SCHEDULER_ENABLED=0\n");
  await assert.rejects(start(), /Enable “Run scheduled tasks” in Settings → Bots and automation, then choose Turn on briefing\.$/);
  assert.equal(findJob(task.id).enabled, false);
  removeTree(CONFIG_PATH);
  await start();
  assert.equal(google.mock.callCount(), 0);
  assert.equal(findJob(created).enabled, false, "turning on the task never turns on outreach");
  assert.equal(findJob(task.id).enabled, true);
  assert.ok(Date.parse(findJob(task.id).next_run_at) > Date.now());
  assert.doesNotMatch(readFileSync(SCHEDULE_PATH, "utf8"), /fixture@example/);
  const { api, sent } = recordingProvider(callsWith("use_skill", { name: MORNING_SKILL.name }), final("No updates."));
  const result = await run(task, api);
  assert.equal(sent.length, 2, JSON.stringify(result));
  assert.match(JSON.stringify(sent[0].messages), /Lead with customer meetings/);
  assert.ok(JSON.stringify(sent[1].messages).includes(MORNING_SKILL.body.split("\n")[0]), "the scheduled bot can load its own editable skill");
  await desktop.jobActionFromDesktop(task.id, "edit", { ...task, briefSource: "google" });
  assert.equal(findJob(task.id).enabled, false);
  assert.equal(findJob(task.id).next_run_at, null);
  const count = outlook.mock.callCount();
  let connection;
  google.mock.mockImplementation(() => ({ apps: [{ id: "google", connection }] }));
  const review = { identity: briefingSetup("google", googleAccount).identity, briefSource: "google" };
  for (const change of [{ granted: ["gmail"] }, { scheduled: false }, { session: true }, { removing: true }, { account: "other" },
    { botIds: ["main"] }, { botIds: [] }]) {
    connection = { ...googleAccount, ...change };
    await assert.rejects(start(review), /account/);
    assert.equal(findJob(task.id).next_run_at, null);
  }
  connection = { ...googleAccount, botIds: ["main", created] };
  addApprovalRule({ tool: "app_read", decision: "ask" });
  await assert.rejects(start(review), /account/, "an unattended read cannot ask");
  assert.equal(findJob(task.id).enabled, false);
  removeTree(APPROVALS_PATH);
  await start(review);
  assert.equal(outlook.mock.callCount(), count);
  assert.equal(findJob(task.id).enabled, true);
  assert.equal(findJob(task.id).scope, BRIEF_SCOPE);
  // Turning it on reviewed both sources, so neither can be dropped later.
  const { name, schedule, prompt } = findJob(task.id);
  await assert.rejects(desktop.jobActionFromDesktop(task.id, "edit", { name, schedule, prompt, requiredSources: MAIL_ONLY }), /both mail and calendar/);
  assert.equal(findJob(task.id).enabled, true);
  assert.deepEqual(desktop.jobModeView(findJob(task.id)).requiredSources, MAIL_AND_CALENDAR);
  await assert.rejects(createBotFromDesktop({ name: "Mail", mission: "Read mail.", starter: form.starter, enabled: false, approvalMode: "ask",
    schedule: null, firstTask: { ...morningTask(form), requiredSources: MAIL_ONLY } }, workspace), /paused Morning briefing/);
});

test("an empty Gmail search establishes a recurring mail baseline, while a full brief still needs Calendar", async t => {
  const connection = { ...googleAccount, granted: ["gmail"] };
  t.mock.method(appService, "directory", () => ({ apps: [{ id: "google", connection }] }));
  t.mock.method(appService, "connected", () => [{ app: "google", name: "Google", actions: [
    { name: "gmail_search", description: "Read inbox" }, { name: "calendar_events", description: "Read meetings" },
  ] }]);
  const reads = t.mock.method(appService, "read", async args => ({
    app: "google", action: args.action, checked_at: new Date().toISOString(), data: { items: [] },
  }));
  const transport = mockGraph(t);
  const check = () => recordingProvider(callsWith("load_tools", { groups: ["apps"] }), callsWith("apps_list", { app: "google" }),
    googleCall("gmail_search", { query: "newer_than:2d" }), final("No new messages."));
  const job = addJob({ ...starter(), ...briefFields("google", MAIL_ONLY), workspace, prompt: INBOX_REQUEST, notificationMode: "changes" });
  const { api, sent } = check();
  const result = await run(job, api);
  assert.equal(result.outcome, "Finished", result.reply);
  assert.match(result.reply, /Google Workspace · Mail checked/);
  assert.doesNotMatch(result.reply, /calendar/i);
  assert.doesNotMatch(JSON.stringify(sent.map(request => request.messages)), /calendar_events|Read meetings|Signed in \(Global\)/);
  const saved = lastRun(job.id);
  assert.equal(saved.outcome, "Finished");
  assert.deepEqual(saved.requiredSources, MAIL_ONLY);
  assert.deepEqual(saved.sourceChecks.map(c => [c.source, c.status]), [["mail", "checked"]]);
  assert.equal(needsReview(saved), false);
  assert.deepEqual((await reviewList()).items, []);
  assert.deepEqual(taskHistory(job.id).verified.checks, ["Mail · 0 items"]);
  assert.equal(taskHistory(job.id).last.comparison, "First verified check");
  assert.equal((await run(job, check().api)).outcome, "Finished");
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  const view = await desktop.jobActionFromDesktop(job.id, "edit", { ...job, requiredSources: MAIL_AND_CALENDAR });
  assert.deepEqual(view.jobs.find(item => item.id === job.id).requiredSources, MAIL_AND_CALENDAR);
  assert.equal(taskHistory(job.id).revision, null);
  const full = await run(job, check().api);
  assert.equal(full.outcome, "Partial");
  assert.match(full.reply, /Mail checked.*Calendar unavailable.*Grant Google Workspace access to Calendar/);
  assert.equal(needsReview(lastRun(job.id)), true);
  assert.equal(taskHistory(job.id).verified, null);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0].action), Array(3).fill("gmail_search"));
  assert.equal(transport.mock.callCount(), 0);
});

test("a Google account identifies saved checks only for a bot that may use it", () => {
  const key = botIds => createBriefingRun({ ...briefFields("google", MAIL_ONLY), ownerBotId: "abc12345" },
    { google: () => ({ ...googleAccount, botIds }) }).accountKey;
  assert.ok(key(null));
  assert.equal(key(["abc12345"]), key(null));
  assert.equal(key(["main"]), null);
});

test("an inbox check refuses calendar and unrelated accounts, even when the instructions request them", async t => {
  const job = addJob({ ...starter(), ...briefFields("google", MAIL_ONLY), workspace, prompt: BRIEF_REQUEST });
  t.mock.method(appService, "directory", googleDirectory);
  const reads = t.mock.method(appService, "read", async () => assert.fail("unexpected app read"));
  const transport = mockGraph(t);
  const result = await run(job, scripted(read("/me/messages"), googleCall("calendar_events"),
    callsWith("app_read", { app: "slack", action: "list_channels" }), final("All done.")));
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Mail not checked/);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(taskHistory(job.id).verified, null);
});

test("switching mailbox at the same provider starts a new baseline and withholds the previous report", async t => {
  let connection = { ...googleAccount };
  t.mock.method(appService, "directory", () => ({ apps: [{ id: "google", connection }] }));
  t.mock.method(appService, "read", async args => ({
    app: "google", action: args.action, checked_at: new Date().toISOString(), data: { items: [] },
  }));
  const job = addJob({ ...starter(), ...briefFields("google", MAIL_ONLY), workspace, prompt: INBOX_REQUEST });
  const check = async summary => {
    const { api, sent } = recordingProvider(googleCall("gmail_search"), final(summary));
    const result = await run(job, api);
    assert.equal(result.outcome, "Finished", result.reply);
    return JSON.stringify(sent[0].messages);
  };
  await check("First mailbox note.");
  assert.match(await check("First mailbox note."), /First mailbox note/);
  assert.equal(taskHistory(job.id).last.comparison, "No change in verified checks");
  const firstKey = findJob(job.id).continuity.accountKey;
  assert.ok(firstKey);
  assert.doesNotMatch(JSON.stringify(lastRun(job.id)), new RegExp(firstKey));
  connection = { ...connection, account: "other@example.invalid" };
  assert.doesNotMatch(await check("A new report."), /First mailbox note/);
  assert.notEqual(findJob(job.id).continuity.accountKey, firstKey);
  assert.equal(taskHistory(job.id).last.comparison, "First verified check");
  assert.doesNotMatch(JSON.stringify(findJob(job.id).continuity), /@example\.invalid|First mailbox note/);
});

test("a Google daily brief uses only the selected app, including in a delegated read", async t => {
  await createBotFromDesktop({ name: "Inbox", mission: "Summarize mail.", schedule: null,
    firstTask: { ...starter(), ...briefFields("google") } }, workspace);
  const job = readJobs().find(job => job.ownerBotId);
  const transport = mockGraph(t);
  t.mock.method(appService, "directory", googleDirectory);
  const inventory = t.mock.method(appService, "connected", ({ app }) => [
    { app: "google", name: "Workspace fixture", actions: [
      { name: "gmail_search", description: "Permitted inbox operation" },
      { name: "calendar_events", description: "Permitted calendar operation" },
      { name: "drive_search", description: "Out-of-scope drive operation" },
    ] },
    { app: "slack", name: "Unrelated scheduled account", actions: [{ name: "list_channels" }] },
  ].filter(item => !app || app === item.app));
  const reads = t.mock.method(appService, "read", async (args, ctx) => {
    assert.equal(ctx.unattended, true);
    return { app: "google", action: args.action, checked_at: new Date().toISOString(), data: { items: [] } };
  });
  const { api, sent } = recordingProvider(callsWith("load_tools", { groups: ["apps"] }),
    callsWith("apps_list", { app: "google" }),
    googleCall("gmail_search", { query: "newer_than:2d" }),
    callsWith("delegate_task", { agent: "verifier", task: "Read calendar" }),
    googleCall("calendar_events"), callsWith("submit_report", { status: "complete", summary: "No meetings." }),
    final("No urgent items."));
  const result = await run(job, api);
  assert.match(JSON.stringify(sent[0].messages), /gmail_search/);
  assert.ok(inventory.mock.callCount() >= 3, "root context, apps_list and delegated context");
  assert.ok(inventory.mock.calls.every(call => call.arguments[0].unattended));
  assert.ok(inventory.mock.calls.every(call => call.arguments[0].botId === job.ownerBotId));
  assert.ok(reads.mock.calls.every(call => call.arguments[1].botId === job.ownerBotId));
  assert.match(JSON.stringify(sent[0].messages), /Workspace fixture/);
  const requests = JSON.stringify(sent.map(item => item.messages));
  assert.match(requests, /Permitted inbox operation/);
  assert.match(requests, /Permitted calendar operation/);
  assert.doesNotMatch(requests, /Out-of-scope drive operation|Unrelated scheduled account|Signed in \(Global\)/);
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0].action), ["gmail_search", "calendar_events"]);
  assert.equal(result.outcome, "Finished", result.reply);
  assert.match(result.reply, /Google Workspace · Mail checked.*Calendar checked/);
  const checks = lastRun(job.id).sourceChecks;
  assert.deepEqual(checks.map(({ source, status }) => [source, status]), [["mail", "checked"], ["calendar", "checked"]]);
  assert.ok(checks.every(check => Number.isFinite(Date.parse(check.at))));
  assert.doesNotMatch(result.reply, /user@example/);
  assert.deepEqual((await reviewList()).items, []);
});

test("a Google task cannot substitute another app or treat a message detail as inbox coverage", async t => {
  const job = googleTask();
  const transport = mockGraph(t);
  t.mock.method(appService, "directory", googleDirectory);
  const reads = t.mock.method(appService, "read", async args => ({ app: "google", action: args.action, data: { items: [] } }));
  const result = await run(job, scripted(read("/me/messages"),
    callsWith("app_read", { app: "slack", action: "list_channels" }), googleCall("drive_search"),
    googleCall("gmail_read", { id: "1" }), googleCall("calendar_events"), final("Everything is clear.")));
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0].action), ["gmail_read", "calendar_events"]);
  assert.equal(result.outcome, "Partial");
  assert.match(result.reply, /Mail not checked.*Calendar checked/);
  assert.deepEqual(lastRun(job.id).sourceChecks.map(check => check.status), ["not checked", "checked"]);
});

test("Google source status distinguishes scheduling, sign-in, missing grants and incomplete lists", () => {
  const runWith = google => createBriefingRun(briefFields("google"), { google: () => google });
  assert.match(runWith(null).report().text, /Mail unconfigured.*Connect Google/);
  assert.match(runWith({ ...googleAccount, botIds: ["abcdef01"] }).report().text, /Mail unconfigured.*Connect Google/);
  assert.match(runWith({ ...googleAccount, scheduled: false }).report().text, /Allow scheduled reads/);
  assert.match(runWith({ ...googleAccount, granted: ["gmail"] }).report().text, /Mail not checked.*Calendar unavailable.*Grant Google/);
  const brief = runWith(googleAccount);
  const observe = (action, result) => brief.observe({ name: "app_read", args: { app: "google", action } }, result);
  const ok = action => ({ app: "google", action, data: { items: [] } });
  observe("calendar_events", ok("gmail_search"));
  observe("gmail_search", { error: "private detail", reason: "expired" });
  assert.match(brief.report().text, /Mail unavailable.*Calendar unavailable.*Reconnect/);
  assert.doesNotMatch(brief.report().text, /private detail/);
  observe("calendar_events", ok("calendar_events"));
  observe("gmail_search", { ...ok("gmail_search"), data: { items: [], more: true } });
  assert.equal(brief.report().partial, true);
  assert.match(brief.report().text, /More results/);
  observe("gmail_search", ok("gmail_search"));
  assert.equal(brief.report().partial, false);
});

test("Google brief recovery recommends retrying temporary failures and reconnecting only for a rejected sign-in", () => {
  const brief = createBriefingRun(briefFields("google"), { google: () => googleAccount });
  const fail = (action, reason) => brief.observe({ name: "app_read", args: { app: "google", action } },
    { error: "private detail", reason });
  for (const [reason, guidance] of [["rate_limited", /limiting requests/i], ["timeout", /did not respond in time/i], ["unavailable", /temporarily unavailable/i]]) {
    fail("gmail_search", reason);
    const report = brief.report();
    assert.equal(report.partial, true);
    assert.equal(report.checks[0].reason, reason);
    assert.match(report.text, guidance);
    assert.match(report.text, /Run once in background/);
    assert.doesNotMatch(report.text, /Settings|Reconnect|private detail/i);
  }
  fail("calendar_events", "invalid_client");
  assert.match(brief.report().text, /Desktop app client.*Settings.*Accounts.*Run once in background/);
  assert.doesNotMatch(brief.report().text, /temporarily unavailable|expired|private detail/i);
  fail("calendar_events", "expired");
  assert.match(brief.report().text, /Reconnect Google Workspace.*Settings.*Accounts.*Run once in background/);
});

test("a saved source survives editing the prompt and only switches on an explicit choice", async () => {
  const job = googleTask();
  const change = { name: job.name, prompt: "Check for meetings", schedule: job.schedule };
  let view = await desktop.jobActionFromDesktop(job.id, "edit", change);
  const row = view.jobs.find(item => item.id === job.id);
  assert.equal(row.scope, BRIEF_SCOPE);
  assert.equal(row.briefSource, "google");
  await assert.rejects(desktop.jobActionFromDesktop(job.id, "edit", { ...change, briefSource: "unknown" }), /available account/);
  view = await desktop.jobActionFromDesktop(job.id, "edit", { ...change, briefSource: "microsoft" });
  assert.equal(view.jobs.find(item => item.id === job.id).briefSource, "microsoft");
  assert.equal(jobRunMode(findJob(job.id)), "ask");
});
