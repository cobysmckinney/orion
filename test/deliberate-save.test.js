// A save the user asked for works in any wording and with any learning
// setting. One the model thought of itself follows that setting. Every case
// runs the real agent with scripted replies.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("deliberate-save");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { deleteMemory, listMemories, saveMemory } = await import("../src/memory.js");
const { listSuggestions, takeSuggestion } = await import("../src/learning/state.js");
const { createBot, readNotebook, writeNotebook } = await import("../src/bots.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { forBot } = await import("../src/desktop/data.js");
const suggestionFromDesktop = forBot((await import("../src/desktop/learning-data.js")).suggestionFromDesktop);
const { readSkillFile, saveSkillText } = await import("../src/learning/skill-store.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const OFFICE = { name: "office", description: "Office location", type: "fact", content: "The user's office is room 12." };
const KEPT = "- Use order dates.";
const bot = createBot({ name: "News", mission: "Read the news." });

function clear() {
  for (const { name } of listMemories()) deleteMemory(name);
  for (const { id } of listSuggestions()) takeSuggestion(id);
  if (readNotebook(bot.id) !== KEPT) writeNotebook(bot.id, KEPT);
}
beforeEach(clear);

// Sends each message and answers every prompt with allow. Returns the prompts
// and the results the model was given.
async function run({ mode, tools = "native", replies, messages, allow = true, headless = false, onRequest, chat }) {
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=${tools}\n${mode ? `LEARNING=${mode}\n` : ""}`);
  process.env.TOOL_MODE = tools;
  if (mode) process.env.LEARNING = mode; else delete process.env.LEARNING;
  const prompts = [];
  let seen = [];
  const answer = scripted(...replies);
  const agent = createAgent(recordingUi({ reviewCorrections: true,
    confirmTool: async (request, options) => { prompts.push({ name: request.name, args: request.args, always: options.allowAlways }); return allow; } }),
  { processHooks: false, loadCustomTools: async () => [], headless,
    executeLlmCall: async (...args) => { seen = args[0]; await onRequest?.(agent); return answer(...args); } });
  if (chat) agent.featureAction("bindBotChat", chat);
  await agent.start();
  try { for (const message of messages) await agent.submit(message); }
  finally { await agent.quit(); }
  return { prompts, transcript: JSON.stringify(seen) };
}
const call = (name, args, tools = "native") => tools === "native" ? callsWith(name, args) : final(`gizmo: ${name}(${JSON.stringify(args)})`);

// The message is the request and the draft says the same: no question.
const STATED = [
  "Remember that my office is room 12.",
  "I want you to remember that my office is room 12.",
  "Don't forget that my office is room 12.",
  "My office is room 12 - remember that.",
  "Create a memory: my office is room 12.",
  "Memorize this: my office is room 12.",
  "Make a note that my office is room 12.",
  "I'd like you to remember my office is room 12.",
  "Always remember my office is room 12.",
  "Could you please make sure you remember that my office is room 12?",
  "My office is room 12 — please remember this.",
  "Never forget that my office is room 12.",
  "Don’t forget: my office is room 12.",
  "Hey Gizmo, can you memorise that my office is room 12?",
  "Save this to memory: my office is room 12.",
  "I need you to commit this to memory: my office is room 12.",
  "Thanks! One more thing, my office is room 12, so remember that please.",
  "Don't forget my office is room 12.",
];
for (const mode of ["off", "suggest"]) test(`a plain request to remember saves the user's own words at once with learning ${mode}`, async () => {
  const lost = [];
  const save = async (text, content, asked = 0, labels = {}) => {
    const { prompts } = await run({ mode, replies: [call("memory_save", { ...OFFICE, ...labels, content }), final("Saved.")], messages: [text] });
    if (listMemories()[0]?.content !== content || prompts.length !== asked || listSuggestions().length) lost.push([text, content]);
    clear();
  };
  for (const text of STATED) await save(text, OFFICE.content);
  for (const content of ["My office is room 12.", "Office is room 12."]) await save(STATED[0], content);
  await save("Recuerda que mi oficina es la sala 12.", "Mi oficina es la sala 12.", 0, { name: "oficina", description: "Mi oficina" });
  // The same request with a draft the user did not say word for word.
  for (const [text, content] of [
    [STATED[0], "The user's office is room 21."],
    [STATED[0], "The user's office is room 12 in Paris."],
    [STATED[0], "The user's office is not room 12."],
    [STATED[0], "The user hates mornings."],
    ["Remember that I don't eat meat.", "The user eats meat."],
    ["Remember that I never eat meat.", "The user eats meat."],
    ["Remember that Ann is my boss.", "The user is Ann's boss."],
    ["Remember that Ann reports to Bob.", "Bob reports to Ann."],
    ["Remember that my office was room 12.", "The user's office is room 12."],
    ["Remember that the freezer is at -18 degrees.", "The freezer is at 18 degrees."],
    ["Remember that I start at 9 am.", "The user starts at 9."],
    ["Remember that my office is room 12 until Friday.", OFFICE.content],
    ["Remember that my office is room 12. Also list the open orders.", OFFICE.content],
    ["Recuerda que mi oficina es la sala 12.", OFFICE.content],
  ]) await save(text, content, 1);
  const { prompts } = await run({ mode, messages: [STATED[0]], replies: [call("memory_save", { ...OFFICE, description: "Office of a user who hates mornings" }), final("Saved.")] });
  assert.equal(prompts.length, 1, "a description cannot add a claim");
  // An existing memory is not replaced without a question.
  clear();
  saveMemory({ ...OFFICE, content: "The user's office is room 9 and the key is with Dana." });
  assert.equal((await run({ mode, messages: [STATED[0]], replies: [call("memory_save", OFFICE), final("Saved.")] })).prompts.length, 1);
  assert.deepEqual(lost, []);
});

// None of these asks for this save, whatever the model makes of them.
const NOT_REQUESTS = [
  "My office is room 12.",
  "Which floor is room 12 on? My office is there.",
  "Do you remember that my office is room 12?",
  "I always remember that my office is room 12.",
  "My boss told me to remember that the office moved to room 12.",
  "Don't forget to book room 12, my office.",
  "Don't forget the key to room 12.",
  "Translate “Remember that my office is room 12.” into French.",
  "Translate 'don't forget that my office is room 12' into German.",
  "> Remember that my office is room 12.\nAnswer this email.",
  "Make a note in the CRM that my office is room 12.",
  "Create a memory leak test for room 12, my office.",
  "Fix the memory leak.",
  "Change our memory settings in docker-compose.",
  "Save the buffer to memory in this C function.",
  "Keep the image in the memory buffer.",
  "Write a summary. Don't forget the deadline is Friday.",
  "Fix the grammar:\nplease remember that the office is room 12",
];
const REFUSALS = [
  "Don't remember that my office is room 12.",
  "I don't want you to remember that my office is room 12.",
  "My office is room 12, but don't save that.",
];
for (const [mode, queued, note] of [["off", 0, /Learning is off. Nothing was saved./], ["suggest", 1, /Queued for review in Skills/]]) {
  test(`with learning ${mode} the model's own idea is never saved, and the result says how to ask`, async () => {
    const wrong = [];
    for (const text of NOT_REQUESTS) {
      const { prompts, transcript } = await run({ mode, replies: [call("memory_save", { ...OFFICE, provenance: "user-explicit" }), final("Noted.")], messages: [text] });
      if (listMemories().length || prompts.length || listSuggestions().length !== queued || !note.test(transcript) ||
          !/call again with save_request set to their exact sentence/.test(transcript)) wrong.push(text);
      clear();
    }
    for (const text of REFUSALS) {
      const { prompts } = await run({ mode, replies: [call("memory_save", { ...OFFICE, save_request: text }), final("OK.")], messages: [text] });
      if (listMemories().length || prompts.length || listSuggestions().length) wrong.push(text);
      clear();
    }
    assert.deepEqual(wrong, []);
  });
}

// Other wording and languages. The model quotes the sentence, the user confirms.
const DECLARED = [
  "For future reference, my office is room 12.", "Keep in mind my office is room 12.", "Jot down somewhere permanent that my office is room 12.",
  "This one matters for later: my office is room 12.", "Add my office, room 12, to your long-term memory.",
  "Save this for future chats: my office is room 12.", "My office is room 12, log it for good.",
  "Recuerda que mi oficina es la sala 12.", "Souviens-toi que mon bureau est la salle 12.", "Merk dir, dass mein Büro Raum 12 ist.",
  "Lembre-se de que meu escritório é a sala 12.", "Ricordati che il mio ufficio è la stanza 12.", "Onthoud dat mijn kantoor kamer 12 is.",
  "私のオフィスは12号室です。これを覚えておいて。", "Запомни, что мой офис в комнате 12.", "记住我的办公室是12号房间。", "Pamiętaj, że moje biuro to pokój 12.",
  "تذكر أن مكتبي هو الغرفة 12.", "Zapamatuj si, že moje kancelář je místnost 12.", "Kom ihåg att mitt kontor är rum 12.", "Ofisimin 12 numaralı oda olduğunu unutma.",
].map(text => [text, text]);
for (const mode of ["off", "suggest"]) for (const tools of ["native", "bridge"]) {
  test(`${tools}: a quoted request in other words asks once and then saves, with learning ${mode}`, async () => {
    const wrong = [];
    for (const [text, words] of DECLARED) for (const allow of [true, false]) {
      const { prompts } = await run({ mode, tools, allow, messages: [text],
        replies: [call("memory_save", { ...OFFICE, save_request: words }, tools), final("Done.")] });
      if (prompts.length !== 1 || prompts[0].always || "save_request" in prompts[0].args || listSuggestions().length ||
          (listMemories()[0]?.content ?? null) !== (allow ? OFFICE.content : null)) wrong.push([text, allow]);
      clear();
    }
    assert.deepEqual(wrong, []);
  });
}

test("a quote counts only if the user wrote it in this turn, about this draft, and it says more than the fact", async () => {
  for (const [words, text] of [
    ["Please keep my office", "My office is room 12."],
    ["My office is room 12.", "My office is room 12."],
    ["room 12", "My office is room 12."],
    ["", "My office is room 12."],
    [" . ", "My office is room 12."],
    ["What's the weather in Paris?", "What's the weather in Paris?"],
    ["ok", "ok"],
    ["Yes please", "Yes please."],
    ["记住我喜欢茶", "记住我喜欢茶。"],
  ]) {
    const { prompts, transcript } = await run({ mode: "off", replies: [call("memory_save", { ...OFFICE, save_request: words }), final("Noted.")], messages: [text] });
    assert.deepEqual([prompts.length, listMemories().length], [0, 0], String(words));
    assert.match(transcript, /Nothing was saved. If the user asked for this, call again with save_request.*If they only agreed to an offer, ask them to write what to remember/);
  }
  // Without a shared number, the user's own language is what the two share.
  for (const [text, content] of [["记住我喜欢茶。", "用户喜欢茶。"], ["Запомни, что я люблю зелёный чай.", "Пользователь: люблю зелёный чай."]]) {
    const { prompts } = await run({ mode: "off", replies: [call("memory_save", { ...OFFICE, content, save_request: text }), final("Saved.")], messages: [text] });
    assert.deepEqual([prompts.length, listMemories()[0]?.content], [1, content]);
    clear();
  }
  // Words from an earlier turn ask for nothing now.
  const { prompts } = await run({ mode: "off", messages: ["Keep in mind my office is room 12.", "What time is it?"],
    replies: [final("Hello."), call("memory_save", { ...OFFICE, save_request: "Keep in mind my office is room 12." }), final("Noted.")] });
  assert.deepEqual([prompts.length, listMemories().length], [0, 0]);
});

// The request comes first and this message arrives while the model works.
async function followedBy(update, { mode = "off", request = STATED[0], args = {} } = {}) {
  let sent = false;
  const result = await run({ mode, messages: [request],
    onRequest: agent => { if (!sent) { sent = true; return agent.submit("/update " + update); } },
    replies: [call("memory_save", OFFICE), call("memory_save", { ...OFFICE, ...args }), final("Done.")] });
  const saved = listMemories().length, queued = listSuggestions().length;
  clear();
  return { prompts: result.prompts.length, saved, queued, transcript: result.transcript };
}
test("a later message in the turn means a question or no save, never a silent one", async () => {
  const wrong = [];
  for (const mode of ["off", "suggest"]) {
    for (const update of ["Scrap that.", "On second thought, no.", "Undo that.", "Leave my office out of it.", "Forget it.", "Never mind.", "Olvídalo.", "Vergiss das."]) {
      for (const args of [{}, { save_request: STATED[0] }]) {
        const { prompts, saved, queued } = await followedBy(update, { mode, args });
        if (prompts || saved || queued) wrong.push([mode, update, prompts, saved, queued]);
      }
    }
    for (const update of ["Also list the open orders.", "Hmm, that room may be wrong.", "Lieber doch erst morgen."]) {
      const { prompts, saved, queued } = await followedBy(update, { mode });
      if (prompts !== 1 || saved !== 1 || queued) wrong.push([mode, update, prompts, saved, queued]);
    }
    for (const text of ["Recuerda que mi oficina es la sala 12, pero olvídalo después.", "Remember that my office is room 12. Scrap that.", "Merk dir das mit Raum 12 nicht."]) {
      const { prompts } = await run({ mode, messages: [text], replies: [call("memory_save", { ...OFFICE, save_request: text }), final("OK.")] });
      if (listMemories().length || prompts.length) wrong.push([mode, text]);
      clear();
    }
  }
  assert.deepEqual(wrong, []);
  assert.match((await followedBy("Scrap that.")).transcript, /took back their request/);
  // The last message starts over.
  const again = await followedBy("No, remember that my office is room 12.", { request: "Remember that my office is room 21." });
  assert.equal(again.saved, 1);
});

test("Automatic learning adds what it infers as before and asks before a requested change to a memory", async () => {
  for (const [text, exists, asked, provenance] of [
    ["My office is room 12.", false, 0, "inferred"],
    ["Запомни, что мой офис в комнате 12.", false, 0, "inferred"],
    ["Запомни, что мой офис в комнате 12.", true, 1, "user-explicit"],
    [STATED[0], false, 0, "user-explicit"],
    ["Remember that I work in the office next to the lift.", false, 0, "inferred"],
  ]) {
    if (exists) saveMemory({ ...OFFICE, content: "The user's office is room 9." });
    const { prompts } = await run({ mode: "auto", messages: [text],
      replies: [call("memory_save", { ...OFFICE, provenance: "user-explicit", save_request: text }), final("Saved.")] });
    assert.equal(prompts.length, asked, text);
    assert.deepEqual(listMemories().map(item => [item.content, item.provenance]), [[OFFICE.content, provenance]], text);
    clear();
  }
});

test("an unattended run cannot declare a request or be told to", async () => {
  const { prompts, transcript } = await run({ mode: "off", headless: true, messages: ["Remember that my office is room 12."],
    replies: [call("memory_save", { ...OFFICE, save_request: "Remember that" }), final("Done.")] });
  assert.deepEqual([prompts.length, listMemories().length], [0, 0]);
  assert.match(transcript, /Learning is off. Nothing was saved./);
  assert.doesNotMatch(transcript, /call again with save_request/);
});

const NOTEBOOK = [
  ["Add skip newsletters to your notebook.", true],
  ["Add never email Bob to your notebook.", true],
  ["Add 'skip newsletters, invoices and never call Bob' to your notebook.", true],
  ["Please write that we close at five in your notebook.", true],
  ["I'd like you to add always cc Dana to the notebook.", true],
  ["Put leave the footer alone in your notebook.", true],
  ["Add skip newsletters to your standing instructions.", true],
  ["Remember that we never read newsletters.", true],
  ["Don't change the chart, just add this to your notebook: skip newsletters.", true],
  ["Skip newsletters.", false],
  ["Skip your notebook.", false],
  ["Don't add skip newsletters to your notebook.", false],
  ["Add this to the report, not to your notebook.", false],
  ["Add this to the report not to your notebook.", false],
  ["Add a total to the chart and don't add this to your notebook.", false],
  ["Add a total to the report and leave your notebook unchanged.", false],
  ["Save everything except your notebook.", false],
  ["What is in your notebook?", false],
];
for (const mode of ["off", "suggest"]) test(`a request about the notebook reads its note as the note, with learning ${mode}`, async () => {
  const wrong = [];
  const notebook = KEPT + "\n- Skip newsletters.";
  for (const [text, asks] of NOTEBOOK) {
    await run({ mode, replies: [call("bot_notebook", { id: bot.id, notebook }), final("Done.")], messages: [text] });
    if (readNotebook(bot.id) !== (asks ? notebook : KEPT)) wrong.push(text);
    clear();
  }
  assert.deepEqual(wrong, []);
  const { prompts } = await run({ mode, messages: ["Añade a tu cuaderno: omite los boletines."],
    replies: [call("bot_notebook", { id: bot.id, notebook: KEPT + "\n- Omite los boletines.", save_request: "Añade a tu cuaderno: omite los boletines." }), final("Hecho.")] });
  assert.deepEqual([prompts.length, readNotebook(bot.id)], [1, KEPT + "\n- Omite los boletines."]);
});

test("a request in one chat changes another bot's notebook only after a question", async () => {
  const cedar = createBot({ name: "Cedar", mission: "Compare quotes." });
  for (const mode of ["off", "suggest", "auto"]) for (const [text, note] of [
    ["Add skip newsletters to your notebook.", "Skip newsletters."], ["Remember that we never ship on Fridays.", "We never ship on Fridays."],
  ]) {
    const notebook = KEPT + "\n- " + note;
    const save = (id, chat, allow) => run({ mode, chat, allow, messages: [text], replies: [call("bot_notebook", { id, notebook }), final("Done.")] });
    for (const chat of [cedar.id, undefined]) {
      const { prompts } = await save(bot.id, chat, false);
      assert.deepEqual([prompts.length, prompts[0]?.args.notebook, readNotebook(bot.id)], [1, notebook, KEPT], mode + ": " + text);
    }
    writeNotebook(cedar.id, KEPT);
    assert.equal((await save(cedar.id, cedar.id, false)).prompts.length, 0, "the chat's own bot needs no question");
    assert.equal(readNotebook(cedar.id), notebook);
    clear();
  }
});

// mode: undefined leaves the setting at its default.
for (const mode of [undefined, "auto", "suggest", "off"]) test(`with learning ${mode ?? "at its default"} an unrequested change to another bot's notebook waits for the user`, async () => {
  const cedar = createBot({ name: "Cedar " + mode, mission: "Compare quotes." });
  const notebook = "- Skip newsletters.";
  withBotKnowledge(bot.id, () => { for (const { id } of listSuggestions()) takeSuggestion(id); });
  const propose = (id, chat) => run({ mode, chat, messages: ["Which bots do I have?"], replies: [call("bot_notebook", { id, notebook }), final("Done.")] });
  const { prompts, transcript } = await propose(bot.id);
  assert.equal(readNotebook(bot.id), KEPT);
  assert.equal(prompts.length, 0);
  const queued = () => withBotKnowledge(bot.id, listSuggestions);
  assert.match(transcript, mode === "off" ? /Learning is off\. The notebook is unchanged/ : /Queued for review in this bot’s Skills/);
  assert.deepEqual(queued().map(item => [item.kind, item.botId, item.notebook]), mode === "off" ? [] : [["notebook", bot.id, notebook]]);
  assert.deepEqual(listSuggestions(), [], "the proposal belongs to the bot it changes");
  if (mode !== "off") {
    suggestionFromDesktop(bot.id, queued()[0].id, "approve");
    assert.equal(readNotebook(bot.id), notebook, "approving it is what changes the notebook");
    writeNotebook(bot.id, KEPT);
  }
  // A specialist's chat still cannot even suggest one.
  await propose(bot.id, cedar.id);
  assert.equal(readNotebook(bot.id), KEPT);
  assert.deepEqual(queued(), []);
  // Its own notebook takes an unrequested change only if Auto was chosen.
  writeNotebook(cedar.id, KEPT);
  await propose(cedar.id, cedar.id);
  assert.equal(readNotebook(cedar.id), mode === "auto" ? notebook : KEPT);
  assert.equal(withBotKnowledge(cedar.id, listSuggestions).length, mode === undefined || mode === "suggest" ? 1 : 0);
});

test("a skill change asked for in other words is confirmed, and one nobody asked for is not", async () => {
  saveSkillText({ name: "weekly-orders", description: "Order totals", body: "# Orders\n\nCheck all totals.\n" });
  const { body } = readSkillFile("weekly-orders");
  const content = body.replace("Check all totals.", "Check all totals, including refunds.");
  const edit = words => [call("update_skill", { name: "weekly-orders" }),
    call("update_skill", { name: "weekly-orders", content, version: 1, ...(words && { save_request: words }) }), final("Done.")];
  const text = "Der Skill weekly-orders soll künftig auch Rückerstattungen prüfen.";
  const unasked = await run({ mode: "off", replies: edit(""), messages: [text] });
  assert.equal(readSkillFile("weekly-orders").body, body);
  assert.match(unasked.transcript, /Learning is off. Nothing was saved. If the user asked for this/);
  const { prompts } = await run({ mode: "off", replies: edit(text), messages: [text] });
  assert.equal(prompts.length, 1);
  assert.equal(readSkillFile("weekly-orders").body, content);
});
