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
async function run({ mode, tools = "native", replies, messages, allow = true, headless = false, onRequest }) {
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-key\nMODEL=fixture\nTOOL_MODE=${tools}\nLEARNING=${mode}\n`);
  Object.assign(process.env, { TOOL_MODE: tools, LEARNING: mode });
  const prompts = [];
  let seen = [];
  const answer = scripted(...replies);
  const agent = createAgent(recordingUi({ reviewCorrections: true,
    confirmTool: async (request, options) => { prompts.push({ name: request.name, args: request.args, always: options.allowAlways }); return allow; } }),
  { processHooks: false, loadCustomTools: async () => [], headless,
    executeLlmCall: async (...args) => { seen = args[0]; await onRequest?.(agent); return answer(...args); } });
  await agent.start();
  try { for (const message of messages) await agent.submit(message); }
  finally { await agent.quit(); }
  return { prompts, transcript: JSON.stringify(seen) };
}
const call = (name, args, tools = "native") => tools === "native" ? callsWith(name, args) : final(`gizmo: ${name}(${JSON.stringify(args)})`);

// The sentences of the review, then others. All of them ask.
const REQUESTS = [
  "Remember that my office is room 12.",
  "I want you to remember that my office is room 12.",
  "Don't forget that my office is room 12.",
  "My office is room 12 - remember that.",
  "Create a memory: my office is room 12.",
  "Memorize this: my office is room 12.",
  "Make a note that my office is room 12.",
  "I'd like you to remember my office is room 12.",
  "Always remember my office is room 12.",
  "Recuerda que mi oficina es la sala 12.",
  "Could you please make sure you remember that my office is room 12?",
  "My office is room 12 — please remember this.",
  "Never forget that my office is room 12.",
  "Don’t forget: my office is room 12.",
  "Hey Gizmo, can you memorise that my office is room 12?",
  "I need you to commit this to memory: my office is room 12.",
  "Add my office, room 12, to your long-term memory.",
  "Save this for future chats: my office is room 12.",
  "Thanks! One more thing, my office is room 12, so remember that please.",
  "Don't forget my office is room 12.",
  "Souviens-toi que mon bureau est la salle 12.",
  "Merk dir, dass mein Büro Raum 12 ist.",
  "Lembre-se de que meu escritório é a sala 12.",
  "Ricordati che il mio ufficio è la stanza 12.",
];
for (const mode of ["off", "suggest"]) test(`a request to remember saves at once with learning ${mode}`, async () => {
  const lost = [];
  for (const text of REQUESTS) {
    const { prompts } = await run({ mode, replies: [call("memory_save", OFFICE), final("Saved.")], messages: [text] });
    if (listMemories()[0]?.content !== OFFICE.content || prompts.length || listSuggestions().length) lost.push(text);
    clear();
  }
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
          !/call again with save_request set to their exact words/.test(transcript)) wrong.push(text);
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

// Wording the host does not know. The model quotes it and the user confirms.
const DECLARED = [
  ["For future reference, my office is room 12.", "For future reference"],
  ["Keep in mind my office is room 12.", "Keep in mind my office is room 12."],
  ["Jot down somewhere permanent that my office is room 12.", "Jot down somewhere permanent"],
  ["This one matters for later: my office is room 12.", "this one matters for later"],
  ["私のオフィスは12号室です。これを覚えておいて。", "これを覚えておいて"],
  ["Запомни, что мой офис в комнате 12.", "Запомни"],
  ["记住我的办公室是12号房间。", "记住我的办公室是12号房间"],
  ["Pamiętaj, że moje biuro to pokój 12.", "Pamiętaj"],
  ["تذكر أن مكتبي هو الغرفة 12.", "تذكر"],
  ["Zapamatuj si, že moje kancelář je místnost 12.", "Zapamatuj si"],
  ["Kom ihåg att mitt kontor är rum 12.", "Kom ihåg att"],
  ["Ofisimin 12 numaralı oda olduğunu unutma.", "unutma"],
];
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

test("a quote counts only if the user wrote it in this turn and it says more than the fact", async () => {
  const replies = [final("Hello."), call("memory_save", { ...OFFICE, save_request: "Please note it" }), final("Noted.")];
  for (const [words, text] of [
    ["Please keep this", "My office is room 12."],
    ["My office is room 12.", "My office is room 12."],
    ["room 12", "My office is room 12."],
    ["", "My office is room 12."],
    [" . ", "My office is room 12."],
  ]) {
    const draft = { ...OFFICE, content: "My office is room 12." };
    const { prompts, transcript } = await run({ mode: "off", replies: [call("memory_save", { ...draft, save_request: words }), final("Noted.")], messages: [text] });
    assert.deepEqual([prompts.length, listMemories().length], [0, 0], String(words));
    assert.ok(transcript.includes("Nothing was saved"), String(words));
  }
  // Words from an earlier turn ask for nothing now.
  const { prompts } = await run({ mode: "off", replies, messages: ["Please note it: the shop opens at nine.", "My office is room 12."] });
  assert.deepEqual([prompts.length, listMemories().length], [0, 0]);
});

test("a short yes to an offer, an earlier message of the turn and an existing memory all count", async () => {
  await run({ mode: "off", messages: ["My office is room 12.", "Yes please."],
    replies: [final("Shall I keep that?"), call("memory_save", { ...OFFICE, save_request: "Yes please" }), final("Saved.")] });
  assert.equal(listMemories()[0]?.content, OFFICE.content);
  clear();
  let sent = false;
  await run({ mode: "off", messages: ["Remember that my office is room 12."],
    onRequest: agent => { if (!sent) { sent = true; return agent.submit("/update Also list the open orders."); } },
    replies: [call("memory_save", OFFICE), call("memory_save", OFFICE), final("Saved.")] });
  assert.equal(listMemories()[0]?.content, OFFICE.content, "a follow-up about something else withdraws nothing");
  clear();
  // Automatic learning adds a new fact on its own, but a declared change to
  // an existing one is confirmed instead of waiting in the review list.
  const old = { ...OFFICE, content: "The user's office is room 9." };
  for (const [exists, asked] of [[false, 0], [true, 1]]) {
    if (exists) saveMemory(old);
    const { prompts } = await run({ mode: "auto", messages: ["Запомни, что мой офис в комнате 12."],
      replies: [call("memory_save", { ...OFFICE, save_request: "Запомни" }), final("Saved.")] });
    assert.equal(prompts.length, asked);
    assert.deepEqual(listMemories().map(item => item.content), [OFFICE.content]);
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
    replies: [call("bot_notebook", { id: bot.id, notebook, save_request: "Añade a tu cuaderno" }), final("Hecho.")] });
  assert.deepEqual([prompts.length, readNotebook(bot.id)], [1, notebook]);
});

test("a skill change asked for in other words is confirmed, and one nobody asked for is not", async () => {
  saveSkillText({ name: "weekly-orders", description: "Order totals", body: "# Orders\n\nCheck all totals.\n" });
  const { body } = readSkillFile("weekly-orders");
  const content = body.replace("Check all totals.", "Check all totals, including refunds.");
  const edit = words => [call("update_skill", { name: "weekly-orders" }),
    call("update_skill", { name: "weekly-orders", content, version: 1, ...(words && { save_request: words }) }), final("Done.")];
  const text = "Die Wochenauswertung soll künftig auch Rückerstattungen prüfen.";
  const unasked = await run({ mode: "off", replies: edit(""), messages: [text] });
  assert.equal(readSkillFile("weekly-orders").body, body);
  assert.match(unasked.transcript, /Learning is off. Nothing was saved. If the user asked for this/);
  const { prompts } = await run({ mode: "off", replies: edit("soll künftig auch"), messages: [text] });
  assert.equal(prompts.length, 1);
  assert.equal(readSkillFile("weekly-orders").body, content);
});
