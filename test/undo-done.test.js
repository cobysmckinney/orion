// Undo on a "… is Done" notice (#996): Done made the main process show a new
// chat, so the chat Undo brings back must be shown with main told
// (chats.activate), or main goes on treating the new chat as the shown one.
// Runs the window's real useChatHandlers on a stand-in React that keeps hook
// state between renders and runs no effects.
import test from "node:test";
import assert from "node:assert/strict";
import module from "node:module";
import { latestOnly } from "../src/desktop/renderer/latest-only.js";
import { stageDraftFiles } from "../src/desktop/renderer/composer-input.js";

const REACT_URL = "orion-test:react";
globalThis.__orionStandInReact = (() => {
  const slots = [];
  let index = 0;
  const slot = (make) => { const at = index++; if (!(at in slots)) slots[at] = make(); return slots[at]; };
  return {
    begin() { index = 0; },
    reset() { slots.length = 0; },
    useState: (initial) => slot(() => {
      const cell = [initial, (value) => { cell[0] = typeof value === "function" ? value(cell[0]) : value; }];
      return cell;
    }),
    useRef: (initial) => slot(() => ({ current: initial })),
    useCallback: (fn) => slot(() => fn),
    useMemo: (fn) => slot(fn),
    useEffect: () => {},
    createContext: () => ({}),
    useContext: () => null,
  };
})();
const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "react" ? { url: REACT_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === REACT_URL
      ? { format: "module", shortCircuit: true, source: "export const { useState, useRef, useCallback, useMemo, useEffect, createContext, useContext } = globalThis.__orionStandInReact;" }
      : next(url, context)),
  });
}
const skip = !canStandIn && "needs module.registerHooks";

const calls = [];
const draftChanges = [];
globalThis.window = {
  orion: {
    chats: {
      delete: async chatId => { calls.push(["delete", chatId]); },
      setDraft: async (chatId, occupied) => { draftChanges.push([chatId, occupied]); return occupied; },
      newConversation: async chatId => { calls.push(["new", chatId]); return { id: "chat-new" }; },
      closeIdle: async (chatId, session) => { calls.push(["closeIdle", chatId, session]); },
      close: async chatId => { calls.push(["close", chatId]); },
      settle: async (chatId, settled) => { calls.push(["settle", chatId, settled]); return { settled }; },
      activate: async (chatId) => { calls.push(["activate", chatId]); },
      onEvent: () => () => {},
    },
  },
};
const { useChatHandlers } = canStandIn ? await import("../src/desktop/renderer/chat-actions.js") : {};
const flush = () => new Promise((resolve) => setImmediate(resolve));

function windowWithChats(showBots = () => {}) {
  globalThis.__orionStandInReact.reset();
  const { start: beginVisit } = latestOnly();
  const store = { current: { list: [{ id: "chat-a", title: "Report" }, { id: "chat-new", title: "" }], selectedChatId: "chat-a", chats: {} } };
  const errors = [];
  const toasts = [];
  // workspace-layout.js's showChat: tell (default true) means chats.activate.
  const showChat = (chatId, tell = true) => {
    beginVisit();
    store.current.selectedChatId = chatId;
    if (tell) window.orion.chats.activate(chatId);
  };
  const props = {
    store: store.current, storeRef: store, dispatch: () => {}, report: (error) => errors.push(error), setToast: text => toasts.push(text),
    layout: { beginVisit, showChat, currentMain: () => store.current.list[0].id, openPage: () => {}, closeSidebarIfNarrow: () => {} },
    pages: { navigate: () => {}, compose: () => {}, showBots, showMemory: () => {} },
    reloadBots: () => {}, setProviders: () => {},
  };
  const render = () => { globalThis.__orionStandInReact.begin(); return useChatHandlers(props); };
  return { store, errors, toasts, render, showChat };
}

test("Delete targets the confirmed chat even when the selected chat is busy or asking", { skip }, async () => {
  const { store, render } = windowWithChats();
  const { chats, selectedChatId } = store.current;
  chats["chat-new"] = { busy: false };
  for (const current of [{ busy: false }, { busy: true }, { prompt: { id: "p" } }]) {
    chats[selectedChatId] = current;
    calls.length = 0;
    await render().chatActions.deleteChat("chat-new");
    assert.deepEqual(calls, [["delete", "chat-new"]]);
  }
});

test("End session checks the specialist's latest draft, restored input, attachments and failed sends", { skip }, async () => {
  const { store, errors, toasts, render } = windowWithChats();
  const id = store.current.selectedChatId;
  store.current.list[0].botId = "0123abcd";
  const chat = store.current.chats[id] = { failedSends: [], restoreInput: null };
  const { chatActions, savedDraft, composerDraft } = render();
  calls.length = 0;
  for (const draft of [{ text: "My note" }, { attachments: [{ id: "ticket" }] }, { staging: true }]) {
    chatActions.saveDraft(id, draft);
    chatActions.closeChat(id);
    assert.deepEqual(savedDraft(id), draft);
  }
  chatActions.saveDraft(id, { text: "", attachments: [] });
  chat.restoreInput = { text: "Recovered note" };
  chatActions.closeChat(id);
  assert.equal(savedDraft(id).text, "Recovered note");
  assert.deepEqual(composerDraft(id), { text: "", attachments: [] }, "an offered restore is not already a typed draft");
  chat.restoreInput = null;
  chat.failedSends.push({ id: 1, text: "Unsent note" });
  chatActions.closeChat(id);
  assert.equal(savedDraft(id).failedCount, 1);
  assert.deepEqual(calls, []);
  assert.equal(toasts.length, 5);
  for (const text of toasts) assert.match(text, /send or clear/i);
  chat.failedSends = [];
  chatActions.closeChat(id);
  await flush();
  assert.deepEqual(calls, [["close", id]]);
  assert.deepEqual(errors, []);
});

test("a question's reply stays out of the composer draft used for an update restart", { skip }, () => {
  const { store, render } = windowWithChats();
  const selected = store.current.selectedChatId;
  store.current.chats[selected] = { failedSends: [], restoreInput: null, questionDraft: { id: 7, text: "Partial reply" } };
  const { chatActions, savedDraft } = render();
  assert.equal(savedDraft(selected), undefined);
  chatActions.saveDraft(selected, { text: "A separate request", mode: "queue" });
  assert.deepEqual(savedDraft(selected), { text: "A separate request", mode: "queue" });
});

test("a hidden restart leaves every draft alone, a requested one can restore the selected draft (#1166)", { skip }, () => {
  const { store, render } = windowWithChats();
  const selected = store.current.selectedChatId;
  const chat = store.current.chats[selected] = { failedSends: [], restoreInput: null };
  const { canRestart, chatActions } = render();
  assert.equal(canRestart(), true);
  for (const draft of [{ text: "Note" }, { text: "Ask", mode: "side" }, { mode: "queue", attachments: [{ id: "ticket" }] },
    { staging: true }, { review: "files" }]) {
    chatActions.saveDraft(selected, draft);
    assert.equal(canRestart(), false);
    assert.equal(canRestart(selected), true);
    assert.equal(canRestart("chat-new"), false);
  }
  chatActions.saveDraft(selected, { text: "Why?", quote: { text: "Because" } });
  assert.equal(canRestart(), false);
  assert.equal(canRestart(selected), false, "a restart would drop the quote and keep the question");
  chatActions.saveDraft(selected, { text: "" });
  chat.restoreInput = { text: "Still pending" };
  assert.equal(canRestart(), false);
  chat.restoreInput = null;
  chat.failedSends.push({ id: 1 });
  assert.equal(canRestart(), false);
  assert.equal(canRestart(selected), false);
  chat.failedSends = [];
  chat.attachmentRequests = [7];
  assert.equal(canRestart(), false, "the old window's file copy is still pending");
  assert.equal(canRestart(selected), false, "the request cannot be passed to a new process");
  chat.attachmentRequests = [];
  store.current.chats["chat-new"] = { hydrated: false, failedSends: [] };
  assert.equal(canRestart(selected), false, "a hidden chat has not reported its staged files yet");
  store.current.chats["chat-new"].hydrated = true;
  assert.equal(canRestart(), true);
});

test("End session releases a cancelled picker or failed copy while another chat is shown (#1097)", { skip }, async () => {
  for (const cancel of [true, false]) {
    const { store, render, toasts, errors } = windowWithChats();
    const id = store.current.selectedChatId;
    store.current.list[0].botId = "0123abcd";
    store.current.chats[id] = { failedSends: [], restoreInput: null };
    const { chatActions, savedDraft } = render();
    const picker = Promise.withResolvers();
    const staging = stageDraftFiles(null, { chatId: id }, () => picker.promise, error => errors.push(error.message));
    chatActions.saveDraft(id, { text: "", staging });
    store.current.selectedChatId = "chat-new";
    calls.length = 0;
    chatActions.closeChat(id);
    assert.equal(toasts.length, 1, "an outstanding request still protects the session");
    assert.deepEqual(calls, []);
    if (cancel) picker.resolve([]);
    else picker.reject(new Error("Copy failed"));
    await staging.ready;
    assert.deepEqual(errors, cancel ? [] : ["Copy failed"]);
    assert.equal(savedDraft(id).staging, null, "no composer had to reopen to clear the marker");
    chatActions.closeChat(id);
    assert.deepEqual(calls, [["close", id]]);
    assert.equal(toasts.length, 1);
  }
});

test("an older empty batch cannot clear a newer file request or a draft edited during staging (#1097)", { skip }, async () => {
  const { store, render } = windowWithChats();
  const id = store.current.selectedChatId;
  const { chatActions, savedDraft } = render();
  const picker = Promise.withResolvers();
  const first = stageDraftFiles(null, { chatId: id }, () => picker.promise, assert.fail);
  chatActions.saveDraft(id, { staging: first });
  const second = stageDraftFiles(first, {}, async () => [{ id: "bill" }], assert.fail);
  chatActions.saveDraft(id, { staging: second });
  picker.resolve([]);
  await second.ready;
  assert.equal(savedDraft(id).staging, second, "the successful batch remains protected until claimed");
  const last = stageDraftFiles(null, { chatId: id }, async () => [], assert.fail);
  chatActions.saveDraft(id, { staging: last });
  const draft = { text: "Keep", attachments: [{ id: "bill" }], staging: last };
  chatActions.saveDraft(id, draft);
  await last.ready;
  assert.deepEqual(savedDraft(id), { ...draft, staging: null });
});

test("View on a notebook suggestion opens the bot's Skills page until a change is applied", { skip }, async () => {
  const pages = [];
  const { render } = windowWithChats((...args) => pages.push(args));
  const { learnedAction } = render().chatActions;
  for (const status of ["queued", "applied"]) {
    await learnedAction("chat-a", { learned: { kind: "notebook", status, name: "b0b0b0b0" } }, "view");
  }
  assert.deepEqual(pages, [["b0b0b0b0", "skills"], ["b0b0b0b0", "notebook"]]);
});

test("New checks every candidate, including a late failed attachment, before choosing a blank", { skip }, async () => {
  const { store, render, errors } = windowWithChats();
  const id = store.current.selectedChatId;
  store.current.chats[id] = { failedSends: [] };
  store.current.chats["chat-new"] = { failedSends: [{ text: "", attachments: [{ id: "returned" }] }] };
  const { chatActions, closeIdle, savedDraft } = render();
  calls.length = draftChanges.length = 0;
  const first = chatActions.sending(id), second = chatActions.sending(id);
  chatActions.saveDraft(id, { text: "" });
  first();
  assert.ok(savedDraft(id).sending, "a second send is still in flight");
  assert.throws(() => closeIdle(store.current.list[0]), /draft/i);
  assert.throws(() => closeIdle(store.current.list[1]), /draft/i);
  await chatActions.newConversation(id);
  assert.deepEqual(draftChanges, [[id, true], ["chat-new", true]], "no file name or text crosses the draft bridge");
  assert.deepEqual(calls, [["new", id]]);
  second();
  assert.equal(savedDraft(id).sending, undefined);
  await closeIdle(store.current.list[0]);
  assert.deepEqual(calls.at(-1), ["closeIdle", id, ""]);
  assert.deepEqual(errors, []);
});

test("a reloaded window clears the last window's draft mark, but only once a chat's own text and files are back", { skip }, async () => {
  const { store, render, errors } = windowWithChats();
  const [selected, other] = store.current.list.map(item => item.id);
  const { chats } = store.current;
  chats[selected] = { hydrated: true, failedSends: [] };
  chats[other] = { hydrated: false, failedSends: [] };
  const { chatActions } = render();
  draftChanges.length = 0;
  await chatActions.newConversation(selected);
  assert.deepEqual(draftChanges, [[selected, false]], "the other chat's snapshot isn't here yet");
  chats[other] = { hydrated: true, failedSends: [], restoreInput: { text: "Returned follow-up" } };
  for (let i = 0; i < 2; i++) {
    store.current.selectedChatId = selected;
    await chatActions.newConversation(selected);
  }
  assert.deepEqual(draftChanges, [[selected, false], [other, true]], "each state is reported once");
  assert.deepEqual(errors, []);
});

test("Finish checks the latest renderer draft and only occupancy changes cross the bridge", { skip }, async () => {
  const { store, toasts, render } = windowWithChats();
  const id = store.current.selectedChatId;
  const chat = store.current.chats[id] = { failedSends: [] };
  const { chatActions } = render();
  calls.length = draftChanges.length = 0;
  for (const draft of [{ text: "Private note" }, { text: "Private note 2" }, { text: "", attachments: [{ id: "file" }] }, { text: "", staging: true }]) {
    chatActions.saveDraft(id, draft);
    chatActions.settle(id, true, 5);
  }
  chat.failedSends = [{ text: "", attachments: [{ id: "refused" }] }];
  chatActions.saveDraft(id, { text: "" });
  chatActions.settle(id, true, 5);
  assert.equal(toasts.length, 5);
  assert.deepEqual(calls, []);
  chat.failedSends = [];
  chatActions.saveDraft(id, { text: "" });
  assert.deepEqual(draftChanges, [[id, true], [id, false]]);
  store.current.selectedChatId = "chat-new";
  chatActions.settle(id, true, 5);
  assert.deepEqual(calls, [], "a stale click cannot finish a different chat");
  store.current.selectedChatId = id;
  chatActions.settle(id, true, 5);
  await flush();
  assert.deepEqual(calls, [["settle", id, true]]);
});

test("Undo after the user's own Done shows the chat and tells main, which had moved to a new chat", { skip }, async () => {
  const { store, errors, render } = windowWithChats();
  render().chatActions.settle("chat-a", true);
  await flush();
  // Main showed a new chat after Done, and the window followed it.
  store.current.selectedChatId = "chat-new";
  const handlers = render();
  assert.deepEqual(handlers.doneNotice, { chatId: "chat-a", title: "Report" });
  calls.length = 0;
  handlers.undoDone();
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false], ["activate", "chat-a"]]);
  assert.equal(store.current.selectedChatId, "chat-a");
  assert.deepEqual(errors, []);
});

test("Undo keeps a bot picked before the change finished saving in view", { skip }, async () => {
  const { store, render, showChat } = windowWithChats();
  render().chatActions.settle("chat-a", true);
  await flush();
  calls.length = 0;
  render().undoDone();
  showChat("chat-new");
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false], ["activate", "chat-new"]]);
  assert.equal(store.current.selectedChatId, "chat-new");
});

test("Undo after Done by Gizmo brings the chat back without showing it", { skip }, async () => {
  const { store, render } = windowWithChats();
  render().showDoneByOrion({ chatId: "chat-a", title: "Report" });
  store.current.selectedChatId = "chat-new";
  const handlers = render();
  calls.length = 0;
  handlers.undoDone();
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false]]);
  assert.equal(store.current.selectedChatId, "chat-new");
});
