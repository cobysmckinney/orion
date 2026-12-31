// The desktop renderer's chat store (src/desktop/renderer/chat-store.js):
// routing events per chat, snapshots, turns, approvals, the fold line and
// sidebar status.

import test from "node:test";
import assert from "node:assert/strict";
import { fixtureHome } from "./helpers/fixture-home.js";
// Modules that read ~/.edith load after HOME points at a fixture.
fixtureHome("chat-store");
for (const key of ["API_URL", "API_KEY", "MODEL", "MODEL_RUNTIME"]) delete process.env[key];
const {
  createStore, createChat, receiveEvent, receiveEvents, hydrate, selectChat, localError, runInProgress, chatsNeedingSnapshot, snapshotTargets, unsentInput, pendingRestore,
  failedSend, resolveFailedSend, inputRestored, applyChatEvent, chatActivity, chatStatusView, chatTitle, relativeTime, foldSummary, outcomeView, turnDuration, stepParts,
  outputPreview, approvalView, liveLabel, RISK_CATEGORIES, draftAnswer,
} = await import("../src/desktop/renderer/chat-store.js");
const { createReplayBuffer, REPLAY_LIMITS } = await import("../src/desktop/chats/replay-buffer.js");
const { childSteps, groupByTurn, replyFlow, splitTurn } = await import("../src/desktop/renderer/turns.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { RISK_CATEGORIES: CLASSIFIER_RISK_CATEGORIES, classifyCommand } = await import("../src/command-safety.js");
const { formatToolApproval, declareApprovalFormats } = await import("../src/ui-helpers.js");
const A = "chat-aaaaaaaaaaaa";
const B = "chat-bbbbbbbbbbbb";
const status = (chats, activeChatId = chats[0]?.id, extra = {}) => ({ type: "chats:status", chats, activeChatId, maxWorking: 4, working: 0, awaitingApproval: 0, ...extra });
const summary = (id, fields = {}) => ({ id, title: "New chat", status: "idle", lastActivity: 0, ...fields });
// A store with chats A and B, both rebuilt from empty snapshots.
function twoChats() {
  let store = receiveEvent(createStore(), status([summary(A), summary(B)]));
  store = hydrate(store, A, { chatId: A, seq: 0, events: [], truncated: false });
  return hydrate(store, B, { chatId: B, seq: 0, events: [], truncated: false });
}
let seqs = {};
const ev = (chatId, type, fields = {}) => ({ type, chatId, seq: (seqs[chatId] = (seqs[chatId] ?? 0) + 1), ...fields });
test.beforeEach(() => { seqs = {}; });

test("Welcome and its counts wait for an empty, idle chat", () => {
  const chat = twoChats().chats[A];
  assert.equal(chatActivity(chat, summary(A)).empty, true);
  for (const change of [{ busy: true }, { prompt: { id: 1 } }, { entries: [{ id: 1 }] }]) {
    assert.equal(chatActivity({ ...chat, ...change }, summary(A)).empty, false);
  }
  for (const change of [{ background: true }, { workspaceMismatch: true }]) {
    assert.equal(chatActivity(chat, summary(A, change)).empty, false);
  }
});

test("a restored batch follows message routing and leaves the old chat and saved groups intact", () => {
  const before = createChat(A);
  const entries = ["HISTORY", "TOOL HISTORY", "RUN REPORT", "HISTORY", "SYSTEM"]
    .map((role, index) => ({ role, id: index + 1, text: String(index) }));
  const expected = entries.reduce((chat, entry) => applyChatEvent(chat, { type: "message", entry }, 22), before);
  const restored = applyChatEvent(before, { type: "history", entries }, 22);
  assert.deepEqual(restored, expected);
  assert.deepEqual(before.entries, []);
  const next = applyChatEvent(restored, { type: "history", entries: [{ id: 6, role: "HISTORY", text: "later" }] }, 23);
  assert.equal(restored.entries.length, 4);
  assert.equal(next.entries.length, 5);
  assert.equal(next.groups[0], restored.groups[0]);
  assert.deepEqual(restored.activity.map(row => row.id), [2]);
});

test("events are routed by chatId; one chat's stream never touches another chat", () => {
  let store = twoChats();
  const before = store.chats[B];
  store = receiveEvents(store, [
    ev(A, "run-start"), ev(A, "message", { entry: { id: 1, role: "EDITH", text: "Hel" } }), ev(A, "append", { id: 1, text: "lo" }),
  ], 1000);
  assert.equal(store.chats[A].entries.at(-1).text, "Hello");
  assert.equal(store.chats[A].entries.at(-1).turnId, store.chats[A].currentTurn);
  assert.equal(store.chats[B], before, "chat B keeps the same object");
  assert.equal(store.chats[A].seq, 3);
});

test("the serving provider follows the active reply through fallback, completion and replay", () => {
  const events = [ev(A, "run-start"), ev(A, "processing-provider", { provider: "First" })];
  let store = receiveEvents(twoChats(), events);
  const id = store.chats[A].currentTurn;
  assert.equal(store.chats[A].turns[id].provider, "First");
  events.push(ev(A, "processing-provider", { provider: "Second" }), ev(A, "finished"), ev(A, "processing-provider", { provider: "late" }));
  store = receiveEvents(store, events.slice(2));
  assert.equal(store.chats[A].turns[id].provider, "Second");
  assert.deepEqual(store.chats[B].turns, {});
  const replay = hydrate(twoChats(), A, { chatId: A, seq: events.at(-1).seq, events, truncated: false });
  assert.equal(replay.chats[A].turns[id].provider, "Second");
});

test("events at or below a chat's seq are dropped; seq is per chat", () => {
  let store = twoChats();
  store = receiveEvent(store, { type: "message", chatId: A, seq: 5, entry: { id: 1, role: "SYSTEM", text: "one" } });
  const same = receiveEvent(store, { type: "message", chatId: A, seq: 5, entry: { id: 2, role: "SYSTEM", text: "dup" } });
  assert.equal(same.chats[A], store.chats[A], "a repeated seq is ignored");
  const older = receiveEvent(store, { type: "message", chatId: A, seq: 3, entry: { id: 3, role: "SYSTEM", text: "old" } });
  assert.equal(older.chats[A].entries.length, 1);
  const other = receiveEvent(store, { type: "message", chatId: B, seq: 1, entry: { id: 1, role: "SYSTEM", text: "b" } });
  assert.equal(other.chats[B].entries.length, 1, "chat B has its own sequence");
});

test("events before a snapshot are queued, then only the newer ones apply after it", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  assert.deepEqual(chatsNeedingSnapshot(store), [A]);
  store = receiveEvent(store, { type: "message", chatId: A, seq: 2, entry: { id: 2, role: "SYSTEM", text: "in snapshot too" } });
  store = receiveEvent(store, { type: "message", chatId: A, seq: 3, entry: { id: 3, role: "SYSTEM", text: "newer" } });
  assert.equal(store.chats[A].entries.length, 0, "nothing applies before the snapshot");
  store = hydrate(store, A, { chatId: A, seq: 2, truncated: false, events: [
    { type: "message", chatId: A, seq: 1, entry: { id: 1, role: "SYSTEM", text: "first" } },
    { type: "message", chatId: A, seq: 2, entry: { id: 2, role: "SYSTEM", text: "in snapshot too" } },
  ] });
  assert.deepEqual(store.chats[A].entries.map((entry) => entry.text), ["first", "in snapshot too", "newer"]);
  assert.equal(store.chats[A].seq, 3);
  assert.deepEqual(chatsNeedingSnapshot(store), []);
});

test("staged files and returned text reach a hidden chat in either order, including before its snapshot", () => {
  const file = { id: "a1", name: "agenda.txt" };
  const stage = store => unsentInput(store, B, "", 40, [file]);
  const events = [
    [{ type: "restore-input", text: "Read the agenda" }],
    [{ type: "follow-up", status: "queued", text: "Read the agenda" }, { type: "follow-up", status: "cancelled" }],
  ];
  for (const sequence of events) {
    const restore = store => receiveEvents(store, sequence.map((event, index) => ({ ...event, chatId: B, seq: index + 1 })));
    const beforeSnapshot = receiveEvent(createStore(), status([summary(A), summary(B)]));
    for (const store of [stage(restore(twoChats())), restore(stage(twoChats())), hydrate(restore(stage(beforeSnapshot)), B, { events: [], seq: 0 })]) {
      const draft = pendingRestore(store.chats[B]);
      assert.equal(draft.text, "Read the agenda");
      assert.deepEqual(draft.attachments, [file]);
      assert.equal(pendingRestore(store.chats[A]), null);
    }
  }
});

test("a live task pause survives replay and a simultaneous Stop restores only the user's pending words", () => {
  const pauseId = "00000000-1111-4222-abcd-012345678901";
  for (const text of ["", "Check the original dates"]) {
    const events = [ev(A, "run-start", { pauseId }), ev(A, "follow-up", { status: "queued", text, pausing: true })];
    const base = receiveEvent(createStore(), status([summary(A)]));
    let store = hydrate(base, A, { events, seq: events.at(-1).seq, truncated: false });
    const live = store.chats[A], id = live.currentTurn;
    assert.equal(live.turns[id].pauseId, pauseId);
    assert.equal(live.turns[id].pausing, true);
    assert.deepEqual(live.followUp, text ? { text } : null);
    store = receiveEvents(store, [ev(A, "follow-up", { status: "cancelled" }), ev(A, "finished", { outcome: "Stopped" })]);
    assert.equal(store.chats[A].turns[id].pauseId, undefined);
    assert.equal(pendingRestore(store.chats[A])?.text ?? "", text);
    if (!text) assert.equal(pendingRestore(store.chats[A]), null);
  }
});

test("a declined follow-up restore keeps one unsent copy and consumes only its own nonce (#1153)", () => {
  for (const event of [{ type: "follow-up", status: "cancelled" }, { type: "finished", outcome: "Stopped" }]) {
    let store = failedSend(twoChats(), A, { kind: "submit", text: "Earlier refusal" });
    const other = store.chats[B];
    const refusal = store.chats[A].failedSends[0];
    store = receiveEvents(store, [
      ev(A, "run-start"), ev(A, "follow-up", { status: "queued", text: "Use the new dates" }),
      ev(A, event.type, event), ev(A, "finished", { outcome: "Stopped" }),
    ]);
    const { nonce } = pendingRestore(store.chats[A]);
    assert.equal(inputRestored(store, A, nonce - 1, true), store, "a stale response cannot consume a new request");
    assert.equal(inputRestored(store, B, nonce, true), store, "the other chat has no such request");
    const accepted = inputRestored(store, A, nonce);
    assert.equal(pendingRestore(accepted.chats[A]), null);
    assert.deepEqual(accepted.chats[A].failedSends, [refusal], "an accepted draft needs no extra copy");
    const kept = inputRestored(store, A, nonce, true);
    const [original, update] = kept.chats[A].failedSends;
    assert.equal(original, refusal);
    assert.notEqual(update.id, original.id);
    assert.deepEqual(update, { id: update.id, kind: "update", text: "Use the new dates", conversation: 0, attachments: [] });
    assert.equal(pendingRestore(kept.chats[A]), null);
    assert.equal(kept.chats[B], other);
    assert.equal(inputRestored(kept, A, nonce, true), kept, "a remount cannot retain a second copy");
    const closed = receiveEvent(store, status([summary(B)]));
    assert.equal(inputRestored(closed, A, nonce, true), closed, "a late response cannot reopen a closed chat");
  }
});

test("a cancelled or rejected quote stays with its question even when another draft wins the box", () => {
  const quote = { text: "/stop @Inbox report.pdf", conversationId: "original", start: 0 };
  const text = "Why is this example here?";
  let store = receiveEvents(twoChats(), [
    ev(B, "run-start"), ev(B, "follow-up", { status: "queued", text, quote }),
    ev(B, "follow-up", { status: "cancelled" }), ev(B, "finished", { outcome: "Stopped" }),
  ]);
  const pending = pendingRestore(store.chats[B]);
  assert.deepEqual([pending.text, pending.quote], [text, quote]);
  store = inputRestored(store, B, pending.nonce, true);
  assert.deepEqual(store.chats[B].failedSends.map(item => [item.text, item.quote]), [[text, quote]]);
  const attachments = [{ id: "same-file", name: "notes.txt" }];
  store = failedSend(store, A, { kind: "submit", text, quote, attachments, invitees: ["abcdef01"] });
  store = receiveEvent(store, ev(A, "reset"));
  assert.equal(pendingRestore(store.chats[A]).quote, quote);
  store = unsentInput(store, A, "A new draft", 514);
  const [held] = store.chats[A].failedSends;
  assert.deepEqual([held.text, held.quote, held.attachments, held.invitees], [text, quote, attachments, ["abcdef01"]]);
  assert.equal(pendingRestore(store.chats[A]).text, "A new draft");
  assert.equal(pendingRestore(store.chats[A]).quote, undefined);
});

test("a second returned follow-up cannot replace one still waiting in a hidden chat (#1153)", () => {
  const events = ["Earlier instructions", "Later instructions"].flatMap(text => [
    ev(B, "follow-up", { status: "queued", text }), ev(B, "follow-up", { status: "cancelled" }),
  ]);
  const beforeSnapshot = receiveEvent(createStore(), status([summary(A), summary(B)]));
  for (const store of [receiveEvents(twoChats(), events), hydrate(receiveEvents(beforeSnapshot, events), B, { events: [], seq: 0 })]) {
    const pending = pendingRestore(store.chats[B]);
    const kept = inputRestored(store, B, pending.nonce, true);
    assert.equal(kept.chats[B].failedSends.length, 2);
    assert.deepEqual(kept.chats[B].failedSends.map(item => item.text), ["Earlier instructions", "Later instructions"]);
    assert.equal(new Set(kept.chats[B].failedSends.map(item => item.id)).size, 2);
    assert.equal(kept.chats[A].failedSends.length, 0);
  }
});

test("a returning follow-up and a restart draft are both recoverable in either order (#1153)", () => {
  const events = [ev(B, "follow-up", { status: "queued", text: "Unread" }), ev(B, "finished", { outcome: "Stopped" })];
  const restore = store => unsentInput(store, B, "My draft", 99);
  const beforeSnapshot = receiveEvent(createStore(), status([summary(A), summary(B)]));
  for (const store of [restore(receiveEvents(twoChats(), events)), receiveEvents(restore(twoChats()), events),
    hydrate(receiveEvents(restore(beforeSnapshot), events), B, { events: [], seq: 0 })]) {
    assert.equal(pendingRestore(store.chats[B]).text, "My draft");
    const [unread] = store.chats[B].failedSends;
    assert.equal(unread.kind, "update");
    assert.equal(unread.text, "Unread");
    const resolved = resolveFailedSend(store, B, unread.id, "done");
    assert.deepEqual(resolved.chats[B].failedSends, []);
    assert.equal(pendingRestore(resolved.chats[B]).text, "My draft");
  }
});

test("a delayed snapshot covers the sequence but omits live draft restoration and the start of a side answer", () => {
  const file = { id: "a1", name: "agenda.txt" };
  let store = receiveEvent(createStore(), status([summary(A), summary(B)]));
  store = unsentInput(store, B, "", 40, [file]);
  store = receiveEvents(store, [
    ev(B, "restore-input", { text: "Read the agenda" }),
    ev(B, "side", { id: 7, phase: "start", question: "When?" }),
  ]);
  store = hydrate(store, B, { chatId: B, seq: 2, events: [] });
  store = receiveEvents(store, [
    ev(B, "side", { id: 7, phase: "delta", text: "Tomorrow" }),
    ev(B, "side", { id: 7, phase: "done" }),
  ]);
  assert.deepEqual(pendingRestore(store.chats[B]), { text: "Read the agenda", attachments: [file], nonce: 1, ifEmpty: true });
  assert.deepEqual(store.chats[B].side, { id: 7, question: "When?", text: "Tomorrow", error: "", status: "done" });
  assert.equal(store.chats[B].seq, 4);
  assert.equal(store.chats[A].side, null);
  assert.equal(pendingRestore(store.chats[A]), null);
});

test("retrying a snapshot recovers a side answer once, without repeating history or replaying it in a new window", () => {
  const replay = createReplayBuffer();
  let store = receiveEvent(createStore(), status([summary(A)]));
  const initial = [
    ev(A, "initialize", { commands: ["/help"] }),
    ev(A, "side", { id: 2, phase: "start", question: "Why?" }),
    ev(A, "side", { id: 2, phase: "delta", text: "Be" }),
  ];
  store = receiveEvents(store, initial);
  assert.equal(snapshotTargets(chatsNeedingSnapshot(store), A, new Set([A])).shown, null);
  const duringRetry = [
    ev(A, "side", { id: 2, phase: "delta", text: "cause." }),
    ev(A, "side", { id: 2, phase: "done" }),
    ev(A, "message", { entry: { id: 9, role: "SYSTEM", text: "Ready" } }),
  ];
  for (const event of [...initial, ...duringRetry]) replay.push(event);
  store = receiveEvents(store, [initial.at(-1), ...duringRetry]);
  assert.equal(snapshotTargets(chatsNeedingSnapshot(store), A, new Set()).shown, A);
  const snapshot = { ...replay.view(), chatId: A, seq: 6 };
  store = hydrate(store, A, snapshot);
  assert.equal(store.chats[A].side.text, "Because.");
  assert.equal(store.chats[A].side.status, "done");
  assert.deepEqual(store.chats[A].entries.map(row => row.text), ["Ready"]);
  assert.deepEqual(store.chats[A].queue, []);
  assert.equal(store.chats[A].seq, 6);
  assert.equal(receiveEvent(store, initial[1]), store);
  const fresh = receiveEvent(createStore(), status([summary(A)]));
  assert.equal(hydrate(fresh, A, snapshot).chats[A].side, null);
});

test("only live hints after the last reset survive loading, even when replay trimmed the reset", () => {
  const old = [ev(A, "restore-input", { text: "Old draft" }), ev(A, "side", { id: 1, phase: "start", question: "Old?" })];
  const reset = ev(A, "reset");
  const current = ev(A, "message", { entry: { id: 1, role: "SYSTEM", text: "New chat" } });
  const replay = createReplayBuffer({ events: 1, chars: 1000 });
  for (const event of [...old, reset, current]) replay.push(event);
  assert.deepEqual(replay.view().events, [current]);
  const before = receiveEvents(receiveEvent(createStore(), status([summary(A)])), old);
  for (const [queued, snapshot] of [
    [[], { events: [reset], seq: reset.seq }],
    [[reset], { events: [reset], seq: reset.seq }],
    [[reset, current], { ...replay.view(), seq: current.seq }],
    [[reset], { events: [], seq: 2 }],
  ]) {
    const chat = hydrate(receiveEvents(before, queued), A, snapshot).chats[A];
    assert.equal(chat.side, null);
    assert.equal(pendingRestore(chat), null);
    assert.equal(chat.seq, Math.max(reset.seq, snapshot.seq));
  }
  const events = [reset, current, ev(A, "restore-input", { text: "New draft" }), ev(A, "side", { id: 2, phase: "start", question: "New?" })];
  const chat = hydrate(receiveEvents(before, events), A, { ...replay.view(), seq: events.at(-1).seq }).chats[A];
  assert.equal(pendingRestore(chat).text, "New draft");
  assert.equal(chat.side.question, "New?");
});

test("a full loading queue cannot hide a reset and carry old drafts into a different conversation", () => {
  const store = receiveEvent(createStore(), status([summary(A)]));
  // Fill the backlog directly to avoid copying it twenty thousand times.
  const queue = Array.from({ length: 20_000 }, () => ev(A, "restore-input", { text: "Old draft" }));
  const full = { ...store, chats: { [A]: { ...store.chats[A], queue } } };
  const reset = ev(A, "reset");
  const answer = ev(A, "side", { id: 1, phase: "start", question: "New?" });
  const waiting = receiveEvents(full, [reset, answer]);
  const chat = hydrate(waiting, A, { events: [], truncated: true, seq: answer.seq }).chats[A];
  assert.equal(pendingRestore(chat), null);
  assert.equal(chat.side.question, "New?");
});

test("rejections stay intact and separate from the current draft, a late file and each other", () => {
  const original = { text: "Read @Scout", attachments: [{ id: "a1", name: "agenda.txt" }], invitees: ["scout"] };
  const onlyFile = { text: "", attachments: [{ id: "a2", name: "report.txt" }] };
  const newer = { id: "a3", name: "other.txt" };
  let store = receiveEvent(createStore(), status([summary(A), summary(B)], B));
  const untouched = store.chats[B];
  store = failedSend(store, A, original);
  store = unsentInput(store, A, "Newer draft", 5);
  store = failedSend(store, A, onlyFile);
  store = unsentInput(store, A, "", 6, [newer]);
  store = hydrate(store, A, { seq: 1, events: [{ type: "reset", seq: 1 }] });
  assert.equal(store.chats[B], untouched);
  assert.deepEqual(pendingRestore(store.chats[A]), { text: "Newer draft", nonce: 6, ifEmpty: true, attachments: [newer] });
  store = inputRestored(store, A, 6);
  const [first, second] = store.chats[A].failedSends;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first, { ...original, id: first.id });
  assert.deepEqual(second, { ...onlyFile, id: second.id });
  assert.equal(pendingRestore(store.chats[A]), null);
  store = resolveFailedSend(store, A, first.id, "retry");
  assert.equal(store.chats[A].failedSends[0].pending, "retry");
  store = resolveFailedSend(store, A, first.id, null);
  assert.deepEqual(store.chats[A].failedSends[0], { ...first, pending: null }, "a failed retry keeps just one copy");
  store = resolveFailedSend(store, A, second.id, "done");
  assert.deepEqual(store.chats[A].failedSends.map(item => item.id), [first.id]);
  assert.equal(resolveFailedSend(store, A, second.id, "done"), store);
  assert.equal(resolveFailedSend(store, B, first.id, "done"), store);
  store = receiveEvent(store, status([summary(B)]));
  assert.equal(failedSend(store, A, onlyFile), store);
  assert.equal(resolveFailedSend(store, A, first.id, "done"), store);
});

test("handing back a complete message never exposes just its files to a newer draft", () => {
  const store = unsentInput(twoChats(), A, "Unrelated draft", 7);
  const file = { id: "bill", name: "bill.txt" };
  const chat = unsentInput(store, A, "Read the bill", 8, [file]).chats[A];
  assert.deepEqual(pendingRestore(chat), { text: "Unrelated draft", nonce: 7, ifEmpty: true });
  assert.equal(chat.failedSends[0].text, "Read the bill");
  assert.deepEqual(chat.failedSends[0].attachments, [file]);
});

test("replay and queued messages publish one history, stable as the next reply streams", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  const message = (id, text) => ev(A, "message", { entry: { id, role: "ORION", text } });
  const events = [ev(A, "reset"), ev(A, "run-start"), message(1, "past")];
  store = receiveEvents(store, [ev(A, "finished"), ev(A, "run-start"), message(2, "now")]);
  store = hydrate(store, A, { events, seq: 3 });
  const old = store.chats[A];
  assert.deepEqual(old.groups.map(group => group.entries[0].text), ["past", "now"]);
  assert.deepEqual(Object.values(old.turns).map(turn => turn.replayed), [true, false]);
  Object.freeze(old.turns);
  const next = receiveEvents(store, [ev(A, "usage", { text: "5 tokens" }), ev(A, "append", { id: 2, text: "!" }), ev(A, "finished")]).chats[A];
  assert.equal(next.groups[0], old.groups[0]);
  assert.equal(old.groups[1].entries[0].text, "now");
  assert.equal(next.groups[1].entries[0].text, "now!");
  assert.equal(next.turns[old.currentTurn].usage, "5 tokens");
});

test("a truncated snapshot says so, and replayed turns use step durations", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  store = hydrate(store, A, { chatId: A, seq: 4, truncated: true, events: [
    { type: "run-start", chatId: A, seq: 1 },
    { type: "step-start", chatId: A, seq: 2, id: 7, label: "Reading · notes.md" },
    { type: "step-finish", chatId: A, seq: 3, id: 7, ok: true, summary: "3 lines", detail: "a\nb\nc", duration_ms: 4200 },
    { type: "finished", chatId: A, seq: 4, outcome: "Finished" },
  ] }, 50_000);
  const chat = store.chats[A];
  assert.equal(chat.entries[0].role, "SYSTEM");
  const turn = Object.values(chat.turns)[0];
  assert.equal(turn.replayed, true);
  assert.equal(turnDuration(turn, chat.groups[1].entries), 4200, "arrival times of replayed events mean nothing");
});

test("chat status follows the server's active chat only when the server moves it", () => {
  let store = twoChats();
  assert.equal(store.selectedChatId, A);
  store = selectChat(store, B);
  assert.equal(store.selectedChatId, B);
  // A late status that still names A as active does not pull the view back.
  store = receiveEvent(store, status([summary(A), summary(B)], A));
  assert.equal(store.selectedChatId, B);
  // The server moving the active chat (a resume, a new chat) is followed.
  store = receiveEvent(store, status([summary(A), summary(B)], B));
  store = receiveEvent(store, status([summary(A), summary(B)], A));
  assert.equal(store.selectedChatId, A);
  // A closed chat drops out, and the view moves to an open one.
  store = selectChat(store, B);
  store = receiveEvent(store, status([summary(A)], A));
  assert.equal(store.chats[B], undefined);
  assert.equal(store.selectedChatId, A);
  assert.equal(selectChat(store, "chat-cccccccccccc"), store, "an unknown chat cannot be selected");
});

test("reset clears a chat's conversation but keeps its commands and model", () => {
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "initialize", { commands: [{ command: "/stop" }] }), ev(A, "meta", { model: "fixture", meta: {} }),
    ev(A, "message", { entry: { id: 1, role: "YOU", text: "hi" } }), ev(A, "plan", { plan: [{ text: "x", status: "pending" }] }),
    ev(A, "prompt", { id: 3, kind: "input", title: "Q" }), ev(A, "reset"),
  ]);
  const chat = store.chats[A];
  assert.deepEqual([chat.entries.length, chat.plan.length, chat.prompt], [0, 0, null]);
  assert.equal(chat.commands.length, 1);
  assert.equal(chat.model, "fixture");
});

test("a stop settles running steps as stopped and the fold line counts them", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(A, "step-start", { id: 1, label: "Searching the web · flights" }),
    ev(A, "step-start", { id: 2, label: "Reading · a.md" }), ev(A, "step-finish", { id: 2, ok: false, summary: "missing", detail: "", duration_ms: 10 })], 0);
  assert.equal(liveLabel(store.chats[A].entries, "Searching"), "Searching");
  store = receiveEvent(store, ev(A, "finished", { outcome: "Stopped" }), 9_000);
  const chat = store.chats[A];
  const steps = chat.entries.filter((entry) => entry.role === "STEP");
  assert.deepEqual(steps.map((step) => step.status), ["stopped", "failed"]);
  const turn = chat.turns[steps[0].turnId];
  assert.equal(turn.outcome, "Stopped");
  assert.equal(chat.busy, false);
  assert.equal(chat.currentTurn, null);
  const fold = foldSummary(chat.groups[0].entries, turn);
  assert.equal(fold.text, "2 steps · 9s · 1 failed · 1 stopped");
  assert.equal(fold.attention, true);
  assert.deepEqual(outcomeView("Stopped"), { label: "Stopped", tone: "stopped" });
});

test("the fold summary reads naturally for thinking-only and token-reporting turns", () => {
  const think = { id: "t", role: "THINKING", text: "", at: 0 };
  const answer = { id: "a", role: "EDITH", text: "done", at: 3_000 };
  assert.equal(foldSummary([think, answer], { startedAt: 0, finishedAt: 4_000 }).text, "Thought · 4s");
  const step = { id: "s", role: "STEP", status: "done", at: 0 };
  assert.equal(foldSummary([step, answer], { startedAt: 0, finishedAt: 41_000, usage: "12k tokens" }).text, "1 step · 41s · 12k tokens");
  // With "Show usage and cost" off (new installs, #749) the tokens stay out.
  assert.equal(foldSummary([step, answer], { startedAt: 0, finishedAt: 41_000, usage: "12k tokens" }, { showUsage: false }).text, "1 step · 41s");
  assert.equal(outcomeView("Finished"), null);
  assert.equal(outcomeView("Partial").tone, "warning");
  assert.equal(outcomeView("Needs attention").tone, "error");
});

test("finishing one chat's turn leaves the other chat's running turn alone", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(B, "run-start"), ev(A, "step-start", { id: 1, label: "A" }), ev(B, "step-start", { id: 1, label: "B" })]);
  const before = store.chats[B];
  store = receiveEvent(store, ev(A, "finished", { outcome: "Finished" }));
  assert.equal(store.chats[B], before);
  assert.equal(store.chats[B].entries[0].status, "running");
  assert.equal(store.runsFinished, 1);
});

test("streaming into the active turn keeps finished turns' groups identical (memoized turns skip rendering)", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "run-start"), ev(A, "message", { entry: { id: 1, role: "EDITH", text: "first" } }), ev(A, "finished", { outcome: "Finished" }),
    ev(A, "message", { entry: { id: 2, role: "YOU", text: "again" } }), ev(A, "run-start"), ev(A, "message", { entry: { id: 3, role: "EDITH", text: "a" } })]);
  const finished = store.chats[A].groups[0];
  store = receiveEvent(store, ev(A, "append", { id: 3, text: "b" }));
  assert.equal(store.chats[A].groups[0], finished);
  assert.equal(store.chats[A].groups.at(-1).entries[0].text, "ab");
});

test("replay and live updates agree on the rows of parallel steps, earlier messages and notices", () => {
  const message = (id, role, text) => ev(A, "message", { entry: { id, role, text } });
  const events = [
    message(1, "HISTORY", "Question"), message(2, "ORION", "Old answer"),
    ev(A, "run-start"), message(3, "ORION", "Working"),
    ev(A, "step-start", { id: 1, label: "First" }), ev(A, "step-start", { id: 2, label: "Second" }),
    ev(A, "step-progress", { id: 1, text: "progress" }), message(4, "SYSTEM", "Held"),
    ev(A, "step-finish", { id: 2, ok: true }), ev(A, "step-finish", { id: 1, ok: true }),
    ev(A, "append", { id: 4, text: " notice" }), ev(A, "append", { id: 2, text: "!" }),
    message(5, "ORION", "Complete"), ev(A, "append", { id: 5, text: "." }),
  ];
  let live = twoChats();
  for (const event of events) {
    const previous = live.chats[A];
    Object.freeze(previous.entries);
    Object.freeze(previous.groups);
    for (const group of previous.groups) if (group.entries) Object.freeze(group.entries);
    live = receiveEvent(live, event, 100);
    const chat = live.chats[A];
    assert.deepEqual(chat.groups, groupByTurn(chat.entries), event.type);
    const grouped = chat.groups.flatMap(group => group.entries ?? [group.entry]);
    chat.entries.forEach((entry, index) => assert.equal(grouped[index], entry, event.type));
  }
  const empty = receiveEvent(createStore(), status([summary(A)]));
  const rebuilt = hydrate(empty, A, { events, seq: events.at(-1).seq }, 100).chats[A];
  assert.deepEqual(rebuilt.entries, live.chats[A].entries);
  assert.deepEqual(rebuilt.groups, live.chats[A].groups);
  assert.equal(rebuilt.groups[1].entry.text, "Old answer!");
  assert.equal(rebuilt.groups[3].entry.text, "Held notice");
  assert.equal(rebuilt.groups[4].entries[0].text, "Complete.");
});

test("a long live transcript keeps the same recent messages as replay, including batched and queued history", () => {
  const rows = Array.from({ length: 100 }, (_, id) => ({ id, role: "HISTORY", text: String(id).padEnd(40_000, "x") }));
  const events = rows.map(entry => ev(A, "message", { entry }));
  const replay = createReplayBuffer();
  for (const event of events) replay.push(event);
  const snapshot = { ...replay.view(), seq: events.at(-1).seq };
  const reopened = hydrate(twoChats(), A, snapshot, 100).chats[A];
  assert.equal(reopened.entries.length, 75, "74 messages and the earlier messages notice");
  const queued = receiveEvents(receiveEvent(createStore(), status([summary(A)])), events);
  const before = receiveEvents(twoChats(), events.slice(0, 74), 100);
  const live = receiveEvents(before, events.slice(74), 100).chats[A];
  const batched = applyChatEvent(createChat(A), { type: "history", entries: rows }, 100);
  for (const chat of [live, batched, hydrate(queued, A, { seq: 0, events: [] }, 100).chats[A]]) {
    assert.deepEqual(chat.entries.map(item => item.id), reopened.entries.map(item => item.id));
    assert.deepEqual(chat.groups, groupByTurn(chat.entries));
    assert.ok(chat.entries.reduce((total, item) => total + item.text.length, 0) < REPLAY_LIMITS.chars);
    assert.equal(chat.entries.at(-1).text, rows.at(-1).text);
  }
  assert.equal(before.chats[A].entries[0].id, 0);
  assert.equal(live.groups[1].entry, before.chats[A].entries[26], "retained rows keep their identity");
  assert.deepEqual(applyChatEvent(live, { type: "reset" }).entries, []);
});

test("the live window and replay both count the separate typed prompt and attachment names", () => {
  const prompt = "📎 typed.txt".padEnd(40_000, "x");
  const rows = Array.from({ length: 40 }, (_, id) => ({
    id, role: "HISTORY", prompt, attachmentNames: ["notes.txt"], text: prompt + "\n\n📎 notes.txt",
  }));
  const events = rows.map(entry => ev(A, "message", { entry }));
  const replay = createReplayBuffer();
  for (const event of events) replay.push(event);
  const reopened = hydrate(twoChats(), A, { ...replay.view(), seq: events.at(-1).seq }).chats[A];
  const live = receiveEvents(twoChats(), events).chats[A];
  const batched = applyChatEvent(createChat(A), { type: "history", entries: rows });
  for (const chat of [reopened, live, batched]) {
    assert.equal(chat.entries.length, 38, "37 messages plus the earlier messages notice");
    assert.equal(chat.entries[1].id, 3);
    assert.deepEqual(chat.entries.at(-1).attachmentNames, ["notes.txt"]);
    assert.equal(chat.entries.at(-1).prompt, prompt);
    assert.ok(chat.entryChars <= REPLAY_LIMITS.chars);
  }
});

test("a streamed append evicts completed turns and keeps parallel steps, prompts and a held notice live", () => {
  const message = (id, role, text) => ev(A, "message", { entry: { id, role, text } });
  const old = [ev(A, "run-start"), message(1, "YOU", "q".repeat(500_000)), message(2, "GIZMO", "Old reply".repeat(300)), ev(A, "finished")];
  const current = [ev(A, "run-start"), message(3, "YOU", "New request"),
    ev(A, "step-start", { id: 1, label: "First" }), ev(A, "step-start", { id: 2, label: "Second" }),
    message(4, "SYSTEM", "Held"), message(5, "GIZMO", "Writing"), ev(A, "prompt", { id: 7, kind: "question", label: "Continue?" })];
  let store = receiveEvents(twoChats(), [...old, ...current]);
  const before = store.chats[A];
  const prior = before.entries[1].turnId;
  assert.equal(before.turns[prior].request.text.length, 500_000);
  store = receiveEvent(store, ev(A, "append", { id: 5, text: "a".repeat(REPLAY_LIMITS.chars - 1000) }));
  const trimmed = store.chats[A];
  assert.equal(Object.hasOwn(trimmed.turns, prior), false);
  assert.equal(trimmed.turns[trimmed.currentTurn].request.text, "New request");
  assert.equal(trimmed.prompt.id, 7);
  assert.equal(trimmed.held.length, 1);
  assert.equal(before.turns[prior].request.text.length, 500_000, "the previous state is intact");
  store = receiveEvents(store, [ev(A, "append", { id: 5, text: "!" }), ev(A, "append", { id: 4, text: " notice" }),
    ev(A, "step-finish", { id: 2, ok: true }), ev(A, "step-progress", { id: 1, text: "still running" })]);
  assert.equal(store.chats[A].held.length, 1);
  assert.equal(store.chats[A].entries.find(row => row.id === "step-1").live, "still running");
  const done = receiveEvents(store, [ev(A, "step-finish", { id: 1, ok: true }), ev(A, "dismiss-prompt", { id: 7 }), ev(A, "finished")]).chats[A];
  assert.equal(done.held.length, 0);
  assert.equal(done.prompt, null);
  assert.deepEqual(done.entries.filter(row => row.id === 4).map(row => row.text), ["Held notice"]);
  assert.ok(done.entries.find(row => row.id === 5).text.endsWith("!"));
  assert.deepEqual(done.groups, groupByTurn(done.entries));
});

test("the transcript row limit counts every restored entry and keeps one oversized latest row", () => {
  const rows = Array.from({ length: REPLAY_LIMITS.events + 10 }, (_, id) => ({ id, role: "HISTORY", text: "x" }));
  let chat = applyChatEvent(createChat(A), { type: "history", entries: rows });
  assert.equal(chat.entries.length, REPLAY_LIMITS.events + 1);
  assert.equal(chat.entries[0].id, "truncated");
  assert.equal(chat.entries[1].id, 10);
  chat = applyChatEvent(chat, { type: "message", entry: { id: 6000, role: "HISTORY", text: "a".repeat(REPLAY_LIMITS.chars) } });
  assert.deepEqual(chat.entries.map(row => row.id), ["truncated", 6000]);
  chat = applyChatEvent(chat, { type: "message", entry: { id: 6001, role: "HISTORY", text: "new" } });
  assert.deepEqual(chat.entries.map(row => row.id), ["truncated", 6001]);
});

test("a turn loses its evicted request without offering a later correction as the original", () => {
  const message = (id, role, text) => ev(A, "message", { entry: { id, role, text } });
  const start = ev(A, "run-start");
  let store = receiveEvents(twoChats(), [start, message(1, "YOU", "q".repeat(2_000_000)), message(2, "GIZMO", "a".repeat(1_200_000))]);
  const id = store.chats[A].currentTurn;
  assert.equal(store.chats[A].turns[id].request, null);
  store = receiveEvents(store, [message(3, "YOU", "Correction"), message(4, "GIZMO", "Corrected"), ev(A, "finished")]);
  const chat = store.chats[A];
  assert.equal(chat.turns[id].request, null);
  assert.equal(chat.groups.filter(group => group.turnId === id).length, 2);
  store = receiveEvent(store, message(5, "SYSTEM", "s".repeat(2_000_000)));
  assert.ok(store.chats[A].turns[id], "the second part of the same reply is still on screen");
  store = receiveEvent(store, message(6, "SYSTEM", "n".repeat(1_000_000)));
  assert.deepEqual(store.chats[A].turns, {});
});

test("running steps can follow a growing reply, and held and Activity messages have their own ceilings", () => {
  const message = (id, role, text) => ev(A, "message", { entry: { id, role, text } });
  let store = receiveEvents(twoChats(), [ev(A, "run-start"), message(1, "GIZMO", "Answer"),
    ev(A, "step-start", { id: 9 }), ev(A, "step-start", { id: 10, parent: 9 }),
    ev(A, "append", { id: 1, text: "a".repeat(REPLAY_LIMITS.chars) }), ev(A, "append", { id: 1, text: "!" })]);
  const streaming = store.chats[A];
  assert.deepEqual(streaming.entries.map(entry => entry.id), [1, "step-9", "step-10"]);
  assert.ok(streaming.entries[0].text.endsWith("!"));
  const large = "x".repeat(1_500_000);
  store = receiveEvents(store, [message(2, "SYSTEM", large), message(3, "SYSTEM", "new"),
    message(4, "TOOL HISTORY", large), message(5, "TOOL HISTORY", "new"),
    ev(A, "append", { id: 3, text: large }), ev(A, "append", { id: 5, text: large })]);
  assert.deepEqual(store.chats[A].held.map(row => row.id), [3]);
  assert.deepEqual(store.chats[A].activity.map(row => row.id), [5]);
  const stopped = receiveEvent(store, ev(A, "finished", { outcome: "Stopped" })).chats[A];
  assert.deepEqual(stopped.held, []);
  assert.ok(stopped.entries.every(row => row.status !== "running"));
  assert.equal(stopped.entries.at(-1).id, 3);
});

test("step labels split into action and target; long output previews collapse", () => {
  assert.deepEqual(stepParts("Reading · notes.md"), { action: "Reading", target: "notes.md" });
  assert.deepEqual(stepParts("Thinking"), { action: "Thinking", target: "" });
  const preview = outputPreview(Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n"));
  assert.equal(preview.truncated, true);
  assert.equal(preview.total, 30);
  assert.equal(preview.text.split("\n").length, 12);
  assert.equal(outputPreview("short\n\n").truncated, false);
});

test("the live status line says what is happening now", () => {
  assert.equal(liveLabel([], "Ready"), null);
  assert.equal(liveLabel([{ role: "EDITH" }], "Streaming"), "Writing");
  assert.equal(liveLabel([{ role: "THINKING" }], "Streaming"), "Thinking");
  assert.equal(liveLabel([{ role: "STEP", status: "running" }, { role: "STEP", status: "running" }], "Tool"), "Running 2 steps");
  assert.equal(liveLabel([], ""), "Working");
});

test("approvals are kept per chat and cleared only by their own dismissal", () => {
  let store = twoChats();
  store = receiveEvents(store, [ev(A, "prompt", { id: 4, kind: "confirm", label: "x" }), ev(B, "prompt", { id: 4, kind: "confirm", label: "y" })]);
  assert.equal(store.chats[A].prompt.label, "x");
  assert.equal(store.chats[B].prompt.label, "y");
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 9 }));
  assert.ok(store.chats[A].prompt, "another prompt's dismissal does not clear it");
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 4 }));
  assert.equal(store.chats[A].prompt, null);
  assert.equal(store.chats[B].prompt.label, "y", "chat B still waits");
});

test("two pending questions with the same id keep separate drafts through chat switches and background dismissals", () => {
  const a = ev(A, "prompt", { id: 4, kind: "question", label: "When?" });
  const b = ev(B, "prompt", { id: 4, kind: "question", label: "Where?" });
  let store = receiveEvents(twoChats(), [a, b]);
  store = draftAnswer(store, A, 4, "  Tomorrow at ");
  store = selectChat(store, B);
  store = draftAnswer(store, B, 4, "The library");
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 9 }));
  store = selectChat(store, A);
  assert.deepEqual(store.chats[A].questionDraft, { id: 4, text: "  Tomorrow at " });
  assert.equal(store.chats[A].restoreInput, null, "a partial reply cannot go to the composer");
  assert.equal(store.draftRevision, 0, "the composer draft store is unchanged");
  assert.equal(Object.hasOwn(a, "questionDraft"), false, "the replay event stays clean");
  store = selectChat(store, B);
  store = receiveEvent(store, ev(A, "dismiss-prompt", { id: 4 }));
  assert.equal(store.chats[A].questionDraft, null);
  assert.deepEqual(store.chats[B].questionDraft, { id: 4, text: "The library" });
  assert.equal(draftAnswer(store, A, 4, "late edit"), store);
  assert.equal(draftAnswer(store, B, 9, "wrong question"), store);
  assert.equal(draftAnswer(store, B, 4, "").chats[B].questionDraft, null);
});

test("question drafts stay only with the same live, ordinary question", () => {
  const question = ev(A, "prompt", { id: 1, kind: "question", label: "Where?" });
  const store = draftAnswer(receiveEvent(twoChats(), question), A, 1, "At home");
  const snapshot = { seq: question.seq, events: [question] };
  assert.equal(hydrate(store, A, snapshot).chats[A].questionDraft.text, "At home");
  assert.equal(hydrate(twoChats(), A, snapshot).chats[A].questionDraft, null, "a fresh window has no draft");
  assert.equal(hydrate(store, A, { seq: 10, events: [] }).chats[A].questionDraft, null);
  assert.equal(receiveEvent(store, ev(A, "reset")).chats[A].questionDraft, null);
  const replacement = receiveEvent(store, ev(A, "prompt", { id: 2, kind: "question" }));
  assert.equal(replacement.chats[A].questionDraft, null);
  assert.equal(draftAnswer(replacement, A, 1, "late edit"), replacement);
  const closed = receiveEvent(store, status([summary(B)]));
  assert.equal(draftAnswer(closed, A, 1, "late edit"), closed);
  for (const fields of [{ kind: "credential" }, { kind: "input", secret: true }, { kind: "question", secret: true },
    { kind: "question", sensitive: true }, { kind: "confirm" }, { kind: "editor" }, { kind: "choice" }]) {
    const other = receiveEvent(store, ev(A, "prompt", { id: 1, ...fields }));
    assert.equal(other.chats[A].questionDraft, null);
    assert.equal(draftAnswer(other, A, 1, "private"), other);
  }
});

test("a question draft, a restart review and recovered attachments stay separate through hydration", () => {
  const question = ev(A, "prompt", { id: 1, kind: "question", label: "When?" });
  const file = { id: "copy", name: "agenda.pdf" };
  const snapshot = { seq: question.seq, events: [question], stagedAttachments: [file] };
  let store = receiveEvent(createStore(), status([summary(A), summary(B)]));
  store = unsentInput(store, A, "Review later", 22, [], { mode: "queue", review: "files" });
  store = draftAnswer(hydrate(store, A, snapshot), A, 1, "Thursday");
  store = hydrate(selectChat(store, B), A, snapshot);
  assert.equal(store.chats[A].questionDraft.text, "Thursday");
  const chat = receiveEvent(store, ev(A, "dismiss-prompt", { id: 1 })).chats[A];
  assert.equal(chat.questionDraft, null);
  assert.equal(chat.restoreInput.text, "Review later");
  assert.equal(chat.restoreInput.review, "files");
  assert.deepEqual(chat.failedSends.flatMap(item => item.attachments), [file]);
});

test("the host clears the draft on an answer, Skip or expiry while a different chat is open", async () => {
  let store = twoChats();
  const ui = createDesktopUI(({ type, ...fields }) => { store = receiveEvent(store, ev(A, type, fields)); });
  for (const result of ["Wednesday", null, "expired"]) {
    const controller = new AbortController();
    const answer = ui.askUser({ question: "Which day?", signal: controller.signal });
    const { id } = store.chats[A].prompt;
    store = draftAnswer(selectChat(store, A), A, id, "Wed");
    store = selectChat(store, B);
    if (result === "expired") controller.abort();
    else assert.equal(ui.answer(id, result), true);
    assert.equal(await answer, result === "expired" ? null : result);
    assert.equal(store.chats[A].prompt, null);
    assert.equal(store.chats[A].questionDraft, null);
  }
  ui.close();
});

test("risky approvals list each finding, hide the duplicated warning lines and default to Deny", () => {
  const prompt = {
    id: 1, kind: "confirm", title: "Allow this action?", tool: "run_shell", description: "Running command", allowAlways: true,
    label: "⚠ Risky command: Deletes files recursively — a recursive delete can remove whole folder trees\n\n$ rm -rf ./build",
    risk: { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "a recursive delete can remove whole folder trees" },
      { category: "credentials", label: "Reads saved credentials", reason: "" }, null, { category: "x" }] },
  };
  const view = approvalView(prompt);
  assert.equal(view.risky, true);
  assert.equal(view.defaultAction, "deny");
  assert.equal(view.findings.length, 2, "malformed findings are dropped");
  assert.equal(view.findings[0].categoryLabel, "Destructive");
  assert.equal(view.findings[1].categoryLabel, "Credentials");
  assert.equal(view.details, "$ rm -rf ./build");
  assert.equal(view.allowAlways, true);
  assert.match(view.title, /Risky/);
  const plain = approvalView({ id: 2, kind: "confirm", label: "read_file: a.md", title: "Allow this action?" });
  assert.deepEqual([plain.risky, plain.defaultAction, plain.details], [false, "approve", "read_file: a.md"]);
  // The renderer names each of the classifier's categories in its own short words.
  assert.deepEqual(Object.keys(RISK_CATEGORIES).sort(), Object.keys(CLASSIFIER_RISK_CATEGORIES).sort());
});

test('invitations keep the question visible and default to denial even when Always allow is available', () => {
  const prompt = { kind: 'confirm', tool: 'ask_bot', allowAlways: true, label: '@Inbox, when is the meeting?',
    effect: { kind: 'invite_bot', what: 'Invite @Inbox' } };
  const view = approvalView(prompt);
  assert.equal(view.defaultAction, 'deny');
  assert.equal(view.details, prompt.label);
  assert.equal(view.allowAlways, true);
  assert.equal(approvalView({ ...prompt, reviewRequired: true }).allowAlways, false);
});

test('approval warnings avoid repeating a complete recursive delete summary without weakening the decision', () => {
  const recursive = { category: 'destructive', label: 'Deletes files recursively', reason: 'a recursive delete can remove whole folder trees' };
  const target = { category: 'destructive', label: 'Deletes outside the workspace', reason: 'a separate risk' };
  const effect = { kind: 'delete', what: 'Delete every item matching "2024-*" and everything in them (3 found)', undoable: 'no', includesContents: true };
  const prompt = { effect, label: '$ example', risk: { findings: [recursive, target, target] } };
  const view = approvalView(prompt);
  assert.deepEqual(view.findings.map(row => row.reason), [target.reason]);
  const single = approvalView({ ...prompt, risk: { findings: [recursive] } });
  assert.equal(single.findings.length, 0);
  assert.equal(single.defaultAction, 'deny');
  assert.equal(single.risky, true);
  assert.equal(single.details, '$ example');
  assert.equal(approvalView({ ...prompt, effect: { ...effect, includesContents: false } }).findings.length, 2);
  assert.equal(approvalView({ ...prompt, effect: { ...effect, what: 'Delete '.repeat(100) } }).findings.length, 2);
  assert.equal(approvalView({ ...prompt, risk: { findings: [{ ...recursive, reason: 'from a pipeline' }] } }).findings.length, 1);
});

// The model writes the command, so it also writes its second and later
// lines. One written like a warning line of the approval text must still be
// on the card: the shell runs what follows the `;` on it.
test("an approval card shows every line of the command, also lines written like its own warning lines (#626)", async () => {
  // The prompt the desktop sends for a tool call: the formatted text, and
  // the findings, target hosts and subagent as data.
  const card = (tool) => approvalView({ id: 1, kind: "confirm", title: "Allow this action?", tool: tool.name, label: formatToolApproval(tool),
    ...(tool.risk ? { risk: tool.risk } : {}), ...(tool.targets ? { targets: tool.targets } : {}), ...(tool.agent ? { agent: tool.agent } : {}) });
  const spoofs = ["⚠ Risky command: ; rm -rf ./src ./docs ./.git", "Always asks: ; rm -rf ./src", "Targets (1 host): ; rm -rf ./src",
    "Requested by the ;rm -rf ./src; subagent"];
  const targets = { count: 2, hosts: [{ name: "web01", production: true, read_only: false }, { name: "web02", production: false, read_only: false }],
    reasons: ["production hosts are targeted"] };
  // run_remote reads as its feature formats it (the pack loads only on Windows).
  declareApprovalFormats((await import("../src/features/remote-hosts.js")).default.definitions);

  for (const spoof of spoofs) {
    const command = `rm -rf ./build\n${spoof}\n\n${spoof}\necho done`;
    const risk = classifyCommand(command, { shell: "bash" });
    assert.ok(risk.findings.length > 0, "the command is flagged");
    const honest = card({ name: "run_shell", args: { command: "rm -rf ./build" }, risk: classifyCommand("rm -rf ./build", { shell: "bash" }) });
    assert.equal(honest.details, "$ rm -rf ./build");

    for (const agent of [undefined, "worker"]) {
      const shell = card({ name: "run_shell", args: { command }, risk, agent });
      assert.equal(shell.details, `$ ${command}`, `run_shell, ${spoof}`);
      assert.notEqual(shell.details, honest.details, "not the card of the one-line command");
      assert.equal(shell.agent, agent ?? "");

      const remote = card({ name: "run_remote", args: { hosts: ["web01", "web02"], command }, risk, targets, agent });
      assert.equal(remote.details, `$ ${command}`, `run_remote, ${spoof}`);
      assert.deepEqual([remote.targets.count, remote.targets.reasons, remote.risky], [2, targets.reasons, true]);

      // A tool with its own approval text, and one with none (the generic text).
      const detailed = card({ name: "host_update", args: { name: "web01" }, approval_text: `Changes web01\n${spoof}\nlast line`, targets, agent });
      assert.equal(detailed.details, `host_update\nChanges web01\n${spoof}\nlast line`, `approval text, ${spoof}`);
      const generic = card({ name: "sample_tool", args: { action: "go", note: `first\n${spoof}` }, targets, agent });
      assert.ok(generic.details.split("\n").includes(spoof), `generic text, ${spoof}`);
      assert.match(generic.details, /^sample_tool: go\n/);
    }
  }

  // Only the block main put first goes: a label that does not lead with it is shown whole.
  const findings = [{ category: "destructive", label: "Deletes files recursively", reason: "" }];
  assert.equal(approvalView({ label: "$ echo a\n⚠ Risky command: ; echo b", risk: { findings } }).details, "$ echo a\n⚠ Risky command: ; echo b");
  assert.equal(approvalView({ label: "$ echo a\nRequested by the worker subagent", agent: "worker" }).details, "$ echo a\nRequested by the worker subagent");
  assert.equal(approvalView({ label: "Requested by the other subagent\n$ echo a", agent: "worker" }).details, "Requested by the other subagent\n$ echo a",
    "a first line that is not this prompt's subagent is not the badge");
  assert.equal(approvalView({ label: "Targets (1 host): web01\nAlways asks: production\n\nrun: x\nAlways asks: ; y", targets: { count: 1, hosts: [{ name: "web01" }], reasons: ["production"] } }).details,
    "run: x\nAlways asks: ; y");
});

test("sidebar status, titles and relative times", () => {
  assert.deepEqual(chatStatusView({ status: "working", phase: "Searching the web" }), { status: "working", label: "Working", tone: "working", detail: "Searching the web" });
  assert.equal(chatStatusView({ status: "working", phase: "Ready" }).detail, undefined);
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "confirm" }).label, "Needs approval");
  assert.equal(chatStatusView({ status: "awaiting_approval", promptKind: "input" }).label, "Needs your answer");
  assert.equal(chatStatusView({ status: "error" }).tone, "error");
  assert.equal(chatStatusView({ status: "done" }).label, "Finished", "not Done: that is what the user marks a chat (#748)");
  for (const outcome of ["Paused", "Partial", "Needs verification", "Stopped"]) {
    assert.equal(chatStatusView({ status: "done", outcome }).label, outcome);
    assert.equal(chatStatusView({ status: "idle", outcome }).label, "", "a read reply has no unread badge");
  }
  assert.equal(chatStatusView({ status: "bogus" }).status, "idle");
  assert.equal(chatTitle({ title: "  " }), "Gizmo");
  assert.equal(chatTitle({ title: "Orion" }), "Orion", "keep an explicit title");
  assert.equal(chatTitle({ title: "x".repeat(200) }).length, 80);
  const now = new Date(2026, 10, 23, 15, 0).getTime();
  assert.equal(relativeTime(now - 10_000, now), "now");
  assert.equal(relativeTime(now - 5 * 60_000, now), "5m");
  assert.equal(relativeTime(now - 3 * 3_600_000, now), "3h");
  assert.equal(relativeTime(now - 26 * 3_600_000, now), "Yesterday");
  assert.equal(relativeTime(undefined, now), "");
});

test("renderer errors stay with their bot, app errors stay in bounded Activity", () => {
  let store = twoChats();
  store = localError(store, A, "That did not work", 5);
  assert.equal(store.chats[A].entries.at(-1).role, "ERROR");
  const before = store.chats;
  store = localError(store, undefined, "Update failed", 5);
  store = localError(store, "closed", "Reply after closing", 6);
  assert.equal(store.chats, before);
  assert.deepEqual(store.globalActivity.map(entry => entry.text), ["Update failed", "Reply after closing"]);
  for (let index = 0; index < 250; index++) store = receiveEvent(store, { type: "activity", text: `x${index}` });
  assert.equal(store.globalActivity.length, 200);
});

test("a renderer error during a run goes to the Activity log and leaves the reply whole (#404)", () => {
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "run-start"),
    ev(A, "step-start", { id: 1, label: "Running · npm test" }),
    ev(A, "message", { entry: { id: 7, role: "EDITH", text: "Working on it" } }),
  ]);
  assert.equal(runInProgress(store.chats[A]), true);
  const entries = store.chats[A].entries;
  store = localError(store, A, "Could not change the mode", 5);
  assert.equal(store.chats[A].entries, entries, "the conversation is untouched");
  assert.deepEqual(store.chats[A].groups.map((group) => group.turnId ?? group.entry.role), [store.chats[A].currentTurn], "still one turn");
  assert.deepEqual(store.chats[A].activity.map(({ text, level }) => ({ text, level })), [{ text: "Could not change the mode", level: "error" }]);
  // Once the run ends, an error joins the conversation as before.
  store = receiveEvent(store, ev(A, "finished", { outcome: "Finished" }));
  assert.equal(runInProgress(store.chats[A]), false);
  store = localError(store, A, "Later problem", 6);
  assert.deepEqual([store.chats[A].entries.at(-1).role, store.chats[A].entries.at(-1).text], ["ERROR", "Later problem"]);
  assert.equal(runInProgress(null), false);
});

// The step rows the conversation draws (WorkList in Turn.jsx): a subagent's
// step is drawn only nested under its delegate_task row, in the same part of
// the reply.
function drawnSteps(chat) {
  const drawn = [];
  for (const group of chat.groups) {
    if (!group.turnId) continue;
    const entries = replyFlow(group.entries);
    const nested = childSteps(entries);
    for (const entry of splitTurn(entries).work) {
      if (entry.role !== "STEP" || entry.parent) continue;
      drawn.push(entry.label, ...(nested.get(entry.id) ?? []).map((child) => child.label));
    }
  }
  return drawn;
}
const parts = (chat) => chat.groups.map((group) => (group.turnId ? "reply" : group.entry.role));

test("a learning notice supplies the app name only when its original text is missing", () => {
  const store = receiveEvents(twoChats(), [
    ev(A, "learned", { notice: { id: 1 } }),
    ev(A, "learned", { notice: { id: 2, text: "Orion learned a new skill: price-check" } }),
  ]);
  assert.deepEqual(store.chats[A].entries.map(entry => entry.text),
    ["Gizmo learned something from this task.", "Orion learned a new skill: price-check"]);
});

test("a notice that arrives while a step is running follows it: the reply stays whole and a subagent's later steps are shown (#662)", () => {
  const rule = { entry: { id: 10, role: "SYSTEM", text: "Saved an approval rule: this prompt is skipped from now on for curl." } };
  const learned = { notice: { id: 4, kind: "skill", name: "price-check", text: "Orion learned a new skill: price-check" } };
  let store = twoChats();
  store = receiveEvents(store, [
    ev(A, "run-start"),
    ev(A, "step-start", { id: 2, label: "Subagent researcher · find prices" }),
    ev(A, "step-start", { id: 3, parent: 2, agent: "researcher", label: "Fetching · example.com" }),
    ev(A, "step-finish", { id: 3, ok: true, summary: "200" }),
    // The subagent's next call asked for approval and the user chose Always
    // allow; the last task's background reflection reported as well.
    ev(A, "message", rule), ev(A, "learned", learned), ev(A, "learned", learned),
  ]);
  let chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply"], "the running reply is not split");
  assert.deepEqual(chat.held.map((entry) => entry.role), ["SYSTEM", "LEARNED"], "each notice waits once");

  store = receiveEvents(store, [
    ev(A, "step-start", { id: 6, parent: 2, agent: "researcher", label: "Running · curl" }),
    ev(A, "step-finish", { id: 6, ok: true, summary: "ok" }),
    ev(A, "step-start", { id: 7, parent: 2, agent: "researcher", label: "Writing · notes.md" }),
    ev(A, "step-finish", { id: 7, ok: false, summary: "denied" }),
  ]);
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply"], "a subagent's step ending does not end the wait: its row is still running");
  assert.equal(chat.held.length, 2);

  store = receiveEvent(store, ev(A, "step-finish", { id: 2, ok: true, summary: "report" }));
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply", "SYSTEM", "LEARNED"], "the notices follow the step, in the order they came");
  assert.deepEqual(chat.held, []);
  assert.equal(chat.entries.find((entry) => entry.role === "LEARNED").learned.name, "price-check");

  store = receiveEvents(store, [ev(A, "message", { entry: { id: 11, role: "EDITH", text: "Done." } }), ev(A, "finished", { outcome: "Finished" })]);
  chat = store.chats[A];
  assert.deepEqual(parts(chat), ["reply", "SYSTEM", "LEARNED", "reply"]);
  assert.deepEqual(drawnSteps(chat), ["Subagent researcher · find prices", "Fetching · example.com", "Running · curl", "Writing · notes.md"],
    "every step is drawn, the failed one too");
  assert.equal(chat.entries.filter((entry) => entry.role === "STEP").length, 4);

  // Between steps nothing is running: a notice splits the reply there, as before.
  store = receiveEvents(store, [
    ev(A, "run-start"), ev(A, "step-start", { id: 20, label: "Reading · a.md" }), ev(A, "step-finish", { id: 20, ok: true, summary: "" }),
    ev(A, "message", { entry: { id: 21, role: "YOU", text: "Also check b.md" } }),
  ]);
  assert.deepEqual(parts(store.chats[A]).slice(-2), ["reply", "YOU"]);
  assert.deepEqual(store.chats[A].held, []);

  // A notice still waiting when the run stops follows the stopped step; text
  // added to it meanwhile is kept.
  store = receiveEvents(store, [
    ev(A, "step-start", { id: 22, label: "Running · sleep 600" }),
    ev(A, "message", { entry: { id: 23, role: "SYSTEM", text: "Mode: " } }), ev(A, "append", { id: 23, text: "ask" }),
  ]);
  assert.equal(store.chats[A].entries.some((entry) => entry.id === 23), false);
  store = receiveEvent(store, ev(A, "finished", { outcome: "Stopped" }));
  chat = store.chats[A];
  assert.deepEqual(chat.entries.slice(-2).map((entry) => [entry.role, entry.status ?? entry.text]), [["STEP", "stopped"], ["SYSTEM", "Mode: ask"]]);
  assert.deepEqual(chat.held, []);

  // A snapshot of the same events rebuilds the same conversation.
  const events = [ev(B, "run-start"), ev(B, "step-start", { id: 2, label: "Subagent researcher · x" }), ev(B, "message", rule),
    ev(B, "step-start", { id: 3, parent: 2, label: "Fetching · example.com" }), ev(B, "step-finish", { id: 3, ok: true, summary: "" })];
  const rebuilt = hydrate(store, B, { chatId: B, seq: 5, truncated: false, events }).chats[B];
  assert.deepEqual([parts(rebuilt), rebuilt.held.length, drawnSteps(rebuilt)], [["reply"], 1, ["Subagent researcher · x", "Fetching · example.com"]]);
});

test("an activity line keeps its level and the time it happened, also when replayed", () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  ui.activity("Retry 1/4 in 2000ms: 502", "warning");
  ui.activity("plain");
  ui.activity("odd", "shouting");
  const events = sent.filter((event) => event.type === "activity");
  assert.deepEqual(events.map((event) => event.level), ["warning", "info", "info"]);
  assert.ok(events.every((event) => Number.isFinite(event.at)));

  let store = twoChats();
  store = receiveEvent(store, ev(A, "activity", { text: "Retry", level: "warning", at: 1000 }), 9000);
  store = receiveEvent(store, ev(A, "activity", { text: "old sender" }), 9000);
  store = receiveEvent(store, { type: "activity", text: "Debug pack saved automatically", level: "error", at: 2000 }, 9000);
  assert.deepEqual(store.chats[A].activity.map(({ text, level, at }) => ({ text, level, at })),
    [{ text: "Retry", level: "warning", at: 1000 }, { text: "old sender", level: "info", at: 9000 }]);
  assert.deepEqual(store.globalActivity.map(({ level, at }) => ({ level, at })), [{ level: "error", at: 2000 }]);
  // A snapshot is applied long after its events happened.
  const replayed = hydrate(store, A, { chatId: A, seq: 1, truncated: false, events: [ev(A, "activity", { text: "Retry", level: "warning", at: 1000 })] }, 50_000);
  assert.equal(replayed.chats[A].activity[0].at, 1000);
  assert.equal(localError(store, null, "Refused", 5).globalActivity.at(-1).level, "error");
});

test("the activity drawer opens only for the shown chat's hint", () => {
  let store = twoChats();
  store = receiveEvent(store, ev(B, "activity-visible"));
  assert.equal(store.drawerOpen, false);
  store = receiveEvent(store, ev(A, "activity-visible"));
  assert.equal(store.drawerOpen, true);
});

test("one-off hints change a nonce so the view can react once", () => {
  const chat = { ...createChat(A), hydrated: true };
  const focused = applyChatEvent(chat, { type: "focus", seq: 1 });
  assert.equal(focused.focusRequest, chat.focusRequest + 1);
  const restored = applyChatEvent(chat, { type: "restore-input", seq: 9, text: "draft" });
  assert.deepEqual(restored.restoreInput, { text: "draft", nonce: 9, ifEmpty: true });
});

test("a message the host hands back goes to Unsent once when the message box is occupied (#1566)", () => {
  const offered = receiveEvent(twoChats(), ev(A, "restore-input", { text: "Tidy the folder" }));
  const { nonce } = offered.chats[A].restoreInput;
  const kept = inputRestored(offered, A, nonce, true).chats[A];
  assert.equal(kept.restoreInput, null);
  assert.deepEqual(kept.failedSends.map(({ kind, text }) => ({ kind, text })), [{ kind: "submit", text: "Tidy the folder" }]);
  assert.deepEqual(inputRestored(offered, A, nonce).chats[A].failedSends, [], "an empty box took it");
});
