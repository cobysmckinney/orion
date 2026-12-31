// Which finished requests are worth a reflection, and the compact, redacted
// record of one that is sent to the reflection model call.
import { redactText, redactValue } from "./redact.js";
import { isCompleted } from "../outcomes.js";
import { memoryRevision, rankMemories, scopeLabel } from "../memory.js";
import { BOOKKEEPING_TOOLS } from "../task-evidence.js";
import { toolOperationKey } from "../tool-results.js";

const EXPLICIT = /\b(?:remember|learn|memori[sz]e|save|note)\b[^.\n]{0,40}\b(?:how\s+(?:to\s+do|you\s+did|we\s+did)\s+(?:this|that|it)|these\s+steps|this\s+(?:process|procedure|workflow|method)|(?:as|into)\s+a\s+(?:skill|workflow))\b|\bmake\s+(?:this|that|it)\s+(?:a|into\s+a)\s+(?:skill|workflow)\b/i;
const CORRECTION = /^\s*(?:no[,.!\s]|nope\b|that'?s\s+(?:wrong|not\s+(?:it|right|what))|wrong\b|actually[,\s]|instead[,\s]|not\s+that\b|you\s+(?:missed|forgot|got\s+it\s+wrong)|try\s+again\b|that\s+(?:didn'?t|did\s+not)\s+work|it\s+(?:still\s+)?(?:doesn'?t|didn'?t|does\s+not|did\s+not)\s+work)/i;

export function workCalls(toolLog = []) {
  return toolLog.filter((entry) => !BOOKKEEPING_TOOLS.has(entry.name));
}

// Match the logged operation, including its target, before redaction or
// clipping can make two calls look alike. The keys stay in memory only.
export function resolvedFailures(toolLog = []) {
  const calls = workCalls(toolLog);
  const failedTools = new Set(calls.filter(call => call.failed).map(call => call.name));
  const nextSuccess = new Map();
  const resolved = [];
  for (let index = calls.length - 1; index >= 0; index--) {
    const call = calls[index];
    if (!failedTools.has(call.name)) continue;
    const key = toolOperationKey(call);
    if (!call.failed) nextSuccess.set(key, index + 1);
    else if (nextSuccess.has(key)) resolved.push({ failedStep: index + 1, fixedStep: nextSuccess.get(key), name: call.name });
  }
  return resolved.reverse();
}

export const isExplicitRequest = (text) => EXPLICIT.test(String(text ?? ""));
// A bare request to retry or finish supplies no correction to remember.
// Match the whole reply. Extra instructions still need normal review.
export function isRoutineReply(value) {
  const text = String(value ?? "").replace(/[\s,.!?]+/g, " ").trim();
  return /^(?:(?:no|nope|actually|instead) )?(?:(?:thanks|thank you) )?(?:please )?(?:just )?(?:try(?: it| that)? again|retry|continue|go ahead|finish(?: it| the task)?|wrap (?:it |that )?up)(?: now)?(?: please| thanks| thank you)?$/i.test(text);
}
export const looksLikeCorrection = (text) => CORRECTION.test(String(text ?? "")) && !isRoutineReply(text);

// info: { kind, outcome, headless, userText, toolLog, corrections, usedSkills }
// config: { minToolCalls, scheduled }
// Returns { qualifies, reason }.
export function qualifyTurn(info, config) {
  if (info.kind !== "turn") return { qualifies: false, reason: "not_a_task" };
  if (info.headless && !config.scheduled) return { qualifies: false, reason: "scheduled" };
  if (!isCompleted(info.outcome)) return { qualifies: false, reason: "not_successful" };
  // The bot wrote this work down as a skill already, and the user reviewed it.
  if (info.toolLog?.some((entry) => entry.name === "save_skill" && !entry.failed)) return { qualifies: false, reason: "skill_saved" };
  const calls = workCalls(info.toolLog);
  const succeeded = calls.filter((call) => !call.failed).length;
  if (!succeeded) return { qualifies: false, reason: "no_work" };
  if (isExplicitRequest(info.userText)) return { qualifies: true, reason: "explicit" };
  if (info.corrections?.length && calls.length >= 2) return { qualifies: true, reason: "correction" };
  if (info.usedSkills?.length && resolvedFailures(info.toolLog).length) return { qualifies: true, reason: "skill_fix" };
  if (calls.length >= config.minToolCalls) return { qualifies: true, reason: "complex" };
  return { qualifies: false, reason: "trivial" };
}

const flat = (text, limit) => {
  const value = redactText(String(text ?? "")).replace(/\r?\n/g, " ⏎ ").replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
};

// A URL as its origin and path: the query and fragment carry codes, user
// names and tokens.
function urlWithoutQuery(value) {
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return "url"; }
}

// The browser tool's arguments are flat and carry what was typed into pages
// (fill fields, type text, select options, dialog text, upload paths): keep
// only which operation ran on which tab and element.
function summarizeBrowserArgs(args) {
  const parts = [args.operation, args.tab, args.ref].filter((part) => typeof part === "string");
  if (Array.isArray(args.fields)) parts.push(`fields ${args.fields.map((field) => field?.ref).filter((ref) => typeof ref === "string").join(",")}`);
  if (typeof args.submit_ref === "string") parts.push(`submit ${args.submit_ref}`);
  if (typeof args.key === "string") parts.push(`key ${args.key}`);
  if (typeof args.url === "string") parts.push(urlWithoutQuery(args.url));
  return flat(parts.join(" "), 200);
}

// Argument names that hold page, file or typed content.
const CONTENT_KEY = /content|text|body|old_str|new_str|data|fields|options|files|value/i;

// A copy of a JSON-like value without content keys at any depth.
function withoutContentKeys(value, depth = 0) {
  if (value === null || typeof value !== "object") return value;
  if (depth > 4) return "[…]";
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => withoutContentKeys(item, depth + 1));
  const kept = Object.entries(value).filter(([key]) => !CONTENT_KEY.test(key));
  return Object.fromEntries(kept.map(([key, item]) => [key, withoutContentKeys(item, depth + 1)]));
}

// A short, redacted description of what a call did, without page or file
// contents: the command, the path, the URL without its query, the operation.
export function summarizeArgs(name, args = {}) {
  args = args && typeof args === "object" ? args : {};
  if (name === "browser") return summarizeBrowserArgs(args);
  if (typeof args.command === "string") return flat(args.command, 300);
  if (name === "web_fetch" && typeof args.url === "string") return flat(urlWithoutQuery(args.url), 200);
  if (typeof args.query === "string") return flat(`query: ${args.query}`, 160);
  const path = args.path ?? args.filename ?? args.file_path;
  if (typeof path === "string") return flat(path, 200);
  if (name === "edit_file" || name === "write_file") return "file";
  const kept = Object.entries(withoutContentKeys(args)).slice(0, 6);
  return flat(JSON.stringify(redactValue(Object.fromEntries(kept), 60)), 160);
}

const MAX_STEPS = 60;
export const MAX_REVIEW_MEMORIES = 120;

// Only a skill whose whole procedure was shown can be updated automatically.
export const reflectedSkillText = (skill) => redactText(String(skill.content ?? "")).slice(0, 6_000);

// The TASK RECORD the reflection reads. Budget whole rows, including their
// JSON escaping. Only entries that made it into the request can be replaced.
export function buildDigest(info, { skills = [], usedSkillContents = [], memories = [], reviewedMemories, seenSkills, maxChars = Infinity } = {}) {
  const calls = workCalls(info.toolLog);
  const lines = [`USER GOAL: ${flat(info.userText, 1_500)}`, `OUTCOME: ${info.outcome}`];
  const sequence = `TOOL SEQUENCE (${calls.length} calls`;
  const excerpt = shown => `${sequence}, first ${shown} shown):`;
  const steps = [], summary = [], procedures = [], skillIndex = [], memoryIndex = [];
  const render = heading => [...lines, heading, ...steps, ...summary, ...procedures,
    "EXISTING SKILLS:", ...skillIndex, "EXISTING MEMORIES:", ...memoryIndex].join("\n");
  // Reserve the fixed headings with the longest possible step count.
  const escaped = text => JSON.stringify(text).length - 2;
  let remaining = maxChars - escaped(render(excerpt(MAX_STEPS)));
  function add(section, row) {
    const size = escaped("\n" + row);
    if (size > remaining) return false;
    remaining -= size;
    section.push(row);
    return true;
  }
  if (info.corrections?.length) add(lines, `USER CORRECTIONS: ${info.corrections.map((text) => flat(text, 400)).join(" | ")}`);
  if (info.finalText) add(summary, `FINAL REPLY (excerpt): ${flat(info.finalText, 800)}`);
  if (info.usedSkills?.length) add(summary, `SKILLS USED THIS TASK: ${info.usedSkills.join(", ")}`);
  for (const [index, call] of calls.slice(0, MAX_STEPS).entries()) {
    const status = call.failed ? `FAILED: ${flat(call.error, 200)}` : "ok";
    if (!add(steps, `${index + 1}. ${call.name} ${summarizeArgs(call.name, call.args)} -> ${status}`)) break;
  }
  const heading = steps.length === calls.length ? `${sequence}):` : excerpt(steps.length);
  const resolved = resolvedFailures(info.toolLog).filter(item => item.fixedStep <= steps.length);
  if (resolved.length) add(steps, `ERRORS LATER RESOLVED: ${resolved.map((item) => `${item.name} step ${item.failedStep} fixed by step ${item.fixedStep}`).join("; ")}`);
  for (const skill of usedSkillContents) {
    const text = reflectedSkillText(skill);
    const sent = add(procedures, `--- skill ${skill.name}${skill.builtIn ? " (built in, cannot be changed)" : ""} ---\n${text}\n--- end skill ---`);
    if (sent && text === skill.content) seenSkills?.push(skill.name);
  }
  for (const skill of skills.slice(0, 80)) {
    if (!add(skillIndex, `- ${skill.name}${skill.builtIn ? " [built in]" : ""}: ${flat(skill.description || "", 160)}`)) break;
  }
  // When the list overflows, make sure a relevant fact near the end
  // isn't invisible to the review just because of its file name.
  const relevant = memories.length > MAX_REVIEW_MEMORIES ? rankMemories(info.userText, memories).map(entry => entry.memory) : [];
  for (const memory of [...new Set([...relevant, ...memories])].slice(0, MAX_REVIEW_MEMORIES)) {
    const scope = scopeLabel(memory);
    if (!add(memoryIndex, `- ${memory.name} (${memory.type})${scope ? ` [${scope}]` : ""}: ${flat(memory.description || "", 160)}`)) break;
    reviewedMemories?.set(memory.name, memoryRevision(memory));
  }
  return render(heading);
}
