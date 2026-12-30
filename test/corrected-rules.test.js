// What the user says after a rule, through a real chat, the notebook review
// and the first model request of a scheduled and a triggered run (#1113).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("corrected-rules");
const { BOTS_DIR, CONFIG_DIR } = await import("../src/constants.js");
const { saveConfig } = await import("../src/config.js");
const { eventTarget } = await import("../src/event-sources.js");
const { armEventTask, eventDefinition } = await import("../src/event-triggers.js");
const { addJob, readJobs, removeJob } = await import("../src/schedule.js");
const { createBot, MAX_PENDING_EXCHANGES, pendingChat, readNotebook, recordChatExchange, WITHHELD } = await import("../src/bots.js");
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
    assert.deepEqual(said, [rule, [WITHHELD], [correction]], "the private message itself is never kept");
    // Personal details stay out. The review still learns that something changed.
    assert.deepEqual(await say(rule, "Don't remember this.", "Actually, use the covers from alerts@example.test."), [rule, [WITHHELD]]);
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

// The review started from a second chat of the same bot, by a reviewer that
// does as it is told: later words win, and a rule goes when words after it
// were not kept. It saves the old rule if nothing shows that it changed.
async function secondChatReview(t, owner, rule, changed, later = ["Sort by date."]) {
  const chat = await openChat(t, owner);
  for (const text of later) await chat.submit(text);
  let seen;
  const result = await reviewBotChat(owner.id, { callModel: async prompt => {
    seen = prompt.slice(prompt.indexOf("CHAT (oldest first)"));
    const at = seen.indexOf(rule);
    const keep = at >= 0 && !changed.some(text => seen.indexOf(text, at) > at);
    return { text: keep ? `SUMMARY: Kept.\nNOTEBOOK:\n- ${rule}` : "NO CHANGE" };
  } });
  return { seen, result };
}

async function openChat(t, owner, executeLlmCall = async () => final("Done."), ui = {}) {
  const chat = createAgent(recordingUi(ui), { processHooks: false, loadCustomTools: async () => [], executeLlmCall });
  t.after(() => chat.quit());
  await chat.start();
  chat.featureAction("bindBotChat", owner.id);
  return chat;
}

async function checkNoRun(owner, rule, file) {
  const scheduled = addJob({ botId: owner.id, name: "Daily list", prompt: "List deliveries.", schedule: "every 1d", workspace });
  for (const prompt of await unattendedPrompts(owner, scheduled, file)) assert.ok(!prompt.includes(rule), rule);
  for (const job of readJobs()) if (job.id !== owner.id) removeJob(job.id);
}

for (const [index, next] of ["Don't save that.", "Forget that preference.", "Don't remember that rule.", "Keep that confidential.", "Off the record.",
  "Please don't store any of that.", "Leave your notebook alone.", "That stays between us, so keep it private."].entries()) {
  test(`a second chat's review does not save a rule followed by "${next}", and never sees those words`, async t => {
    const rule = "Use orange covers.";
    for (const inline of [false, true]) {
      saveConfig({ LEARNING: "auto" });
      const owner = bot("Covers");
      const chat = await openChat(t, owner, undefined, { reviewCorrections: inline });
      await chat.submit(rule);
      await chat.submit(next);
      assert.deepEqual(waiting(owner), [rule, [WITHHELD]]);
      const { seen } = await secondChatReview(t, owner, rule, [WITHHELD]);
      assert.ok(!seen.includes(next));
      assert.equal(readNotebook(owner.id), "");
      if (!inline) await checkNoRun(owner, rule, `restricted-${index}.pdf`);
    }
  });
}

for (const ending of ["stopped", "failed", "abandoned", "new", "off"]) {
  test(`a rule does not wait alone when its correction came in a task that ended: ${ending}`, async t => {
    const rule = "Use orange covers.", correction = "Actually, use green covers.";
    saveConfig({ LEARNING: "auto" });
    const owner = bot("Covers");
    const started = Promise.withResolvers(), held = Promise.withResolvers();
    let round = 0;
    const chat = await openChat(t, owner, async () => {
      if (++round === 1 || ending === "off") return final("Done.");
      if (ending === "failed") throw new Error("The provider refused the request.");
      started.resolve();
      return held.promise;
    });
    await chat.submit(rule);
    assert.deepEqual(waiting(owner), [rule]);
    if (ending === "off") saveConfig({ LEARNING: "off" });
    const run = chat.submit(correction);
    if (["stopped", "abandoned", "new"].includes(ending)) {
      await started.promise;
      assert.deepEqual(waiting(owner), [rule, [WITHHELD]], "another window can already see it");
      if (ending === "stopped") chat.cancel();
      if (ending === "abandoned") await chat.quit();
      if (ending === "new") { chat.cancel(); await chat.submit("/new"); }
      held.resolve(final("Late."));
    }
    await run;
    saveConfig({ LEARNING: "auto" });
    assert.deepEqual(waiting(owner), [rule, [WITHHELD]]);
    await secondChatReview(t, owner, rule, [WITHHELD]);
    assert.equal(readNotebook(owner.id), "");
    await checkNoRun(owner, rule, `ended-${ending}.pdf`);
  });
}

for (const [index, next] of ["Show me the lot.", "Include the marketing mail.", "Include the weekly digests.", "Send me the usual digests.",
  "List the subscriptions."].entries()) {
  test(`a full queue does not keep a rule without "${next}" after it`, async t => {
    const rule = "Always skip newsletters.";
    saveConfig({ LEARNING: "auto" });
    const owner = bot("Mail");
    const chat = await openChat(t, owner);
    await chat.submit(rule);
    await chat.submit(next);
    const { seen } = await secondChatReview(t, owner, rule, [next], Array.from({ length: 11 }, (_, shelf) => `Always check shelf ${shelf}.`));
    assert.ok(!seen.includes(rule) && seen.includes(next));
    assert.equal(readNotebook(owner.id), "");
    await checkNoRun(owner, rule, `full-${index}.pdf`);
  });
}

test("a long paste leaves earlier rules for a second chat's review and a gap is never saved without approval", async t => {
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Mail"), rule = "Always skip newsletters.";
  const chat = await openChat(t, owner);
  await chat.submit(rule);
  await chat.submit("Check this list. " + "item ".repeat(3_400) + "Then sort by date.");
  const { seen, result } = await secondChatReview(t, owner, rule, []);
  assert.match(seen, /Always skip newsletters\.[\s\S]*Check this list[\s\S]*Part of this message was left out[\s\S]*Then sort by date/);
  assert.equal(result.status, "queued", "the reviewer cannot see everything, so the user decides");
  await checkNoRun(owner, rule, "long.pdf");
});

test("a review started before another window's turn does not save the rule that turn may change", async t => {
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Covers");
  const chat = await openChat(t, owner);
  await chat.submit(orange);
  const result = await reviewBotChat(owner.id, { callModel: async () => {
    await chat.submit("Off the record.");
    return { text: `SUMMARY: Orange.\nNOTEBOOK:\n- ${orange}` };
  } });
  assert.equal(result.status, "conflict");
  assert.equal(readNotebook(owner.id), "");
});

// The review of what waits, by a reviewer that saves the rule.
const reviewRule = (owner, rule) => reviewBotChat(owner.id, { callModel: async () => ({ text: `SUMMARY: Kept.\nNOTEBOOK:\n- ${rule}` }) });

for (const command of ["/learn how I file expense reports", "/author-skill weekly-report How I write the weekly report"]) {
  test(`${command.split(" ")[0]} leaves a waiting rule as it was, and Auto still applies to it (#1561)`, async t => {
    const rule = "Sort the mail by sender.";
    saveConfig({ LEARNING: "auto" });
    const owner = bot("Mail");
    let during;
    const chat = await openChat(t, owner, async () => { during = waiting(owner); return final("Done."); });
    await chat.submit(rule);
    const [queued] = pendingChat(owner.id);
    await chat.submit(command);
    assert.deepEqual(during, [rule, [WITHHELD]], "until the command ends");
    assert.deepEqual(pendingChat(owner.id), [queued]);
    assert.equal((await reviewRule(owner, rule)).status, "updated");
    assert.equal(readNotebook(owner.id), "- " + rule);
  });
}

test("what the user adds while /learn works, or in its continuation, still counts after a waiting rule (#1561)", async t => {
  const rule = "Sort the mail by sender.", added = "Actually, sort it by date.", later = "Leave out the invoices.";
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Mail");
  let chat, update;
  chat = await openChat(t, owner, async () => {
    const text = update;
    update = null;
    if (text) await chat.submit("/update " + text);
    return final("Done.");
  });
  await chat.submit(rule);
  update = added;
  await chat.submit("/learn how I file expense reports");
  assert.deepEqual(waiting(owner), [rule, [added]]);
  await chat.submit("/continue " + later);
  assert.deepEqual(waiting(owner), [rule, [added], [later]]);
  assert.deepEqual(pendingChat(owner.id).map(entry => entry.mode), ["auto", "auto", "auto"]);
});

// Ends a command early: the provider fails, or the user stops it.
const endings = {
  fails: () => { throw new Error("The provider refused the request."); },
  "is stopped": async chat => { await chat.submit("/stop"); return final("Done."); },
};
for (const [ending, end] of Object.entries(endings)) {
  test(`/learn that ${ending} leaves a waiting rule as it was, unless the user added something (#1561)`, async t => {
    const rule = "Sort the mail by sender.";
    saveConfig({ LEARNING: "auto" });
    const owner = bot("Mail");
    let chat, during, said = "", running = false;
    chat = await openChat(t, owner, async () => {
      if (!running) return final("Done.");
      during = waiting(owner);
      if (said) await chat.submit("/update " + said);
      return end(chat);
    }, { followUp: () => {} });
    await chat.submit(rule);
    const [queued] = pendingChat(owner.id);
    running = true;
    await chat.submit("/learn how I file expense reports");
    assert.deepEqual(during, [rule, [WITHHELD]], "while the command works");
    assert.deepEqual(pendingChat(owner.id), [queued]);
    // Its continuation says nothing about the rules either.
    await chat.submit("/continue");
    assert.deepEqual(pendingChat(owner.id), [queued]);
    // Gizmo never read these words, but the review must know of them.
    said = "Actually, sort it by date.";
    await chat.submit("/learn how I file expense reports");
    assert.deepEqual(waiting(owner), [rule, [WITHHELD]]);
    assert.equal((await reviewRule(owner, rule)).status, "queued");
  });
}

test("the start of a turn never pushes a waiting message out of a full queue (#1561)", async t => {
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Mail");
  const rules = Array.from({ length: MAX_PENDING_EXCHANGES }, (_, index) => `Always check shelf ${index}.`);
  for (const user of rules) recordChatExchange(owner.id, { user, reply: "OK." });
  let during;
  const chat = await openChat(t, owner, async () => { during = waiting(owner); return final("Done."); });
  await chat.submit("/learn how I file expense reports");
  assert.deepEqual(during, [...rules, [WITHHELD]]);
  assert.deepEqual(waiting(owner), rules);
  // A message of its own takes the place of the oldest, as before.
  await chat.submit("Always check the door.");
  assert.deepEqual(during, [...rules, [WITHHELD]]);
  assert.deepEqual(waiting(owner), [...rules.slice(1), "Always check the door."]);
  // Nor does the marker of a turn that never finished.
  const failing = await openChat(t, owner, async () => { throw new Error("The provider refused the request."); });
  await failing.submit("Check the windows.");
  assert.deepEqual(waiting(owner), [...rules.slice(1), "Always check the door.", [WITHHELD]]);
});

test("what the user adds to a command never pushes a waiting rule out of a full queue (#1561)", async t => {
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Mail");
  const rules = Array.from({ length: MAX_PENDING_EXCHANGES }, (_, index) => `Always check shelf ${index}.`);
  for (const user of rules.slice(0, -1)) recordChatExchange(owner.id, { user, reply: "OK." });
  let chat, update;
  chat = await openChat(t, owner, async () => {
    const text = update;
    update = null;
    if (text) await chat.submit("/update " + text);
    return final("Done.");
  });
  const learn = async text => { update = text; await chat.submit("/learn how I file expense reports"); };
  await learn("Leave out the invoices.");
  assert.deepEqual(waiting(owner), [...rules.slice(0, -1), ["Leave out the invoices."]]);
  // There is no room for its words, but the review still learns of them.
  await learn("Actually, start at the door.");
  assert.deepEqual(waiting(owner), [...rules.slice(0, -1), [WITHHELD], ["Actually, start at the door."]]);
  await chat.submit(rules.at(-1));
  assert.deepEqual(waiting(owner), [...rules.slice(0, -1), [WITHHELD], rules.at(-1)]);
  await learn("Leave out the last shelf.");
  assert.deepEqual(waiting(owner), [...rules.slice(0, -1), [WITHHELD], rules.at(-1), [WITHHELD]]);
  await learn("Leave out the first shelf.");
  assert.deepEqual(waiting(owner), [...rules.slice(0, -1), [WITHHELD], rules.at(-1), [WITHHELD]], "one note is enough");
  // Only a newer rule takes the place of the oldest.
  await chat.submit("Always check the door.");
  assert.deepEqual(waiting(owner), [...rules.slice(1, -1), [WITHHELD], rules.at(-1), [WITHHELD], "Always check the door."]);
});

test("a queue that another process holds does not hold up the start of a turn (#1561)", async t => {
  const rule = "Sort the mail by sender.", next = "Always sort it by date.";
  saveConfig({ LEARNING: "auto" });
  const owner = bot("Mail");
  const lock = join(BOTS_DIR, `${owner.id}.chat.json.lock`);
  let asked = 0;
  const chat = await openChat(t, owner, async () => {
    asked = performance.now();
    rmSync(lock, { force: true });
    return final("Done.");
  });
  await chat.submit(rule);
  writeFileSync(lock, JSON.stringify({ pid: process.ppid }));
  const began = performance.now();
  await chat.submit(next);
  assert.ok(asked - began < 2_000, `the request waited ${Math.round(asked - began)} ms`);
  assert.deepEqual(waiting(owner), [rule, next], "the message is still queued when the turn ends");
});
