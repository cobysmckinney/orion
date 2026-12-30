// Turns a validated reflection proposal into a change: dedupes against
// existing skills, runs the safety checks, then writes the skill (auto mode)
// or queues it for review (suggest mode).
import { saveMemory, listMemories, memoryRevision } from "../memory.js";
import { validMemoryDate } from "../memory-validity.js";
import { readBundledSkills } from "../extensions.js";
import { checkSkillSafety, checkMemorySafety } from "./safety.js";
import { saveLearnedSkill, readSkillFile, archiveSkill, skillMatches, skillSnapshot, lastActivity, SKILL_FILE_NAME } from "./skill-store.js";
import { reflectedSkillText } from "./digest.js";
import { queueSuggestion, findSuggestion, takeSuggestion, sameMemoryFact } from "./state.js";
import { rememberLearnedMemory } from "./memory-undo.js";
import { botKnowledge } from "../bot-knowledge.js";
import { writeNotebook } from "../bots.js";

const STOP_WORDS = new Set(["a", "an", "and", "the", "to", "of", "for", "in", "on", "with", "or", "use", "when", "it", "is", "by", "from", "this", "that", "your", "my"]);
const tokens = (text) => new Set(String(text ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1 && !STOP_WORDS.has(word)));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

// 0..1: mostly the name, partly the one-line description.
export function skillSimilarity(a, b) {
  if (a.name.toLowerCase() === b.name.toLowerCase()) return 1;
  return 0.6 * jaccard(tokens(a.name.replace(/[-_]/g, " ")), tokens(b.name.replace(/[-_]/g, " "))) +
    0.4 * jaccard(tokens(a.description), tokens(b.description));
}

export const SIMILAR_THRESHOLD = 0.5;

export function mostSimilar(skill, skills) {
  let best = null;
  for (const candidate of skills) {
    const score = skillSimilarity(skill, candidate);
    if (score >= SIMILAR_THRESHOLD && (!best || score > best.score)) best = { skill: candidate, score };
  }
  return best;
}

const builtInNames = () => readBundledSkills().map((skill) => skill.name);

// Decides create vs update for a proposal against the current skills.
// Returns { mode: "create"|"update", skill, unseen? } or { rejected: reason }.
// seenSkills names the skills in the review (null for other callers). Only
// allow an automatic rewrite of the same complete procedure it read.
export function resolveTarget(proposal, skills, seenSkills = null) {
  const target = resolveMode(proposal, skills);
  if (target.rejected || !seenSkills) return target;
  const name = target.skill.name.toLowerCase();
  const prior = skills.find((item) => item.name.toLowerCase() === name && !item.builtIn);
  // An undo or archive during the review must not become a new creation.
  if (target.mode === "create") return prior ? { rejected: "missing_skill" } : target;
  const current = readSkillFile(target.skill.name);
  if (!current) return { rejected: "missing_skill" };
  if (!prior || !seenSkills.some((seen) => seen.toLowerCase() === name) || prior.metadata ||
      reflectedSkillText(prior) !== prior.content) return { ...target, unseen: true };
  // Pin the copy from before the model call, including a description edited
  // only in the header. The store checks this same revision under the lock.
  const expected = { ...skillSnapshot({ meta: prior.learned, body: prior.content }), source: "" };
  return skillMatches(current, expected) ? { ...target, expected } : { ...target, unseen: true };
}

function resolveMode(proposal, skills) {
  // A hand-written file may have any name ("meeting notes.md"); a proposal
  // can only update skills the store can address.
  const personal = skills.filter((skill) => !skill.builtIn && SKILL_FILE_NAME.test(skill.name));
  const builtIns = builtInNames();
  let skill = proposal.skill;
  if (builtIns.some((name) => name.toLowerCase() === skill.name)) return { rejected: "built_in" };
  if (readSkillFile(skill.name)) return { mode: "update", skill };
  if (proposal.action === "update_skill") {
    const similar = mostSimilar(skill, personal);
    return similar ? { mode: "update", skill: { ...skill, name: similar.skill.name } } : { mode: "create", skill };
  }
  const similar = mostSimilar(skill, personal);
  if (similar && readSkillFile(similar.skill.name)) return { mode: "update", skill: { ...skill, name: similar.skill.name } };
  return { mode: "create", skill };
}

function noticeText(result) {
  if (result.status === "queued") return `Gizmo suggests ${result.mode === "update" ? `an update to the skill ${result.name}` : `a new skill: ${result.name}`}. Review it on the Skills page.`;
  if (result.kind === "memory") return `Gizmo ${result.action === "updated" ? "updated" : "saved"} a memory: ${result.name}`;
  return result.action === "created" ? `Gizmo learned a new skill: ${result.name}` : `Gizmo updated the skill ${result.name} (version ${result.version})`;
}

// A learned memory may not reuse an existing name unless it says it replaces
// that memory. replaces naming itself rewrites in place; another name retires
// that memory (saveMemory checks it). Returns { memory, revision } or { rejected }.
function memoryToSave(proposed, { reviewedMemories, priorMemoryNames = reviewedMemories, expectedMemoryRevision, clearValidThrough = false }) {
  const { replaces, ...memory } = proposed;
  const stored = listMemories();
  const destination = stored.find(item => item.name === memory.name);
  // Forget or Undo during a review must not free a name for that same
  // review to reuse, even when the proposal replaces a different fact.
  if (!destination && priorMemoryNames?.has(memory.name)) return { rejected: "stale" };
  if (destination && replaces !== memory.name) return { rejected: "memory_exists" };
  const original = replaces ? stored.find(item => item.name === replaces) : undefined;
  const revision = original && memoryRevision(original);
  // A live review can only replace a memory it saw. A queued suggestion
  // carries just the source revision (absent on older suggestions).
  const expectedRevision = reviewedMemories ? reviewedMemories.get(replaces) ?? null : expectedMemoryRevision;
  if (replaces && (original?.status !== "active" || (expectedRevision !== undefined && revision !== expectedRevision))) {
    return { rejected: "stale" };
  }
  const candidates = original ? [original] : stored;
  // An update can change only the last day. A repeat of the same fact cannot.
  const lastDay = clearValidThrough ? undefined : memory.valid_through ?? (replaces === memory.name ? original?.valid_through : undefined);
  if (candidates.some(item => item.status === "active" && (!original || item.valid_through === lastDay) && sameMemoryFact(item, memory))) {
    return { rejected: "memory_duplicate" };
  }
  return { memory: replaces && replaces !== memory.name ? { ...memory, replaces } : memory, revision };
}

// The memory is saved either way: without the record it is only not undoable.
function undoStamp(saved) {
  try { return rememberLearnedMemory(saved); } catch { return null; }
}

function writeSkill({ mode, skill, expected }, sessionId) {
  const saved = saveLearnedSkill({ skill, sessionId, mode, expected });
  return { status: "applied", kind: "skill", ...saved };
}

function suggest(change) {
  const { kind, memory, skill, mode } = change;
  const { status, id } = queueSuggestion(change);
  if (status === "duplicate") return { status: "rejected", kind, reasons: [`${kind}_duplicate`] };
  if (status === "deferred") return { status, kind, reasons: ["queue_full"] };
  if (kind === "memory") return { status, kind, name: memory.name, suggestionId: id,
    text: memory.replaces
      ? `Gizmo suggests replacing the memory ${memory.replaces}. Compare both versions on the Memory page.`
      : `Gizmo suggests remembering: ${memory.description}. Review it on the Memory page.` };
  const result = { status, kind, mode, name: skill.name, suggestionId: id };
  return { ...result, text: noticeText(result) };
}

// mode: "auto" applies, "suggest" queues; an update of a skill whose text the
// reflection never saw (see resolveTarget), or of one learned with /learn, is
// always queued for review.
// Returns a result with a notice text, or { status: "rejected"|"skipped"|"deferred", reasons }.
export function applyProposal(proposal, { mode, sessionId = "", skills = [], seenSkills = null,
  priorMemoryNames, reviewedMemories, expectedMemoryRevision, clearValidThrough = false }) {
  if (!proposal || proposal.action === "none") return { status: "skipped", reasons: ["none"] };
  if (proposal.action === "save_memory") {
    const safety = checkMemorySafety(proposal.memory);
    if (!safety.ok) return { status: "rejected", kind: "memory", reasons: safety.reasons };
    if (proposal.memory.valid_through !== undefined && !validMemoryDate(proposal.memory.valid_through)) {
      return refused("memory", "invalid", "Choose a valid last day.");
    }
    const target = memoryToSave(proposal.memory, { priorMemoryNames, reviewedMemories, expectedMemoryRevision, clearValidThrough });
    if (target.rejected === "stale") return refused("memory", "stale", "This memory changed or is no longer active. Review the latest copy on the Memory page.");
    if (target.rejected) return { status: "rejected", kind: "memory", reasons: [target.rejected] };
    if (mode === "suggest") {
      return suggest({ kind: "memory", memory: proposal.memory, sessionId, reason: "", expectedMemoryRevision: target.revision });
    }
    let saved;
    try {
      // A guess, with the conversation it was taken from.
      saved = saveMemory({ ...target.memory, provenance: "inferred" },
        { learnedFrom: sessionId || undefined, reviewedRevision: target.revision ?? null, keepPrevious: true, clearValidThrough });
    } catch (error) { return refused("memory", error.code === "ESTALE" ? "stale" : "memory_refused", error.message); }
    // Creation Undo deletes a new record. An in-place edit carries its own
    // restore copy and must never be registered for deletion.
    const result = { status: "applied", kind: "memory", action: saved.created ? "created" : "updated", name: saved.name,
      version: saved.created ? undoStamp(saved) : saved.restoreVersion };
    return { ...result, text: noticeText(result) };
  }
  const target = resolveTarget(proposal, skills, seenSkills);
  if (target.rejected) return { status: "rejected", kind: "skill", reasons: [target.rejected] };
  const safety = checkSkillSafety(target.skill, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "skill", reasons: safety.reasons };
  // A skill learned from the user's documents (/learn) follows those
  // documents: the background review may propose a change, never make one.
  let current = target.mode === "update" ? readSkillFile(target.skill.name) : null;
  if (mode !== "suggest" && !target.unseen && !current?.meta?.source) {
    try {
      const result = writeSkill(target, sessionId);
      return { ...result, reason: proposal.patch_reason || "", text: noticeText(result) };
    } catch (error) {
      // Another process changed it before we acquired the file lock.
      if (error.code !== "ESTALESKILL") throw error;
      current = readSkillFile(target.skill.name);
    }
  }
  if (target.mode === "update" && !current) return { status: "rejected", kind: "skill", reasons: ["missing_skill"] };
  // Identify repeat suggestions without keeping the old procedure in the
  // queue. Approval still checks the fresh diff the user actually saw.
  return suggest({ kind: "skill", mode: target.mode, skill: target.skill, sessionId,
    reason: proposal.patch_reason || "", expected: current ? skillSnapshot(current) : undefined });
}

// Approves a queued suggestion: re-checked against the skills as they are now.
// It leaves the queue only once it is applied; refused (the result says why)
// or failed with an error, it stays for another try or a rejection.
export function approveSuggestion(id, revision, validThrough) {
  const suggestion = findSuggestion(id);
  if (validThrough !== undefined && (suggestion.kind !== "memory" || (validThrough !== "" && !validMemoryDate(validThrough)))) {
    throw new Error("Choose a valid last day for a memory.");
  }
  const result = applySuggestion(suggestion, revision, validThrough);
  if (result.status === "applied") removeApplied(id);
  return result;
}

// Takes a suggestion whose change is made off the queue. A queue that cannot
// be rewritten must not report the change as failed.
export function removeApplied(id) {
  try { takeSuggestion(id, { applied: true }); } catch { /* stays listed; rejecting it removes it */ }
}

function applySuggestion(suggestion, revision, validThrough) {
  if (suggestion.kind === "notebook") return applyNotebook(suggestion);
  if (suggestion.kind === "memory") {
    if (revision !== undefined && suggestion.expectedMemoryRevision !== undefined && revision !== suggestion.expectedMemoryRevision) {
      return refused("memory", "stale", "This comparison is out of date. Review the latest copy on the Memory page.");
    }
    const memory = validThrough === undefined ? suggestion.memory : { ...suggestion.memory, valid_through: validThrough || undefined };
    return applyProposal({ action: "save_memory", memory }, { mode: "auto", sessionId: suggestion.sessionId, clearValidThrough: validThrough === "",
      // Older suggestions may only have the revision shown on the page.
      expectedMemoryRevision: suggestion.expectedMemoryRevision ?? revision });
  }
  if (suggestion.kind === "archive") return applyArchive(suggestion);
  if (suggestion.kind === "merge") return applyMerge(suggestion, suggestion.sessionId, { revision });
  return applyReviewedSkill(suggestion, revision);
}

function applyNotebook({ botId, notebook, expectedNotebookRevision }) {
  if (!botId || botId !== botKnowledge().id || !Number.isSafeInteger(expectedNotebookRevision) ||
      typeof notebook !== "string" || !notebook.trim()) {
    return refused("notebook", "invalid", "This suggestion does not match this bot’s notebook.");
  }
  const written = writeNotebook(botId, notebook, { by: "review" }, expectedNotebookRevision);
  if (written.conflict !== undefined) return refused("notebook", "stale", "The notebook changed after this update was suggested. Review the latest notes.");
  return { status: "applied", kind: "notebook", action: "updated", name: botId, version: written.noticeVersion, text: "Updated the notebook." };
}

function refused(kind, reason, error) {
  return { status: "rejected", kind, reasons: [reason], error };
}

function applyArchive({ name, expected, lastUsed, lastActivity: reviewedActivity, createdAt }) {
  const current = readSkillFile(name);
  if (!current) return refused("archive", "missing_skill", `The skill ${name} no longer exists.`);
  if (current.meta?.source) return refused("archive", "learned_from_source", "Skills learned from documents cannot be archived by the curator.");
  // A restore changes activity without changing the procedure or counting
  // as a use. For older suggestions activity must predate the suggestion.
  const snapshot = expected ?? skillSnapshot(current);
  const result = archiveSkill(name, { when: file => {
    if (!skillMatches(file, snapshot) || file.meta?.origin !== "learned" || file.meta.source) return false;
    if (lastUsed !== undefined && file.meta.last_used !== lastUsed) return false;
    const activity = lastActivity(file.meta, file.path);
    return reviewedActivity === undefined ? activity < Date.parse(createdAt) : activity === reviewedActivity;
  } });
  if (result.action !== "archived") return refused("archive", "stale", `${name} changed, was used or was restored since this was suggested.`);
  return { status: "applied", kind: "archive", action: "archived", name, text: `Archived the skill ${name}.` };
}

// A suggested update shows a fresh diff on each review. Pin the skill as
// shown, never resolve it to a different skill by similarity. A suggestion
// to create a new skill never overwrites one saved since.
export function reviewedTarget({ mode, skill }, revision) {
  const file = readSkillFile(skill.name);
  if (mode !== "update") {
    return file ? { rejected: "skill_exists", error: `A skill named ${skill.name} was saved after this was suggested.` } : { mode: "create", skill };
  }
  if (!file) return { rejected: "missing_skill", error: `The skill ${skill.name} no longer exists.` };
  const expected = skillSnapshot(file);
  if (revision !== undefined && revision !== expected.revision) {
    return { rejected: "stale", error: `${skill.name} changed since this review opened. Reopen Skills to see the new comparison.` };
  }
  return { mode, skill, expected };
}

function applyReviewedSkill(suggestion, revision) {
  const safety = checkSkillSafety(suggestion.skill, { builtInNames: builtInNames() });
  if (!safety.ok) return { status: "rejected", kind: "skill", reasons: safety.reasons };
  const target = reviewedTarget(suggestion, revision);
  if (target.rejected) return refused("skill", target.rejected, target.error);
  const result = writeSkill(target, suggestion.sessionId);
  return { ...result, reason: suggestion.reason || "", text: noticeText(result) };
}

// A merge replaces one procedure and archives several others. Check them
// all before writing, then check each again with that skill's lock held.
export function applyMerge({ into, from, skill, expected }, sessionId = "", { revision, text } = {}) {
  if (text === undefined) {
    const safety = checkSkillSafety({ ...skill, name: into }, { builtInNames: builtInNames() });
    if (!safety.ok) return { status: "rejected", kind: "merge", reasons: safety.reasons };
  }
  const names = [into, ...from];
  const files = names.map(readSkillFile);
  if (files.some(file => !file)) return refused("merge", "missing_skill", "One of the skills to merge no longer exists.");
  if (files.some(file => file.meta?.source)) return refused("merge", "learned_from_source", "One of the skills to merge was learned from your documents (/learn).");
  const snapshots = expected ?? Object.fromEntries(files.map(file => [file.name, skillSnapshot(file)]));
  const stale = () => refused("merge", "stale", "A skill changed since this merge was proposed. Reject it and review a new merge.");
  if (files.some(file => !Object.hasOwn(snapshots, file.name) || !skillMatches(file, snapshots[file.name])) ||
      (revision !== undefined && revision !== snapshots[into].revision)) return stale();

  let saved;
  try {
    saved = saveLearnedSkill({ skill: { ...skill, name: into }, sessionId, mode: "update", expected: snapshots[into], text });
  } catch (error) {
    if (error.code === "ESTALESKILL") return stale();
    throw error;
  }
  // Saving the merged text commits the decision. Never offer to apply it
  // a second time just because an original was busy or changed meanwhile.
  const archived = [];
  const unconfirmed = [];
  for (const name of from) {
    try {
      const result = archiveSkill(name, { when: file => skillMatches(file, snapshots[name]) && !file.meta?.source });
      if (result.action === "archived") { archived.push(name); continue; }
    } catch { /* include this file in the warning below */ }
    unconfirmed.push(name);
  }
  const warning = unconfirmed.length ? `Saved the merge into ${into}. Check the skill list because Gizmo could not confirm archiving ${unconfirmed.join(", ")}.` : "";
  return { status: "applied", kind: "merge", ...saved, archived, ...(warning ? { warning } : {}),
    text: warning || `Merged ${from.join(", ")} into ${into}.` };
}

export function rejectSuggestion(id) {
  takeSuggestion(id);
  return { status: "rejected", reasons: ["user"] };
}
