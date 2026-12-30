// Kept side questions live outside sessions, replay, search and learning.
// All copies of a conversation share one private record. A different bot
// cannot inherit the record by reopening a detached conversation.
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isBotId } from "./bot-tasks.js";
import { SESSION_ID_PATTERN, SIDE_QUESTIONS_DIR } from "./constants.js";
import { defineStore } from "./core/store.js";
import { fileRevision } from "./file-writes.js";
import { redactText } from "./learning/redact.js";

export const MAX_SIDE_QUESTION_CHARS = 4_000;
export const MAX_SIDE_ANSWER_CHARS = 100_000; // The panel's visible text limit.
export const MAX_SIDE_CONTEXT_CHARS = 12_000;
const MAX_THREADS = 24;
export const MAX_SIDE_TURNS = 40;
const MAX_CHARS = 1_000_000;
const changed = () => new Error("That side question changed. Reopen it from this conversation.");
const bounded = (value, limit) => typeof value === "string" && value.length <= limit;
const validTurn = turn => bounded(turn?.question, MAX_SIDE_QUESTION_CHARS) && !!turn.question.trim() &&
  bounded(turn.answer, MAX_SIDE_ANSWER_CHARS) && !!turn.answer.trim();

function validThreads(threads) {
  return Array.isArray(threads) && threads.length <= MAX_THREADS && threads.every(thread =>
    typeof thread?.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(thread.id) &&
    bounded(thread.context, MAX_SIDE_CONTEXT_CHARS) && Array.isArray(thread.turns) &&
    thread.turns.length > 0 && thread.turns.length <= MAX_SIDE_TURNS && thread.turns.every(validTurn)) &&
    new Set(threads.map(thread => thread.id)).size === threads.length && JSON.stringify(threads).length <= MAX_CHARS;
}

function sideStore(conversationId) {
  if (typeof conversationId !== "string" || !SESSION_ID_PATTERN.test(conversationId)) throw new Error("Invalid conversation.");
  const path = join(SIDE_QUESTIONS_DIR, fileRevision(conversationId) + ".json");
  return defineStore({
    name: "side-questions", kind: "record", empty: () => null,
    path() {
      const folder = lstatSync(SIDE_QUESTIONS_DIR, { throwIfNoEntry: false });
      if (folder && !folder.isDirectory()) throw new Error("Invalid side question folder.");
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Invalid side question file.");
      return path;
    },
    parse(text) {
      const value = JSON.parse(text);
      if (value?.conversationId !== conversationId || !(value.botId === null || isBotId(value.botId)) ||
          !validThreads(value.threads)) throw new Error("Invalid side questions.");
      return value;
    },
  });
}

function threadsFor({ conversationId, botId }) {
  const record = sideStore(conversationId).read();
  return record?.botId === botId ? record.threads : [];
}

// Only these labels and the visible questions and answers reach the panel.
// The frozen excerpt stays in the main process.
export function listSideQuestions(scope) {
  return threadsFor(scope).map(({ id, turns }) => ({
    id, title: turns[0].question.replace(/\s+/g, " ").slice(0, 100), count: turns.length,
  }));
}

export function readSideQuestion(scope, id) {
  const thread = threadsFor(scope).find(item => item.id === id);
  if (!thread) throw changed();
  return thread;
}

// No pending request or partial answer on disk. Recheck the original panel
// under the lock, and never resurrect a thread forgotten in another window.
export async function saveSideTurn(scope, { thread, context, question, answer }, check) {
  const turn = { question: redactText(question), answer: redactText(answer) };
  const saved = await sideStore(scope.conversationId).updateAsync(record => {
    check();
    const next = record ?? { ...scope, threads: [] };
    if (next.botId !== scope.botId) throw changed();
    let item;
    if (thread) {
      item = next.threads.find(other => other.id === thread.id);
      if (!item || item.turns.length !== thread.turns.length) throw changed();
    } else {
      item = { id: randomUUID(), context, turns: [] };
    }
    item.turns.push(turn);
    next.threads = [item, ...next.threads.filter(other => other !== item)];
    if (!validThreads(next.threads)) throw new Error("No room to save this answer. Forget another side question first.");
    return next;
  });
  return saved.threads[0];
}

export async function forgetSideQuestion(scope, thread, check) {
  const store = sideStore(scope.conversationId);
  await store.updateAsync(record => {
    check();
    if (record?.botId !== scope.botId ||
        !record.threads.some(item => item.id === thread.id && item.turns.length === thread.turns.length)) throw changed();
    record.threads = record.threads.filter(item => item.id !== thread.id);
    if (record.threads.length) return record;
    store.remove();
  });
}

// The last saved copy is gone. A damaged copy belongs to the same parent.
export function removeSideQuestions(conversationId) {
  try { sideStore(conversationId).remove(); } catch { /* Session deletion already succeeded. */ }
}
