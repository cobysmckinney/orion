// Take receipts from the engine, never from prose or a model's citations.
// File paths can be revealed only while this host still owns the actual
// read. A saved record can point to a particular version in Files, never
// supply a path to the renderer.
import { readSkillFile, skillRevision } from "../learning/skill-store.js";
import { memoryCreation } from "../memory.js";
import { rememberLearnedMemoryAsync } from "../learning/memory-undo.js";
import { offerCorrection } from "../learning/corrections.js";
import { correctionKey, holdKnowledge, releaseKnowledge } from "../task-evidence.js";
import { isWorkflowRequest } from "../learning/workflow.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { readSources } from "../subagents/report.js";
import { toolResultState } from "../tool-results.js";
import { partialSource, unavailableSource } from "../source-coverage.js";
import { MAX_REPLY_ITEMS, displayName, documentFormat, sourceUrl, savedReplies, replySummary } from "../reply-records.js";
import { resolveAbsPath, isPrivateConfigFile } from "../paths.js";
import { addOutputs, filesFromResult } from "../conversation-files.js";
import { comparisonSources } from "../artifacts/comparison.js";

const skip = new Set(["update_plan", "load_tools", "task_notes", "mark_done", "ask_user"]);
const documents = new Set(["read_file", "extract_document", "read_document_excerpt", "search_document", "file_info", "view_image", "read_scanned_pages"]);
const namedActions = {
  edit_file: "Edit file", write_file: "Write file", move_path: "Move file", copy_path: "Copy file", delete_path: "Delete file",
  write_document: "Create document", edit_document: "Change document", create_artifact: "Create document", save_artifact: "Save document",
  memory_save: "Save memory", memory_delete: "Delete memory", save_skill: "Save skill", update_skill: "Update skill",
  schedule_task: "Schedule task", watch_event: "Create event trigger", update_scheduled_task: "Update scheduled task", cancel_scheduled_task: "Cancel scheduled task",
  delegate_task: "Delegate to a helper", graph_request: "Microsoft 365 change", notify: "Send notification", run_shell: "Run command",
};

export function startReply(turn) {
  const record = { id: randomUUID(), taskId: turn.taskEvidence.taskId, sentAt: turn.userMessage.sent_at, updates: [],
    reusable: isWorkflowRequest(turn.userMessage.content),
    sources: [], actions: [], downloads: new Map(), locations: new Map(), undos: new WeakMap() };
  for (const file of turn.userMessage.attachments ?? []) {
    // A copied file may be present without its contents having been read.
    addSource(record, "attachment", file.name, "attached", { at: record.sentAt, path: file.path });
  }
  turn.replyRecord = record;
}

function append(record, list, item) {
  if (list.length >= MAX_REPLY_ITEMS) {
    record.more = true;
    const removed = list.shift();
    if (list === record.sources) record.locations.delete(removed);
  }
  list.push(item);
}

function addSource(record, kind, title, access, { at, helper, incomplete, url, path, stamp } = {}) {
  const label = displayName(title);
  if (!label) return;
  const source = { kind, label, access, at: at ?? new Date().toISOString(),
    ...(url && { url }), ...(stamp && { stamp }), ...(helper && { helper }), ...(incomplete && { incomplete }) };
  const previous = record.sources.find(item => item.kind === kind && item.label === label && item.url === url &&
    item.helper === source.helper && item.access === access && item.incomplete === source.incomplete &&
    (!path || record.locations.get(item) === path));
  if (previous) { previous.at = source.at; if (stamp) previous.stamp = stamp; return; }
  append(record, record.sources, source);
  if (path) record.locations.set(source, path);
}

function webSource(record, href, access, fields) {
  const url = sourceUrl(href);
  // A redacted link is useful for display, but revisiting a site's home
  // page in place of the original source could silently change the answer.
  if (!url || new URL(href).href.split("#", 1)[0] !== url) record.redactedWebSource = true;
  addSource(record, "web", url ? new URL(url).host : "Website", access, { ...fields, url: url || undefined });
}

function connectionLabel({ name, args }) {
  if (name === "graph_request") {
    const path = String(args.path ?? "");
    if (/(?:^|\/)(?:calendar\w*|events)\b/i.test(path)) return "Outlook Calendar";
    if (/(?:^|\/)(?:messages|mailfolders)\b/i.test(path)) return "Outlook mail";
    if (/(?:^|\/)drive/i.test(path)) return "OneDrive";
    return "Microsoft 365";
  }
  if (args.app === "google") {
    const service = String(args.action).split("_")[0];
    return ({ gmail: "Gmail", calendar: "Google Calendar", drive: "Google Drive", sheets: "Google Sheets",
      docs: "Google Docs", slides: "Google Slides", tasks: "Google Tasks" })[service] ?? "Google Workspace";
  }
  return /^[a-z][a-z0-9-]{0,30}$/.test(args.app) ? args.app : "Connected app";
}

function sourceFromCall(record, tool, result, failed, fields, readOnly) {
  const { name, args = {} } = tool;
  failed ||= unavailableSource(result);
  const incomplete = partialSource(result) || partialSource(result.data) || partialSource(result.page) ||
    partialSource(result.body) || result.page_note || result.offset > 0 ||
    (name === "read_document_excerpt" && (result.start > 1 || args.offset > 0)) ||
    (Array.isArray(result.matches) && result.total_matches > result.matches.length) ||
    (Array.isArray(result.data?.responses) && result.data.responses.some(row => unavailableSource(row) || partialSource(row?.body)));
  const details = { ...fields, incomplete: !failed && Boolean(incomplete) };
  const access = failed ? "unavailable" : "read";
  if (name === "web_search") {
    addSource(record, "search", "Web search", failed ? "unavailable" : "searched", details);
    return;
  }
  if (name === "browser") {
    const op = args.operation;
    const read = ["read", "snapshot"].includes(op) || typeof result.page?.content === "string";
    if (read || ["open", "navigate", "reload", "back", "forward"].includes(op)) {
      webSource(record, result.url ?? result.page?.url ?? args.url, failed ? "unavailable" : read ? "read" : "opened", details);
    }
    return;
  }
  if (name === "web_fetch" || documents.has(name)) {
    const refs = failed ? [] : readSources(tool, result, record.downloads);
    while (record.downloads.size > MAX_REPLY_ITEMS * 2) record.downloads.delete(record.downloads.keys().next().value);
    if (name === "web_fetch") {
      webSource(record, result.final_url ?? result.url ?? args.url, failed ? "unavailable" : refs.length ? "read" : "opened", details);
      return;
    }
    const searched = name === "search_document" || (name === "extract_document" && typeof result.query === "string");
    for (const ref of refs) if (/^https?:\/\//i.test(ref)) webSource(record, ref, searched ? "searched" : "read", details);
    const location = result.path ?? args.path ?? args.filename;
    if (typeof location !== "string" || !location) return;
    const mode = failed ? "unavailable" : searched ? "searched" : name === "file_info" ? "metadata" :
      refs.length || name === "view_image" ? "read" : "opened";
    // Never give a path from an unavailable operation to Show in folder.
    const path = !failed && !isPrivateConfigFile(location) ? resolveAbsPath(location) : null;
    addSource(record, "document", basename(location).slice(0, 120), mode, { ...details, path });
  } else if (name === "memory_search") {
    if (failed || !result.memories?.length) addSource(record, "search", "Saved memories", failed ? "unavailable" : "searched", details);
    if (!failed && Array.isArray(result.memories)) for (const memory of result.memories.slice(0, 25)) {
      addSource(record, "memory", memory.name, "read", { ...details, incomplete: memory.content_truncated === true });
    }
  } else if (name === "session_search" || name === "session_read") {
    addSource(record, "history", "Conversation history", failed ? "unavailable" : name === "session_search" ? "searched" : "read", details);
  } else if (name === "update_skill" && readOnly) {
    addSource(record, "skill", args.name, access, details);
  } else if (name === "use_skill") {
    addSource(record, "skill", args.name, failed ? "unavailable" : "loaded", details);
  } else if (name === "app_read" || (name === "graph_request" && readOnly)) {
    const unavailable = failed || result.status >= 400 || result.ok === false || result.sign_in_required || result.missing_permission;
    addSource(record, "app", connectionLabel(tool), unavailable ? "unavailable" : /search/.test(args.action) ? "searched" : access, details);
  }
}

function actionState(tool, result, failed, readOnly) {
  if (toolResultState(result, tool) === "outcome_unknown") return "unknown";
  if (["denied", "blocked", "skipped"].includes(result.approval_status)) return result.approval_status;
  if (result.denied) {
    if (/user denied/i.test(result.error)) return "denied";
    return /rule|policy|administrator/i.test(result.error) ? "blocked" : "skipped";
  }
  if (result.not_executed) return "skipped";
  // A stopped helper is incomplete, not failed, whatever it left undone.
  if (result.action === "agent_report" && result.status === "stopped") return "partial";
  if (failed || result.status === "failed") return "failed";
  if (["unchanged", "notebook_unchanged", "skill_unchanged", "memory_unchanged"].includes(result.action)) return "unchanged";
  if (result.status === "partial" || result.status === "blocked") return "partial";
  return readOnly ? "completed" : "submitted";
}

function actionLabel({ name, args = {} }, result) {
  if (name === "memory_save" && result.action === "memory_suggested") return "Suggest a memory";
  if (name === "bot_notebook" && result.action === "notebook_suggested") return "Suggest a notebook change";
  if (name === "update_skill" && result.action === "skill_suggested") return "Suggest a skill change";
  if (name === "browser") return "Browser · " + (/^[a-z_]{1,32}$/.test(args.operation) ? args.operation.replaceAll("_", " ") : "action");
  const label = result.action === "file_created" ? "Create file" : namedActions[name] ?? name.replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
  // A connector or custom tool can call any returned value “path” or
  // “destination”. Only show a leaf from a known local file result.
  const file = ["memory_save", "memory_delete", "save_skill", "update_skill"].includes(name) ? result.name :
    ["edit_file", "write_file", "move_path", "copy_path", "delete_path", "make_directory", "write_document", "edit_document",
      "create_artifact", "save_artifact", "web_fetch"].includes(name) ? result.destination ?? result.saved_path ?? result.path : null;
  const target = typeof file === "string" ? displayName(basename(file), 90) : "";
  return target ? label + " · " + target : label;
}

// Called before bounding clones the host result. Older sessions and tools
// without a verifiable restore point remain inspectable, with no Undo.
export function captureUndo(turn, tool, raw) {
  const record = turn.current?.turn?.replyRecord;
  if (!record || turn.agent?.name?.startsWith("@") || tool.name !== "memory_save") return;
  const saved = memoryCreation(raw);
  if (!saved) return;
  return rememberLearnedMemoryAsync(saved).then(version => {
    record.undos.set(tool, { library: "memory", name: saved.name, version });
  }).catch(() => { /* Saving succeeded even if undo storage was unavailable. */ });
}

export function observeCall(ctx, turn, tool, result, failed, readOnly) {
  const record = turn.current?.turn?.replyRecord;
  if (!record || !result || skip.has(tool.name) || turn.agent?.name?.startsWith("@")) return;
  failed ||= readOnly && unavailableSource(result);
  const fields = { at: new Date().toISOString(), ...(turn.agent && { helper: true }) };
  if (!failed) ctx.outputFiles = addOutputs(ctx.outputFiles, filesFromResult(result, tool.name ?? ""), record.id, Date.parse(fields.at));
  if (!result.not_executed && !result.denied) sourceFromCall(record, tool, result, failed, fields, readOnly);
  const id = ctx.actionIds.get(tool);
  if (!readOnly || failed || ["delegate_task", "browser", "save_skill"].includes(tool.name) || result.saved_path) {
    const wroteSkill = tool.name === "save_skill" && result.action === "skill_saved" ||
      tool.name === "update_skill" && result.action === "skill_updated";
    const recorded = wroteSkill || ["memory_created", "memory_updated", "memory_deleted", "memory_suggested",
      "notebook_suggested", "skill_suggested"].includes(result.action);
    let state = actionState(tool, result, failed, readOnly || recorded || tool.name === "delegate_task");
    const format = documentFormat(tool.name, result.format ?? result.type);
    // Only the built-in writers' own read-back checks can attest to a
    // generated file. Opening a preview alone says nothing about the bytes.
    const checked = format && state === "submitted" && (["write_document", "edit_document"].includes(tool.name)
      ? result.read_back?.same_text === true &&
        ["document_created", "document_replaced", "document_edited_copy", "document_edited"].includes(result.action)
      : result.same_bytes === true && ["artifact_created", "artifact_updated"].includes(result.action));
    if (checked) {
      state = "verified";
      if (typeof result.path === "string" && !isPrivateConfigFile(result.path)) {
        addSource(record, "document", basename(result.path), "verified", { ...fields, path: resolveAbsPath(result.path) });
      }
    }
    const undo = tool.name === "edit_file" && ["file_overwritten", "modified"].includes(result.action) ? "edit"
      : tool.name === "move_path" && result.action === "moved" ? "move" : null;
    append(record, record.actions, { ...fields, tool: tool.name, label: actionLabel(tool, result), state,
      ...(format && { format }), ...(checked && { verifiedAt: fields.at }),
      ...(id && !/^(blocked|running):/.test(id) && { id }), ...(undo && id && { undo }),
      ...record.undos.get(tool), ...(wroteSkill && skillUndo(result, tool.name === "update_skill" ? tool.args.content : undefined)) });
  }
}

function skillUndo({ name, version }, expectedText) {
  try {
    const file = readSkillFile(name);
    if (expectedText !== undefined && file?.body.trim() !== expectedText.replace(/\r\n?/g, "\n").trim()) return {};
    if (version && file?.meta?.version === version) return { library: "skill", name, version, revision: skillRevision(file) };
  } catch { /* An unavailable version has no undo. */ }
  return {};
}

// A curator summary describes a separate review, never a save by this reply.
const learnedTools = new Map([["skill", "save_skill"], ["notebook", "bot_notebook"], ["memory", "memory_save"]]);
export function learnedAction(learned, corrective = false) {
  if (learned?.status !== "applied") return null;
  const { kind, name, version } = learned;
  const tool = learnedTools.get(kind);
  if (!tool) return null;
  const label = displayName(name, 64);
  const undo = kind === "skill" ? skillUndo(learned) : kind === "memory" && ["created", "updated"].includes(learned.action) &&
    Number.isSafeInteger(version) ? { library: kind, name, version } : {};
  return { tool,
    label: "Saved " + kind + (label ? " · " + label : ""), at: new Date().toISOString(), state: "completed",
    ...(corrective && { corrective: true }), ...undo };
}

// A late save or undo must update the specific reply that produced it.
// The library change has committed independently of the chat checkpoint.
export function changeReply(ctx, id, { correction, learned, undone, action }) {
  const prior = ctx.replyRecords.find(item => item.id === id);
  if (!prior || ctx.closed) return false;
  const reply = { ...prior, actions: prior.actions.map(item => ({ ...item })) };
  if (correction) reply.correction = correction;
  if (correction === "saved") releaseKnowledge(ctx, correctionKey(id));
  if (correction === "dismissed") holdKnowledge(ctx, correctionKey(id));
  if (undone) {
    // A later turn may have checkpointed and rebound the receipt while
    // Undo waited for the library lock. Match the reviewed change itself.
    const target = reply.actions.find(item => item.at === undone.at && item.library === undone.library &&
      item.name === undone.name && item.version === undone.version && item.revision === undone.revision);
    if (target) {
      target.undoneAt = new Date().toISOString();
      if (target.library) holdKnowledge(ctx, correctionKey(id));
    }
  }
  if (action) append(reply, reply.actions, action);
  const saved = learnedAction(learned, correction === "saved");
  if (saved) append(reply, reply.actions, saved);
  ctx.replyRecords = savedReplies(ctx.replyRecords.map(item => item === prior ? reply : item));
  const updated = ctx.replyRecords.find(item => item.id === id);
  if (updated) ctx.ui.replyChanged?.(replySummary(updated));
  return !!updated && (ctx.operation !== null || !!ctx.persistConversation());
}

// Called only for the final request that will be sent, after any fitting.
// A candidate from a discarded compaction pass is not evidence of recall.
export function observeRequest(turn) {
  const record = turn.replyRecord;
  if (!record) return;
  for (const [name, stamp] of turn.sentMemories ?? []) addSource(record, "memory", name, "recalled", { stamp });
  for (const name of turn.sentSkills ?? []) addSource(record, "skill", name, "loaded");
}

function reconcile(record, evidence) {
  const seen = new Map();
  for (const task of evidence.records()) {
    for (const action of [...task.actions, ...task.archived]) seen.set(action.id, action);
  }
  for (const action of record.actions) {
    const found = seen.get(action.id);
    if (found?.approvalStatus && ["denied", "blocked", "skipped"].includes(found.approvalStatus)) action.state = found.approvalStatus;
    if (found?.state === "outcome_unknown") action.state = "unknown";
    const verified = verifiedTime(found);
    if (verified) {
      action.state = "verified";
      action.verifiedAt = verified;
      if (found.target) addSource(record, "document", basename(found.target), "verified", { at: verified });
    }
  }
  return seen;
}

function verifiedTime(action) {
  return action?.verifiedAt ?? (action?.state === "verified" ? action.verification?.observation?.observedAt : null);
}

// A read on a resumed task can verify a write from before the pause.
// Update only the original action. The read belongs to the later reply.
function laterChecks(ctx, record, seen) {
  const changed = new Set();
  if (!seen.size) return changed;
  ctx.replyRecords = ctx.replyRecords.map(reply => {
    if (reply.taskId !== record.taskId) return reply;
    const actions = reply.actions.map(action => {
      if (!action.id || action.state !== "submitted" || action.undoneAt) return action;
      const found = seen.get(action.id);
      const verifiedAt = verifiedTime(found);
      if (!verifiedAt || found.name !== action.tool || verifiedAt < action.at) return action;
      changed.add(reply.id);
      return { ...action, state: "verified", verifiedAt };
    });
    return changed.has(reply.id) ? { ...reply, actions } : reply;
  });
  return changed;
}

// The same boundary that records unconfirmed tool calls in the model
// history also records them for the person reopening the conversation.
// Never let a snapshot mutate the live turn or replace a finished reply.
export function recoveryReplies(ctx, pending = []) {
  const record = ctx.operation?.turn?.replyRecord;
  if (!record || record.outcome || !(record.sources.length || record.actions.length || pending.length)) return ctx.replyRecords;
  try {
    const copy = { ...record, sources: record.sources.map(item => ({ ...item })),
      actions: record.actions.map(item => ({ ...item })), locations: new Map(), outcome: "Interrupted" };
    reconcile(copy, ctx.activeTaskEvidence);
    const at = new Date().toISOString();
    for (const tool of pending.slice(0, MAX_REPLY_ITEMS)) {
      if (skip.has(tool.name)) continue;
      append(copy, copy.actions, { tool: tool.name, label: actionLabel(tool, {}), state: "unknown", at });
    }
    if (pending.length > MAX_REPLY_ITEMS) copy.more = true;
    return savedReplies([...ctx.replyRecords, copy]);
  } catch { return ctx.replyRecords; }
}

export function finishReplyRecord(ctx, current, outcome) {
  const record = current.turn?.replyRecord;
  if (!record) return null;
  const seen = reconcile(record, ctx.activeTaskEvidence);
  // A basename is not a file identity. Link the exact file observed here
  // to its version in this conversation only, never to a later overwrite.
  const artifacts = ctx.featureStates?.artifacts?.items;
  if (artifacts?.length) for (const [source, path] of record.locations) {
    if (source.kind !== "document") continue;
    const file = artifacts.find(item => item.path === path && item.updatedAt <= Date.parse(source.at));
    if (file) Object.assign(source, { artifactId: file.id, version: file.version, updatedAt: file.updatedAt });
  }
  const changed = laterChecks(ctx, record, seen);
  record.outcome = outcome;
  if (!current.comparison && !record.redactedWebSource && comparisonSources(record)) {
    record.comparisonOwner = ctx.featureStates?.bots?.botId ?? null;
    record.comparisonConversationId = ctx.conversationId;
  }
  try {
    for (const disputed of offerCorrection(ctx, current.turn, record) ?? []) changed.add(disputed);
  }
  catch { /* A locked library must not lose the host's record. */ }
  const replies = savedReplies([...ctx.replyRecords, record]);
  const last = replies.at(-1);
  if (last?.id !== record.id) return null;
  ctx.replyRecords = replies;
  for (const reply of replies) if (changed.has(reply.id)) ctx.ui.replyChanged?.(replySummary(reply));
  if (record.locations.size) {
    const paths = new Map();
    for (const [source, path] of record.locations) {
      const index = record.sources.indexOf(source);
      if (index >= 0 && last.sources[index]?.label === source.label) paths.set(index, path);
    }
    ctx.sourceLocations.set(record.id, paths);
  }
  for (const id of ctx.sourceLocations.keys()) if (!replies.some(reply => reply.id === id)) ctx.sourceLocations.delete(id);
  return replySummary(last);
}
