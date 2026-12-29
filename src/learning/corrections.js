// A correction is a user's own message or applied update, never something
// a model, tool, attachment, report or memory suggested. The saved reply
// keeps pointers into that conversation, not another copy of the wording.
import { looksLikeCorrection } from "./digest.js";
import { checkMemorySafety } from "./safety.js";
import { readLearningConfig } from "./state.js";
import { listMemories } from "../memory.js";
import { isSuccess } from "../outcomes.js";

const temporary = /\b(?:(?:(?:just|only)(?: for)? this (?:one|once|time|task|run|report|week|month|conversation)|for this (?:one|time|run|task|report|conversation) only)|this (?:time|once|run|week) only|just once|one[- ]off|for now|today only|only today|don['’]?t (?:save|remember|learn)|do not (?:save|remember|learn)|temporar(?:y|ily))\b/i;
const lasting = /\b(?:always|never|from now on|going forward|in (?:the )?future|by default|each time|every time|whenever|as a rule|next time|i (?:prefer|usually|always)|my preference|should always)\b/i;
const specific = /\b(?:use|include|exclude|skip|omit|avoid|count|show|remove|filter|keep|group|display|sort|check|verify|round|format|treat|prefer|address|call me|instead|should|don['’]?t|do not|must)\b/i;
const incorrect = /\b(?:that['’]?s (?:wrong|incorrect|not (?:right|accurate))|that (?:is|was) (?:wrong|incorrect)|you (?:missed|forgot|got .{1,40} wrong|miscalculated|made a mistake)|(?:result|report|answer|total|number|calculation|output|count)s? (?:is|was|are|were) (?:wrong|incorrect|inaccurate|off)|(?:wrong|incorrect) (?:result|total|answer|number|calculation|count|output)s?|(?:it|that) (?:didn['’]?t|did not) work)\b/i;
const personal = /(?:https?:\/\/|[^\s]+@[^\s]+|[a-z]:[\\/]|[\\/][^\s/]+\/|\d[\d .()-]{6,}\d|\b(?:password|passcode|token|secret|bank account|social security|diagnosis|credit card|private key|api key|pin code|confidential)\b|[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069])/i;

export function safeDirection(text) {
  return typeof text === "string" && text.length <= 700 && !personal.test(text) && checkMemorySafety({ content: text }).ok;
}

const normalized = text => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function explicitMistake(text) {
  // A question, an example or a quoted report is not a rating. A separate
  // question after an explicit correction does not retract the feedback.
  const match = incorrect.exec(text);
  if (!match) return false;
  const start = text.slice(0, match.index).split(/[.!?\n]/).at(-1);
  const rest = text.slice(match.index + match[0].length);
  return !/\b(?:if|whether|unless|suppose|imagine|assuming|hypothetically|example|what happens when)\b|["“>]/i.test(start) &&
    !/^[^.!?\n]*\?/.test(rest);
}

const trimCue = text => text.replace(/^(?:actually|nope|no|instead|correction|please)[\s,:!.-]+/i, "")
  .replace(/^(?:that['’]?s wrong|that was incorrect|wrong|the (?:total|result|answer) (?:was|is) (?:wrong|incorrect))[.,:!\s-]+/i, "")
  .replace(/^please\s+/i, "").trim();

// Detect a direct instruction in its own clause, including after the
// correction. Questions about recall, quotes and negative requests are
// not permission to store a preference.
function requestsMemory(text) {
  // "Don't save the report" isn't a refusal to remember a separate
  // preference. Keep the original text for the mandatory mixed-request
  // preview below. Ambiguous negatives ("don't save this") still win.
  const memoryClauses = text.replace(/\b(?:do not|don['’]?t)\s+save\s+(?:(?:the|my|that|this|your)\s+)?(?:report|file|document|draft|workbook|spreadsheet|presentation)\b/gi, ' ');
  if (/\b(?:(?:do not|don['’]?t|never|without|avoid)\s+(?:ever\s+)?(?:save|remember|store|keep|learn)|forget (?:that|this))\b/i.test(memoryClauses)) return false;
  return /(?:^|[.!;,]\s*|\b(?:and|also|then|but)\s+)(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:remember\b(?!\s+(?:when|whether|what|where|if|how)\b)|(?:save|store|keep)\s+(?:(?:this|that|my|it)(?:\s+as)?\s+)?(?:(?:a|my|this|that)\s+)?(?:preference|memory|in memory)\b|from now on[,\s]+(?:always\s+)?(?:address me as|call me|refer to me as)\b)/i.test(text);
}

// Only a direct request in the user's own clause can send a correction
// to the notebook tool. A refusal to change it must not become an offer.
function notebookInstruction(text) {
  if (!/\bnotebook\b/i.test(text)) return null;
  let requested = null;
  // An unrelated negative clause ("don't worry about the chart, ...")
  // doesn't cancel a direct notebook instruction. A real refusal wins.
  for (const clause of text.split(/[.!?;,\n]|\b(?:and|also|then|but)\b/i)) {
    if (!/\bnotebook\b/i.test(clause)) continue;
    if (/\b(?:do not|don['’]?t|never|without|avoid|stop)\b.{0,60}\bnotebook\b/i.test(clause)) return false;
    const instruction = clause.trim().replace(/^(?:(?:can|could|would) you )?(?:please )?(?:just )?/i, "");
    if (/^(?:(?:note|record|write|save|add|put|log|make a note)\s+(?:(?:this|that|it|a note)\s+)?(?:in|into|to)|update)\s+(?:(?:your|the|this|my|our)\s+)?notebook\b/i.test(instruction)) requested = true;
  }
  return requested;
}

// Return null for ordinary conversation. A temporary or unsafe correction
// still suppresses automatic learning even though it has no offered text.
export function correctionSignal(value, { update = false, prior = false } = {}) {
  if (typeof value !== "string" || !value.trim() || value.startsWith("/")) return null;
  const text = value.trim().slice(0, 2000);
  const wrong = prior && explicitMistake(text);
  const durable = lasting.test(text);
  const once = temporary.test(text) || /\bfor this (?:run|time|task|conversation)\b/i.test(text) ||
    !durable && /\bfor this (?:report|one)\b/i.test(text) && (update || looksLikeCorrection(text));
  // An explicit request to save a preference follows the existing
  // memory tool's safety checks. It needs no second learning offer.
  const notebook = notebookInstruction(text);
  if (requestsMemory(text)) {
    const confirm = once || notebook === false;
    return wrong || confirm ? { wrong, direction: "", requestedTool: "memory_save", confirm } : null;
  }
  if (notebook === false) return { wrong, direction: "" };
  const cue = looksLikeCorrection(text) || /^correction\b/i.test(text);
  if (!(wrong || once || cue || durable && (prior || update || specific.test(text) || /^i prefer\b/i.test(text)))) return null;
  if (notebook) return { wrong, direction: "", requestedTool: "bot_notebook", confirm: true };
  const direction = trimCue(text);
  const enough = direction.length >= 12 && normalized(direction).split(" ").length >= 3;
  const offer = enough && !once && !/\?$/.test(direction) && !/\b(?:typo|spelling mistake)\b/i.test(direction)
    && (durable || (cue || wrong) && specific.test(direction) && (prior || update))
    && safeDirection(value) && !/\r?\n/.test(direction);
  return { wrong, direction: offer ? direction : "" };
}

export function replyMessage(messages, at) {
  const message = messages.findLast(item => item.role === "user" && item.sent_at === at);
  return message && !message.attachments?.length && typeof message.content === "string" ? message.content.trim() : "";
}

export function correctionText(reply, messages) {
  return correctionSignal(replyMessage(messages, reply.correctedAt ?? reply.sentAt),
    { prior: true, update: !!reply.correctedAt })?.direction || "";
}

export function correctionTarget(replies, reply) {
  return replies.find(other => other.id === reply.corrects) ?? reply;
}

export function relevantSkills(target) {
  return [...new Set(target.sources.filter(source => source.kind === "skill" && source.access === "loaded" && !source.helper).map(source => source.label))];
}

// A completed reply can start a new task on the next message. Keep an
// unsolicited save from slipping through that boundary. Only the last
// recorded decision for each kind of save matters, in this chat alone.
// This can restrict a write, never authorize it or reopen a past task.
function declinedSaves(replies) {
  const held = new Set();
  for (const reply of replies) {
    for (const { tool, state } of reply.actions) {
      if (tool !== "memory_save" && tool !== "bot_notebook") continue;
      if (state === "denied") held.add(tool);
      if (state === "completed" || state === "submitted" || state === "verified") held.delete(tool);
    }
  }
  return held;
}

export function noteDirection(ctx, turn, text, update = false) {
  if (ctx.isHeadless() || ctx.dependencies.readOnly || ctx.learningSource()) return;
  // A user may decline the same knowledge under any name. Do not try
  // to enumerate all the ways they can ask us to finish without saving.
  // Keep the hold for the task, even after a later, unrelated denial.
  if (!update) turn.declinedSaves = declinedSaves(ctx.replyRecords);
  const evidence = ctx.activeTaskEvidence;
  const held = evidence?.knowledgeHeld;
  if (turn.reviewedDirection?.retry) turn.reviewedDirection = null;
  if (held) turn.reviewedDirection ??= { wrong: false, direction: "", declined: true };
  const retry = turn.current?.reconsider;
  if (retry?.matches) {
    // A general retry refers only to the last decision. It never lifts
    // the hold on replacement drafts or an earlier live correction.
    if (evidence.learningRefusal && turn.reviewedDirection?.declined) {
      turn.reviewedDirection = { wrong: !!turn.reviewedDirection.wrong, direction: "", retry };
    }
    return;
  }
  const signal = correctionSignal(text, { update, prior: !turn.independent && ctx.replyRecords.length > 0 });
  if (!signal) {
    // A later explicit request can still propose separate knowledge.
    // Show the exact draft once, regardless of a previous allow rule.
    if (held || turn.declinedSaves?.size || update && turn.reviewedDirection) {
      const requestedTool = requestsMemory(text) ? "memory_save" : notebookInstruction(text) ? "bot_notebook" : null;
      if (requestedTool && (held || turn.declinedSaves?.has(requestedTool) || update && turn.reviewedDirection)) {
        turn.reviewedDirection = { wrong: !!turn.reviewedDirection?.wrong, direction: "", requestedTool, confirm: true };
      }
    }
    return;
  }
  if (!ctx.ui.reviewCorrections && signal.direction) return;
  const review = signal.requestedTool && (held || turn.declinedSaves?.has(signal.requestedTool));
  turn.reviewedDirection = { ...signal, ...(review && { confirm: true }),
    ...((update || turn.independent) && { at: turn.history.at(-1).sent_at }) };
}

export function offerCorrection(ctx, turn, record) {
  const signal = turn.reviewedDirection;
  if (!signal || (!signal.direction && !signal.wrong) || !ctx.ui.reviewCorrections || readLearningConfig().mode === "off") return;
  const previous = ctx.replyRecords.at(-1);
  const target = !signal.at && previous ? correctionTarget(ctx.replyRecords, previous) : record;
  if (signal.at) record.correctedAt = signal.at;
  if (target !== record) record.corrects = target.id;
  const disputed = signal.wrong && target !== record
    ? new Set([target, previous].filter(item => !item.feedback).map(item => item.id))
    : new Set();
  if (disputed.has(target.id)) {
    const names = relevantSkills(target);
    const named = names.filter(name => normalized(turn.userText).includes(normalized(name)));
    const name = names.length === 1 ? names[0] : named.length === 1 ? named[0] : null;
    if (name) turn.feedback = { name, replyId: target.id };
  }
  // The user disputed the result even when no single skill was responsible.
  if (disputed.size) ctx.replyRecords = ctx.replyRecords.map(item => disputed.has(item.id) ? { ...item, feedback: true } : item);
  if (signal.direction && isSuccess(record.outcome) && !turn.userMessage.attachments?.length) {
    const same = text => normalized(text) === normalized(signal.direction);
    if (!ctx.replyRecords.some(item => item.correction && same(correctionText(item, ctx.conversation))) &&
        !listMemories().some(memory => memory.status === "active" && same(memory.content))) record.correction = "offered";
  }
  return disputed;
}
