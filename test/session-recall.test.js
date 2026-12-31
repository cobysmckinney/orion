import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";

fixtureHome("session-recall");
const { CONFIG_DIR, SESSION_DIR } = await import("../src/constants.js");
const { postNote } = await import("../src/agent/host-posts.js");
const { CLIENT_NOTE_PREFIX } = await import("../src/context.js");
const { FOLLOW_UP } = await import("../src/ui-roles.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { default: learning } = await import("../src/features/learning.js");
const { loadSession, saveRecovery, saveSession, sessionPath, updateSavedConversation } = await import("../src/sessions.js");
const { recallFilter } = await import("../src/learning/recall.js");
const { refreshSessionIndex, searchSessions } = await import("../src/learning/session-index.js");
const { INDEX_DIR, INDEX_PATH, INDEX_VERSION } = await import("../src/learning/session-index-store.js");
const { session_read, session_search } = learning.handlers;

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(SESSION_DIR, { recursive: true });
});

const chat = (content, extra = {}) => ({ messages: [{ role: "user", content }], ...extra });
const otherBot = "01020304";

const followUp = "notes ".repeat(25) + "Orchid draft ready.";
const conversationWithPosts = () => saveSession({ messages: [
  { role: "user", content: "Any news?" },
  { role: "assistant", content: "Nothing yet." },
  { role: "user", content: postNote(FOLLOW_UP, "You reached out first. Hyacinth. File in this chat: a42") },
  { role: "assistant", content: followUp },
  { role: "user", content: "Which draft?" },
  { role: "assistant", content: "The orchid proposal." },
  { role: "user", content: postNote("RUN REPORT", "Your unattended run ended.") },
  { role: "assistant", content: "Orchid count updated." },
] });

test("clipped search snippets keep post origins separate from indexed words", async () => {
  const saved = conversationWithPosts();
  const search = await session_search({ query: "orchid" }, { signal: new AbortController().signal });
  assert.equal(search.results?.[0].session_id, saved.id, search.error);
  const [follow, reply, report] = search.results[0].snippets;
  assert.match(follow.text, /^….*Orchid draft ready\.$/);
  assert.equal(follow.role, "assistant");
  assert.equal(follow.origin, FOLLOW_UP);
  assert.deepEqual(reply, { role: "assistant", text: "The orchid proposal." });
  assert.deepEqual(report, { role: "assistant", origin: "RUN REPORT", text: "Orchid count updated." });
  assert.doesNotMatch(JSON.stringify(search.results[0].snippets), /Hyacinth|a42/);
  for (const query of ["hyacinth", "follow", "report"]) assert.deepEqual(searchSessions(query).results, [], query);
});

test("reading by visible message offset keeps each posted label without its hidden note", async () => {
  const { id } = conversationWithPosts();
  const excerpt = await session_read({ session_id: id, offset: 2 });
  assert.equal(excerpt.total_messages, 6);
  assert.deepEqual(excerpt.messages, [
    { index: 2, role: "assistant", origin: FOLLOW_UP, text: followUp },
    { index: 3, role: "user", text: "Which draft?" },
    { index: 4, role: "assistant", text: "The orchid proposal." },
    { index: 5, role: "assistant", origin: "RUN REPORT", text: "Orchid count updated." },
  ]);
  assert.match((await session_read({ session_id: id, query: "report" })).note, /No message matches/);
});

test("older post labels count toward the excerpt limit and survive paging", async () => {
  const note = postNote("RUN REPORT", "Task finished.").replaceAll("ORION", "EDITH");
  const text = "word ".repeat(399) + "done.";
  const { id } = saveSession({ messages: Array.from({ length: 6 }, () => [
    { role: "user", content: note }, { role: "assistant", content: text },
  ]).flat() });
  const first = await session_read({ session_id: id });
  assert.equal(first.next_offset, 5);
  const last = await session_read({ session_id: id, offset: first.next_offset });
  assert.deepEqual(last.messages, [{ index: 5, role: "assistant", origin: "RUN REPORT", text }]);
  assert.equal(last.next_offset, undefined);
});

test("each piece of a long post keeps its origin", async () => {
  const { id } = saveSession({ messages: [
    { role: "user", content: postNote(FOLLOW_UP, "You reached out first.") },
    { role: "assistant", content: "word ".repeat(500) + "Orchid." },
  ] });
  const [first] = (await session_read({ session_id: id })).messages;
  assert.equal(first.origin, FOLLOW_UP);
  const [rest] = (await session_read({ session_id: id, offset: 0, char_offset: first.next_char_offset })).messages;
  assert.match(rest.text, /Orchid\.$/);
  assert.equal(rest.origin, FOLLOW_UP);
});

test("only a plain assistant reply immediately after a valid host note gets an origin", async () => {
  const note = { role: "user", content: postNote(FOLLOW_UP, "You reached out first.") };
  const { id } = saveSession({ messages: [
    note, { role: "user", content: CLIENT_NOTE_PREFIX + "\nAnother internal note." },
    { role: "assistant", content: "After a different note." },
    { role: "user", content: postNote("A".repeat(33), "Oversized label.") },
    { role: "assistant", content: "After an invalid label." },
    note, { role: "assistant", content: "Checking.", tool_calls: [
      { id: "c1", type: "function", function: { name: "memory_search", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "c1", content: "No matches." },
    { role: "assistant", content: "Done." },
  ] });
  const excerpt = await session_read({ session_id: id });
  assert.equal(excerpt.messages.length, 5);
  assert.ok(excerpt.messages.every(row => !Object.hasOwn(row, "origin")));
});

test("both recall tools and indexed terms redact automatic, renamed and imported titles before shortening", async () => {
  const generated = saveSession(chat("Beacon password=RedDoor75"));
  const long = saveSession(chat("Beacon " + "note ".repeat(8) + "sk-CedarBirch2928291Repeated"));
  const renamed = saveSession(chat("An unrelated message"));
  updateSavedConversation([renamed.id], { title: "Beacon password=Quartz925" });
  const legacy = saveSession(chat("Another unrelated message"));
  const raw = JSON.parse(readFileSync(legacy.file, "utf8"));
  raw.title = "Beacon " + "note ".repeat(8) + "sk-Trillium39383746Example";
  writeFileSync(legacy.file, JSON.stringify(raw));

  assert.match(loadSession(generated.id).title, /RedDoor75/);
  assert.match(loadSession(long.id).title, /Cedar.*\.\.\./);
  assert.equal(loadSession(renamed.id).title, "Beacon password=Quartz925");
  const search = await session_search({ query: "Beacon" });
  assert.equal(search.results.length, 4);
  const secrets = /RedDoor|Quartz|Cedar|Trillium/i;
  assert.doesNotMatch(JSON.stringify(search), secrets);
  for (const result of search.results) {
    const excerpt = await session_read({ session_id: result.session_id });
    assert.match(result.title, /Beacon.*<redacted>/);
    assert.equal(excerpt.title, result.title);
    assert.doesNotMatch(JSON.stringify(excerpt), secrets);
  }
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), secrets);
  assert.deepEqual(searchSessions("RedDoor75").results, []);
});

test("session_read centers long replies on the redacted match and can continue inside the reply", async () => {
  const before = "notes ".repeat(750) + " \t\n".repeat(500) + "password=RedDoor75 ";
  const reply = before + "Ｒｅｓｔａｒｔｉｎｇ the print queue. " + "step ".repeat(720) + "Final instruction.";
  const saved = saveSession({ messages: [
    { role: "user", content: "How did that go?" }, { role: "assistant", content: reply },
  ] });
  const { results: [hit] } = await session_search({ query: "restarting" });
  assert.equal(hit.session_id, saved.id);
  assert.match(hit.snippets[0].text, /Ｒｅｓｔａｒｔｉｎｇ the print queue/);
  for (const query of ["restarting", "restart"]) {
    const page = await session_read({ session_id: saved.id, query });
    assert.equal(page.next_offset, undefined, "there is no later message");
    assert.equal(page.partial, true);
    const match = page.messages[1];
    assert.match(match.text, /password=<redacted> Ｒｅｓｔａｒｔｉｎｇ the print queue/);
    assert.ok(match.char_offset > 0);
    assert.equal(match.next_char_offset, match.char_offset + 2_000);
    assert.doesNotMatch(JSON.stringify(page), /RedDoor75/);
  }
  let at = 0;
  const redacted = reply.replace("RedDoor75", "<redacted>");
  for (let chunk = 0; chunk < 5; chunk++) {
    const page = await session_read({ session_id: saved.id, offset: 1, char_offset: at });
    const [message] = page.messages;
    assert.equal(message.index, 1);
    assert.equal(message.char_offset, at);
    const text = redacted.slice(at, at + 2_000).replace(/\s+/g, " ").trim();
    assert.ok(message.text.includes(text));
    assert.doesNotMatch(JSON.stringify(page), /RedDoor75/);
    if (chunk === 4) {
      assert.match(message.text, /Final instruction\.$/);
      assert.equal(message.next_char_offset, undefined);
    } else {
      assert.equal(message.next_char_offset, at + 2_000);
      at = message.next_char_offset;
    }
  }
});

test("session_read continues bounded tool output with the message index and validates character offsets", async () => {
  const content = "a ".repeat(145) + "sk-abcdefghijklmnopqrstuvwxyz123456 " + "b ".repeat(560) + "tail marker " + "c ".repeat(100) + "outside";
  const { id: session_id } = saveSession({ messages: [
    { role: "user", content: "Run the check." },
    { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "read", content },
    { role: "assistant", content: "Done." },
  ] });
  const first = await session_read({ session_id });
  assert.equal(first.messages[1].next_char_offset, 300);
  assert.equal(first.messages[2].text, "Done.");
  const message = first.messages[1];
  assert.doesNotMatch(message.text, /abcde|123456/);
  let at = message.next_char_offset;
  for (let page = 1; page <= 4; page++) {
    const part = await session_read({ session_id, offset: message.index, char_offset: at });
    assert.equal(part.messages.length, 1);
    assert.equal(part.next_offset, 2);
    const [tool] = part.messages;
    assert.equal(tool.role, "tool");
    assert.equal(tool.char_offset, page * 300);
    assert.ok(tool.text.length < 340);
    assert.doesNotMatch(JSON.stringify(part), /abcde|123456|outside/);
    if (page === 4) assert.match(tool.text, /tail marker/);
    at = tool.next_char_offset;
  }
  assert.equal(at, undefined, "the tool excerpt ends at the indexed 1,500 characters");
  for (const args of [{ char_offset: 1 }, { offset: 8, char_offset: 0 },
    ...[-1, 1.5, "3", 1_500].map(char_offset => ({ offset: 1, char_offset }))]) {
    assert.match((await session_read({ session_id, ...args })).error, /char_offset/);
  }
  await withBotKnowledge(otherBot, async () => {
    assert.match((await session_read({ session_id, offset: 1, char_offset: 300 })).error, /No readable saved session/);
  });
});

test("a character page preserves a Unicode character that straddles the limit", async () => {
  const { id: session_id } = saveSession(chat("x".repeat(1_999) + "📘 end"));
  const first = await session_read({ session_id });
  const [message] = first.messages;
  assert.equal(message.next_char_offset, 1_999);
  assert.ok(message.text.isWellFormed());
  const last = await session_read({ session_id, offset: message.index, char_offset: message.next_char_offset });
  assert.equal(last.messages[0].text, "…📘 end");
  assert.equal(last.messages[0].next_char_offset, undefined);
});

test("old unredacted titles leave the cache even on a first search by an empty bot", async () => {
  const saved = saveSession(chat("Beacon password=RedDoor75"));
  mkdirSync(INDEX_DIR, { recursive: true });
  writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION - 1, docs: {
    [saved.id]: { title: "Beacon password=RedDoor75", tf: { reddoor75: 3 } },
  } }));
  await withBotKnowledge(otherBot, async () => {
    assert.deepEqual(await session_search({ query: "Beacon" }), { query: "Beacon", indexed: 0, results: [] });
    assert.match((await session_read({ session_id: saved.id })).error, /No readable saved session/);
  });
  assert.equal(existsSync(INDEX_PATH), false);
  assert.equal(searchSessions("Beacon").results[0].title, "Beacon password=<redacted>");
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), /RedDoor75/i);
});

test("the index cap and pending count prioritize this bot's distinct conversations, then older copies", () => {
  const oldest = saveSession(chat("Old decision"));
  const repeated = chat("Repeated checkpoint", { conversationId: "same-chat" });
  saveRecovery(repeated, "recovery-zzz", "owner");
  const latest = saveRecovery(repeated, "recovery-aaa", "owner");
  const manual = saveSession(chat("Beacon"));
  const other = saveSession(chat("Digest"), { scheduledJob: "testjob", scheduledBot: otherBot });
  const options = { allowed: recallFilter(), maxDocs: 3, maxReindex: 1 };
  const first = refreshSessionIndex(options);
  assert.deepEqual(Object.keys(first.index.docs), [manual.id]);
  assert.equal(first.pending, 2);
  assert.equal(first.omitted, 1);
  assert.equal(refreshSessionIndex(options).pending, 1);
  const third = refreshSessionIndex(options);
  assert.equal(third.pending, 0);
  assert.deepEqual(Object.keys(third.index.docs).sort(), [manual.id, latest.id, oldest.id].sort());
  withBotKnowledge(otherBot, () => {
    const search = searchSessions("Digest");
    assert.equal(search.indexed, 1);
    assert.equal(search.results[0].session_id, other.id);
    assert.equal(search.pending, undefined);
    assert.equal(search.omitted, undefined);
  });
});

test("a cold metadata listing reads in bounded steps, then uses saved time for selection", t => {
  const ids = ["recovery-older", "recovery-newer", "manual"];
  for (const [index, id] of ids.entries()) {
    const file = sessionPath(id);
    const savedAt = new Date(Date.UTC(2025, 0, index + 1)).toISOString();
    writeFileSync(file, JSON.stringify({ version: 1, savedAt, ...chat("Beacon " + id) }));
    utimesSync(file, 10, 10 + index);
  }
  const reads = spyOnFs(t, "readFileSync");
  try {
    const first = refreshSessionIndex({ maxReindex: 1 });
    assert.equal(first.incomplete, true);
    assert.deepEqual(Object.keys(first.index.docs), ["manual"]);
    const paths = reads.spy.mock.calls.map(call => call.arguments[0]);
    assert.ok(!paths.includes(sessionPath(ids[0])) && !paths.includes(sessionPath(ids[1])));
  } finally { reads.restore(); }
  assert.equal(refreshSessionIndex({ maxReindex: 1 }).incomplete, true);
  assert.equal(refreshSessionIndex({ maxReindex: 1 }).incomplete, false);
  assert.equal(searchSessions("Beacon").indexed, 3);
});

test("worker searches stay scoped to the requesting bot and never persist changing checkpoints", async () => {
  const { deleteSession } = await import("../src/sessions.js");
  const main = saveSession(chat("Orchid sky"));
  const other = saveSession(chat("Orchid remote", { botChat: otherBot }));
  const query = () => session_search({ query: "Orchid" }, { signal: new AbortController().signal });
  const [ours, theirs] = await Promise.all([query(), withBotKnowledge(otherBot, query)]);
  assert.deepEqual(ours.results?.map(item => item.session_id), [main.id], ours.error);
  assert.deepEqual(theirs.results?.map(item => item.session_id), [other.id], theirs.error);
  const baseline = readFileSync(INDEX_PATH, "utf8");
  for (const value of ["spring", "autumn"]) {
    saveRecovery(chat("Orchid " + value), "recovery-current", "writing");
    const refreshed = await query();
    assert.equal(refreshed.indexed, 2);
    assert.match(JSON.stringify(refreshed.results), new RegExp(value));
    assert.equal(readFileSync(INDEX_PATH, "utf8"), baseline);
  }
  deleteSession(main.id);
  const latest = await query();
  assert.equal(latest.indexed, 1);
  assert.doesNotMatch(JSON.stringify(latest.results), /sky|spring|remote/);
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), /sky|autumn/);
});

test("a cancelled search gives the slot back, and publication rechecks deleted sources", async () => {
  const { deleteSession, sessionKeyHolds } = await import("../src/sessions.js");
  const { writeIndex } = await import("../src/learning/session-index-store.js");
  const saved = saveSession(chat("Old tulip report"));
  const controller = new AbortController();
  const first = session_search({ query: "tulip" }, { signal: controller.signal });
  controller.abort();
  assert.match((await first).error, /cancel/);
  const answer = await session_search({ query: "tulip" }, { signal: new AbortController().signal });
  assert.equal(answer.results[0].session_id, saved.id);
  const stale = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
  deleteSession(saved.id);
  writeIndex(stale, sessionKeyHolds);
  assert.doesNotMatch(readFileSync(INDEX_PATH, "utf8"), /tulip/);
});

test("a message with a long name after a credential word does not stop every later search", { timeout: 25_000 }, async () => {
  const saved = saveSession(chat("Orchid sky"));
  saveSession(chat("Why does connect({ apiKey: myApplicationConfigurationServiceClient.current }) fail?"));
  for (let round = 0; round < 2; round++) {
    const found = await session_search({ query: "orchid" }, { signal: new AbortController().signal });
    assert.equal(found.results?.[0].session_id, saved.id, found.error);
  }
});
