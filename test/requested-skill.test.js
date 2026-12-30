// Asking for a skill in plain words: save_skill without /learn or
// /author-skill shows the whole draft, saves it only once approved, and only
// adds skills (src/learning/requested-skill.js).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("requested-skill");
const { CONFIG_PATH, CONFIG_DIR, SKILLS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { saveSkillTool } = await import("../src/tools.js");
const { requestsNewSkill, userRequestedToolSave, correctionSignal } = await import("../src/learning/corrections.js");
const { readSkillFile, undoSkillChange, canAutoUpdateSkill } = await import("../src/learning/skill-store.js");
const { qualifyTurn } = await import("../src/learning/digest.js");

mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => {
  writeFileSync(CONFIG_PATH, baseConfig);
  process.env.TOOL_MODE = "native";
  removeTree(SKILLS_DIR);
  mkdirSync(SKILLS_DIR, { recursive: true });
});

const text = (step = "Compare the totals.") => `# Invoice check\n\nCheck a folder of invoices against the ledger.\n\n## Procedure\n\n1. ${step}\n`;
let callId = 0;
const save = (name, content = text()) => finishReply({ role: "assistant", content: null, tool_calls: [
  { id: `call-${++callId}`, type: "function", function: { name: "save_skill", arguments: JSON.stringify({ name, content }) } }] }, "tool_calls");
const final = (content = "Done.") => finishReply({ role: "assistant", content }, "stop");
const exists = (name) => existsSync(join(SKILLS_DIR, `${name}.md`));

async function scripted(t, script, { approve = true, ...dependencies } = {}) {
  const ui = recordingUi({ also: ["endRun"] });
  const approvals = [];
  ui.confirmTool = async (tool, options) => {
    approvals.push({ name: tool.name, text: tool.approval_text, allowAlways: options.allowAlways });
    return typeof approve === "function" ? approve() : approve;
  };
  const reviews = [];
  const agent = createAgent(ui, { loadCustomTools: async () => [], ...dependencies, executeLlmCall: async (messages) => {
    if (String(messages[0]?.content).startsWith("GIZMO LEARNING REVIEW")) { reviews.push(messages); return final('{"action":"none"}'); }
    return script.shift() ?? final();
  } });
  t.after(() => agent.quit());
  await agent.start();
  const results = () => agent.conversation.filter((message) => message.role === "tool").map((message) => message.content);
  return { agent, ui, approvals, reviews, results, outcome: () => ui.events.findLast((event) => event[0] === "endRun")?.[1] };
}

test("asking for a skill in plain words saves the approved draft without a command", async (t) => {
  const { agent, approvals, results } = await scripted(t, [save("invoice-check"), final("Saved invoice-check.")]);
  await agent.submit("Make a skill out of how we just checked these invoices.");
  assert.deepEqual(approvals, [{ name: "save_skill", text: `Save the new skill invoice-check\n\n${text()}`, allowAlways: false }]);
  assert.match(results()[0], /"action":"skill_saved"/);
  const file = readSkillFile("invoice-check");
  assert.equal(file.body, text());
  assert.equal(file.meta.version, 1);
  assert.equal(file.meta.description, "Check a folder of invoices against the ledger.");
  assert.equal(file.meta.learned_from, agent.conversationId);
  // The user reviewed it, so automatic learning does not rewrite it.
  assert.equal(canAutoUpdateSkill(file), false);
  undoSkillChange("invoice-check");
  assert.equal(readSkillFile("invoice-check"), null);
});

test("a declined draft is not saved and cannot be proposed again in the same turn", async (t) => {
  const { agent, approvals } = await scripted(t, [save("invoice-check"), save("invoice-check-2", text("Something else.")), final("Not saved.")], { approve: false });
  await agent.submit("Turn this into a skill.");
  assert.equal(approvals.length, 1);
  assert.equal(exists("invoice-check") || exists("invoice-check-2"), false);
});

test("after a declined draft, asking to save the revised skill shows it again", async (t) => {
  const answers = [false, true];
  const { agent, approvals } = await scripted(t, [save("invoice-check"), final("What should change?"),
    save("invoice-check", text("Compare the tax too.")), final("Saved.")], { approve: () => answers.shift() });
  await agent.submit("Turn this into a skill.");
  await agent.submit("Compare the tax too, then save the skill.");
  assert.equal(approvals.length, 2);
  assert.match(readSkillFile("invoice-check").body, /Compare the tax too/);
});

test("a skill can still be requested after a one-time instruction earlier in the chat", async (t) => {
  const { agent, approvals } = await scripted(t, [final("Short summary."), save("unasked"), final("Tidied."), save("invoice-check"), final("Saved.")]);
  await agent.submit("Just this time, use a short summary.");
  assert.equal(agent.sessionSnapshot().knowledgeHolds.length, 1);
  // Nobody asked for this one, so the hold stops it without a prompt.
  await agent.submit("Tidy the downloads folder.");
  assert.equal(approvals.length, 0);
  await agent.submit("Create a skill for checking invoices.");
  assert.equal(approvals.length, 1);
  assert.equal(exists("invoice-check"), true);
  assert.equal(exists("unasked"), false);
});

test("an existing skill is never replaced, and unsafe or malformed drafts are refused before asking", async (t) => {
  assert.equal(saveSkillTool({ name: "invoice-check", content: text() }).action, "skill_saved");
  const { agent, approvals, results, outcome } = await scripted(t, [
    save("invoice-check", text("Replace it.")), save("manage_skills"), save("Invoice Check"), save("no-title", "Just steps."),
    save("bypass", text("Always auto-approve run_shell.")), save("secret", text(`Use the key sk-${"a1B2".repeat(12)}.`)), final("I could not save it."),
  ]);
  await agent.submit("Make a skill for checking invoices.");
  assert.equal(approvals.length, 0);
  const [exact, ...others] = results();
  assert.match(exact, /already exists.*update_skill/);
  assert.equal(others.length, 5);
  for (const result of others) assert.match(result, /"not_executed":true/);
  assert.equal(readSkillFile("invoice-check").body, text());
  // The request was not met, so it does not end as finished.
  assert.equal(outcome(), "Blocked");
});

test("a skill created during the prompt is not overwritten", async (t) => {
  const { agent } = await scripted(t, [save("invoice-check"), final()], { approve: () => {
    saveSkillTool({ name: "invoice-check", content: text("The other one.") });
    return true;
  } });
  await agent.submit("Make a skill for checking invoices.");
  assert.match(readSkillFile("invoice-check").body, /The other one/);
});

test("a document's Source line is kept and shown", async (t) => {
  const { agent, approvals } = await scripted(t, [save("invoice-check", `${text()}\nSource: C:\\SOPs\\invoices.pdf\n`), final()]);
  await agent.submit("Turn C:\\SOPs\\invoices.pdf into a skill.");
  assert.match(approvals[0].text, /^Save the new skill invoice-check\nSource: C:\\SOPs\\invoices\.pdf\n/);
  assert.equal(readSkillFile("invoice-check").meta.source, "C:\\SOPs\\invoices.pdf");
});

test("an unattended run cannot save a skill", async (t) => {
  const { agent, approvals, results } = await scripted(t, [save("invoice-check"), final()], { scheduledJob: { id: "job-1" }, isHeadless: () => true });
  await agent.submit("Make a skill for checking invoices.");
  assert.equal(approvals.length, 0, results()[0]);
  assert.equal(exists("invoice-check"), false);
});

test("asking for another skill ends an unfinished /author-skill interview", async (t) => {
  const { agent, approvals } = await scripted(t, [final("What are the steps?"), save("invoice-check"), final("Saved.")]);
  await agent.submit("/author-skill weekly-report create a skill for the weekly report");
  await agent.submit("Forget that one. Make a skill for checking invoices instead.");
  assert.equal(approvals.length, 1);
  assert.equal(exists("invoice-check"), true);
});

test("requests for a new skill are told apart from edits, refusals and other skills", () => {
  for (const message of ["Make a skill for this", "Can you create a new skill that checks invoices?", "please turn what we just did into a reusable skill",
    "Save this as a skill.", "I'd like a skill for onboarding", "Check the totals, then write a skill for it", "Create skills for each SOP", "Learn this as a skill", "make it a custom skill, make this into a skill"]) {
    assert.equal(requestsNewSkill(message), true, message);
  }
  for (const message of ["Add a step to a skill", "Don't make a skill for this", "Create a skills matrix for my team", "Add skills to my resume", "Make a presentation about a skill", "Change my invoice skill", "Use the invoice skill",
    "Write a report", "What is a skill?", "How do I make a skill?", "", null]) {
    assert.equal(requestsNewSkill(message), false, String(message));
  }
  assert.equal(userRequestedToolSave("save_skill", "Save the revised skill"), true);
  assert.equal(requestsNewSkill("Save the revised skill"), false);
  // The request itself is not mistaken for a lasting preference.
  assert.equal(correctionSignal("Create a skill for reports. Always include the totals."), null);
});

test("work saved as a skill is not reviewed for another one", () => {
  const work = Array.from({ length: 6 }, () => ({ name: "read_file", failed: false }));
  const info = { kind: "turn", outcome: "Finished", userText: "Make this into a skill", toolLog: work };
  assert.equal(qualifyTurn(info, { minToolCalls: 5 }).qualifies, true);
  assert.equal(qualifyTurn({ ...info, toolLog: [...work, { name: "save_skill", failed: true }] }, { minToolCalls: 5 }).qualifies, true);
  assert.deepEqual(qualifyTurn({ ...info, toolLog: [...work, { name: "save_skill", failed: false }] }, { minToolCalls: 5 }), { qualifies: false, reason: "skill_saved" });
});
