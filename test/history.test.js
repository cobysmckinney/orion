// Bot recall, conversation retention and desktop launch timings.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fixtureHome, removeTree, spyOnFs } from "./helpers/fixture-home.js";

const { workspace } = fixtureHome("history", { workspace: true });
const { SESSION_DIR } = await import("../src/constants.js");
const sessions = await import("../src/sessions.js");
const { searchSessions, readSessionExcerpt, refreshSessionIndex, rankSessions } = await import("../src/learning/session-index.js");
const { installHistoryHandlers } = await import("../src/desktop/history.js");
const { createLaunchTimings, launchOrigin, LAUNCHED_AT_ENV } = await import("../src/desktop/launch-timings.js");
const view = await import("../src/unreadable-sessions.js");
const { sanitizeDiagnostic } = await import("../src/diagnostics.js");
beforeEach(() => removeTree(SESSION_DIR));

const conversation = (text, reply = "Done.", extra = {}) => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: reply }], workspace, ...extra });

// The saved records are still grouped for pinning and retention.
const rows = (exclude = new Set()) => sessions.groupSessionsByConversation(sessions.listSessions().filter((entry) => !exclude.has(entry.id)))
  .map(({ id, ids, title, kept }) => ({ id, ids, title, kept }));

// main.js's handlers: name -> function.
function handlers(chats = {}) {
  const registered = new Map();
  installHistoryHandlers({ handle: (name, fn) => registered.set(name, fn), chats, sessionList: rows });
  return { call: (name, ...args) => registered.get(name)(...args), registered };
}

test("the renderer can search and read through a bot's chat but cannot list or edit arbitrary sessions", () => {
  assert.deepEqual([...handlers().registered.keys()], [
    "history:search", "history:cancel", "history:stage-attachment", "history:detail", "history:open-chat", "history:reveal",
    "chats:changes", "chats:undo-change", "chats:clear-changes", "chats:keep", "sessions:storage",
  ]);
  const { call } = handlers({ activeChatId: "current", get: () => ({ botId: null }) });
  assert.throws(() => call("history:search", "other", "", "all", 0), /Open this bot/);
  assert.throws(() => call("history:detail", "other", "old", 0), /Open this bot/);
  assert.throws(() => call("history:open-chat", "other", "old"), /Open this bot/);
  assert.throws(() => call("history:open-chat", "current", "old"), /specialist/);
});

test("a bot can recall a word from inside a saved conversation with a redacted excerpt", () => {
  const vpn = sessions.saveSession(conversation("can you help me with something", "Restart the Contoso VPN client, then sign in again.")).id;
  sessions.saveSession(conversation("Plan the offsite", "Book the venue."));
  const found = searchSessions("contoso vpn");
  assert.deepEqual(found.results.map(result => result.session_id), [vpn]);
  assert.match(found.results[0].snippets[0].text, /Contoso VPN/);
  assert.equal(found.pending, undefined);
  for (const bad of ["", "x".repeat(501), 42]) assert.throws(() => searchSessions(bad), /1-500/);
});

test("recall groups an older save and a new checkpoint and excludes another bot's messages", () => {
  const conversationId = sessions.makeSessionId();
  const older = sessions.saveSession(conversation("Fabrikam invoice", "Paid.", { conversationId })).id;
  const newer = sessions.saveSession(conversation("Fabrikam invoice", "Paid, and filed.", { conversationId })).id;
  sessions.saveSession(conversation("Fabrikam invoice from the bot", "Private.", { botChat: "01020304" }));
  const found = searchSessions("fabrikam");
  assert.equal(found.indexed, 2);
  assert.equal(found.results.length, 1);
  assert.ok([older, newer].includes(found.results[0].session_id));
  assert.doesNotMatch(JSON.stringify(found), /Private/);
});

test("recall opens the latest continuation of the strongest hit, even with one result", () => {
  const chat = conversation("Fabrikam deadline", "Due Friday.", { conversationId: sessions.makeSessionId() });
  const original = sessions.saveSession(chat);
  chat.messages.push({ role: "user", content: "Correction: Monday instead." });
  sessions.saveSession(chat);
  chat.messages.push({ role: "assistant", content: "Filing the report by Monday." });
  const corrected = sessions.saveRecovery(chat, "recovery-deadline", "owner");
  sessions.saveSession({ ...chat, messages: [...chat.messages, { role: "user", content: "Private" }], botChat: "01020304" });
  const unrelated = sessions.saveSession(conversation("Fabrikam invoice", "Scheduled next month."));
  const { index } = refreshSessionIndex();
  assert.deepEqual(rankSessions(index, "fabrikam").slice(0, 2).map(hit => hit.id), [original.id, unrelated.id],
    "only the shorter original outscores the other conversation");
  const found = searchSessions("fabrikam", 1);
  assert.equal(found.indexed, 4);
  assert.equal(found.results.length, 1);
  const [hit] = found.results;
  assert.equal(hit.session_id, corrected.id);
  assert.equal(hit.date, corrected.payload.savedAt);
  const read = readSessionExcerpt(hit.session_id, { query: "fabrikam" });
  assert.equal(read.messages.at(-1).text, "Filing the report by Monday.");
  assert.match(read.messages[2].text, /Correction: Monday/);
});

test("a newer fork does not displace the original reply or its continuation", () => {
  const chat = conversation("Fabrikam deadline", "Due Friday.", { conversationId: sessions.makeSessionId() });
  const original = sessions.saveSession(chat);
  const fork = conversation("Fabrikam deadline", "Due Tuesday, after the customer meeting.", { conversationId: chat.conversationId });
  fork.messages.push({ role: "user", content: "Make a note of it." });
  const other = sessions.saveSession(fork);
  assert.equal(searchSessions("friday", 1).results[0].session_id, original.id);
  assert.equal(searchSessions("fabrikam", 1).results[0].session_id, original.id);
  assert.equal(searchSessions("tuesday", 1).results[0].session_id, other.id);

  chat.messages.push({ role: "user", content: "Correction: Monday instead." });
  const corrected = sessions.saveSession(chat);
  sessions.saveSession(fork);
  assert.deepEqual(searchSessions("fabrikam", 10).results.map(hit => hit.session_id), [corrected.id]);
});

for (const fork of [false, true]) {
  test(`recall bounds file reads across many ${fork ? "forks" : "checkpoints"}`, t => {
    const chat = conversation("Fabrikam deadline", "Due Friday.", { conversationId: sessions.makeSessionId() });
    const saves = [sessions.saveSession(chat)];
    for (let index = 1; index < 24; index++) {
      if (fork) chat.messages[1].content = `Changed reply number ${index}.`;
      chat.messages.push({ role: "user", content: `Follow-up number ${index}` });
      saves.push(sessions.saveSession(chat));
    }
    refreshSessionIndex();
    const reads = spyOnFs(t, "readFileSync");
    try {
      assert.equal(searchSessions("fabrikam", 1).results[0].session_id, saves.at(fork ? 0 : -1).id);
      const paths = new Set(saves.map(save => save.file));
      const opened = reads.spy.mock.calls.filter(call => paths.has(call.arguments[0])).length;
      assert.ok(opened <= (fork ? 5 : 2), `opened ${opened} files with a warm index`);
    } finally { reads.restore(); }
  });
}

test("recall skips a continuation replaced between indexing and opening the result", () => {
  const chat = conversation("Fabrikam deadline", "Due Friday.", { conversationId: sessions.makeSessionId() });
  const original = sessions.saveSession(chat);
  chat.messages.push({ role: "user", content: "Correction: Monday instead." });
  const latest = sessions.saveRecovery(chat, "recovery-replaced", "owner");
  const found = searchSessions("fabrikam", 1, undefined, () => {
    chat.messages.push({ role: "user", content: "Fabrikam changed again." });
    sessions.saveRecovery(chat, latest.id, "owner");
  });
  assert.equal(found.results[0].session_id, original.id);
  assert.equal(searchSessions("fabrikam", 1).results[0].session_id, latest.id);
});

test("recall indexes a bounded number of sessions per refresh", () => {
  for (let index = 0; index < 6; index++) sessions.saveSession(conversation(`Northwind shipment ${index}`));
  const first = refreshSessionIndex({ maxReindex: 4 });
  assert.equal(first.pending, 2);
  assert.equal(Object.keys(first.index.docs).length, 4);
  const second = refreshSessionIndex({ maxReindex: 4 });
  assert.equal(second.pending, 0);
  assert.equal(searchSessions("northwind", 10).results.length, 6);
});

test("renaming a saved conversation makes its name available to recall (#209)", () => {
  const id = sessions.saveSession(conversation("can you help me with something", "Sure.", { kept: false }), { automatic: true }).id;
  sessions.updateSavedConversation([id], { title: "Q3 vendor review" });
  assert.equal(rows().find((row) => row.id === id).title, "Q3 vendor review");
  assert.equal(sessions.loadSession(id).customTitle, true);
  // And search finds it by its name once the index sees the change.
  assert.deepEqual(searchSessions("vendor review").results.map((result) => result.session_id), [id]);
  assert.throws(() => sessions.cleanConversationTitle(" "), /1 to 80/);
});

test("letting go through the current chat clears every record and leaves other owners alone (#210)", () => {
  const conversationId = sessions.makeSessionId();
  const legacy = sessions.saveSession(conversation("Taxes", "Filed.", { conversationId })).id;
  const later = sessions.saveSession(conversation("Taxes", "Filed and paid.", { conversationId, kept: false }), { automatic: true }).id;
  const { call } = handlers({ keep: () => ({ sessionId: later }), get: () => ({ agent: { reopenSessionId: later } }) });
  const row = () => rows().find((item) => item.ids.includes(legacy));
  assert.equal(row().kept, true, "a save from before Keep counts as kept");
  call("chats:keep", "chat-000000000001", false);
  assert.equal(row().kept, false);
  assert.deepEqual([legacy, later].map((id) => sessions.loadSession(id).kept), [false, false]);
  sessions.updateSavedConversation(row().ids, { kept: true });
  assert.equal(row().kept, true);
  // A conversation another Gizmo process is working in.
  sessions.saveRecovery(conversation("Held"), "recovery-held-elsewhere", "another-process");
  assert.ok(sessions.updateSavedConversation(["recovery-held-elsewhere"], { title: "Mine" }).held);
});

test("Settings shows the conversation storage budget and what it holds (#210)", () => {
  sessions.saveSession(conversation("One", "1", { kept: true }));
  sessions.saveSession(conversation("Two", "2", { kept: false }), { automatic: true });
  sessions.saveSession({ ...conversation("Scheduled", "run"), title: "[Scheduled] Digest" }, { scheduledJob: "digest01" });
  const { call } = handlers();
  const storage = call("sessions:storage");
  assert.equal(storage.conversations, 2, "a scheduled run's session is not a conversation");
  assert.equal(storage.kept, 1);
  assert.ok(storage.bytes > 0);
  assert.deepEqual(Object.keys(storage.limits).sort(), ["bytes", "conversations"]);
  assert.ok(storage.limits.conversations >= 1000 && storage.limits.bytes >= 1_000_000_000);
});

test("closing 30 chats in a row leaves 30 conversations (#210)", () => {
  for (let index = 0; index < 30; index++) {
    const id = `recovery-${sessions.makeSessionId()}`;
    sessions.saveRecovery({ ...conversation(`Closed chat ${index}`), kept: false }, id, "owner-token");
    sessions.releaseRecovery(id, "owner-token");
  }
  assert.equal(rows().length, 30);
});

// --- Launch timings (#261) ----------------------------------------------------------

test("launch timings count from the launcher, once per phase, with no content", () => {
  const env = { [LAUNCHED_AT_ENV]: "1000" };
  const recorded = [];
  let clock = 1500;
  const mark = createLaunchTimings({ env, now: () => clock, record: (event, fields) => recorded.push([event, fields]) });
  assert.equal(env[LAUNCHED_AT_ENV], undefined, "a window started later does not count from this launch");
  mark("window_shown");
  clock = 2300;
  mark("active_chat_ready");
  mark("active_chat_ready");
  assert.deepEqual(recorded, [["desktop_launch", { phase: "window_shown", duration_ms: 500 }], ["desktop_launch", { phase: "active_chat_ready", duration_ms: 1300 }]]);
  const entry = sanitizeDiagnostic(...recorded[0]);
  assert.equal(entry.phase, "window_shown");
  assert.equal(entry.duration_ms, 500);
  // An inherited or unusable value falls back to this process's start.
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "0" }, 10 * 60_000 + 1, 42), 42);
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "not a time" }, 5000, 42), 42);
  assert.equal(launchOrigin({ [LAUNCHED_AT_ENV]: "6000" }, 5000, 42), 42);
});

test("the launcher passes its start time to the desktop process", () => {
  const source = readFileSync(new URL("../src/desktop/launch.js", import.meta.url), "utf8");
  assert.match(source, /\[LAUNCHED_AT_ENV\]: String\(launchedAt\)/);
});

test("Storage notice for conversations that could not be read (#778)", () => {
  assert.equal(view.unreadableSessionsText(undefined), "");
  assert.equal(view.unreadableSessionsText({ count: 0, folder: "~/.edith/sessions/unreadable" }), "");
  assert.equal(view.unreadableSessionsText({ count: 1, folder: "~/.edith/sessions/unreadable" }), "1 conversation could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 3, folder: "~/.edith/sessions/unreadable" }), "3 conversations could not be read (kept in ~/.edith/sessions/unreadable)");
  assert.equal(view.unreadableSessionsText({ count: 2 }), "2 conversations could not be read (kept in sessions/unreadable)");
});
