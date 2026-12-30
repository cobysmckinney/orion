// What the user says after a rule, through a real chat, the notebook review
// and the first model request of a scheduled and a triggered run (#1113).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("corrected-rules");
const { CONFIG_DIR } = await import("../src/constants.js");
const { saveConfig } = await import("../src/config.js");
const { eventTarget } = await import("../src/event-sources.js");
const { armEventTask, eventDefinition } = await import("../src/event-triggers.js");
const { addJob, readJobs, removeJob } = await import("../src/schedule.js");
const { createBot, pendingChat, readNotebook } = await import("../src/bots.js");
const { reviewBotChat } = await import("../src/bot-chat-review.js");
const { runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { recordingProvider, callsWith, final } = await import("./helpers/model-replies.js");

const folder = join(workspace, "inbox");
const write = name => writeFileSync(join(folder, name), "private fixture contents");
const bot = name => createBot({ name, mission: "Keep a delivery log.", workspace });
const trigger = (fields, target) => armEventTask(eventDefinition(eventTarget({ source: "file", folder, ...target }),
  { source: "file", name: "New deliveries", filter: ".pdf", ...fields }, "ask"));
const waiting = owner => pendingChat(owner.id).map(entry => entry.context ? [entry.user] : entry.user);
beforeEach(() => {
  removeTree(CONFIG_DIR);
  removeTree(folder);
  mkdirSync(folder);
});

async function unattendedPrompts(owner, scheduled, file) {
  const watch = await trigger({ action: "run", prompt: "Prepare the delivery log." }, { botId: owner.id });
  const provider = recordingProvider(final("Reviewed."));
  const options = { createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false,
    executeLlmCall: provider.api, loadCustomTools: async () => [] }), notify: () => {} };
  assert.equal((await runJobHere(scheduled.id, options)).outcome, "Finished");
  write(file);
  assert.equal((await runJobHere(watch.id, options)).quiet, true);
  assert.equal((await runJobHere(watch.id, options)).outcome, "Finished");
  assert.equal(provider.sent.length, 2);
  return provider.sent.map(request => JSON.stringify(request.messages));
}

// Every way to correct, cancel or limit a rule that a phrase list has missed
// so far, and rules that add to it. None of these words are in the source.
const news = "Always skip newsletters.", orange = "Always use an orange cover.", weekly = "Always send a weekly summary.";
const followUps = [
  ...["Forget that rule.", "Cancel that rule.", "No longer skip newsletters.", "Actually, don't skip newsletters anymore.", "Drop that rule.",
    "Remove that rule.", "Undo that.", "Forget what I said about newsletters.", "Actually, keep newsletters.",
    // Not from the review.
    "I was too strict about newsletters.", "Newsletters are welcome again.", "Let everything through.", "Show me the lot.",
    "On reflection, leave them in.", "Scrap it.", "That's not needed now.", "You can stop filtering.", "Skip them only in July.",
    // Additions.
    "Always sort by date.", "Sort by date too.", "Skip the second page."].map(text => [news, text]),
  ...["Actually, use green.", "No, green.", "Change it to green.", "Make the cover green.", "Switch to a green cover.", "I meant green.",
    "Don't use an orange cover.", "Use a green cover instead.", "Blue suits us better.", "Plain white from now on.", "Orange was a mistake.",
    "Go back to how it was."].map(text => [orange, text]),
  ...["Monthly is enough.", "Every other week will do."].map(text => [weekly, text]),
  ["Always use a table for short lists.", "Always use a table for long lists."],
  ["Always use express shipping for small orders.", "Always use express shipping for large orders."],
];

// A real chat with one rule and what the user said after it, in the same
// task or as the next message. inline: the window can offer a correction.
async function chatWith(t, owner, rule, next, { live, inline }) {
  let round = 0;
  const chat = createAgent(recordingUi({ reviewCorrections: inline }), {
    processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async () => {
      if (live && !round++) await chat.submit("/update " + next);
      return final("Done.");
    },
  });
  t.after(() => chat.quit());
  await chat.start();
  chat.featureAction("bindBotChat", owner.id);
  await chat.submit(rule);
  if (!live) await chat.submit(next);
}

for (const mode of ["off", "suggest", "auto"]) {
  for (const live of [true, false]) {
    test(`a rule never outlives what the user said ${live ? "during the task" : "next"} with learning ${mode} (#1113)`, async t => {
      const wrong = [];
      for (const [rule, next] of followUps) {
        for (const inline of [false, true]) {
          saveConfig({ LEARNING: mode });
          const owner = bot("Reports");
          // Bare wording isn't offered inline. It waits while its correction may be.
          const first = inline ? rule.replace("Always s", "S").replace("Always use", "Use") : rule;
          await chatWith(t, owner, first, next, { live, inline });
          const queue = pendingChat(owner.id).map(entry => entry.user);
          const name = `${first} / ${next}${inline ? " (inline offers)" : ""}: ${JSON.stringify(queue)}`;
          if (mode === "off" ? queue.length : queue.includes(first) && queue.indexOf(next) !== queue.indexOf(first) + 1) wrong.push(name);
          if (mode !== "off" && !inline && !queue.includes(first)) wrong.push("not queued: " + name);
          if (inline) continue;
          const scheduled = addJob({ botId: owner.id, name: "Daily list", prompt: "List deliveries.", schedule: "every 1d", workspace });
          for (const prompt of await unattendedPrompts(owner, scheduled, `delivery-${followUps.findIndex(item => item[1] === next)}.pdf`)) {
            if (prompt.includes(first) || prompt.includes(next)) wrong.push("in an unattended run: " + name);
          }
          for (const job of readJobs()) if (job.id !== owner.id) removeJob(job.id);
        }
      }
      assert.deepEqual(wrong, []);
    });
  }
}

test("a rule corrected before the review ends up corrected in the saved notebook and in both unattended runs", async t => {
  // A stand-in reviewer that follows the prompt: the last colour the chat
  // names wins. It saves orange if the correction does not reach it.
  const prompts = [];
  const callModel = async prompt => {
    prompts.push(prompt);
    const colour = prompt.slice(prompt.indexOf("CHAT (oldest first)")).match(/orange|green/g)?.at(-1);
    return { text: `SUMMARY: Use ${colour} covers.\nNOTEBOOK:\n- Use ${colour} covers.` };
  };
  for (const [live, inline] of [[true, false], [false, false], [false, true]]) {
    saveConfig({ LEARNING: "auto" });
    const owner = bot("Covers");
    await chatWith(t, owner, inline ? "Use orange covers." : orange, "Actually, use green covers.", { live, inline });
    if (inline) assert.deepEqual(waiting(owner), ["Use orange covers.", ["Actually, use green covers."]], "the offered correction is context");
    assert.equal((await reviewBotChat(owner.id, { callModel })).status, "updated");
    assert.match(prompts.at(-1), /Later words win/);
    assert.equal(readNotebook(owner.id), "- Use green covers.");
    assert.deepEqual(pendingChat(owner.id), []);
    const scheduled = addJob({ botId: owner.id, name: "Daily list", prompt: "List deliveries.", schedule: "every 1d", workspace });
    for (const prompt of await unattendedPrompts(owner, scheduled, `covers-${live}-${inline}.pdf`)) {
      assert.match(prompt, /Use green covers/);
      assert.doesNotMatch(prompt, /orange/i);
    }
  }
});

test("a correction reaches the review even after a one-time or private message, an inline offer or the bot's own save", async t => {
  saveConfig({ LEARNING: "suggest" });
  for (const inline of [false, true]) {
    const say = async (...messages) => {
      const owner = bot("Reports");
      const replies = [];
      const chat = createAgent(recordingUi({ reviewCorrections: inline }), {
        processHooks: false, loadCustomTools: async () => [], executeLlmCall: async () => replies.shift() ?? final("Done."),
      });
      t.after(() => chat.quit());
      await chat.start();
      chat.featureAction("bindBotChat", owner.id);
      for (const message of messages) await chat.submit(message);
      return waiting(owner);
    };
    const rule = "Use orange covers.", correction = "Actually, use green covers from now on.";
    const last = said => said.at(-1)[0];
    assert.equal(last(await say(rule, "Only this time, use a yellow cover.", correction)), correction);
    const said = await say(rule, "Off the record, Sam is leaving.", correction);
    assert.deepEqual(said, [rule, [correction]], "the private message itself is never kept");
    // Personal details stay out. The review still learns that something changed.
    const [, [masked]] = await say(rule, "Don't remember this.", "Actually, use the covers from alerts@example.test.");
    assert.match(masked, /may change what was said before/);
    // With no rule waiting there is nothing to explain.
    assert.deepEqual(await say("Off the record, Sam is leaving.", correction), []);
  }
});

test("a correction the bot saved itself still follows the queued rule it changes", async t => {
  saveConfig({ LEARNING: "suggest" });
  const owner = bot("Covers");
  const replies = [final("Noted."), callsWith("bot_notebook", { id: owner.id, notebook: "- Use green covers." })];
  const chat = createAgent(recordingUi({ confirmTool: async () => true }), {
    processHooks: false, loadCustomTools: async () => [], executeLlmCall: async () => replies.shift() ?? final("Done."),
  });
  t.after(() => chat.quit());
  await chat.start();
  chat.featureAction("bindBotChat", owner.id);
  await chat.submit(orange);
  await chat.submit("Update your notebook: use green covers.");
  assert.equal(readNotebook(owner.id), "- Use green covers.");
  assert.deepEqual(waiting(owner), [orange, ["Update your notebook: use green covers."]]);
});
