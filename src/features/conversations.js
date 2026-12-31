// Feature module: find, organize and open the user's conversations (#1542).
// Part of the Lab and tool group of ./gizmo-change.js. The rules are in
// src/desktop/conversation-organizer.js. One approval lists every title and
// change; nothing here deletes. Only an interactive desktop chat can ask.
import { insideElectronMain } from "../launcher-executable.js";
import { gizmoHost } from "../self/host.js";
import { param, toolDefinition } from "./tool-definition.js";

const LIST = "conversations_list";
const CHANGE = "conversations_change";
const OPEN = "conversation_open";
const MAX_CHANGES = 50;
const refused = (error, more = {}) => ({ error, ...more, not_executed: true });
const NOT_HERE = "Conversations can only be organized from a chat in the desktop app, with the user there.";
const reviewed = new WeakMap(); // One call's args: what the user was shown.

function organizer({ chatId, headless, scheduled, subagent } = {}) {
  if (!chatId || scheduled || subagent || (typeof headless === "function" ? headless() : headless)) return null;
  return gizmoHost()?.conversations ?? null;
}

// Runs work, turning a refusal of the organizer's into a result.
const answer = (work, context) => {
  const host = organizer(context);
  if (!host) return refused(NOT_HERE);
  const caught = (error) => { if (error.refused) return refused(error.message); throw error; };
  try {
    const result = work(host);
    return typeof result?.then === "function" ? result.catch(caught) : result;
  } catch (error) { return caught(error); }
};

function assess({ changes } = {}, context) {
  const host = organizer(context);
  if (!host) return { blocked: refused(NOT_HERE) };
  try { host.review(context.chatId, changes); return null; }
  catch (error) {
    if (!error.refused) throw error;
    return { blocked: refused(error.message), ...(error.invalid && { invalid: true }) };
  }
}

function approvalDetail(args, context = {}) {
  const host = organizer(context);
  if (!host) throw new Error(NOT_HERE);
  const review = host.review(context.chatId, args.changes);
  reviewed.set(args, { signal: context.signal, review });
  return {
    effect: {
      kind: "organize_conversations", what: `${review.summary}. The list below names each one.${review.closesTabs ? " Browser tabs of conversations moved to Done close." : ""}`,
      where: `${review.bot}’s conversations`, undo: "Rename, keep or reopen them again in the app.", undoable: "yes", count: review.count,
    },
    approval_text: review.lines.map((line, index) => `${index + 1}. ${line.replaceAll("\n", "\n   ")}`).join("\n"),
  };
}

function change(args, context = {}) {
  const review = reviewed.get(args);
  reviewed.delete(args);
  if (!review || review.signal !== context.signal || !organizer(context)) return refused("These changes need a new approval in an interactive chat.");
  context.signal?.throwIfAborted();
  return answer((host) => host.apply(context.chatId, review.review), context);
}

const changeSchema = { type: "object", additionalProperties: false, required: ["id"], properties: {
  id: param.string("From conversations_list."), title: param.string("New name.", { maxLength: 80 }),
  keep: param.boolean("Keep from automatic cleanup, or stop keeping."), done: param.boolean("true moves it to Done, false reopens it.") } };

export default {
  name: "conversations",
  lab: "self-changes",
  available: () => insideElectronMain(),
  group: { id: "change-gizmo" },
  definitions: [
    toolDefinition(LIST, "This bot's conversations with title, last activity and state.",
      { search: param.string("Words in the title.", { maxLength: 100 }), offset: param.integer("From next_offset.", { minimum: 0 }) }, [], { subagents: false, evidence: false }),
    toolDefinition(CHANGE, "Rename, keep, finish or reopen conversations as the user asked. Put all of them in one call: the user approves the whole list once. Cannot delete.",
      { changes: { type: "array", minItems: 1, maxItems: MAX_CHANGES, items: changeSchema } }, ["changes"], { approval: "always", approvalDetail, subagents: false }),
    toolDefinition(OPEN, "Show the user one conversation when they ask to see it.", { id: param.string("From conversations_list.") }, ["id"], { subagents: false, evidence: false }),
  ],
  readOnly: [LIST, OPEN],
  assess: { [CHANGE]: assess },
  handlers: {
    [LIST]: ({ search, offset } = {}, context) => answer((host) => host.list(context.chatId, { search, offset }), context),
    [CHANGE]: change,
    [OPEN]: ({ id } = {}, context) => answer((host) => host.open(context.chatId, id, { signal: context.signal }), context),
  },
  present: {
    [LIST]: { label: "Listing conversations", target: (args) => args.search ?? "", summary: (result) => (Number.isInteger(result.total) ? `${result.total} found` : "") },
    [CHANGE]: { label: "Organizing conversations", summary: (result) => (result.results ? `${result.results.filter((item) => !item.error).length} changed` : "") },
    [OPEN]: { label: "Opening a conversation", summary: (result) => result.title ?? "" },
  },
};
