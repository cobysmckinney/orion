// The agent context contract (src/agent/agent-contract.js): each module in
// AGENT_MODULES returns the functions it shares, createAgent puts them on ctx,
// and every ctx.<name>(...) call in the agent modules names one of them.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";

agentFixture("contract");
const { createAgent, AGENT_MODULES } = await import("../src/agent.js");
const { createAgentContext } = await import("../src/agent/agent-state.js");
const { installAgentModules, contextFunctionNames } = await import("../src/agent/agent-contract.js");
const { storeAttachmentFromBytes } = await import("../src/attachments.js");
const { saveRecovery, saveSession } = await import("../src/sessions.js");
const { final } = await import("./helpers/model-replies.js");

function mockUi() {
  const ui = { viewMode: "splash" };
  for (const name of ["setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun", "setMeta"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  return ui;
}
const dependencies = () => ({ executeLlmCall: async () => { throw new Error("no model in this test"); }, loadCustomTools: async () => [],
  processHooks: false });
// A context with every module installed, and the contract that resulted.
function installedContext(modules = AGENT_MODULES, overrides = {}) {
  const ctx = createAgentContext(mockUi(), { ...dependencies(), ...overrides });
  const contract = installAgentModules(ctx, modules);
  return { ctx, contract };
}

// The agent's sources: src/agent.js and every module in src/agent/.
function agentSources() {
  const directory = new URL("../src/agent/", import.meta.url);
  return [["agent.js", readFileSync(new URL("../src/agent.js", import.meta.url), "utf8")],
    ...readdirSync(directory).filter((file) => file.endsWith(".js")).map((file) => [file, readFileSync(new URL(file, directory), "utf8")])];
}

test("every module shares functions under its own name, and no function is shared twice", () => {
  const { ctx, contract } = installedContext();
  assert.deepEqual(Object.keys(contract), ["agent-state", ...AGENT_MODULES.map(({ name }) => name)]);
  const shared = Object.values(contract).flat();
  assert.equal(new Set(shared).size, shared.length);
  for (const [name, names] of Object.entries(contract)) assert.ok(names.length > 0, name);
  assert.deepEqual(contextFunctionNames(ctx), [...shared].sort());
});

test("every ctx.<name>(...) call in the agent names a function some module shares", () => {
  const { ctx } = installedContext();
  const provided = new Set(contextFunctionNames(ctx));
  const unknown = [];
  for (const [file, source] of agentSources()) {
    for (const match of source.matchAll(/\bctx\.([A-Za-z_$][\w$]*)(?:\?\.)?\(/g)) {
      if (!provided.has(match[1])) unknown.push(`${file}: ctx.${match[1]}(`);
    }
  }
  assert.deepEqual(unknown, []);
});

test("installing refuses a module that shares nothing, a non-function or a name already taken", () => {
  const install = (shared) => [{ name: "fixture", install: () => shared }];
  const ctx = createAgentContext(mockUi(), dependencies());
  assert.throws(() => installAgentModules(ctx, install({})), /fixture shares no functions/);
  assert.throws(() => installAgentModules(ctx, install({ value: 1 })), /fixture shares value, which are not functions/);
  assert.throws(() => installAgentModules(ctx, install({ display: () => {} })), /fixture shares display, which ctx already has/);
  assert.throws(() => installAgentModules(ctx, [{ name: "a", install: () => ({ shared() {} }) }, { name: "b", install: () => ({ shared() {} }) }]),
    /b shares shared, which ctx already has/);
});

test("createAgent installs every module and starts complete", async () => {
  const agent = createAgent(mockUi(), dependencies());
  try {
    assert.equal(typeof agent.submit, "function");
    assert.equal(agent.busy, false);
  } finally { agent.quit(); }
});

for (const command of ["/new", "/resume"]) {
  test(`${command} drops the old request, memory snapshot and task start as soon as history changes`, async t => {
    let rejectSave = false;
    const { ctx } = installedContext(AGENT_MODULES, {
      executeLlmCall: async () => final(),
      saveRecovery(...args) {
        if (rejectSave) {
          rejectSave = false;
          throw new Error("fixture checkpoint failed");
        }
        return saveRecovery(...args);
      },
    });
    t.after(() => ctx.quit());
    await ctx.start();
    const png = Buffer.alloc(800_000);
    Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020806000000", "hex").copy(png);
    const image = storeAttachmentFromBytes("large.png", png);
    await ctx.submit("Look at this image.", { attachments: [image] });
    await ctx.submit("/save");
    const manual = ctx.reopenSessionId();
    assert.notEqual(manual, ctx.recoveryId);
    const { conversation, contextStats, memorySnapshot, taskStartMessage } = ctx;
    assert.equal(contextStats.conversation, conversation);
    assert.equal(memorySnapshot.conversation, conversation);
    assert.equal(taskStartMessage, conversation[0]);
    const rebuilt = contextStats.request.build(conversation);
    const part = rebuilt.flatMap(message => message.content).find(item => item?.type === "image_url");
    assert.equal(part.image_url.url.length, 1_066_690, "the cached builder still has the image");

    if (command === "/resume") {
      const saved = saveSession({ messages: [{ role: "user", content: "Other conversation." }] });
      rejectSave = true;
      await ctx.submit(`/resume ${saved.id}`);
      assert.equal(rejectSave, false, "reached the failing replacement checkpoint");
      assert.equal(ctx.reopenSessionId(), manual);
      assert.equal(ctx.conversation, conversation);
      assert.equal(ctx.contextStats, contextStats);
      assert.equal(ctx.memorySnapshot, memorySnapshot);
      assert.equal(ctx.taskStartMessage, taskStartMessage);
      await ctx.submit(`/resume ${saved.id}`);
      assert.equal(ctx.conversation[0].content, "Other conversation.");
      assert.notEqual(ctx.reopenSessionId(), manual);
    } else {
      await ctx.submit("/new");
      assert.deepEqual(ctx.conversation, []);
      assert.equal(ctx.reopenSessionId(), null);
    }
    // Reading the meter or starting another request could mask a retained reference.
    assert.notEqual(ctx.conversation, conversation);
    const retained = ["contextStats", "memorySnapshot", "taskStartMessage"].filter(key => ctx[key] !== null);
    assert.deepEqual(retained, []);
    assert.equal(ctx.contextReport().request, null);
  });
}

test("agent modules call shared functions directly, never with optional chaining", () => {
  const { ctx } = installedContext();
  const shared = new Set(contextFunctionNames(ctx));
  const optional = [];
  for (const [file, source] of agentSources()) {
    for (const match of source.matchAll(/ctx\.([A-Za-z_$][\w$]*)\?\.\(/g)) {
      if (shared.has(match[1])) optional.push(`${file}: ctx.${match[1]}?.(`);
    }
  }
  assert.deepEqual(optional, []);
});
