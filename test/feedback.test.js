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
const { FEEDBACK_URL, ISSUES_URL, prepareReport, publicVersion } = await import("../src/feedback/report.js");
const { default: feature } = await import("../src/features/feedback.js");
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

async function run(args, { mode = "native", answer = () => true, decision = "allow", ...dependencies } = {}) {
  process.env.TOOL_MODE = mode;
  writeFileSync(CONFIG_PATH, baseConfig.replace("TOOL_MODE=native", `TOOL_MODE=${mode}`));
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "*", decision }] }));
  const prompts = [];
  const ui = recordingUi({ confirmTool(request, options) {
    prompts.push({ request, options });
    return answer(request);
  } });
  const call = (name, input) => mode === "native" ? callsWith(name, input) : final(`gizmo: ${name}(${JSON.stringify(input)})`);
  const flow = recordingProvider(call("load_tools", { groups: ["feedback"] }), call(tool, args), final("Done."));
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
    const report = prepareReport(args, version);
    const requests = [];
    let reviewed = false;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push({ url, init, reviewed });
      return Response.json({ number: 124, digest: report.digest, url: "https://untrusted.invalid/" }, { status });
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
    assert.ok(card.details.endsWith(report.title + "\n\n" + report.body));
    const terminal = approvalText(request, options);
    assert.equal(terminal.heading, card.title);
    assert.equal(terminal.always, false);
    assert.equal(requests.length, 1);
    const [post] = requests;
    assert.equal(post.reviewed, true);
    assert.equal(post.url, FEEDBACK_URL);
    assert.equal(post.init.method, "POST");
    assert.equal(post.init.credentials, "omit");
    assert.equal(post.init.redirect, "error");
    assert.deepEqual(post.init.headers, { "Content-Type": "application/json", "User-Agent": "Gizmo" });
    assert.equal(post.init.body, report.payload);
    assert.deepEqual(JSON.parse(post.init.body), { choices: args, version, digest: report.digest });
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
    { ...bug, version: "29.1.0" }, { ...bug, subject: privateText }]) {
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
  const calls = t.mock.method(globalThis, "fetch", async () => {
    if (response instanceof Error) throw response;
    return response;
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
    Response.json({ number: 1, digest: "mismatch" }), Response.json({ number: 0, digest: prepareReport(bug, version).digest }),
    Response.json({ number: 1, digest: prepareReport(bug, version).digest, data: "x".repeat(512) })]) {
    const result = await send(bad);
    assert.equal(result.outcome_unknown, true);
    assert.match(result.error, /Do not resubmit/);
  }
});
