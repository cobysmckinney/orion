// Instruction history belongs to the profile. Keep the prompt and its
// revisions in one schedule transaction, including on deletion. A symbol
// survives job spreads but leaves old text out of JSON outside the codec.
import { createHash } from "node:crypto";
import { isBotJob } from "./bot-tasks.js";
import { containsSecret } from "./learning/redact.js";
import { MAX_PROMPT_CHARS } from "./schedule-spec.js";

const history = Symbol("instruction history");
const KEEP = 30;
const authors = ["profile", "tool", "earlier", "restore", "undo"];
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const validVersion = value => Number.isSafeInteger(value) && value > 0;
const date = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const savedAt = job => date(job.mission_updated_at ?? job.created_at);
const stamp = job => digest([job.id, job.created_at, savedAt(job), job.prompt]);

export function unpackInstructions(job) {
  if (!isBotJob(job) || job.instruction_history === undefined) return job;
  const { instruction_history, ...profile } = job;
  return { ...profile, [history]: instruction_history };
}

export function packInstructions(job) {
  return job?.[history] === undefined ? job : { ...job, instruction_history: job[history] };
}

function record({ version, by, from }, at, value) {
  // Never copy a credential from legacy instructions into the archive.
  const text = typeof value === "string" && value.length <= MAX_PROMPT_CHARS && value.trim() && !containsSecret(value) ? value : null;
  return { version, at, by: authors.includes(by) ? by : "earlier", ...(validVersion(from) && { from }), text };
}

function head(job) {
  const saved = job[history];
  if (!saved || saved.owner !== job.id || saved.created !== job.created_at || !validVersion(saved.version)) return { version: 1, by: "earlier" };
  // An older editor may replace the prompt without updating the history.
  if (saved.stamp !== stamp(job)) return { version: saved.version + 1, by: "earlier" };
  return saved;
}

export function restoredInstructions(job) {
  const by = head(job).by;
  return by === "restore" || by === "undo";
}

export function instructionVersion(job) {
  return head(job).version;
}

function versionsOf(job) {
  const current = head(job);
  const versions = [record(current, savedAt(job), job.prompt)];
  const previous = job[history]?.previous;
  if (current.version > 1 && Array.isArray(previous)) {
    for (const entry of previous.slice(0, KEEP - 1)) {
      if (!validVersion(entry?.version) || entry.version >= versions.at(-1).version) break;
      versions.push(record(entry, date(entry.at), entry.text));
    }
  }
  return versions;
}

// The revision binds the owner, current version (even after A → B → A)
// and every selectable text. Browsing an old profile never writes to it.
export function instructionHistory(job) {
  const versions = versionsOf(job);
  return { revision: digest([stamp(job), versions]), versions };
}

export function recordInstructions(next, previous, by, from) {
  const versions = previous ? versionsOf(previous).slice(0, KEEP - 1) : [];
  next[history] = { owner: next.id, created: next.created_at, stamp: stamp(next), version: (versions[0]?.version ?? 0) + 1,
    by, ...(from && { from }), previous: versions };
}

// Run inside the same lock as a normal profile or tool edit. The renderer
// can only select a reviewed version, never supply the text to restore.
export function instructionsToRestore(job, { revision, version, undo }) {
  const current = instructionHistory(job);
  if (current.revision !== revision) throw new Error("The instructions changed. Compare again before restoring.");
  const [latest, previous] = current.versions;
  if (undo && (latest.by !== "restore" || previous?.version !== version || version !== latest.version - 1)) {
    throw new Error("That restore is no longer available to undo.");
  }
  const selected = current.versions.find(entry => entry.version === version);
  if (!selected?.text || !latest.text) throw new Error("That revision is no longer available to restore.");
  if (selected.text === latest.text) throw new Error("These instructions are already current.");
  return selected.text;
}
