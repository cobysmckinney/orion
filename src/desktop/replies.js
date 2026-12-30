// Receipts are addressed only inside the conversation the user is viewing.
// Imported metadata cannot select another library or name a file to reveal.
import { basename } from "node:path";
import { isKnowledgeWrite } from "../task-evidence.js";
import { safeDirection } from "../learning/corrections.js";
import { draftWorkflow, prepareWorkflow, workflowSource } from "../learning/workflow.js";
import { repeatDraft } from "./repeat-draft.js";
import { attachmentName } from "../agent/history-view.js";
import { readBundledSkills } from "../extensions.js";
import { availableMemoryUndos } from "../learning/memory-undo.js";
import { readSkillFile, skillMatches, saveSkillTextAsync } from "../learning/skill-store.js";
import { readLearningConfig } from "../learning/state.js";
import { correctionActions, correctionView } from "./corrections.js";
import { openWorkActions } from "./open-work.js";
import { savedAttachmentPath } from "../attachment-path.js";
import { requireArtifactFile } from "./artifact-files.js";
import { forBot } from "./data.js";
import { listMemories, memoryRevision } from "../memory.js";

// shown: false is for work that already started there and can go on while
// the user looks at another conversation.
export function activeReply(chats, chatId, id, { shown = true } = {}) {
  const chat = chats.get(chatId);
  if ((shown && chats.activeChatId !== chatId) || !chat.agent?.ready || chat.closing) throw new Error("Reopen this conversation to see its details.");
  const state = chat.agent.sessionSnapshot();
  const reply = state.replyRecords?.find(item => item.id === id);
  if (!reply) throw new Error("Details for this reply are no longer available.");
  return { chat, agent: chat.agent, owner: chat.botId ?? null, state, reply };
}

function sourcePath({ agent, state, reply }, index) {
  const item = reply.sources[index];
  if (item?.kind === "document") return item.artifactId ? null : agent.replyLocation(reply.id, index);
  if (item?.kind !== "attachment") return null;
  const path = agent.replyLocation(reply.id, index);
  if (path) return savedAttachmentPath({ path });
  const message = state.messages.findLast(message => message.role === "user" && message.sent_at === reply.sentAt);
  const files = message?.attachments?.filter(file => file.name === item.label);
  if (files?.length === 1) return savedAttachmentPath(files[0]);
  return null;
}

// Only the final, separately marked preference in the exact skill revision
// the user reviewed can inform a workflow. Never import the rest of a skill.
function currentSkillPreference(action) {
  try {
    const file = readSkillFile(action.name);
    if (!file || file.meta?.source || !action.revision || !skillMatches(file, action)) return "";
    const parts = file.body.trimEnd().split(/^## User preference[ \t]*\r?$/m);
    return parts.length > 1 ? parts.at(-1).trim() : "";
  } catch { return ""; }
}

// Generated preference IDs stay stable for undo. They are not useful
// labels, especially after the user has removed the underlying memory.
const preference = name => /^preference-[a-f0-9-]{36}$/.test(name);

function details(current) {
  const { owner, reply } = current;
  const hasMemoryUndo = reply.actions.some(action => action.library === "memory");
  const memories = hasMemoryUndo || reply.sources.some(item => item.kind === "memory")
    ? forBot(() => new Map(listMemories().map(value => [value.name, value])))(owner) : null;
  const actions = forBot(() => {
    const versions = hasMemoryUndo ? availableMemoryUndos(memories) : null;
    return reply.actions.map(action => {
      if (action.library === "memory" && preference(action.name)) action = { ...action, label: "Saved preference for this bot" };
      if (!action.library || action.undoneAt) return action;
      let available = false;
      try {
        available = action.library === "memory" ? versions.get(action.name) === action.version :
          !!action.revision && skillMatches(readSkillFile(action.name), action);
      } catch { /* Keep the receipt even when the library is unavailable. */ }
      return { ...action, available };
    });
  })(owner);
  const sources = reply.sources.map((source, index) => {
    if (source.kind === "memory") {
      const memory = memories.get(source.label);
      const { stamp, ...row } = source;
      if (preference(row.label)) row.title = "Saved preference";
      if (memory?.status !== "active") return row;
      const revision = memoryRevision(memory);
      const excluded = memory.auto_recall === "off";
      // Resolve an unchanged, short preference on demand. Never keep a
      // second copy in the reply, or show later text as earlier evidence.
      const changed = stamp ? stamp !== revision : Date.parse(memory.updated) > Date.parse(source.at);
      const preview = stamp && !changed && !excluded && memory.type === "preference" &&
        memory.content?.length <= 180 && safeDirection(memory.content) ? memory.content : "";
      return { ...row, revision, excluded, ...(changed && !excluded && { changed }), ...(preview && { preview }) };
    }
    if (source.kind === "document" && source.artifactId) {
      const { artifactId, version, updatedAt, ...visible } = source;
      const file = current.agent.featureAction("artifactRecord", artifactId);
      if (file && basename(file.path) === source.label && file.version === version && file.updatedAt === updatedAt) {
        return { ...visible, file: { artifactId, version, at: updatedAt } };
      }
      return { ...visible, superseded: true };
    }
    if (sourcePath(current, index)) return { ...source, reveal: true };
    return source;
  });
  const review = current.state.knowledgeHolds?.length && actions.some(action =>
    isKnowledgeWrite(action.tool) && (action.undoneAt || ["denied", "blocked"].includes(action.state)));
  return { id: reply.id, owner, sources, actions, more: !!reply.more, ...(review && { learningPaused: true }) };
}

export function installReplyHandlers({ handle, chats, reveal }) {
  const work = openWorkActions(chats, activeReply);
  handle('chats:open-work', work.list);
  handle('chats:work-suggestions', work.suggestions);
  handle('chats:add-work', work.add);
  handle('chats:change-work', work.change);
  const corrections = correctionActions((chatId, id) => activeReply(chats, chatId, id));
  handle('chats:correction', (chatId, id) => correctionView(activeReply(chats, chatId, id)));
  handle('chats:decide-correction', corrections.decide);
  handle('chats:undo-learning', corrections.undo);
  handle('chats:workflow', (chatId, id) => {
    const current = activeReply(chats, chatId, id);
    const source = workflowSource(current);
    const files = source.message?.attachments ?? [];
    const original = repeatDraft({ text: source.message?.content, attachmentNames: files.map(attachmentName), attached: files.length > 0 });
    return forBot(() => ({ fields: draftWorkflow(current, listMemories(), currentSkillPreference, source), owner: current.owner,
      original, canLearn: readLearningConfig().mode !== "off" }))(current.owner);
  });
  handle('chats:prepare-workflow', async (chatId, id, destination, fields) => {
    const current = activeReply(chats, chatId, id);
    const { agent, owner } = current;
    const { conversationId } = agent;
    const creating = destination === "skill";
    const draft = prepareWorkflow(fields, creating ? readBundledSkills().map(skill => skill.name) : []);
    const check = () => {
      const latest = activeReply(chats, chatId, id);
      if (latest.agent !== agent || agent.conversationId !== conversationId || latest.owner !== owner ||
          latest.reply.feedback || latest.reply.outcome !== current.reply.outcome) throw new Error("This conversation changed. Reopen the workflow.");
      if (creating && readLearningConfig().mode === "off") throw new Error("Learning is off. The skill was not saved.");
    };
    // Recheck eligibility even for direct IPC calls. Never regenerate the
    // reviewed instructions from a later snapshot or another bot's library.
    workflowSource(current);
    check();
    if (!creating) return { ...draft, owner, saved: false };
    const saved = await forBot(() => saveSkillTextAsync({ name: draft.slug, description: draft.description,
      body: draft.instructions, sessionId: conversationId, mode: "create" }, check))(owner);
    const recorded = agent.conversationId === conversationId && agent.changeReply(id, {
      learned: { ...saved, status: "applied", kind: "skill" },
    });
    return { saved: true, recorded, name: saved.name, owner };
  });
  handle('chats:reply', (chatId, id) => details(activeReply(chats, chatId, id)));
  handle('chats:reveal-source', async (chatId, id, index) => {
    const current = activeReply(chats, chatId, id);
    const path = sourcePath(current, index);
    if (!path) throw new Error("This file is no longer available here.");
    await requireArtifactFile(path);
    const latest = activeReply(chats, chatId, id);
    if (latest.agent !== current.agent || path !== sourcePath(latest, index)) throw new Error("This conversation changed.");
    reveal(path);
    return true;
  });
}
