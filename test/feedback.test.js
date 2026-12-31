// Drive a real interactive turn through the same approval and handler used
// in the app. The only external boundary is a synthetic response.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const fixture = agentFixture("feedback");
const { APPROVALS_PATH, CONFIG_PATH, CONFIG_DIR, PACKAGE_ROOT } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { final, callsWith, recordingProvider } = await import("./helpers/model-replies.js");
const { currentRelease } = await import("../src/update/release.js");
const { FEEDBACK_URL, ISSUES_URL, TECHNICAL_SCHEMA, prepareReport, publicVersion } = await import("../src/feedback/report.js");
const { default: feature } = await import("../src/features/feedback.js");
const { technicalFacts } = await import("../src/feedback/technical.js");
const { createTelemetry } = await import("../src/telemetry.js");
const { ALL_TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { featureList } = await import("../src/features/index.js");
const { saveSession } = await import("../src/sessions.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");
const { approvalText } = await import("../src/terminal-ui-shared.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const tool = "submit_gizmo_issue";
const version = publicVersion(currentRelease(PACKAGE_ROOT).version);
const bug = {
  kind: "bug", action: "Restore", subject: "chat history", surface: "Desktop app",
  steps: ["Start a new chat", "Switch bots", "Restart Gizmo"], observed: "Saved items are missing",
  expected: "Saved changes survive a restart", frequency: "Every time", impact: "Requires repeating work",
  regression: "After an update", workaround: "Reopen the window",
};
const featureRequest = {
  kind: "feature", action: "Search", subject: "chat history", option: "across bots",
  expected: "All matching items appear", benefit: "Find information faster",
};
const privateText = "fictional@example.test";
// What the person approved, rebuilt from what was sent.
const sentReport = (args, body) => prepareReport(args, version, JSON.parse(body).technical ?? null);

async function run(args, { mode = "native", answer = () => true, decision = "allow", before = [], ...dependencies } = {}) {
  process.env.TOOL_MODE = mode;
  writeFileSync(CONFIG_PATH, baseConfig.replace("TOOL_MODE=native", `TOOL_MODE=${mode}`));
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", decision }] }));
  const prompts = [];
  const ui = recordingUi({ confirmTool(request, options) {
    prompts.push({ request, options });
    return answer(request);
  } });
  const call = (name, input) => mode === "native" ? callsWith(name, input) : final(`gizmo: ${name}(${JSON.stringify(input)})`);
  const flow = recordingProvider(call("load_tools", { groups: ["feedback"] }), ...before.map(step => call(...step)), call(tool, args), final("Done."));
  const agent = fixture.quitAfter(createAgent(ui, {
    executeLlmCall: flow.api, loadCustomTools: async () => [], processHooks: false, ...dependencies,
  }));
  await agent.start();
  try {
    await agent.submit(`Please report this to Gizmo. My private email is ${privateText}.`);
    return { prompts, sent: flow.sent, result: agent.conversation.at(-2)?.content };
  } finally { await agent.quit(); }
}

for (const [mode, args, status] of [["native", bug, 201], ["bridge", featureRequest, 200]]) {
  test(`${mode} shows the exact public report, asks even with an allow rule and sends only fixed choices`, async t => {
    const requests = [];
    let reviewed = false;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push({ url, init, reviewed });
      return Response.json({ number: 124, digest: JSON.parse(init.body).digest, url: "https://untrusted.invalid/" }, { status });
    });
    const { prompts, sent, result } = await run(args, { mode, answer() { reviewed = true; return true; } });
    assert.match(JSON.stringify(sent[0].messages), /- feedback: Gizmo feedback/);
    assert.match(JSON.stringify(sent[1].messages), /never use the user's GitHub account/);
    assert.equal(prompts.length, 1);
    const [{ request, options }] = prompts;
    assert.equal(options.allowAlways, false);
    assert.equal(request.reviewRequired, true);
    const label = formatToolApproval(request);
    const card = approvalView({ ...request, tool, label, allowAlways: true });
    assert.equal(card.defaultAction, "deny");
    assert.equal(card.allowAlways, false);
    assert.match(card.title, /public GitHub issue/);
    assert.ok(card.effect.where.includes(ISSUES_URL));
    assert.ok(card.effect.where.includes(new URL(FEEDBACK_URL).host));
    const terminal = approvalText(request, options);
    assert.equal(terminal.heading, card.title);
    assert.equal(terminal.always, false);
    assert.equal(requests.length, 1);
    const [post] = requests;
    const report = sentReport(args, post.init.body);
    assert.ok(card.details.endsWith(report.title + "\n\n" + report.body));
    assert.equal(post.reviewed, true);
    assert.equal(post.url, FEEDBACK_URL);
    assert.equal(post.init.method, "POST");
    assert.equal(post.init.credentials, "omit");
    assert.equal(post.init.redirect, "error");
    assert.deepEqual(post.init.headers, { "Content-Type": "application/json", "User-Agent": "Gizmo" });
    assert.equal(post.init.body, report.payload);
    const { technical, ...rest } = JSON.parse(post.init.body);
    assert.deepEqual(rest, { choices: args, version, digest: report.digest });
    assert.equal(technical?.tool_calls, args.kind === "bug" ? "native tool calls" : undefined);
    assert.ok(!JSON.stringify(post).includes(privateText));
    assert.ok(!JSON.stringify(post).includes(fixture.root));
    assert.ok(result.includes(`${ISSUES_URL}/124`));
    assert.ok(result.includes(status === 201 ? "issue_created" : "issue_already_filed"));
    assert.doesNotMatch(result, /untrusted/);
  });
}

test("refusal, unattended and read-only work and a change while approving never post", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => Response.error());
  for (const options of [{ answer: () => false }, { answer: () => "always" },
    { answer: request => { request.args.action = "Open"; return true; } }]) {
    const { prompts, result } = await run(bug, options);
    assert.equal(prompts.length, 1);
    assert.match(result, /denied|changed/);
  }
  for (const options of [{ headless: true }, { readOnly: true }, { decision: "deny" }]) {
    const { prompts } = await run(bug, options);
    assert.equal(prompts.length, 0);
  }
  assert.equal(availableToSubagents(feature.definitions[0]), false);
  assert.equal(calls.mock.callCount(), 0);
});

test("no free text, user identifiers, extra fields or made-up symptoms reach a review or the network", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => Response.error());
  for (const invalid of [{ ...featureRequest, observed: "An error appears" }, { ...bug, benefit: featureRequest.benefit },
    { ...bug, observed: undefined }, { ...bug, body: privateText }, { ...bug, steps: [privateText] },
    { ...bug, version: "29.1.0" }, { ...bug, subject: privateText }, { ...bug, details: [privateText] },
    { ...bug, conditions: ["In every chat", "In every chat"] }, { ...bug, needs: ["Show progress"] },
    { ...featureRequest, tried: ["Restart Gizmo"] }, { ...bug, technical: { system: privateText } }]) {
    assert.throws(() => prepareReport(invalid, version));
    assert.equal((await run(invalid)).prompts.length, 0);
  }
  assert.equal(calls.mock.callCount(), 0);
  assert.equal(publicVersion("29.1.0+local"), null);
  assert.equal(publicVersion("29.1.0-beta.private"), null);
  assert.match(prepareReport(featureRequest, "29.1.0-beta.20290102.2").body, /29\.1 beta \(Jan 2\).*20290102\.2/);
});

test("each review belongs to one interactive dispatch with unchanged input and a live signal", async t => {
  const calls = t.mock.method(globalThis, "fetch", async () => Response.error());
  const submit = feature.handlers[tool];
  const review = feature.definitions[0].approvalDetail;
  const signal = new AbortController().signal;
  const context = { signal, headless: () => false };
  assert.equal((await submit(bug, context)).not_executed, true);
  for (const override of [{ scheduled: true }, { subagent: true }, { headless: () => true }, { signal: AbortSignal.abort() }]) {
    review(bug, context);
    assert.equal((await submit(bug, { ...context, ...override })).not_executed, true);
    assert.equal((await submit(bug, context)).not_executed, true);
  }
  const cancelled = { ...context, signal: AbortSignal.abort() };
  review(bug, cancelled);
  await assert.rejects(submit(bug, cancelled), { name: "AbortError" });
  assert.equal(calls.mock.callCount(), 0);
});

test("the shared limit shows the wait and another submission needs a new approval", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) =>
    Response.json({ number: 456, digest: JSON.parse(init.body).digest }, { status: 201 }));
  calls.mock.mockImplementationOnce(async () =>
    Response.json({ error: "limited" }, { status: 429, headers: { "Retry-After": "540" } }));
  const limited = await run(bug);
  assert.equal(limited.prompts.length, 1);
  assert.match(limited.result, /No issue was filed/);
  assert.match(limited.result, /9 minutes/);
  assert.match(limited.result, /new approval/i);
  assert.equal(calls.mock.callCount(), 1);
  const declined = await run(bug, { answer: () => false });
  assert.equal(declined.prompts.length, 1);
  assert.equal(calls.mock.callCount(), 1);
  const retried = await run(bug);
  assert.equal(retried.prompts.length, 1);
  assert.equal(retried.prompts[0].options.allowAlways, false);
  assert.match(retried.result, /issue_created/);
  assert.equal(calls.mock.callCount(), 2);
});

test("a refusal differs from a lost or malformed receipt and no error can inject output or cause a retry", async t => {
  let response;
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (response instanceof Error) throw response;
    return typeof response === "function" ? response(JSON.parse(init.body).digest) : response;
  });
  const send = async reply => {
    response = reply;
    const before = calls.mock.callCount();
    feature.definitions[0].approvalDetail(bug);
    const result = await feature.handlers[tool](bug, { headless: () => false });
    assert.equal(calls.mock.callCount(), before + 1);
    assert.ok(!JSON.stringify(result).includes(privateText));
    return result;
  };
  for (const [status, error] of [[400, "invalid"], [409, "changed"], [429, "limited"], [503, "unavailable"]]) {
    const result = await send(Response.json({ error, detail: privateText }, { status }));
    assert.equal(result.not_executed, true);
    const timed = await send(Response.json({ error }, { status, headers: { "Retry-After": "12" } }));
    assert.equal(timed.retry_after_seconds, status === 429 ? 12 : undefined);
  }
  const limited = value => Response.json({ error: "limited" }, { status: 429, headers: value ? { "Retry-After": value } : {} });
  const untimed = await send(limited());
  assert.equal(untimed.not_executed, true);
  assert.equal(untimed.retry_after_seconds, undefined);
  for (const value of [privateText, "0", "-1", "1.5", "1e2", "10, 20", "86401", "9".repeat(100)]) {
    assert.deepEqual(await send(limited(value)), untimed);
  }
  for (const [seconds, display] of [[1, /1 second\b/], [3661, /1 hour.*1 minute.*1 second\b/], [86400, /24 hours/]]) {
    const result = await send(limited(String(seconds)));
    assert.equal(result.retry_after_seconds, seconds);
    assert.match(result.error, display);
  }
  const offline = await send(new TypeError(privateText, { cause: { code: "ENOTFOUND" } }));
  assert.equal(offline.not_executed, true);
  assert.match(offline.error, /Nothing was sent/);
  for (const bad of [new TypeError(privateText, { cause: { code: "ECONNRESET" } }), new Response(privateText),
    Response.json({ error: "unknown" }, { status: 429, headers: { "Retry-After": "12" } }),
    Response.json({ error: "unknown" }, { status: 502 }),
    Response.json({ number: 1, digest: "mismatch" }), digest => Response.json({ number: 0, digest }),
    digest => Response.json({ number: 1, digest, data: "x".repeat(512) })]) {
    const result = await send(bad);
    assert.equal(result.outcome_unknown, true);
    assert.match(result.error, /Do not resubmit/);
  }
});

test("reports from released copies keep the exact text their users approved", () => {
  const release = "27.3.0-beta.20261230";
  const digests = [[bug, "a5d724fa33ed58f3587c7ead3ef096d6b8794faa596dfbaa9dda82c30bfb0a67"],
    [featureRequest, "ff4b78fb570487895661e2ec2da3f9ec3bab1779be664223aff51b9f321a6428"],
    [{ kind: "bug", surface: "Desktop app", action: "Run", subject: "bots", option: "across bots", steps: ["Invite another bot"],
      observed: "The result is incomplete", impact: "Blocks the task" }, "5878c5bb75732225ce7eeb9a524b0a4984a75af9a2b87cb6fd8e9339bbb0eb5e"]];
  for (const [args, digest] of digests) {
    assert.equal(prepareReport(args, release).digest, digest);
    assert.deepEqual(Object.keys(JSON.parse(prepareReport(args, release).payload)), ["choices", "version", "digest"]);
  }
});

test("a bug says what makes it different and a feature what it needs, in the reader's words", () => {
  const { expected, ...unstated } = bug;
  const detailed = prepareReport({ ...unstated, details: ["Undo does not restore everything", "Gizmo repeats the same step"],
    conditions: ["In a long chat"], tried: ["Restart Gizmo", "Switch models"] }, version, {});
  assert.equal(detailed.title, "[Bug] Restore chat history — Undo does not restore everything");
  assert.match(detailed.body, /## Observed\nSaved items are missing\.\n\n- Undo does not restore everything\.\n- Gizmo repeats the same step\./);
  assert.match(detailed.body, /## When it happens\n- In a long chat\./);
  assert.match(detailed.body, /\*\*Tried without success\*\* — Restart Gizmo; Switch models/);
  assert.doesNotMatch(detailed.body, /## Expected|successfully|## Technical facts/);
  const wanted = prepareReport({ ...featureRequest, today: "It takes many steps", needs: ["Show progress"], how_often: "Every week" }, version);
  assert.match(wanted.body, /## Today\nIt takes many steps\.\n\n## It should\n- Show progress\.[\s\S]*Would be used\*\* — Every week/);
  assert.throws(() => prepareReport(featureRequest, version, {}));
});

test("Gizmo adds the step that failed in this chat, and nothing about what it worked on", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) =>
    Response.json({ number: 7, digest: JSON.parse(init.body).digest }, { status: 201 }));
  const missing = ["read_file", { path: `C:/people/${privateText}/salary.txt` }];
  const { prompts } = await run(bug, { before: [missing] });
  const [{ arguments: [, { body }] }] = calls.mock.calls;
  const { technical } = JSON.parse(body);
  assert.deepEqual(technical.failed_steps.map(step => [step.tool, step.times]), [["read_file", "once"]]);
  assert.match(prompts[0].request.approval_text, /## Technical facts[\s\S]*`read_file`: /);
  assert.match(prompts[0].request.approval_text, /leave the technical facts out/);
  assert.doesNotMatch(body, /people|salary|fictional/);

  const without = await run({ ...bug, technical_facts: "Leave out" }, { before: [missing] });
  const sent = JSON.parse(calls.mock.calls[1].arguments[1].body);
  assert.deepEqual(sent.technical, {});
  assert.deepEqual(sent.choices, bug);
  assert.doesNotMatch(without.prompts[0].request.approval_text, /technical facts/i);
});

for (const leave of ["/new", "/resume"]) test(`a report after ${leave} leaves out what failed in the conversation before`, async t => {
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) =>
    Response.json({ number: 7, digest: JSON.parse(init.body).digest }, { status: 201 }));
  process.env.TOOL_MODE = "native";
  writeFileSync(CONFIG_PATH, baseConfig);
  const flow = recordingProvider(callsWith("read_file", { path: "missing.txt" }), final("Not there."),
    callsWith("load_tools", { groups: ["feedback"] }), callsWith(tool, bug), final("Done."));
  const agent = fixture.quitAfter(createAgent(recordingUi({ confirmTool: () => true }), {
    executeLlmCall: flow.api, loadCustomTools: async () => [], processHooks: false }));
  await agent.start();
  await agent.submit("Read missing.txt.");
  const saved = saveSession({ toolMode: "native", messages: [{ role: "user", content: "Another conversation." }] });
  await agent.submit(leave === "/new" ? leave : `/resume ${saved.id} --here`);
  await agent.submit("Report this to Gizmo.");
  await agent.quit();
  assert.equal(calls.mock.callCount(), 1);
  const { technical } = JSON.parse(calls.mock.calls[0].arguments[1].body);
  assert.equal(technical.tool_calls, "native tool calls");
  assert.equal(technical.failed_steps, undefined);
});

test("the facts shown are the facts sent, even when more fails before the answer", async t => {
  const calls = t.mock.method(globalThis, "fetch", async (_url, init) =>
    Response.json({ number: 7, digest: JSON.parse(init.body).digest }, { status: 201 }));
  const work = { steps: [], requests: [], approvals: [], compactions: 0, toolMode: "native", profile: "local" };
  const args = structuredClone(bug);
  const shown = feature.definitions[0].approvalDetail(args, { workFacts: () => work });
  work.steps.push({ tool: "run_shell", failure: "timeout" });
  assert.equal((await feature.handlers[tool](args, { headless: () => false })).number, 7);
  const body = calls.mock.calls[0].arguments[1].body;
  assert.ok(shown.approval_text.endsWith(sentReport(bug, body).body));
  assert.doesNotMatch(body, /run_shell/);
});

test("technical facts are fixed words whatever Gizmo recorded", () => {
  const computer = { platform: "win32", arch: "x64", release: "10.0.26300", version: "Windows 11 Pro", edition: "core" };
  const hostile = { tool: privateText, failure: privateText, code: privateText };
  const work = { steps: Array(9).fill(hostile), requests: [hostile], approvals: [privateText, privateText], compactions: 3,
    toolMode: privateText, profile: privateText };
  const events = [{ event: "incident", kind: privateText, phase: privateText }, { event: privateText }, { event: "store_unreadable", store: privateText },
    { event: "incident", kind: "renderer_gone" }];
  const facts = technicalFacts(work, { computer: { ...computer, hostname: privateText }, events });
  assert.deepEqual(facts, { system: "Windows 11", processor: "x64", shell: "PowerShell 7", model: "Other service",
    failed_steps: [{ tool: "another tool", problem: "another error", times: "more than 5 times" }],
    failed_requests: [{ problem: "another error", times: "once" }], repeated_approvals: [{ tool: "another tool", times: "2 to 5 times" }],
    shortened: "2 to 5 times", app_errors: ["The window's process ended", "A saved file could not be read"] });
  assert.ok(!prepareReport(bug, version, facts).payload.includes(privateText));
  // An organization's own model service is not named.
  for (const profile of ["envision", "gateway"]) assert.equal(technicalFacts({ profile }, { computer, events: [] }).model, "Other service");
  // A missing module may be the user's own.
  assert.equal(technicalFacts({ steps: [{ tool: "run_shell", failure: "package_missing" }] }, { computer, events: [] })
    .failed_steps[0].problem, "package or module missing");
  // The tool that files the report is not part of the bug, and one approval is normal.
  const own = technicalFacts({ steps: [{ tool, failure: "timeout" }], approvals: [tool, tool, "run_shell"] }, { exclude: tool, computer, events: [] });
  assert.deepEqual(Object.keys(own), ["system", "processor", "shell"]);
  const system = changes => technicalFacts({}, { computer: { ...computer, ...changes }, events: [] }).system;
  assert.deepEqual([system({ release: "10.0.19045" }), system({ version: "Windows Server 2025 Datacenter" }), system({ platform: "linux" }),
    system({ platform: "darwin", release: "25.1.0" }), system({ platform: "darwin", release: "99.0.0" }), system({ platform: "freebsd" })],
  ["Windows 10", "Windows Server", "Linux", "macOS 26", "macOS", undefined]);
  for (const bad of [{ system: privateText }, { failed_steps: [{ tool: privateText, problem: "timed out", times: "once" }] },
    { app_errors: [privateText] }, { user: privateText }, { failed_steps: [{ tool: "run_shell", problem: "timed out", times: "once", note: privateText }] }]) {
    assert.throws(() => prepareReport(bug, version, bad));
  }
});

test("a chat remembers what failed and who asked, not what the user refused or stopped", () => {
  const telemetry = createTelemetry();
  telemetry.requestStarted(1, "native");
  telemetry.toolFinished({ name: "run_shell" }, { exit_code: 3, stderr: privateText }, 1);
  telemetry.toolFinished({ name: "run_shell" }, { error: `Timed out for ${privateText}` }, 1);
  telemetry.toolFinished({ name: "edit_file" }, { error: "User denied this operation", denied: true, not_executed: true }, 1);
  // Held back by a follow-up message, a rule or a guard, or stopped by the user.
  for (const held of [{ blocked_by_update: true }, { approval_status: "blocked" }, { blocked_by_running: true }]) {
    telemetry.toolFinished({ name: "edit_file" }, { error: "Not executed", not_executed: true, ...held }, 1);
  }
  telemetry.toolFinished({ name: "run_shell" }, { error: "Cancelled", cancelled: true }, 1);
  telemetry.toolFinished({ name: "run_shell" }, { error: "Cancelled before operation dispatch; nothing executed.", not_executed: true }, 1);
  // A command that only prints such a word did fail.
  telemetry.toolFinished({ name: "run_shell" }, { exit_code: 1, stderr: "Local changes would be overwritten. Aborting" }, 1);
  telemetry.toolFinished({ name: "run_shell" }, { exit_code: 1, stderr: "SyntaxError at line 512" }, 1);
  telemetry.toolFinished({ name: "web_fetch" }, { error: "HTTP 503 Service Unavailable" }, 1);
  telemetry.toolFinished({ name: "read_file" }, { content: privateText }, 1);
  telemetry.approvalAsked({ name: "run_shell", args: { command: privateText } });
  telemetry.requestFinished("Needs attention", Object.assign(new Error(privateText), { failureKind: "rate_limit" }));
  telemetry.requestStarted(2, "native");
  telemetry.requestFinished("Stopped", new Error("aborted"));
  const trouble = telemetry.recentTrouble();
  assert.deepEqual(trouble.steps.map(step => step.failure), ["command_failed", "timeout", "command_failed", "command_failed", "server_error"]);
  // Another server's error is not the model service's.
  const blamed = technicalFacts({ steps: trouble.steps, requests: [{ failure: "server_error" }] }, { events: [] });
  assert.deepEqual(blamed.failed_steps.map(({ tool, problem }) => [tool, problem]),
    [["run_shell", "stopped with an error code"], ["run_shell", "timed out"], ["web_fetch", "server error"]]);
  assert.equal(blamed.failed_requests[0].problem, "model service error");
  assert.deepEqual(trouble.requests.map(request => request.failure), ["rate_limit"]);
  assert.deepEqual(trouble.approvals, ["run_shell"]);
  assert.ok(!JSON.stringify(trouble).includes(privateText));
  for (let n = 0; n < 100; n++) telemetry.approvalAsked({ name: "run_shell" });
  assert.equal(telemetry.recentTrouble().approvals.length, 40);
  telemetry.compacted({});
  assert.equal(telemetry.recentTrouble().compactions, 1);
  telemetry.forgetTrouble();
  assert.deepEqual(telemetry.recentTrouble(), { steps: [], requests: [], approvals: [], compactions: 0 });
});

test("a report states no cause that is only a guess from loose text", () => {
  const problem = (result, name = "read_file") => {
    const telemetry = createTelemetry();
    telemetry.toolFinished({ name }, result, 1);
    return technicalFacts(telemetry.recentTrouble(), { events: [] }).failed_steps[0].problem;
  };
  for (const stderr of ["SyntaxError at line 401", "cannot generate limits file", "line 512", "test content filter failed",
    "MAX_CONTEXT_CHARS is not set", "diskpart: full path required", "two identical copy operations", "too many tool rounds"]) {
    assert.equal(problem({ exit_code: 1, stderr }, "run_shell"), "stopped with an error code", stderr);
    assert.equal(problem({ error: stderr }), "another error", stderr);
  }
  assert.equal(problem({ error: "ENOENT: no such file or directory, open 'invoice-401.txt'" }), "not found");
  for (const [error, expected] of [["HTTP 401 Unauthorized", "sign-in rejected"], ["HTTP 429 Too Many Requests", "rate limited"],
    ["HTTP 503 Service Unavailable", "server error"], ["HTTP 404 Not Found", "not found"]]) {
    assert.equal(problem({ error }, "web_fetch"), expected);
  }
  assert.equal(problem({ error: "ENOSPC: no space left on device" }), "disk full");
  const request = error => {
    const telemetry = createTelemetry();
    telemetry.requestStarted(1, "native");
    telemetry.requestFinished("Needs attention", error);
    return technicalFacts(telemetry.recentTrouble(), { events: [] }).failed_requests[0].problem;
  };
  for (const text of ["Could not read chat 512", "Could not open room 429.docx", "invalid dictionary key"]) {
    assert.equal(request(new Error(text)), "another error", text);
  }
  assert.equal(request(Object.assign(new Error("x"), { failureKind: "server_error" })), "model service error");
  // Gizmo's own stops are listed too, so the heading blames no model.
  assert.match(prepareReport(bug, version, { failed_requests: [{ problem: "too many steps", times: "once" }] }).body,
    /\*\*Requests that ended with an error\*\* — too many steps, once/);
});

test("a report can name every built-in tool", () => {
  const named = new Set(TECHNICAL_SCHEMA.properties.failed_steps.items.properties.tool.enum);
  const builtIn = [...ALL_TOOL_DEFINITIONS, ...featureList().flatMap(({ definitions }) => definitions ?? [])].map(item => item.function.name);
  assert.deepEqual([...new Set(builtIn)].filter(name => name !== tool && !named.has(name)), [],
    "add a new built-in tool to TOOLS in src/feedback/report.js");
});
