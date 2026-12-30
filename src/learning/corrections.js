// A correction is a user's own message or applied update, never something
// a model, tool, attachment, report or memory suggested. The saved reply
// keeps pointers into that conversation, not another copy of the wording.
import { messageBeforeAttachments } from "../attachment-path.js";
import { followUpDirections } from "../message-input.js";
import { privacyWords, noLearning, saveWithdrawn } from "./retention.js";
import { isRoutineReply, looksLikeCorrection } from "./digest.js";
import { checkMemorySafety } from "./safety.js";
import { readLearningConfig } from "./state.js";
import { listMemories } from "../memory.js";
import { isSuccess } from "../outcomes.js";
import { correctionKey, temporaryKey, uneditableKey, reviewKey, holdKnowledge, releaseKnowledge, stopLearningReview } from "../task-evidence.js";

const temporary = /\b(?:(?:just|only) (?:for )?this (?:one|once|time|task|run|report|week|month|conversation|request|order|chat)|(?:just|only) for this \w+|(?:for )?this \w+ only|(?:just|only) (?:once|for today)|one[- ]off|one[- ]time (?:only|instruction|preference|request|choice|change|exception|use)|for now|today only|only today|temporar(?:y|ily))\b/i;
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

function withoutFileRestrictions(text) {
  // "Don't save the report" isn't a refusal to remember a separate
  // preference. Keep the original text for the mandatory mixed-request
  // preview below. Ambiguous negatives ("don't save this") still win.
  return text.replace(/\b(?:do not|don['’]?t)\s+save\s+(?:(?:the|my|that|this|your)\s+)?(?:report|file|document|draft|workbook|spreadsheet|presentation)\b/gi, ' ');
}

const withoutRecallQuestions = text => text.replace(
  /\b(?:(?:i|we) (?:do not|don['’]?t)|(?:why|how come) (?:do not|don['’]?t) (?:i|we)) remember\b/gi, "recall");

// Use the same scope for the current proposal and later turns. A user
// shouldn't have to repeat "for this run" after a follow-up question.
function temporaryDirection(text, update) {
  const words = withoutRecallQuestions(privacyWords(text));
  const question = /^(?:what|which|where|how|when|who|why)\b[^.!?\n]+\?$/i.test(words.trim());
  return (!question && temporary.test(words)) || noLearning(words) || /\bfor this (?:run|time|task|conversation)\b/i.test(text) ||
    !lasting.test(text) && /\bfor this (?:report|one)\b/i.test(text) && (update || looksLikeCorrection(text));
}

// A sender can be the subject of a bot rule. Keep the stricter personal
// detail check for editable memory proposals, and check the original text
// for credentials and unsafe directions even when it names a sender.
function safeNotebookText(text) {
  const address = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g;
  return text.length <= 700 && !personal.test(text.replace(address, "sender")) &&
    checkMemorySafety({ content: text }).ok;
}

const additive = /^(?:and(?: also)?|also|additionally|in addition|plus)\b[,\s]+/i;
const oneTask = /\b(?:today|tonight|tomorrow|right now|once|this|these|that|those|current|attached|just sent|q[1-4]|the next|the last|the previous)\b/i;
const ruleText = text => trimCue(text).replace(additive, "").replace(/^please\s+/i, "");

// Require an explicit preference or a short standing filter or ordering
// rule. Bare "use", "include" and "keep" also introduce ordinary tasks.
function standingPreference(text, correctsRule) {
  if (!safeNotebookText(text) || text.includes("?")) return false;
  const rule = ruleText(text);
  if (/^(?:always|never(?! mind)|whenever|i prefer|my preference|as a rule|prefer)\b/i.test(rule) ||
      /\b(?:from now on|going forward|by default|each time|every time|in (?:the )?future|for (?:all )?future|on every|for every)\b/i.test(rule)) return true;
  if (oneTask.test(rule)) return false;
  if (correctsRule && /^(?:use|include|format|sort|group|filter)\s+\S/i.test(rule)) return true;
  return /^(?:skip|omit|exclude|avoid|(?:do not|don['’]?t) (?:include|show|list|report|count)|stop (?:including|showing|listing|reporting|counting)|(?:sort|group|filter) by)\s+\S/i.test(rule);
}

// A correction can refer to a direction before the most recent addition
// ("always use ...", "also sort ...", "use ... instead"). Prefer the
// matching action, falling back to the most recent direction.
const directionVerb = text => ruleText(text).replace(/^(?:always|never|i prefer to|from now on|by default)[,\s]+/i, "")
  .split(/\s+/, 1)[0].toLowerCase();

// Apply updates in order. An explicit addition retains the preceding
// directions. The composer can join several instructions in one update,
// and the last paragraph alone does not describe the final request.
export function notebookExchanges({ userText, finalText, appliedUpdates = [], reviewCorrection }, savedThrough = -1) {
  const messages = [{ text: userText }, ...appliedUpdates];
  const entries = [];
  for (const [index, message] of messages.entries()) {
    const text = (index ? followUpDirections(message.text) : message.text)?.trim();
    if (!text || saveWithdrawn(text, true) || temporaryDirection(text, !!index)) return [];
    if ((message.afterTools ?? 0) <= savedThrough) continue;
    const parts = text.split(/\r?\n+|(?<=[.!?;])\s+/);
    for (const [partIndex, part] of parts.entries()) {
      const user = part.trim();
      const correction = looksLikeCorrection(user) || /^correction\b/i.test(user) || /\binstead[.!]?$/i.test(user);
      let correctsRule = false;
      if (entries.length && !additive.test(trimCue(user)) && (correction || index && !partIndex)) {
        const verb = directionVerb(user);
        const target = entries.findLastIndex(entry => directionVerb(entry.user) === verb);
        const [replaced] = entries.splice(target, 1);
        correctsRule = correction && target !== -1 && !replaced.reviewOnly;
      }
      if (!user || isRoutineReply(user)) continue;
      entries.push({ user, reviewOnly: !standingPreference(user, correctsRule) });
    }
  }
  // A reply to a mixed or revised request can repeat one-off or superseded
  // wording. Don't put it alongside a standing preference in a future run.
  if (reviewCorrection) return entries.filter(entry => !entry.reviewOnly || safeDirection(entry.user));
  if (!appliedUpdates.length && entries.length === 1 && entries[0].user === userText.trim()) entries[0].reply = finalText;
  return entries;
}

// Keep compound names intact. For example, "profit-and-loss" names
// one skill and does not start a new instruction after "profit".
const clauseBoundary = /[.!?;,\n]|(?<![\w-])(?:and|also|then|but)(?![\w-])/i;
const memoryRequest = /(?:^|[.!;,]\s*|\b(?:and|also|then|but)\s+)(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:remember\b(?!\s+(?:when|whether|what|where|if|how)\b)|(?:save|store|keep|add|put)\s+(?:(?:this|that|my|it)(?:\s+as)?\s+)?(?:(?:to|in|into)\s+)?(?:(?:a|my|this|that|your)\s+)?(?:preference|memory)\b|(?:make a )?note (?:this )?for (?:the )?future\b|from now on[,\s]+(?:always\s+)?(?:address me as|call me|refer to me as)\b)/i;

// Only strip this reminder idiom before a positive imperative. A
// negated instruction or a request to forget stays intact.
const reminder = text => text.replace(/\b(?:do not|don['’]?t) forget to\s+(?=(?:remember|save|add|store|put|update|write|record|note)\b)/gi, "");

// Detect a direct instruction in its own clause, including after the
// correction. Questions about recall, quotes and negative requests are
// not permission to store a preference.
function requestsMemory(text) {
  text = reminder(text);
  const memoryClauses = withoutFileRestrictions(privacyWords(text));
  if (noLearning(memoryClauses) || /\b(?:do not|don['’]?t|never|without|avoid)\s+(?:ever\s+)?keep\b/i.test(memoryClauses)) return false;
  return memoryRequest.test(text);
}

// Recognizing an explicit request only makes a proposal eligible for
// review. Quoting a skill or using it to edit a report is not a request
// to change the skill itself.
function requestsSkillEdit(text) {
  text = reminder(text);
  if (!/\bskill\b/i.test(text) || /\b(?:do not|don['’]?t|never|without|avoid|leave|unchanged)\b[^.!?\n]{0,100}\bskill\b/i.test(text)) return false;
  return text.split(clauseBoundary).some(part => {
    const clause = part.trim().replace(/^(?:(?:could|can|would) you |i (?:need|want) you to )?(?:please )?/i, "");
    if (/\b(?:using|following|according to|based on)\b/i.test(clause)) return false;
    return /^(?:edit|change|revise|fix|amend|update|correct|modify|rewrite|improve|adjust|extend)\b.{0,120}\bskill\b/i.test(clause) ||
      /^(?:add|remove|replace|include|insert|delete|put|append)\b.{0,100}\b(?:in|to|from|into)\b.{0,80}\bskill\b/i.test(clause);
  });
}

// A negative can govern a list of verbs or objects. An independent
// positive clause ("but remember..." or "just add a note...") remains
// eligible for its own preview. Never treat a question about recall as
// consent or as a refusal to save.
function protectedKnowledge(text) {
  const negative = /\b(?:do not|don['’]?t|never|without|avoid|stop|leave|preserve|no (?:changes?|edits?|updates?)|hands off)\b/i;
  const target = /\b(?:memory|memories|notebook|remember|learn|saved preferences?)\b/i;
  const preserve = /\b(?:unchanged|untouched|unmodified|intact|off[- ]limits|alone|as (?:it is|they are|is)|not be (?:edited|modified|updated|changed))\b/i;
  const value = withoutRecallQuestions(reminder(privacyWords(text)));
  // Keep a complete "leave the chart alone" with the chart, on
  // either side of a separate request to update the notebook.
  const boundary = /[.!?;\n]|,\s*please\s+|\b(?:also|then|but|instead|however|just (?=add|update|save|note|remember))\b|\band\s+(?=leave|preserve|keep)|(?<=\b(?:alone|unchanged|untouched|unmodified|intact|as is))\s+and\b/i;
  for (const clause of value.split(boundary)) {
    if (!target.test(clause)) continue;
    if (preserve.test(clause)) return true;
    const start = clause.search(negative);
    if (start < 0) continue;
    let direction = clause.slice(start);
    // "We never ship on Fridays, remember that" negates shipping.
    // Require a subject for the fact. Negation in a command can
    // govern a whole list ("don't copy, remember or forward this").
    if (/\b(?:i|we|they)\s+$/i.test(clause.slice(0, start))) {
      const request = memoryRequest.exec(direction);
      const fact = request && direction.slice(0, request.index);
      if (fact && !target.test(fact) && !/\b(?:you|your|gizmo|or|nor)\b/i.test(fact)) {
        // A later "do not change your memory" still wins.
        direction = direction.slice(request.index);
      }
    }
    const restriction = direction.search(negative);
    if (restriction >= 0 && target.test(direction.slice(restriction))) return true;
  }
  return false;
}

// Only a direct request in the user's own clause can send a correction
// to the notebook tool. A refusal to change it must not become an offer.
function notebookInstruction(text) {
  if (!/\bnotebook\b/i.test(text)) return null;
  let requested = null;
  // Negation covers every object in a list, even after "and" or a comma.
  // A new affirmative verb can introduce a separate request, as in
  // "don't change the chart, just add this to your notebook".
  const negative = /\b(?:do not|don['’]?t|never|without|avoid|stop|no (?:changes?|edits?|updates?)|hands off)\b/i;
  const preserve = /\b(?:leave|keep|preserve|skip|exclude|except|not)\b.{0,80}\bnotebook\b|\bnotebook\b.{0,80}\b(?:unchanged|untouched|unmodified|intact|off[- ]limits|alone|as is|not be (?:edited|modified|updated|changed))\b/i;
  for (const clause of reminder(text).split(clauseBoundary)) {
    if (!/\bnotebook\b/i.test(clause)) continue;
    if (negative.test(clause.split(/\bnotebook\b/i, 1)[0]) || preserve.test(clause)) return false;
    const instruction = clause.trim().replace(/^(?:(?:can|could|would) you )?(?:please )?(?:just )?/i, "");
    if (/^(?:(?:note|record|write|save|add|put|log|make a note)\s+(?:(?:this|that|it|a note)\s+)?(?:in|into|to)|update)\s+(?:(?:your|the|this|my|our)\s+)?notebook\b/i.test(instruction)) requested = true;
  }
  // Without a direct request, an instruction protecting several things
  // can only restrict saves. It must not fall back to automatic learning.
  return requested ?? (negative.test(text.slice(0, text.toLowerCase().lastIndexOf("notebook"))) ? false : null);
}

// Return null for ordinary conversation. A temporary or unsafe correction
// still suppresses automatic learning even though it has no offered text.
export function correctionSignal(value, { update = false, prior = false, pendingSave = false } = {}) {
  if (typeof value !== "string" || !value.trim()) return null;
  // Scan the whole bounded message. Only the proposed text has a short
  // length limit. A late restriction still applies to the whole request.
  const text = value.trim();
  const wrong = prior && explicitMistake(text);
  if (protectedKnowledge(text) || saveWithdrawn(text, pendingSave)) {
    return { wrong, direction: "", private: true };
  }
  const once = temporaryDirection(text, update);
  // A path can start a follow-up. Never skip its privacy instructions
  // or suggest saving a command as a lasting preference.
  if (text.startsWith("/")) return once ? { wrong: false, direction: "", private: true } : null;
  const durable = lasting.test(text);
  // An explicit request to save a preference follows the existing
  // memory tool's safety checks. It needs no second learning offer.
  const notebook = notebookInstruction(text);
  if (requestsMemory(text)) {
    const confirm = once || notebook === false;
    return wrong || confirm ? { wrong, direction: "", requestedTool: "memory_save", confirm } : null;
  }
  if (notebook === false) return { wrong, direction: "" };
  if (requestsSkillEdit(text)) return wrong || once || looksLikeCorrection(text)
    ? { wrong, direction: "", requestedTool: "update_skill", confirm: true } : null;
  const cue = looksLikeCorrection(text) || /^correction\b/i.test(text);
  if (!(wrong || once || cue || durable && (prior || update || specific.test(text) || /^i prefer\b/i.test(text)))) return null;
  if (notebook) return { wrong, direction: "", requestedTool: "bot_notebook", confirm: true };
  const direction = trimCue(text);
  const enough = direction.length >= 12 && normalized(direction).split(" ").length >= 3;
  const preference = enough && !once && !/\?$/.test(direction) && !/\b(?:typo|spelling mistake)\b/i.test(direction)
    && (durable || (cue || wrong) && specific.test(direction) && (prior || update));
  if (preference && (!safeDirection(value) || /\r?\n/.test(direction))) {
    return { wrong, direction: "", private: true, uneditable: safeNotebookText(value.replace(/\r\n/g, "\n")) };
  }
  return { wrong, direction: preference ? direction : "" };
}

export function replyMessage(messages, at) {
  const message = messages.findLast(item => item.role === "user" && item.sent_at === at);
  return message && !message.attachments?.length && typeof message.content === "string" ? message.content.trim() : "";
}

export function correctionText(reply, messages) {
  const text = replyMessage(messages, reply.correctedAt ?? reply.sentAt);
  return correctionSignal(reply.correctedAt ? followUpDirections(text) : text,
    { prior: true, update: !!reply.correctedAt })?.direction || "";
}

export function correctionTarget(replies, reply) {
  return replies.find(other => other.id === reply.corrects) ?? reply;
}

export function relevantSkills(target) {
  return [...new Set(target.sources.filter(source => source.kind === "skill" && source.access === "loaded" && !source.helper).map(source => source.label))];
}

// Match complete skill names. A shorter "profit" skill is not an
// alternative target when the user names "profit-and-loss".
function namedSkills(names, text) {
  const words = " " + text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, " ") + " ";
  const matches = names.filter(name => words.includes(" " + name.toLowerCase() + " ") ||
    words.includes(" " + normalized(name) + " "));
  return matches.filter(name => !matches.some(other => other !== name && other.length > name.length &&
    (" " + normalized(other) + " ").includes(" " + normalized(name) + " ")));
}

function requestedSave(text) {
  // A newer update can withdraw a save inside an unread plan control.
  // Inspect each typed direction, without the host's step wording. This
  // check can only restrict a save, never grant permission to write.
  return !!text && followUpDirections(text).split(/\r?\n\r?\n/).some(part =>
    requestsMemory(part) || notebookInstruction(part) || requestsSkillEdit(part));
}

// A withdrawal can refer to an unfulfilled request in the prior message,
// including its typed caption. Never use an attachment to authorize a save
// or to construct the text of a correction.
function previousSave(prior, history) {
  if (!prior || prior.actions?.some(action => ["memory_save", "bot_notebook", "update_skill"].includes(action.tool) &&
      ["completed", "unchanged", "verified"].includes(action.state))) return false;
  for (const stamp of [prior.updates?.at(-1), prior.sentAt]) {
    if (!stamp) continue;
    const message = history.findLast(item => item.role === "user" && item.sent_at === stamp);
    if (requestedSave(messageBeforeAttachments(message))) return true;
  }
  return false;
}

function directionSignal(ctx, turn, text, update) {
  const prior = !turn.independent && ctx.replyRecords.at(-1);
  // Raw /update may replace an instruction before the model sees it.
  // A live follow-up can also retract the previous turn's pending save.
  const pendingSave = update && (turn.reviewedDirection?.requestedTool || requestedSave(turn.userText) ||
    requestedSave(turn.current?.pendingUpdate?.text) || requestedSave(turn.current?.lastUpdate?.text)) ||
    previousSave(prior, turn.history);
  return correctionSignal(text, { update, pendingSave: !!pendingSave, prior: !!prior });
}

function guardDirection(ctx, turn, text, signal, update) {
  if (!signal) return false;
  if (signal.wrong) stopLearningReview(ctx);
  const protect = signal.private || temporaryDirection(withoutFileRestrictions(text), update) || notebookInstruction(text) === false;
  if (protect) holdKnowledge(ctx, (signal.uneditable ? uneditableKey : temporaryKey)(turn.replyRecord.id));
  const review = signal.direction && ctx.ui.reviewCorrections;
  if (review) holdKnowledge(ctx, correctionKey(turn.replyRecord.id));
  return protect || review;
}

// A disabled or uneditable inline proposal still holds automatic learning.
// Only the user's own directions can reach their specialist in this case.
// Account for earlier turns too. An unresolved or dismissed offer, undo,
// privacy restriction (even in an unread update) or unknown hold wins.
export function notebookDirectionsOnly(ctx, turn) {
  const record = turn.replyRecord;
  const signal = turn.reviewedDirection;
  if (!record || record.correction || signal?.declined || signal?.requestedTool || signal?.retry ||
      turn.current.knowledgeDeclined || !ctx.knowledgeHolds.length) return false;
  const off = readLearningConfig().mode === "off";
  // With a reviewer enabled, only lift the single-line restriction.
  if (!off && ![turn.userText, ...(turn.appliedUpdates ?? []).map(update => update.text)]
    .every(text => safeDirection(text.replace(/\r\n/g, "\n")))) return false;
  const holds = new Set(ctx.knowledgeHolds);
  for (const reply of ctx.replyRecords.toReversed()) {
    if (reply.correction || reply.more || reply.actions.some(action => action.undoneAt)) continue;
    holds.delete(uneditableKey(reply.id));
    if (off) holds.delete(correctionKey(reply.id));
    if (!holds.size) return true;
  }
  return false;
}

// The raw /update command can replace an unread message. Save a
// restriction with its receipt, even before cancellation or replacement.
// The actual instruction and any proposal still wait for the turn barrier.
export function guardUnreadDirection(ctx, turn, message) {
  if (!turn?.replyRecord || ctx.isHeadless() || ctx.dependencies.readOnly || ctx.learningSource()) return;
  const text = followUpDirections(message);
  if (text && guardDirection(ctx, turn, text, directionSignal(ctx, turn, text, true), true)) {
    turn.reviewedDirection = { wrong: !!turn.reviewedDirection?.wrong, direction: "", private: true };
  }
}

export function noteDirection(ctx, turn, message, update = false) {
  if (ctx.isHeadless() || ctx.dependencies.readOnly || ctx.learningSource()) return;
  const text = update ? followUpDirections(message) : message;
  const plan = text !== message;
  if (!text) return;
  // A user may decline the same knowledge under any name. Do not try
  // to enumerate all the ways they can ask us to finish without saving.
  // A later approval of something else never settles a held draft.
  const evidence = ctx.activeTaskEvidence;
  const held = evidence?.knowledgeHeld || ctx.knowledgeHolds.length > 0;
  if (turn.reviewedDirection?.retry) turn.reviewedDirection = null;
  if (evidence?.knowledgeHeld) turn.reviewedDirection ??= { wrong: false, direction: "", declined: true };
  const retry = turn.current?.reconsider;
  if (retry?.matches) {
    // A general retry refers only to the last decision. It never lifts
    // the hold on replacement drafts or an earlier live correction.
    if (evidence.learningRefusal && turn.reviewedDirection?.declined) {
      turn.reviewedDirection = { wrong: !!turn.reviewedDirection.wrong, direction: "", retry };
    }
    return;
  }
  const signal = directionSignal(ctx, turn, text, update);
  const skill = () => {
    const named = namedSkills(ctx.userSkills.filter(item => !item.builtIn).map(item => item.name), text);
    return named.length === 1 ? named[0] : null;
  };
  if (!signal) {
    // A later explicit request can still propose separate knowledge.
    // Show the exact draft once, regardless of a previous allow rule.
    if (held || plan || update && turn.reviewedDirection) {
      const requestedTool = requestsMemory(text) ? "memory_save" : notebookInstruction(text) ? "bot_notebook" :
        requestsSkillEdit(text) ? "update_skill" : null;
      if (requestedTool) {
        if (!held) holdKnowledge(ctx, reviewKey(turn.replyRecord.id));
        turn.reviewedDirection = { wrong: !!turn.reviewedDirection?.wrong, direction: "", requestedTool, confirm: true,
          ...(requestedTool === "update_skill" && { skill: skill() }) };
      }
    }
    return;
  }
  // A later task can still see this message. Protect an explicit one-off
  // or no-learning instruction even if no save was attempted this turn.
  // A restriction on saving a separate file is local to the file.
  guardDirection(ctx, turn, text, signal, update);
  if (!ctx.ui.reviewCorrections && signal.direction) return;
  const review = (held || plan) && signal.requestedTool;
  if ((signal.confirm || review) && !ctx.knowledgeHolds.length) holdKnowledge(ctx, reviewKey(turn.replyRecord.id));
  turn.reviewedDirection = { ...signal, ...(review && { confirm: true }),
    ...(signal.requestedTool === "update_skill" && { skill: skill() }),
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
    const named = namedSkills(names, turn.userText);
    const name = names.length === 1 ? names[0] : named.length === 1 ? named[0] : null;
    if (name) turn.feedback = { name, replyId: target.id };
  }
  // The user disputed the result even when no single skill was responsible.
  if (disputed.size) ctx.replyRecords = ctx.replyRecords.map(item => disputed.has(item.id) ? { ...item, feedback: true } : item);
  if (signal.direction && isSuccess(record.outcome) && !turn.userMessage.attachments?.length) {
    const same = text => normalized(text) === normalized(signal.direction);
    if (!ctx.replyRecords.some(item => item.correction && same(correctionText(item, ctx.conversation))) &&
        !listMemories().some(memory => memory.status === "active" && same(memory.content))) {
      record.correction = "offered";
    } else {
      // The original proposal or the saved preference already covers this.
      releaseKnowledge(ctx, correctionKey(record.id));
    }
  }
  return disputed;
}
