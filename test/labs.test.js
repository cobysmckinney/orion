// Labs (#1537): the list's own rules, the saved choices, and that a feature
// whose Lab is off leaves nothing behind. The real list changes, so the
// integration tests load the app with a fixture list and a fixture feature in
// the place of the feedback feature.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, baseConfig, modelEnv } from "./helpers/fixture-home.js";

const { LABS } = await import("../src/labs/list.js");
const { findLab, labAnchor, labIsOn, labProblems, labTab } = await import("../src/labs/rules.js");

const TRIAL = { id: "trial", name: "Trial feature", description: "Lets Gizmo try the fixture.", issue: 1537, since: "27.3", review: "2099-01-01" };
const MOVED = { id: "moved", name: "Moved feature", description: "Used to be a Lab.", issue: 1537, since: "27.3", graduated: { since: "27.4", tab: "general" } };

test("every Lab has a tracking issue and a review date that has not passed", () => {
  assert.deepEqual(labProblems(LABS, new Date().toISOString().slice(0, 10)), []);
});

test("the check names what an entry is missing", () => {
  const today = "2026-12-30";
  assert.deepEqual(labProblems([TRIAL, MOVED], today), []);
  const problem = (changes) => labProblems([{ ...TRIAL, ...changes }], today).join("\n");
  assert.match(problem({ issue: undefined }), /tracking issue/);
  assert.match(problem({ review: "2026-12-29" }), /due for review on 2026-12-29/);
  assert.equal(problem({ review: today }), "");
  assert.match(problem({ review: "2027-02-30" }), /review date/);
  assert.match(problem({ review: undefined }), /review date/);
  assert.match(problem({ since: "soon" }), /release line/);
  assert.match(problem({ id: "Not An Id" }), /id of lowercase words/);
  assert.match(problem({ description: "One. Two." }), /one-sentence/);
  assert.match(problem({ graduated: { since: "27.4", tab: "labs" } }), /graduated in/);
  assert.match(labProblems([TRIAL, TRIAL], today).join("\n"), /listed twice/);
});

test("a Lab is off until chosen, and a graduated one is on unless it was turned off", () => {
  assert.equal(labIsOn(TRIAL), false);
  assert.equal(labIsOn(TRIAL, { choices: { trial: true } }), true);
  assert.equal(labIsOn(TRIAL, { choices: { trial: "yes" } }), false);
  assert.equal(labIsOn(TRIAL, { choices: { trial: true }, blocked: true }), false);
  assert.equal(labIsOn(MOVED), true);
  assert.equal(labIsOn(MOVED, { choices: { moved: true } }), true);
  assert.equal(labIsOn(MOVED, { choices: { moved: false } }), false);
  assert.equal(labIsOn(MOVED, { blocked: true }), true, "it is no longer an experiment");
  assert.equal(labTab(labAnchor("trial"), [TRIAL, MOVED]), "labs");
  assert.equal(labTab(labAnchor("moved"), [TRIAL, MOVED]), "general", "the old link follows its switch");
  assert.equal(labTab(undefined, [TRIAL, MOVED]), "labs");
  assert.equal(findLab("nope", [TRIAL]), null);
});

// --- The app with a fixture Lab ---------------------------------------------

const fixture = fixtureHome("labs", { workspace: true, env: modelEnv });
const events = globalThis.labEvents = [];
const FEATURE = `
const note = (what) => globalThis.labEvents.push(what);
export default {
  name: "trial-feature", lab: "trial",
  group: { id: "trial", title: "Trial group", summary: "TRIAL SUMMARY." },
  definitions: [{ type: "function", approval: "always", function: { name: "trial_tool", description: "TRIAL TOOL",
    parameters: { type: "object", properties: {}, additionalProperties: false } } }],
  guidance: "TRIAL GUIDANCE",
  handlers: { trial_tool: () => { note("handler"); return { ok: true }; } },
  context: () => ({ title: "TRIAL CONTEXT", text: "trial context" }),
  turnNotes: () => ({ TRIAL_NOTE: "trial note" }),
  onRequestFinished: () => note("finished"),
  actions: { trialAction: () => "acted" },
  jobKinds: { trial_job: { label: "Trial job", evidence: "none", run: async () => { note("job"); return { outcome: "Finished", reply: "" }; } } },
  background: () => { note("start"); return () => note("stop"); },
};`;
const replacements = [
  ["/src/labs/list.js", () => `export const LABS = ${JSON.stringify([TRIAL, MOVED])};`],
  ["/src/features/feedback.js", () => FEATURE],
  // One bundled skill belongs to the Lab.
  ["/src/built-in-skills.js", (source) => source.replace("Show me what’s missing.\"]", "Show me what’s missing.\", \"trial\"]")],
];
// The features of real Labs are not in the fixture list, so they stay out.
const REAL_LAB_FEATURE = /\/src\/features\/([a-z0-9-]+)\.js$/;
const ofRealLab = (url) => /^  lab: "/m.test(readFileSync(new URL(url), "utf8")) &&
  [url, () => `export default { name: "${REAL_LAB_FEATURE.exec(url)[1]}", definitions: [], handlers: {} };`];
const hooks = registerHooks({ load(url, context, next) {
  // The query keeps the real modules above apart from the fixture's.
  const found = replacements.find(([path]) => url.split("?")[0].endsWith(path)) ?? (REAL_LAB_FEATURE.test(url) && ofRealLab(url));
  if (!found) return next(url, context);
  return { format: "module", shortCircuit: true, source: found[1](readFileSync(new URL(url.split("?")[0]), "utf8")) };
}, resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  return /\/src\/labs\/(list|rules)\.js$/.test(resolved.url) ? { ...resolved, url: `${resolved.url}?fixture` } : resolved;
} });
after(() => hooks.deregister());

const { LABS_PATH, isLabOn, labsView, onLabsChanged, setLab } = await import("../src/labs/store.js");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { parseMachinePolicy } = await import("../src/machine-policy.js");
const features = await import("../src/features/index.js");
const { ALL_TOOL_DEFINITIONS, TOOL_DEFINITIONS, definitionsForSkills } = await import("../src/tool-definitions.js");
const toolsets = await import("../src/toolsets.js");
const { readBuiltInSkills, BUILT_IN_SKILL_NAMES } = await import("../src/built-in-skills.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=0\nRECOVERY_ENABLED=0\n`);
const saved = () => JSON.parse(readFileSync(LABS_PATH, "utf8"));
const blocked = parseMachinePolicy({ version: 1, disableLabs: true });
const open = parseMachinePolicy({ version: 1 });

test("choices are saved apart from the config and keep what this release does not know", async () => {
  const config = readFileSync(CONFIG_PATH, "utf8");
  assert.equal(existsSync(LABS_PATH), false);
  assert.equal(isLabOn("trial"), false);
  assert.equal(existsSync(LABS_PATH), false, "reading saves nothing");
  writeFileSync(LABS_PATH, JSON.stringify({ version: 1, later: 1, choices: { "from-a-newer-release": true } }));
  let told = 0;
  const forget = onLabsChanged(() => { told++; });
  const view = await setLab("trial", true);
  forget();
  assert.equal(told, 1);
  assert.deepEqual(view.labs.map((lab) => [lab.id, lab.on]), [["trial", true], ["moved", true]]);
  assert.deepEqual(saved(), { version: 1, later: 1, choices: { "from-a-newer-release": true, trial: true } });
  assert.equal(isLabOn("trial"), true);
  assert.equal(isLabOn("from-a-newer-release"), false);
  // Another process may have written it since.
  writeFileSync(LABS_PATH, JSON.stringify({ version: 1, choices: { moved: false } }));
  assert.equal(isLabOn("trial"), false);
  assert.equal(isLabOn("moved"), false);
  await assert.rejects(setLab("nope", true), /Unknown Lab/);
  await assert.rejects(setLab("trial", "yes"), /Unknown Lab/);
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), config);
});

test("a damaged file turns nothing on", () => {
  writeFileSync(LABS_PATH, "[]");
  writeFileSync(`${LABS_PATH}.bak`, "{");
  assert.equal(isLabOn("trial"), false);
});

test("the administrator's switch keeps every Lab off, whatever was chosen", async () => {
  await setLab("trial", true, { policy: open });
  assert.equal(isLabOn("trial", { policy: open }), true);
  assert.equal(isLabOn("trial", { policy: blocked }), false);
  assert.equal(isLabOn("trial", { policy: parseMachinePolicy({ version: 1, typo: true }) }), false, "a damaged policy lifts nothing");
  assert.equal(isLabOn("moved", { policy: blocked }), true);
  assert.equal(labsView({ policy: blocked }).blocked, true);
  await assert.rejects(setLab("trial", true, { policy: blocked }), /turned off by your administrator/);
  assert.equal(saved().choices.trial, true, "the choice is kept for when the policy is lifted");
});

test("off leaves no tool, group, prompt text, skill, note, action or request hook", async () => {
  await setLab("trial", false);
  const states = features.createFeatureStates("labs-test");
  const loader = (definitions) => definitions.find((tool) => tool.function.name === "load_tools").function.parameters.properties.groups.items.enum;
  const names = (definitions) => definitions.map((tool) => tool.function.name);
  const everything = () => {
    const definitions = definitionsForSkills([]);
    events.length = 0;
    features.notifyRequestFinished(states, "labs-test", {});
    return { definitions, text: [toolsets.toolGroupCatalog(definitions, []), ...toolsets.toolGuidanceLines(["trial"]), ...toolsets.toolGroupStatusLines([]),
      JSON.stringify(features.featureContextCategories()), JSON.stringify(features.featureTurnNotes(states)), ...events,
      String(features.runFeatureAction(states, "trialAction")), ...readBuiltInSkills().map((skill) => skill.name)].join("\n") };
  };
  const off = everything();
  assert.equal(off.definitions, TOOL_DEFINITIONS, "the very same request as without the Lab");
  assert.ok(!names(off.definitions).includes("trial_tool"));
  assert.ok(!loader(off.definitions).includes("trial"));
  assert.doesNotMatch(off.text, /trial|finished|acted|connect_apps/i);
  assert.ok(BUILT_IN_SKILL_NAMES.has("connect_apps"), "its skill name stays reserved");

  await setLab("trial", true);
  const on = everything();
  assert.deepEqual(names(on.definitions).filter((name) => !names(TOOL_DEFINITIONS).includes(name)), ["trial_tool"]);
  assert.ok(loader(on.definitions).includes("trial"));
  for (const text of [/TRIAL SUMMARY/, /TRIAL GUIDANCE/, /TRIAL CONTEXT/, /TRIAL_NOTE/, /^finished$/m, /^acted$/m, /^connect_apps$/m]) assert.match(on.text, text);
  assert.ok(ALL_TOOL_DEFINITIONS.some((tool) => tool.function.name === "trial_tool"), "reserved either way");
});

test("a running process starts and stops a Lab's background work with its switch", async (t) => {
  await setLab("trial", false);
  events.length = 0;
  const stop = features.startFeatureBackground(undefined, { checkMs: 20 });
  t.after(stop);
  assert.deepEqual(events, []);
  await setLab("trial", true);
  assert.deepEqual(events, ["start"]);
  await setLab("trial", false);
  assert.deepEqual(events, ["start", "stop"]);
  // The same change made by another process.
  writeFileSync(LABS_PATH, JSON.stringify({ version: 1, choices: { trial: true } }));
  for (let i = 0; i < 100 && events.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, ["start", "stop", "start"]);
  stop();
  assert.deepEqual(events, ["start", "stop", "start", "stop"]);
  await setLab("trial", false);
  await setLab("trial", true);
  assert.equal(events.length, 4, "nothing follows the switch after the process stops its work");
});

test("a scheduled job of a Lab is skipped quietly while it is off", async () => {
  await setLab("trial", false);
  events.length = 0;
  assert.deepEqual(await features.featureJobKind("trial_job").run({}), { outcome: "Finished", quiet: true });
  assert.deepEqual(events, []);
  await setLab("trial", true);
  await features.featureJobKind("trial_job").run({});
  assert.deepEqual(events, ["job"]);
});

// The model calls the tool, with the switch changed while the approval waits.
async function callTool({ during = () => {} } = {}) {
  const requests = [];
  const ui = createDesktopUI(() => {});
  ui.confirmTool = async () => { await during(); return true; };
  const replies = [finishReply({ role: "assistant", content: null, tool_calls: [
    { id: "call", type: "function", function: { name: "trial_tool", arguments: "{}" } }] }, "tool_calls")];
  const agent = fixture.quitAfter(createAgent(ui, { processHooks: false,
    executeLlmCall: async (messages, options) => { requests.push(JSON.stringify([messages, options.tools])); return replies.shift() ?? finishReply({ role: "assistant", content: "Done." }, "stop"); } }));
  await agent.start();
  events.length = 0;
  await agent.submit("Use the fixture.");
  const result = agent.conversation.find((entry) => entry.tool_call_id === "call");
  await agent.quit();
  return { first: requests[0], result: result?.content ?? "", ran: events.includes("handler") };
}

test("an agent's requests carry the Lab only while it is on, and a late call is refused", async () => {
  await setLab("trial", true);
  const on = await callTool();
  assert.match(on.first, /TRIAL SUMMARY/);
  assert.equal(on.ran, true, on.result);
  const late = await callTool({ during: () => setLab("trial", false) });
  assert.equal(late.ran, false);
  assert.match(late.result, /Trial feature is an experimental feature and it is off/);
  const off = await callTool();
  assert.doesNotMatch(off.first, /trial/i);
  assert.equal(off.ran, false);
});

test("a feature that is a Lab must be listed and keep to itself", () => {
  const check = (feature, others = []) => () => features.checkLabFeatures([{ name: "x", ...feature }, ...others]);
  assert.doesNotThrow(check({ lab: "trial", group: { id: "one" } }));
  assert.throws(check({ lab: "unlisted" }), /not in src\/labs\/list\.js/);
  assert.throws(check({ lab: "trial", parameters: {} }), /cannot change other tools/);
  assert.throws(check({ lab: "trial", group: { id: "one" } }, [{ name: "y", group: { id: "one" } }]), /cannot be shared/);
});
