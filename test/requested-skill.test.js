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
const { followSkillRequest } = await import("../src/learning/skill-request.js");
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
    const next = script.shift() ?? final();
    return typeof next === "function" ? next() : next;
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

// A request stays open while the user answers questions about it, in any words.
for (const reply of ["No, the shift lead approves by email.", "Actually, the shift lead approves by email.", "No.", "Use my address this time only."]) {
  test(`answering a question with "${reply}" keeps the skill request open`, async (t) => {
    const { agent, approvals, results } = await scripted(t, [final("Who approves refunds?"), save("invoice-check"), final("Saved.")]);
    await agent.submit("Make a skill for this.");
    await agent.submit(reply);
    assert.equal(approvals.length, 1, results().at(-1));
    assert.equal(exists("invoice-check"), true);
  });
}

for (const request of ["Make a skill for this task.", "Make a skill for this conversation", "Create a skill for one-off invoices."]) {
  test(`"${request}" leaves no hold on what the bot may save later`, async (t) => {
    const { agent, approvals } = await scripted(t, [save("invoice-check"), final("Saved."), save("invoice-tax"), final("Saved.")]);
    await agent.submit(request);
    assert.deepEqual(agent.sessionSnapshot().knowledgeHolds, []);
    await agent.submit("Yes, save that one too.");
    assert.equal(approvals.length, 2);
    assert.equal(exists("invoice-tax"), true);
  });
}

test("a one-time instruction beside a skill request still holds other knowledge", async (t) => {
  const { agent, approvals } = await scripted(t, [save("invoice-check"), final("Saved.")]);
  await agent.submit("Just this time, use a short summary. Then make a skill for this.");
  assert.equal(approvals.length, 1);
  assert.equal(agent.sessionSnapshot().knowledgeHolds.length, 1);
});

test("an answer that mentions a skill does not end an /author-skill interview", async (t) => {
  const { agent, approvals } = await scripted(t, [final("Short."), final("What is step one?"), final("Save it?"), save("check-invoices"), final("Saved.")]);
  await agent.submit("Just this time, use a short summary.");
  await agent.submit("/author-skill check-invoices");
  await agent.submit("Create a new skill record in Workday, that is step one.");
  await agent.submit("Yes, save.");
  assert.equal(approvals.length, 1);
  assert.equal(exists("check-invoices"), true);
});

test("an /update asking for another skill during an interview is followed", async (t) => {
  const { agent, approvals } = await scripted(t, [() => { void agent.submit("/update Make a new skill for refunds instead"); return final("Interviewing."); },
    save("refunds"), final("Saved.")]);
  await agent.submit("/author-skill check-invoices");
  assert.equal(approvals.length, 1);
  assert.equal(exists("refunds"), true);
});

for (const change of ["Step 1 should check the date.", "Add the refund limit to step 2 and save it.", "No, compare the tax too."]) {
  test(`after a declined draft, "${change}" brings up the revised one`, async (t) => {
    const answers = [false, true];
    const { agent, approvals } = await scripted(t, [save("invoice-check"), final("What should change?"),
      save("invoice-check"), save("invoice-check", text("The revised step.")), final("Saved.")], { approve: () => answers.shift() });
    await agent.submit("Make a skill for this.");
    await agent.submit(change);
    // The declined draft itself is not shown again.
    assert.equal(approvals.length, 2);
    assert.match(readSkillFile("invoice-check").body, /The revised step/);
  });
}

test("a declined skill does not come back once the user has moved on", async (t) => {
  const { agent, approvals } = await scripted(t, [save("invoice-check"), final("Skipped."), final("Tidied."), save("invoice-check-2", text("Other.")), final("Done.")], { approve: false });
  await agent.submit("Make a skill for this.");
  await agent.submit("Tidy the downloads folder.");
  await agent.submit("Now the desktop folder.");
  assert.equal(approvals.length, 1);
});

for (const [request, reply] of [["Make a skill for this, but don't save it yet.", null], ["Make a skill for this.", "Never mind, forget the skill."], ["Make a skill for this.", "Don't save it."]]) {
  test(`"${reply ?? request}" withholds the save`, async (t) => {
    const { agent, approvals } = await scripted(t, [...(reply ? [final("Who approves?")] : []), save("invoice-check"), final("Not saved.")]);
    await agent.submit(request);
    if (reply) await agent.submit(reply);
    assert.equal(approvals.length, 0);
    assert.equal(exists("invoice-check"), false);
  });
}

test("wording about skills on a page is not a request to save one", () => {
  for (const message of ["No, I want a skills section at the top instead", "Actually, add a skills table to the report", "Create a new skill record in Workday",
    "Write a skill summary", "Make a skills report", "Create skills training slides"]) assert.equal(requestsNewSkill(message), false, message);
  for (const message of ["Make a skill for this task", "Create a skill called invoice-check", "Build a skill checking invoices", "Make a skill, please", "Make me a skill: check invoices"]) {
    assert.equal(requestsNewSkill(message), true, message);
  }
  assert.ok(correctionSignal("No, always put the totals in a skills section at the top instead", { prior: true })?.direction);
});

test("an open request survives answers and ends when it is taken back", () => {
  for (const answer of ["No.", "Actually, use the second sheet", "Skip the weekends", "Never approve over 500", "Don't save the attachments to Downloads",
    "I don't want the skill to send emails", "No, leave the approval step out", "I don't need it to check the date", "No, always email ap@contoso.com", "Yes, save it"]) assert.ok(followSkillRequest({}, answer), answer);
  for (const answer of ["Never mind", "Don't save it yet", "Forget the skill", "I don't want a skill anymore", "Don't create the skill yet", "Don't save any skills",
    "Don't learn anything from this chat", "Keep this between us", "I changed my mind", "No thanks", "Not now.", "I don't want it", "No, I don't need it", "Leave it out"]) assert.equal(followSkillRequest({}, answer), null, answer);
  // What the skill is about is not an instruction about saving it.
  for (const request of ["Create a skill that never stores passwords", "Make a skill for one-off invoices and temporary staff"]) assert.ok(followSkillRequest(null, request), request);
  for (const request of ["Make a skill for this but don't save it", "Make a skill for this and don't save it yet"]) assert.equal(followSkillRequest(null, request), null, request);
  // After a declined draft, the next message can say what to change.
  const revising = followSkillRequest({ declined: true }, "Step 1 should check the date");
  assert.ok(revising && !revising.declined);
  assert.equal(followSkillRequest({ declined: true }, "No thanks"), null);
  assert.equal(followSkillRequest(revising, "Tidy the desktop folder"), null);
});

const remember = () => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${++callId}`, type: "function",
  function: { name: "memory_save", arguments: JSON.stringify({ name: "home-address", description: "Address", content: "The user lives on Main Street." }) } }] }, "tool_calls");
for (const request of ["Make a skill for this and keep this between us", "Make a skill for this and avoid storing my address", "Make a skill for this without remembering my address",
  "Make a skill for this, off the record", "Make a skill for this and for now reply in French"]) {
  test(`"${request}" still holds automatic memories`, async (t) => {
    const { agent, approvals, results } = await scripted(t, [remember(), final("Done."), remember(), final("Done.")]);
    await agent.submit(request);
    await agent.submit("Now the next invoice.");
    assert.equal(approvals.length, 0);
    assert.equal(results().some((result) => /memory_saved|"saved"/.test(result)), false, results().join("\n"));
    assert.equal(agent.sessionSnapshot().knowledgeHolds.length, 1);
  });
}

test("a skill taken back by an update stays unsaved when another update replaces it unread", async (t) => {
  const { agent, approvals } = await scripted(t, [() => {
    void agent.submit("/update Don't save this anywhere");
    void agent.submit("/update Also list the totals");
    return final("Drafting.");
  }, save("invoice-check"), final("Not saved.")]);
  await agent.submit("Make a skill for this.");
  assert.equal(approvals.length, 0);
  assert.equal(exists("invoice-check"), false);
});

test("two requested skills are both offered after an answer", async (t) => {
  const { agent, approvals } = await scripted(t, [final("Who approves?"), save("invoice-check"), save("refund-check", text("Compare the refund.")), final("Saved.")]);
  await agent.submit("Create skills for invoices and refunds.");
  await agent.submit("No, the shift lead approves.");
  assert.equal(approvals.length, 2);
  assert.equal(exists("invoice-check") && exists("refund-check"), true);
});

test("saving another requested skill leaves the interview's own skill open", async (t) => {
  const { agent, approvals } = await scripted(t, [final("Short."), final("What are the steps?"), save("refund-check"), final("Back to it."), save("check-invoices"), final("Saved.")]);
  await agent.submit("Just this time, use a short summary.");
  await agent.submit("/author-skill check-invoices");
  await agent.submit("First make a skill for refunds.");
  await agent.submit("Step one is the date. Save it.");
  assert.equal(approvals.length, 2);
  assert.equal(exists("refund-check") && exists("check-invoices"), true);
});
