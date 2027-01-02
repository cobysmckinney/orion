// Why a scheduled run was incomplete (#1608): the real scheduler, tools and
// records, with a scripted model and a home of their own.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { markup } from "./fixtures/renderer-components.js";

const { workspace } = agentFixture("run-causes");
const { CONFIG_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { runJobHere, startScheduler } = await import("../src/scheduler.js");
const { addJob, findJob, queueJobRun, updateJobs } = await import("../src/schedule.js");
const { listRuns, writeRunRecord, listRunStems, readRun } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final, recordingProvider } = await import("./helpers/model-replies.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
const { BRIEF_SCOPE } = await import("../src/daily-brief.js");
const { observeCauses } = await import("../src/step-causes.js");
const { causesText, causeStep, runCauses, causesKey, failureField, GENERAL_CAUSE_TEXT } = await import("../src/run-causes.js");
const { sendGraphRequest } = await import("../src/graph/request.js");
const { SignInRequired, createGraphSession } = await import("../src/graph/session.js");
const { createGraphConnection } = await import("../src/graph/connection.js");
const { reportSignIns, signInsWork } = await import("../src/sign-in-notices.js");
const { createBot } = await import("../src/bots.js");
const { createAppService } = await import("../src/apps/service.js");
const { signInNotice, taskAccounts, accountStates } = await import("../src/sign-in-check.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { groupRepeats, groupInARow } = await import("../src/desktop/renderer/review-groups.js");
const { ReviewPage } = await import("../src/desktop/renderer/ReviewPage.jsx");
const { RunReport } = await import("../src/desktop/renderer/RunReport.jsx");
const { jobIssues } = await import("../src/desktop/run-summaries.js");

beforeEach(() => removeTree(CONFIG_DIR));
const create = extras => addJob({ name: "Morning check", prompt: "Check it.", schedule: "every 2h", workspace, ...extras });
let call = 0;
const step = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: "cause-" + ++call, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

// The run as the scheduler does it: only the model's replies are scripted.
async function realRun(job, ...replies) {
  const notices = [];
  const { api } = recordingProvider(...replies);
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async notice => { notices.push(notice); },
  });
  return { result, notices, run: listRuns(job.id, 1)[0] };
}

// An agent whose run has these tool results.
const finishing = (steps, { outcome = "Finished", reply = "Checked." } = {}) => ui => ({
  approvalMode: "auto", start: async () => {}, quit: async () => {}, setDirectory() {},
  async submit() {
    for (const [tool, result] of steps) ui.toolFinished(tool, result);
    ui.message("GIZMO", reply);
    ui.endRun(outcome);
  },
  sessionSnapshot: () => ({ messages: [{ role: "user", content: "Fixture check" }], taskNotes: [] }),
});

async function simulate(job, steps, options) {
  await runJobHere(job.id, { createAgent: finishing(steps, options) });
  return listRuns(job.id, 1)[0];
}

const seen = steps => {
  const causes = observeCauses();
  for (const [tool, result] of steps) causes.observe(tool, result);
  return causes.causes();
};
const read = (path, result = { content: "x", revision: "1" }) => [{ name: "read_file", args: { path } }, result];
const browse = (args, result) => [{ name: "browser", args }, result];
const fetchPage = (url, result) => [{ name: "web_fetch", args: { url } }, { url, final_url: url, ...result }];
const graph = (path, result) => [{ name: "graph_request", args: { path } }, result];

test("the three runs of the report each say a different cause", async () => {
  const expected = [
    [step("graph_request", { path: "/me/messages" }), { cause: "sign_in_needed", account: "microsoft" }, "Sign-in needed: Microsoft 365."],
    [step("web_fetch", { url: "http://127.0.0.1:9/private/report?key=hidden" }), { cause: "blocked", site: "127.0.0.1" }, "Blocked by approval or policy: 127.0.0.1."],
    [step("read_file", { path: "secret-plan.txt" }), { cause: "not_found", tool: "read_file" }, "Not found: File."],
  ];
  for (const [index, [failing, cause, text]] of expected.entries()) {
    const job = create({ name: "Check " + index });
    const { run, notices } = await realRun(job, step("load_tools", { groups: ["graph"] }), failing, final("Could not finish."));
    assert.equal(run.outcome, "Partial");
    assert.deepEqual(run.causes, [cause]);
    assert.ok(run.report.startsWith(text), run.report);
    assert.ok(notices[0].message.includes(text), notices[0].message);
    // Nothing of the call itself is in the cause, only in the private session.
    const saved = readFileSync(join(SCHEDULE_RUNS_DIR, job.id, listRunStems(job.id)[0] + ".json"), "utf8");
    assert.doesNotMatch(JSON.stringify([JSON.parse(saved).causes, JSON.parse(saved).reply]), /secret-plan|private\/report|hidden|:9/);
    const log = JSON.stringify(diagnosticEvents());
    assert.match(log, /tool/);
    assert.doesNotMatch(log, /secret-plan|private\/report|hidden/);
  }
});

test("a run whose steps all worked, or a one-time run that finished, has no cause", async () => {
  writeFileSync(join(workspace, "found.txt"), "here");
  const { run } = await realRun(create(), step("read_file", { path: "found.txt" }), final("Read it."));
  assert.equal(run.outcome, "Finished");
  assert.equal(run.causes, undefined);
  const once = await simulate(create({ schedule: "at 2099-01-01 09:00" }), [read("gone.txt", { error: "no", failure: "not_found" })]);
  assert.equal(once.outcome, "Finished");
  assert.equal(once.causes, undefined);
});

test("an expired sign-in, a refused approval, a changed page and a run with two causes", async () => {
  const session = { accessToken: async () => { throw new SignInRequired("Microsoft needs a@example.invalid to sign in again (AADSTS1): x", { expired: true }); } };
  const expired = await sendGraphRequest({ path: "/me/messages" }, { session });
  const changed = browse({ operation: "click", tab: "t1", ref: "e3" }, { error: "Ref e3 is not on this page any more.", failure: "page_changed", not_executed: true, tab: "t1" });
  const opened = browse({ operation: "open", url: "https://portal.example.invalid/orders?id=4" }, { ok: true, url: "https://portal.example.invalid/orders?id=4", tab: "t1" });
  assert.deepEqual((await simulate(create(), [graph("/me/messages", expired)])).causes, [{ cause: "sign_in_expired", account: "microsoft" }]);
  assert.deepEqual((await simulate(create(), [opened, changed])).causes, [{ cause: "page_changed", site: "portal.example.invalid" }]);
  const both = await simulate(create(), [opened, changed, graph("/me/messages", expired)]);
  assert.deepEqual(both.causes, [{ cause: "sign_in_expired", account: "microsoft" }, { cause: "page_changed", site: "portal.example.invalid" }]);
  assert.match(both.report, /^Sign-in expired: Microsoft 365\. Page changed: portal\.example\.invalid\.\n\nChecked\./);

  const asking = create();
  updateJobs(jobs => jobs.map(job => job.id === asking.id ? { ...job, approval_mode: "ask" } : job));
  const { run } = await realRun(asking, step("make_directory", { path: "new-folder" }), final("It needs approval."));
  assert.deepEqual(run.causes, [{ cause: "blocked", tool: "make_directory" }]);
  assert.deepEqual(causeStep(run.causes[0]), { label: "Check permissions", tab: "permissions" });
});

test("a step that failed and then worked in another way is not the cause", () => {
  const gone = { error: "no such file", failure: "not_found" };
  const page = "https://news.example.invalid/today?p=1";
  assert.deepEqual(seen([read("a/report.csv", gone), read(join(workspace, "a", "report.csv"))]), []);
  assert.deepEqual(seen([read("/a/report.csv", gone), [{ name: "extract_document", args: { path: "/a/report.csv" } }, { complete: true, items: [] }]]), []);
  assert.deepEqual(seen([fetchPage(page, { status: 403, error: "HTTP 403" }), browse({ operation: "open", url: page }, { ok: true, url: page, tab: "t1" })]), []);
  assert.deepEqual(seen([graph("/me/messages", { error: "x", sign_in_required: true }), graph("/me/events", { status: 200, items: [] })]), []);
  // Another item working says nothing about the one that failed.
  assert.deepEqual(seen([read("/a/report.csv", gone), read("/a/other.csv")]), [{ cause: "not_found", tool: "read_file" }]);
  assert.deepEqual(seen([read("projA/README.md", gone), read("projB/README.md")]), [{ cause: "not_found", tool: "read_file" }]);
  assert.deepEqual(seen([fetchPage(page, { status: 403, error: "HTTP 403" }), fetchPage("https://news.example.invalid/", { status: 200 })]),
    [{ cause: "access_denied", site: "news.example.invalid" }]);
});

test("a failed command is settled only by the same command or program", () => {
  const run = (command, result = { exit_code: 0, stdout: "" }) => [{ name: "run_shell", args: { command } }, result];
  const failed = { timed_out: true, error: "x" }, cause = [{ cause: "timed_out", tool: "run_shell" }];
  for (const [first, then] of [["backup.cmd", "backup.cmd"], ["backup.cmd --all", "BACKUP.cmd --quick"], ['& "C:\\Tools dir\\backup.cmd" x', '"c:/tools dir/Backup.cmd"'], ["pwsh -File C:\\a\\run.ps1", "& C:\\a\\run.ps1 -Quick"], ["./sync.sh", "bash sync.sh"],
    ["python3 /opt/sync.py --all", "python3 -u /opt/sync.py"], ["cd /srv && make all", "cd /srv && make all"]]) {
    assert.deepEqual(seen([run(first, failed), run(then)]), [], `${first} -> ${then}`);
  }
  for (const [first, then] of [["backup.cmd", "echo hi"], ["python3 sync.py", "python3 --version"], ["cd /srv && make all", "cd /srv && ls"], ["bash -c 'make all'", "bash -c 'true'"],
    // A script of the same name in another folder is another script.
    ["C:\\a\\run.ps1", "C:\\b\\run.ps1"], ["pwsh -File C:\\a\\run.ps1", "pwsh -File C:\\b\\run.ps1"], ["python3 /opt/a/sync.py", "python3 /opt/b/sync.py"]]) {
    assert.deepEqual(seen([run(first, failed), run(then)]), cause, `${first} -> ${then}`);
  }
  const inFolder = (cwd, result) => [{ name: "run_shell", args: { command: "bash sync.sh", cwd } }, result];
  assert.deepEqual(seen([inFolder("/srv/a", failed), inFolder("/srv/b", { exit_code: 0 })]), cause);
  assert.deepEqual(seen([inFolder("/srv/a", failed), inFolder("/srv/a", { exit_code: 0 })]), []);
});

test("a refused step is settled only when the same action succeeds later", () => {
  const refused = { error: "no", denied: true, not_executed: true, approval_status: "skipped" };
  const path = "/me/messages", body = { subject: "Hello" };
  const post = [{ name: "graph_request", args: { method: "POST", path, body } }, refused];
  const cause = [{ cause: "blocked", account: "microsoft" }];
  assert.deepEqual(seen([post, graph(path, { status: 200, items: [] })]), cause, "a read of the same place");
  assert.deepEqual(seen([post, [{ name: "graph_request", args: { method: "POST", path, body: { subject: "Other" } } }, { status: 201 }]]), cause);
  assert.deepEqual(seen([post, [post[0], { status: 201 }]]), []);
  // A change that failed is not made by reading the item either.
  assert.deepEqual(seen([[{ name: "graph_request", args: { method: "PATCH", path: path + "/A", body } }, { status: 404, error: "x" }], graph(path + "/A", { status: 200 })]),
    [{ cause: "not_found", account: "microsoft" }]);
  const url = "https://shop.example.invalid/cart", tab = "t1";
  const click = (ref, result = { ok: true, url, tab }) => browse({ operation: "click", tab, ref }, result);
  const opened = browse({ operation: "open", url }, { ok: true, url, tab });
  assert.deepEqual(seen([opened, click("e4", refused), click("e9")]), [{ cause: "blocked", tool: "browser" }]);
  assert.deepEqual(seen([opened, click("e4", refused), click("e4")]), []);
  // The same ref on another page is another control.
  assert.deepEqual(seen([opened, click("e4", refused), browse({ operation: "navigate", tab, url: url + "/2" }, { ok: true, url: url + "/2", tab }), click("e4", { ok: true, url: url + "/2", tab })]),
    [{ cause: "blocked", tool: "browser" }]);
});

test("a source a command could not read is not a look that found nothing", async () => {
  const windows = process.platform === "win32";
  const run = async (command, reply) => (await realRun(create(), step("run_shell", { command, cwd: workspace }), final(reply))).run.outcome;
  assert.ok(["Blocked", "Partial"].includes(await run(windows ? "Get-Content sales-missing.csv" : "cat sales-missing.csv", "Sales are fine.")));
  if (windows) return;
  writeFileSync(join(workspace, "log.txt"), "all quiet\n");
  assert.equal(await run("grep error log.txt", "No errors."), "Finished");
  for (const command of ["cat sales-missing.csv 2>&1", "cat sales-missing.csv 2>/dev/null", "find reports-missing 2>&1", "cat sales-missing.csv 2>/dev/null | grep total",
    "head -5 sales-missing.csv 2>&1"]) {
    assert.ok(["Blocked", "Partial"].includes(await run(command, "Sales are fine.")), command);
  }
});

test("an ordinary page whose address mentions a sign-in is not one that asks for it", async () => {
  const url = "https://docs.example.invalid/sso/setup", tab = "t1", long = "How to set up single sign-on. ".repeat(100);
  const opened = browse({ operation: "open", url }, { ok: true, url, tab });
  const more = [{ name: "list_files", args: { path: "." } }, { items: [], has_more: true }];
  // One page of a long list matters only to a task that watches for changes.
  assert.equal((await simulate(create({ notificationMode: "changes" }), [opened, more])).causes[0].cause, "other");
  const report = await simulate(create(), [opened, more]);
  assert.deepEqual([report.outcome, report.causes], ["Finished", undefined]);
  assert.deepEqual(seen([opened]), []);
  assert.deepEqual(seen([browse({ operation: "open", url: "https://accounts.example.invalid/list" }, { ok: true, url: "https://accounts.example.invalid/list", tab })]), []);
  assert.deepEqual(seen([opened, browse({ operation: "read", tab }, { ok: true, url, tab, total_chars: long.length, offset: 0, text: long })]), []);
  assert.deepEqual(seen([browse({ operation: "open", url: "https://docs.example.invalid/" }, { ok: true, url: "https://docs.example.invalid/", tab }),
    browse({ operation: "click", tab, ref: "e2" }, { ok: true, url, tab })]), [], "a link to it");
  assert.deepEqual(seen([fetchPage(url, { status: 500, error: "HTTP 500" })]), [{ cause: "other" }]);
  // The page asked for is a sign-in page with next to nothing on it.
  assert.deepEqual(seen([opened, browse({ operation: "read", tab }, { ok: true, url, tab, total_chars: 40, offset: 0, text: "User name Password" })]),
    [{ cause: "sign_in_needed", site: "docs.example.invalid" }]);
});

test("a short page on an accounts host is a sign-in page only when it looks like one", () => {
  const url = "https://accounts.example.invalid/invoices/7", tab = "t1", cause = [{ cause: "sign_in_needed", site: "accounts.example.invalid" }];
  const invoice = "Invoice 7. Hosting, one month. 12.00 EUR. ".repeat(50).slice(0, 1_500);
  const opened = browse({ operation: "open", url }, { ok: true, url, tab });
  const outline = content => browse({ operation: "snapshot", tab }, { ok: true, url, tab, content });
  assert.deepEqual(seen([opened, browse({ operation: "read", tab }, { ok: true, url, tab, total_chars: invoice.length, offset: 0, text: invoice })]), []);
  assert.deepEqual(seen([opened, outline(invoice)]), []);
  assert.deepEqual(seen([browse({ operation: "open", url }, { ok: true, url, tab, page: { content: invoice } })]), []);
  assert.deepEqual(seen([opened, outline(invoice.slice(0, 1_000) + '\n[e3] textbox "Email"\n[e4] textbox "Password" value="" required')]), cause);
  assert.deepEqual(seen([opened, outline('[e1] textbox "Email or phone"\n[e2] button "Next"')]), cause);
});

test("a page that asks for a sign-in names the site that was asked for, never the page", () => {
  const url = "https://portal.example.invalid/reports/42?token=hidden";
  const signIn = "https://login.identity.example.invalid/oauth2/authorize?x=1";
  const cause = [{ cause: "sign_in_needed", site: "portal.example.invalid" }];
  assert.deepEqual(seen([browse({ operation: "open", url }, { ok: true, url: signIn, tab: "t1" }),
    browse({ operation: "show", tab: "t1" }, { error: "nobody", not_executed: true, tab: "t1" })]), cause);
  assert.deepEqual(seen([browse({ operation: "open", url }, { ok: true, url, tab: "t1", certificate_request: { site: "portal.example.invalid" } })]), cause);
  assert.deepEqual(seen([browse({ operation: "open", url }, { ok: true, url, tab: "t1", sign_in_request: { site: "portal.example.invalid" } })]), cause);
  // The single sign-on finished by itself.
  assert.deepEqual(seen([browse({ operation: "open", url }, { ok: true, url: signIn, tab: "t1" }), browse({ operation: "read", tab: "t1" }, { ok: true, url, tab: "t1", text: "x" })]), []);
});

test("the site that needs the user is the one the tab is on, not one it came from", () => {
  const stopOf = steps => { const causes = observeCauses(); for (const [tool, result] of steps) causes.observe(tool, result); return causes.stop(); };
  const portal = "https://portal.example.invalid/", pay = "https://pay.example.invalid/verify", login = "https://login.example.invalid/signin", tab = "t1";
  const opened = browse({ operation: "open", url: portal }, { ok: true, url: portal, tab });
  const click = url => browse({ operation: "click", tab, ref: "e2" }, { ok: true, url, tab });
  const show = site => browse({ operation: "show", tab, wait: true }, { error: "nobody", not_executed: true, tab, needs_user: { site } });
  const atPay = { cause: "needs_user", site: "pay.example.invalid", origin: "https://pay.example.invalid" };
  assert.deepEqual(stopOf([opened, click(pay), show("pay.example.invalid")]), atPay);
  assert.deepEqual(stopOf([opened, click(portal), show("pay.example.invalid")]), atPay, "the page went on by itself");
  // Sent to a sign-in, the site asked for is still the one to open.
  assert.deepEqual(stopOf([opened, click(login), show("login.example.invalid")]), { cause: "sign_in_needed", site: "portal.example.invalid", origin: "https://portal.example.invalid" });
  // A sign-in prompt names who asks, which may be neither: here a proxy, and a site the page passes through.
  const asks = sign_in_request => browse({ operation: "open", url: portal }, { ok: true, url: "about:blank", tab, sign_in_request });
  const proxy = stopOf([asks({ proxy: "10.0.0.7:3128", origin: "https://portal.example.invalid" })]);
  assert.deepEqual(proxy, { cause: "sign_in_needed", site: "10.0.0.7:3128", origin: "https://portal.example.invalid", proxy: true, page: "portal.example.invalid" });
  assert.deepEqual(stopOf([asks({ site: "sso%21.example.invalid:8443", origin: "https://sso!.example.invalid:8443" })]),
    { cause: "sign_in_needed", site: "sso%21.example.invalid:8443", origin: "https://sso!.example.invalid:8443", page: "portal.example.invalid" });
  assert.deepEqual(stopOf([asks({ site: "portal.example.invalid", origin: "https://portal.example.invalid" })]), { cause: "sign_in_needed", site: "portal.example.invalid", origin: "https://portal.example.invalid" });
  assert.equal(stopOf([asks({ proxy: "10.0.0.7:3128" }), opened]), null, "the page was shown after all");
  // Failed or not, the prompt is the cause.
  assert.equal(stopOf([browse({ operation: "open", url: portal }, { error: "The page took too long.", timed_out: true, tab, sign_in_request: { site: "portal.example.invalid" } })]).cause, "sign_in_needed");
  assert.equal(causesText([proxy]), "Sign-in needed: the proxy 10.0.0.7:3128.");
  assert.equal(causesText([{ cause: "sign_in_needed", site: "sso%21.example.invalid:8443" }]), "Sign-in needed: sso%21.example.invalid:8443.");
  for (const site of ["a.example/path", "user@a.example", "a.example:80:80", "a%2g.example", "a b"]) assert.equal(causesText([{ cause: "sign_in_needed", site }]), "Sign-in needed.", site);
  assert.equal(causesText([atPay]), "Needs you: pay.example.invalid.");
  assert.match(causeStep(atPay).hint, /Do what it asks/);
});

test("connected apps, batches and errors without a cause", () => {
  const app = (reason, extra) => [{ name: "app_read", args: { app: "slack", action: "messages" } }, { error: "x", reason, ...extra }];
  for (const [reason, cause] of [["unconfigured", "sign_in_needed"], ["expired", "sign_in_expired"], ["permissions", "access_denied"], ["missing", "not_found"], ["timeout", "timed_out"]]) {
    assert.deepEqual(seen([app(reason)]), [{ cause, account: "slack" }]);
  }
  assert.deepEqual(seen([app("unavailable", { failure: "network" })]), [{ cause: "network", account: "slack" }]);
  const batch = { name: "graph_request", args: { path: "/$batch", method: "POST", body: { requests: [{ id: "a", method: "GET", url: "/me/messages" }, { id: "b", method: "GET", url: "/me/drive/root/children" }] } } };
  assert.deepEqual(seen([[batch, { status: 200, error: "1 of 2", data: { responses: [{ id: "a", status: 200 }, { id: "b", status: 403 }] } }]]), [{ cause: "access_denied", account: "microsoft" }]);
  // A custom tool's own words never become a cause, and its name is not shown.
  assert.deepEqual(seen([[{ name: "my_private_tool", args: {} }, { error: "sign in required", failure: "Sign in at https://x.invalid" }]]), [{ cause: "other" }]);
  assert.deepEqual([failureField({ code: "ENOENT" }), failureField({ cause: { code: "ENOTFOUND" } }), failureField({ name: "TimeoutError" }), failureField(new Error("not found"))],
    [{ failure: "not_found" }, { failure: "network" }, { failure: "timed_out" }, {}]);
});

test("the file and Graph tools set the field themselves, in their workers too", async () => {
  const { signal } = new AbortController();
  const path = join(workspace, "missing", "nothing.txt");
  for (const [name, args] of [["read_file", { path }], ["file_info", { path }], ["list_files", { path }], ["find_files", { path, pattern: "*" }],
    ["search_files", { path, pattern: "x" }], ["extract_document", { path }], ["copy_path", { source: path, destination: join(workspace, "copy") }]]) {
    const result = await TOOL_REGISTRY[name](args, { signal });
    assert.equal(result.failure, "not_found", `${name}: ${JSON.stringify(result)}`);
  }
  const session = { accessToken: async () => ({ token: "t", cloud: { graph: "https://graph.example.invalid", name: "global" }, permissions: [], account: {} }) };
  const send = error => sendGraphRequest({ path: "/me/messages" }, { session, fetch: async () => { throw error; } });
  assert.equal((await send(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }))).failure, "network");
  assert.equal((await send(new DOMException("late", "TimeoutError"))).failure, "timed_out");
});

test("a connected app that cannot be reached says so in a field", async () => {
  const record = { app: "slack", ref: "r", keyRef: "k", account: "Work", scheduled: true, granted: [] };
  const catalog = [{ id: "slack", name: "Slack", auth: "bearer", hosts: ["slack.example.invalid"],
    actions: { list: { description: "x", run: (_input, request) => request({ url: "https://slack.example.invalid/list" }) } } }];
  const service = createAppService({ catalog, accounts: { current: () => record, load: async () => ({ accessToken: "fixture-token" }), list: () => new Map([["slack", record]]) },
    fetchImpl: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); } });
  const result = await service.read({ app: "slack", action: "list" });
  assert.equal(result.failure, "network");
  assert.deepEqual(seen([[{ name: "app_read", args: { app: "slack", action: "list" } }, result]]), [{ cause: "network", account: "slack" }]);
});

test("a record keeps only checked causes, older records open and unknown causes show the general text", () => {
  const job = create();
  const started = new Date(Date.now() - 60_000).toISOString();
  const record = { started, finished: started, outcome: "Partial", reply: "Text", errors: [], sessionId: null };
  writeRunRecord(job, { ...record, causes: [{ cause: "not_found", tool: "read_file", path: "/home/x/secret" }, { cause: "sign_in_needed", site: "https://a.invalid/path" },
    { cause: "timed_out", tool: "my_private_tool" }], accounts: ["microsoft", "someone@example.invalid"] });
  const stem = listRunStems(job.id)[0];
  const path = join(SCHEDULE_RUNS_DIR, job.id, stem + ".json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(saved.causes, [{ cause: "not_found", tool: "read_file" }, { cause: "sign_in_needed" }, { cause: "timed_out" }]);
  assert.deepEqual(saved.accounts, ["microsoft"]);
  // What 6.4 reads is as it was.
  assert.deepEqual([saved.format, saved.outcome, saved.reply, saved.errors], [1, "Partial", "Text", []]);
  assert.match(readFileSync(path.replace(/json$/, "md"), "utf8"), /^- Cause: Not found: File\. Sign-in needed\. Timed out\.$/m);

  const { causes: _causes, accounts: _accounts, ...old } = saved;
  writeFileSync(path, JSON.stringify(old));
  assert.equal(readRun(job.id, stem).causes, undefined);
  assert.equal(readRun(job.id, stem).report, "Text");
  writeFileSync(path, JSON.stringify({ ...old, causes: [{ cause: "quota_reached", account: "newer" }] }));
  const newer = readRun(job.id, stem);
  assert.equal(causesText(newer.causes), GENERAL_CAUSE_TEXT);
  assert.ok(markup(RunReport, { id: `main/${job.id}/${stem}`, entry: { ...newer, report: "" } }).includes(GENERAL_CAUSE_TEXT));
  assert.deepEqual([runCauses("x"), runCauses([null]), causesKey([{ cause: "other" }])], [[], [{ cause: "other" }], ""]);
});

test("two tools with one name in the report are one cause, and each next step can settle it", () => {
  const twice = runCauses([{ cause: "not_found", tool: "extract_document" }, { cause: "not_found", tool: "read_document_excerpt" }, { cause: "not_found", tool: "read_file" }]);
  assert.equal(causesText(twice), "Not found: Document. Not found: File.");
  const kept = causeStep({ cause: "blocked", site: "127.0.0.1" });
  assert.equal(kept.tab, undefined, "no setting allows a private address");
  assert.match(kept.hint, /public/);
});

test("an app this bot may not use is not signed out", async () => {
  const record = { app: "slack", ref: "r", keyRef: "k", account: "Work", scheduled: true, granted: [], botAccess: [{ owner: "someone", created: "2026-01-01T00:00:00.000Z" }] };
  const catalog = [{ id: "slack", name: "Slack", auth: "bearer", hosts: [], actions: { list: { description: "x", run: async () => [] } } }];
  const service = createAppService({ catalog, accounts: { current: () => record, load: async () => ({}), list: () => new Map([["slack", record]]) } });
  const read = [{ name: "app_read", args: { app: "slack", action: "list" } }, await service.read({ app: "slack", action: "list" })];
  assert.deepEqual(seen([read]), [{ cause: "access_denied", account: "slack" }]);
  assert.deepEqual(causeStep(seen([read])[0]), { label: "Check access", tab: "connections" });
});

test("every incomplete agent run has a cause: other when no step says more", async () => {
  // Nothing failed that the host saw, yet the run says it is incomplete.
  assert.deepEqual((await simulate(create({ name: "Silent" }), [], { outcome: "Partial" })).causes, [{ cause: "other" }]);
  const run = await simulate(create(), [read("a.txt", { error: "binary data" })]);
  assert.equal(run.outcome, "Partial");
  assert.deepEqual(run.causes, [{ cause: "other" }]);
  assert.ok(run.report.startsWith(GENERAL_CAUSE_TEXT));
  const gone = create({ name: "Gone" });
  updateJobs(jobs => jobs.map(job => job.id === gone.id ? { ...job, workspace: join(workspace, "no-such-folder") } : job));
  await runJobHere(gone.id, {});
  assert.deepEqual(listRuns(gone.id, 1)[0].causes, [{ cause: "not_found", tool: "list_files" }]);
});

// --- Before a run ---------------------------------------------------------------

const at = Date.now();
const expired = { causes: [{ cause: "sign_in_expired", account: "microsoft" }] };
const signedOut = { graph: () => ({ signedIn: false, account: null, problem: "" }) };
const lapsed = { graph: () => ({ signedIn: false, account: {}, problem: "Microsoft needs you" }) };
// A sign-in made before any of this, that this process has not used yet, and one it just renewed.
const unchecked = { graph: () => ({ signedIn: true, account: { signed_in_at: new Date(at - 60_000).toISOString() }, problem: "", renewedAt: 0 }) };
const renewed = { graph: () => ({ signedIn: true, account: {}, problem: "", renewedAt: Date.now() }) };
const mail = result => graph("/me/messages", result);
const mailRead = mail({ status: 200, items: [] });
const mailExpired = mail({ error: "x", sign_in_required: true, sign_in_expired: true, not_executed: true });
// What the check before this run tells the user.
async function told(job, sources) {
  const messages = [];
  await signInNotice(job, async message => { messages.push(message); return { ok: true }; }, sources);
  return messages;
}

test("the check covers only accounts the task is known to use", async () => {
  const job = create({ prompt: "Read my Outlook mail and Slack." });
  assert.deepEqual(taskAccounts(job), []);
  assert.deepEqual(await told(job, { graph: () => assert.fail("nothing is known to be used") }), []);
  await simulate(job, [mailRead, [{ name: "app_read", args: { app: "slack", action: "messages" } }, { error: "x", reason: "expired" }]]);
  assert.deepEqual(taskAccounts(job), ["microsoft", "slack"]);
  await new Promise(resolve => setTimeout(resolve, 5));
  await simulate(job, [read("a.txt")]);
  assert.deepEqual(taskAccounts(job), [], "a later run went as planned without them");
  assert.deepEqual(taskAccounts({ ...job, scope: BRIEF_SCOPE, briefSource: "google" }), ["google"]);
});

test("saved sign-ins are judged from their local state alone", () => {
  const apps = () => [{ id: "slack", connection: null }, { id: "linear", connection: { scheduled: true, checkedAt: "2026-03-01T00:00:00.000Z" } }];
  assert.deepEqual([...accountStates(["microsoft", "slack", "linear", "notion"], { ...signedOut, apps })],
    [["microsoft", { cause: "sign_in_needed" }], ["slack", { cause: "sign_in_needed" }], ["linear", { worked: Date.parse("2026-03-01") }]]);
  assert.deepEqual(accountStates(["microsoft"], lapsed).get("microsoft"), { cause: "sign_in_expired" });
  // A keyring that cannot be read is no news about the sign-in.
  assert.equal(accountStates(["microsoft"], { graph: () => ({ signedIn: false, account: null, problem: "keyring" }) }).size, 0);
  assert.equal(accountStates(["microsoft"], { graph: () => { throw new Error("locked"); } }).size, 0);
});

test("a problem is reported once until it changes, across the tasks that share the account", async () => {
  const one = create(), two = create({ name: "Evening check" });
  for (const job of [one, two]) await simulate(job, [mailRead]);
  assert.deepEqual(await told(one, signedOut), ["Sign-in needed: Microsoft 365. This task uses this account and is starting now. Sign in under Settings, Accounts."]);
  assert.deepEqual([await told(one, signedOut), await told(two, signedOut)], [[], []]);
  assert.match((await told(two, lapsed))[0], /^Sign-in expired: Microsoft 365\./);
  assert.deepEqual(await told(one, lapsed), []);
  // One that has not been used since says nothing: the mark stays.
  assert.deepEqual([await told(two, unchecked), await told(two, lapsed)], [[], []]);
  assert.deepEqual(await told(two, renewed), []);
  assert.match((await told(one, lapsed))[0], /expired/, "it worked, and broke again");
  // Two checks at the same moment give one notice.
  await told(one, renewed);
  assert.equal((await Promise.all([told(one, lapsed), told(two, lapsed)])).flat().length, 1);
});

test("a restart does not repeat a problem, and the periodic renewal shares its mark", async () => {
  const job = create();
  await simulate(job, [mailRead]);
  let record = { version: 1, cloud: "Global", tenant: "tenant-guid", client_id: "client", scope: "User.Read", permissions: ["User.Read"],
    account: { username: "ada@example.invalid", name: "Ada", object_id: "1" }, refresh_token: "saved", signed_in_at: new Date(Date.now() - 60_000).toISOString() };
  const store = { persistent: true, description: "", version: () => 1, load: async () => ({ ...record }), save: async next => { record = next; return 1; },
    readAccount: () => ({ ...record.account, cloud: record.cloud, tenant: record.tenant, permissions: record.permissions, signed_in_at: record.signed_in_at }) };
  let grant = { status: 400, body: { error: "invalid_grant", error_description: "AADSTS700082: expired" } };
  const fetch = async () => new Response(JSON.stringify(grant.body), { status: grant.status, headers: { "content-type": "application/json" } });
  const notices = [];
  const notify = async notice => { notices.push(notice.message ?? notice); return { ok: true }; };
  async function start() {
    const connection = createGraphConnection({ session: createGraphSession({ store, fetch, openBrowser: async () => false }), notify });
    const check = () => signInNotice(job, notify, { graph: () => connection.session.status() });
    await check();
    const { state } = await connection.refresh();
    await check();
    await new Promise(resolve => setTimeout(resolve, 50));
    return state;
  }
  for (let round = 0; round < 3; round++) assert.equal(await start(), "expired");
  assert.equal(notices.length, 1, notices.join(" | "));
  // Microsoft accepted it again, so the next expiry is news.
  const expired = grant;
  grant = { status: 200, body: { access_token: "token", expires_in: 3600, scope: "User.Read" } };
  assert.equal(await start(), "ok");
  grant = expired;
  await start();
  assert.equal(notices.length, 2, notices.join(" | "));
});

test("a notice that could not be shown is tried again", async () => {
  const problem = [{ account: "microsoft", cause: "sign_in_expired" }];
  let tries = 0;
  assert.equal(await reportSignIns(problem, async () => { tries++; throw new Error("gone"); }), false);
  assert.equal(await reportSignIns(problem, async () => { tries++; return { error: "Notifications are unavailable." }; }), false);
  assert.equal(await reportSignIns(problem, async () => { tries++; }), true);
  assert.equal(await reportSignIns(problem, async () => { tries++; }), false);
  assert.equal(tries, 3);
  // A process that ended while sending does not keep it to itself for good.
  await signInsWork(new Map([["microsoft", Date.now() + 1]]));
  void reportSignIns(problem, () => new Promise(() => {}), { now: 1_000 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await reportSignIns(problem, async () => {}, { now: 2_000 }), false);
  assert.equal(await reportSignIns(problem, async () => {}, { now: 1_000 + 3 * 60_000 }), true);
});

test("a sign-in that worked early in a run does not clear a problem found after it", async () => {
  const problem = [{ account: "microsoft", cause: "sign_in_expired" }];
  // The mail is read; the renewal finds the sign-in expired while the run goes on.
  const createAgent = ui => ({ ...finishing([])(ui), async submit() {
    ui.toolFinished(...mailRead);
    await new Promise(resolve => setTimeout(resolve, 5));
    await reportSignIns(problem, async () => {});
    await new Promise(resolve => setTimeout(resolve, 5));
    ui.message("GIZMO", "Checked.");
    ui.endRun("Finished");
  } });
  await runJobHere(create().id, { createAgent });
  let again = 0;
  await reportSignIns(problem, async () => { again++; });
  assert.equal(again, 0, "the mark is newer than the step");
});

test("a mark dated in the future counts from now", async () => {
  const problem = [{ account: "microsoft", cause: "sign_in_expired" }];
  const day = 24 * 60 * 60_000, later = Date.now() + day;
  // Told while the clock was a day ahead; the sign-in works again since.
  assert.equal(await reportSignIns(problem, async () => {}, { now: later }), true);
  await signInsWork(new Map([["microsoft", Date.now() - 1_000]]));
  assert.equal(await reportSignIns(problem, async () => {}), false, "it worked before the mark, as far as anyone knows");
  await new Promise(resolve => setTimeout(resolve, 5));
  await signInsWork(new Map([["microsoft", Date.now()]]));
  assert.equal(await reportSignIns(problem, async () => {}), true);
  // One whose sender ended does not hold the notice back until then either.
  removeTree(CONFIG_DIR);
  void reportSignIns(problem, () => new Promise(() => {}), { now: later });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await reportSignIns(problem, async () => {}, { now: later - day }), false);
  assert.equal(await reportSignIns(problem, async () => {}, { now: later - day + 3 * 60_000 }), true);
});

test("every unattended run that finds a sign-in expired leads to one notice that says so", async () => {
  const runs = [create({ name: "Recurring" }), create({ name: "Once", schedule: "at 2099-01-01 09:00" }), createBot({ name: "On demand", mission: "Check the mail.", workspace })];
  for (const job of runs) {
    for (const ownerNotifies of [false, true]) {
      const notices = [];
      const notify = async notice => { notices.push(notice.message); };
      queueJobRun(job.id);
      const scheduler = startScheduler({ intervalMs: 60_000, notify, ownerNotifies, signInNotice: (task, send) => signInNotice(task, send, unchecked),
        runJob: task => runJobHere(task.id, { createAgent: finishing([mailExpired]), notify: ownerNotifies ? null : notify }) });
      await scheduler.tick();
      scheduler.stop();
      await scheduler.idle();
      assert.equal(notices.length, 1, `${job.name}: ${notices.join(" | ")}`);
      assert.match(notices[0], /^Partial: Sign-in expired: Microsoft 365\./);
      const [run] = listRuns(job.id, 1);
      assert.deepEqual([run.outcome, run.causes], ["Partial", expired.causes]);
      assert.match(run.report, /^Sign-in expired: Microsoft 365\.\n\nChecked\.$/);
      // The renewal that finds the same thing later has nothing to add.
      let again = 0;
      await reportSignIns(expired.causes, async () => { again++; });
      assert.equal(again, 0, "already told");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  // A run that read the account after all shows that the sign-in works again.
  await simulate(runs[0], [mailExpired, mailRead]);
  assert.equal(await reportSignIns(expired.causes, async () => {}), true);
});

test("the scheduler tells the user as the run starts, and the run goes on whatever the check does", async () => {
  const job = create();
  for (const check of [(_job, send) => send("Sign-in needed: Microsoft 365."), () => {}, () => { throw new Error("broken"); }, () => new Promise(() => {})]) {
    const notices = [], runs = [];
    queueJobRun(job.id);
    const scheduler = startScheduler({ intervalMs: 60_000, notify: async notice => { notices.push(notice.message); }, signInNotice: check,
      runJob: async run => {
        runs.push(run.id);
        mkdirSync(dirname(join(SCHEDULE_RUNS_DIR, "x")), { recursive: true });
        return { outcome: "Finished", runRecord: "fixture" };
      } });
    await scheduler.tick();
    scheduler.stop();
    await scheduler.idle();
    assert.deepEqual(runs, [job.id]);
    assert.deepEqual(notices, check.toString().includes("Sign-in") ? ["Sign-in needed: Microsoft 365."] : []);
  }
});

// --- Activity --------------------------------------------------------------------

const issue = (task, minute, extra) => ({ id: `main/${task}/2026-03-01T02-${minute}-00-000Z`, owner: "main", bot: "Gizmo", task,
  started: `2026-03-01T02:${minute}:00.000Z`, outcome: "Partial", refused: 0, gaps: 0, summary: "Report", ...extra });

test("repeated failures with the same cause take one row in Needs review", () => {
  const items = [issue("mail", 50, expired), issue("other", 45, expired), issue("mail", 40, { causes: [{ cause: "timed_out" }] }), issue("mail", 30, expired), issue("mail", 20, expired),
    issue("mail", 10, { causes: [{ cause: "other" }] }), issue("mail", 5, { causes: [{ cause: "other" }] })];
  assert.deepEqual(groupRepeats(items).map(row => [row.task, row.repeats?.length ?? 0]), [["mail", 2], ["other", 0], ["mail", 0], ["mail", 0], ["mail", 0]]);
  // A step that waits for the user's decision is never folded away.
  assert.equal(groupRepeats([issue("mail", 50, { ...expired, refused: 1 }), issue("mail", 40, { ...expired, refused: 1 })]).length, 2);
  // In a task's own results, a different run in between ends the group.
  assert.deepEqual(groupInARow([items[0], items[3], items[2], items[4]]).map(row => row.repeats?.length ?? 0), [1, 0, 0]);
  const html = markup(ReviewPage, { handlers: {}, review: { data: { items } } });
  assert.match(html, /2 earlier runs with the same cause/);
  assert.match(html, /Mark 3 reviewed/);
  assert.match(html, /Sign-in expired: Microsoft 365\./);
  assert.match(html, /7 runs/);
});

test("Needs review gets a run's causes, and its report offers the next step", async () => {
  const job = create();
  await simulate(job, [graph("/me/messages", { error: "x", sign_in_required: true, sign_in_expired: true })]);
  const [found] = jobIssues({ id: job.id });
  assert.deepEqual(found.causes, expired.causes);
  const run = listRuns(job.id, 1)[0];
  const show = entry => markup(RunReport, { id: `main/${job.id}/${listRunStems(job.id)[0]}`, entry });
  const html = show(run);
  assert.match(html, /Why this run was incomplete[^]*Sign-in expired: Microsoft 365<[^]*<button[^>]*>Sign in</);
  assert.equal(html.split("Sign-in expired").length, 2, "said once");
  assert.match(show({ ...run, causes: [{ cause: "sign_in_needed", site: "portal.example.invalid" }] }), /Sign-in needed: portal\.example\.invalid[^]*Browser panel/);
  assert.doesNotMatch(show({ ...run, outcome: "Timed out", causes: [{ cause: "timed_out" }] }), /Why this run/);
});
