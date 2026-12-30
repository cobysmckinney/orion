// Learning-loop data and actions for Skills, Memory and the chat's
// "learned" notices. Every argument from the renderer is validated here.
import { readUserSkillFiles, skillLoadFailuresView } from '../extensions.js';
import { readLearningConfig, listSuggestions } from '../learning/state.js';
import { skillHistory, undoSkillChange, restoreSkillVersion, listArchivedSkills, restoreArchivedSkill, archiveSkill, SKILL_FILE_NAME, ARCHIVED_SKILL_ID } from '../learning/skill-store.js';
import { approveSuggestion, rejectSuggestion, curationInputs } from '../learning/apply.js';
import { renderSkillBody } from '../learning/skill-file.js';
import { boundedDiff } from '../core/line-diff.js';
import { skillSource, editSkill, suggestionProposal, approveEditedSuggestion } from '../learning/skill-edit.js';
import { recordDiagnostic } from '../diagnostics.js';
import { findBot, notebookInfo } from '../bots.js';
import { botKnowledge } from '../bot-knowledge.js';
import { inheritedLastDay, listMemories, memoryRevision } from '../memory.js';

const checkName = name => {
  if (typeof name !== 'string' || !SKILL_FILE_NAME.test(name)) throw new Error('Invalid skill name.');
  return name;
};
const checkVersion = version => {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid version.');
  return version;
};
const SUGGESTION_ID = /^s-[0-9a-f-]{1,40}$/;
// The most a skill file may hold. What an edit may contain is decided in
// src/learning/skill-edit.js; this only bounds what is accepted over IPC.
const MAX_EDIT_CHARS = 32_000;
const checkText = text => {
  if (typeof text !== 'string' || text.length > MAX_EDIT_CHARS) throw new Error('Invalid skill text.');
  return text;
};

// A suggested skill (new, update or merge) as the text an approval would
// save, with a line diff against the skill it would change (empty for a new
// skill). The user may edit that text before approving.
function proposalFields(item) {
  let proposal = null;
  try { proposal = suggestionProposal(item); } catch { /* listed without a diff */ }
  return proposal ? { preview: proposal.text, diff: proposal.diff, revision: proposal.revision, editable: true } : {};
}

const memoryScope = memory => ({
  ...(memory?.project && { project: memory.project }),
  ...(memory?.application && { application: memory.application }),
});

// Keep the tail of long procedures visible. Show both versions in full if
// finding an exact match for every line would require too large a table.
function comparisonDiff(before, after) {
  const lines = text => text ? text.split(/\r?\n/) : [];
  return boundedDiff(lines(before), lines(after), 600 * 600, { showReplacement: true })
    .map(step => step.join(' ')).join('\n');
}

function curationView(item, base) {
  const merge = item.kind === 'merge';
  const name = merge ? item.into : item.name;
  const title = merge ? `Merge into ${name} and archive ${item.from.join(', ')}` : `Archive ${name}`;
  const proposal = { ...base, name, title };
  let files;
  try { files = curationInputs(item); } catch { /* An unreadable original also blocks approval. */ }
  if (!files) return { ...proposal, stale: true };
  const preview = merge ? renderSkillBody({ ...item.skill, name }) : files[0].body;
  const inputs = files.map(({ name, body, meta }, index) => ({
    name, uses: meta.uses, lastUsed: meta.last_used, updated: meta.updated || meta.created,
    ...(merge && index > 0 && { diff: comparisonDiff(body, preview) }),
  }));
  return { ...proposal, inputs, preview, ...(merge && {
    editable: true, revision: item.expected[name].revision, diff: comparisonDiff(files[0].body, preview),
  }) };
}

function suggestionView(item, memories) {
  const base = { id: item.id, kind: item.kind, createdAt: item.createdAt, reason: String(item.reason ?? '').slice(0, 300) };
  if (item.kind === 'notebook') {
    const bot = item.botId && item.botId === botKnowledge().id && findBot(item.botId);
    const proposal = { ...base, name: bot?.name ?? 'Notebook', title: 'Replace this bot’s notebook with the proposed standing instructions.',
      preview: item.notebook, notebookRevision: item.expectedNotebookRevision };
    const original = bot && notebookInfo(bot.id);
    if (!original || original.revision !== item.expectedNotebookRevision || typeof item.notebook !== 'string') {
      return { ...proposal, stale: true };
    }
    return { ...proposal, diff: comparisonDiff(original.text, item.notebook) };
  }
  if (item.kind === 'memory') {
    const { name = '', description: title = '', content: preview = '', replaces, valid_through: validThrough } = item.memory ?? {};
    const proposal = { ...base, name, title, preview, ...memoryScope(item.memory), ...(validThrough !== undefined && { validThrough }) };
    if (!replaces) return proposal;
    const original = memories.get(replaces);
    const revision = original && memoryRevision(original);
    if (original?.status !== 'active' || (item.expectedMemoryRevision !== undefined && revision !== item.expectedMemoryRevision)) {
      return { ...proposal, replaces, stale: true };
    }
    // Read the full comparison from this bot's library. Never copy the
    // original into the queue or substitute a later edit into the preview.
    const prior = { ...memoryScope(original), ...(original.valid_through !== undefined && { validThrough: original.valid_through }) };
    const kept = inheritedLastDay(original, preview);
    const inherited = { ...memoryScope(original), ...(kept !== undefined && { validThrough: kept }) };
    return { ...(replaces === name && inherited), ...proposal, replaces, revision,
      previous: { description: original.description, content: original.content, ...prior } };
  }
  if (item.kind === 'archive' || item.kind === 'merge') return curationView(item, base);
  const fields = proposalFields(item);
  const stale = item.expectedSkillRevision !== undefined && fields.revision !== item.expectedSkillRevision;
  return { ...base, mode: item.mode, name: item.skill?.name ?? '', title: item.skill?.description ?? '',
    ...fields, ...(stale && { stale: true }) };
}

// The queue as the Learning pages show it. A damaged queue was set aside by
// the store layer; one that cannot be read at all (held by another program)
// shows as empty and is left as it is.
function viewedSuggestions() {
  try { return listSuggestions(); } catch { return []; }
}

export function learningView() {
  const config = readLearningConfig();
  // Another bot’s notebook never belongs in this queue. Leave it out.
  const queued = viewedSuggestions().filter(item => item.kind !== 'notebook' || (item.botId && item.botId === botKnowledge().id));
  const memories = queued.some(item => item.kind === 'memory' && item.memory?.replaces)
    ? new Map(listMemories().map(item => [item.name, item])) : null;
  const suggestions = queued.map(item => suggestionView(item, memories));
  return {
    mode: config.mode, dailyLimit: config.dailyLimit,
    // One queue per owner. Memory keeps its filtered view of the same decisions.
    suggestions, memorySuggestions: suggestions.filter(item => item.kind === 'memory'),
    // One row per archived copy. name is the copy's id ("<skill>" or "<skill>.<number>"): what unarchive takes.
    archived: listArchivedSkills().map(({ id, description }) => ({ name: id, description })),
    // Files in the skills folder that did not load: { file, reason }, never their text.
    skillWarnings: skillLoadFailuresView(readUserSkillFiles().failures),
  };
}

export function historyView(name) {
  return skillHistory(checkName(name)).map(({ version, current, updated, text, diff }) => ({ version, current, updated, text, diff }));
}

export function undoFromDesktop(name, version = null) {
  const result = undoSkillChange(checkName(name), version === null ? undefined : checkVersion(version));
  recordDiagnostic('learning_undo', { action: result.action });
  return result;
}

export function restoreVersionFromDesktop(name, version) {
  return restoreSkillVersion(checkName(name), checkVersion(version));
}

// The Markdown the Skills page editor opens. version is what an edit replaces.
export function sourceFromDesktop(name) {
  const { version, text, revision } = skillSource(checkName(name));
  return { name, version, text, revision };
}

// Saves an edit from the Skills page as the skill's next version. version is
// the one the editor opened: an edit never silently replaces a newer one.
export function editFromDesktop(name, text, version, revision) {
  const result = editSkill({ name: checkName(name), text: checkText(text), version: checkVersion(version), revision });
  recordDiagnostic('learning_edit', { action: result.action });
  return result;
}

export function archiveFromDesktop(name, version) {
  if (version === undefined) return archiveSkill(checkName(name));
  const expected = checkVersion(version);
  const result = archiveSkill(checkName(name), { when: current => current?.meta?.version === expected });
  if (result.action === 'skipped') throw new Error(`${name} changed since then. Reopen Skills to review it.`);
  return result;
}
export function unarchiveFromDesktop(id) {
  if (typeof id !== 'string' || !ARCHIVED_SKILL_ID.test(id)) throw new Error('Invalid skill name.');
  return restoreArchivedSkill(id);
}

// text: the suggested skill as the user edited it ("Edit, then approve").
export function suggestionFromDesktop(id, decision, text = null, revision, validThrough) {
  if (typeof id !== 'string' || !SUGGESTION_ID.test(id)) throw new Error('Invalid suggestion.');
  if (validThrough !== undefined && (decision !== 'approve' || text !== null)) throw new Error('Invalid suggestion.');
  if (decision === 'reject') { rejectSuggestion(id); return learningView(); }
  if (decision !== 'approve') throw new Error('Choose approve or reject.');
  const result = text === null ? approveSuggestion(id, revision, validThrough) : approveEditedSuggestion(id, checkText(text), revision);
  recordDiagnostic('learning_suggestion', { decision: text === null ? decision : 'approve_edited', outcome: result.status });
  // Not applied: the suggestion is kept, so say what stands in the way.
  if (result.status !== 'applied') {
    throw new Error(`Gizmo could not apply it (${(result.reasons ?? []).join(', ')}). The suggestion is still listed.${result.error ? ` ${result.error}` : ''}`);
  }
  return result.warning ? { ...learningView(), warning: result.warning } : learningView();
}
