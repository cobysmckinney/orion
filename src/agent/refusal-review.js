// Reopening a refusal only permits a fresh one-time prompt. It never
// grants permission, removes a saved refusal or applies to another turn.
// Only the host's user instructions can reopen a question.
import { isPlanRequest } from "./plan-controls.js";

const editVerbs = new Set([
  "add", "adjust", "amend", "append", "capitalize", "change", "correct", "cut", "delete", "edit", "fix",
  "format", "include", "insert", "make", "modify", "move", "prepend", "put", "remove", "rename", "replace",
  "revise", "rewrite", "reword", "set", "shorten", "swap", "switch", "update", "use", "write",
]);
const preserve = /^(?:(?:do not|don't|never|avoid)\s+(?:touch|chang|edit|modif|replac|remov|delet|alter|rewrit)|(?:keep|preserve|retain)\s+|leave\s+.*\b(?:alone|intact|unchanged|as is|in place)\b)/;
const chatOnly = /\b(?:(?:in|to|for|as) (?:this |the |your )?(?:chat|answer|response|reply)|(?:answer|reply|respond|note|summary)(?: only)? (?:here|below)|chat only)\b/;
const leadIn = /^(?:(?:please|now|also|just|only|instead|do(?! not\b)|let's|let us|i (?:now )?(?:want|need) (?:you )?to)\s+)+/;
const modal = /^(?:can|will|could|would) you (?:please )?/;
const negative = /\b(?:no|not|never|don't|skip|cancel|without|avoid)\b/;
const namedRevision = /^(?:continue|proceed|go ahead) with (.+?) (?:changes?|edits?|fix(?:es)?|updates?|revisions?|corrections?)(?: instead)?$/;
const withChanges = /^(?:go ahead with|try again with|i now want) (?!nothing\b|to\b|you to\b|an? (?:answer|explanation)\b)(.+)$/;

// A general question about a capability or about progress is not a request
// to edit. For indirect wording, require a concrete reference in the user's
// instruction that matches this file, selection or proposed replacement.
function direction(part) {
  const named = namedRevision.exec(part);
  const noun = named ?? withChanges.exec(part);
  if (noun && !negative.test(part)) {
    if (!words([noun[1]]).size) return null;
    return { subject: noun[1], indirect: !named };
  }
  const command = part.replace(modal, "");
  if (/^leave (?:a |an )?(?:blank|empty|space|gap|room)\b/.test(command)) return { subject: command };
  const [, verb, subject] = /^(\w+) (.+)$/.exec(command) ?? [];
  if (!editVerbs.has(verb) || /^(?:no|nothing|neither|anything|me|us|sure)\b/.test(subject)) return null;
  if (/\b(?:0|zero|no|without)\b(?: \w+){0,3} (?:changes?|edits?|modifications?|revisions?)\b/.test(subject)) return null;
  const general = command !== part && !/^(?:the|this|that|my|these|those|our|its)\b/.test(subject);
  if (general && /\b(?:documents|files|spreadsheets|reports)\b/.test(subject)) return null;
  if (verb === "make" && /\b(?:don't|won't|not|never|unchanged|intact)\b/.test(subject)) return null;
  // "Use Final for the title" specifies a value. "Use the browser to
  // look up titles" asks for a different tool.
  if (verb === "use" && /^(?:your (?:judge?ment|discretion)|(?:the )?original)\b|\bto \w+/.test(subject)) return null;
  const indirect = general || ["make", "use", "write"].includes(verb);
  return { subject, indirect };
}

const term = word => word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
function words(parts) {
  const tokens = parts.join(" ").match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(tokens.map(term).filter(word =>
    !/^(?:a|an|the|to|of|it|that|this|for|in|on|as|my|please|file|document|instead|change|edit|new|other)$/.test(word)));
}
function mentions(text, terms) {
  for (const [word] of text.matchAll(/[\p{L}\p{N}_]+/gu)) if (terms.has(term(word.toLowerCase()))) return true;
  return false;
}

function editRequest(value) {
  const requested = [], kept = [];
  let direct = false;
  for (const clause of value.split(/[,;:!?\n]|\.(?=\s|$)|\b(?:but|then)\b/)) {
    if (chatOnly.test(clause)) continue;
    // "Keep the date and change the title" has two instructions.
    // "Why edit the date and change the title?" has none.
    let list;
    for (const phrase of clause.split(/\band\b/)) {
      const part = phrase.trim().replace(leadIn, "");
      const request = direction(part);
      if (request) {
        direct ||= !request.indirect;
        list = requested;
      } else if (preserve.test(part)) list = kept;
      else if (!list && !/^(?:go ahead|continue|try again)?$/.test(part)) break;
      list?.push(request?.subject ?? part);
      if (negative.test(part)) break;
    }
  }
  if (!requested.length) return null;
  const held = words(kept), edits = words(requested);
  // In a mixed request the user can name either the old or new value.
  // A heading could contain "Q1" even if the word "heading" is absent.
  // Preserve an ambiguous refused selection. File text stays in the call.
  return (args, refusedSelection) => {
    const old = typeof args.old_str === "string" ? args.old_str : "";
    if (refusedSelection && held.size && mentions(old, held)) return false;
    if (direct && !refusedSelection) return true;
    return mentions(old, edits) || mentions(args.new_str, edits) || mentions(args.path.split(/[\\/]/).at(-1), edits);
  };
}

function repeatLast(value, lastEdit) {
  if (/^(?:yes|ok(?:ay)?)[,\s]+(?:please\s+)?(?:do (?:it|that)(?: now)?|go ahead)[.! ]*$/.test(value)) return true;
  if (negative.test(value) || /\binstead\b/.test(value) || chatOnly.test(value)) return false;
  if (lastEdit && /^(?:please )?(?:go ahead (?:with|and)|try again with|i now want)\b/.test(value)) return false;
  return /^(?:please\s+)?(?:retry|try (?:.{1,160}\s+)?again|ask (?:me )?again|reconsider|go ahead (?:with|and)|i (?:changed my mind|now want|now allow|approve|authorize)|you (?:may|can) now)\b/.test(value);
}

export function reconsideration(evidence, text) {
  if (!evidence.denials.size || isPlanRequest(text)) return null;
  const value = text.trim().toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ");
  if (evidence.heldEditTargets.size) {
    const revision = editRequest(value);
    if (revision) return { keys: new Set(evidence.heldEditTargets), revision };
  }
  const keys = evidence.refusedProposal();
  const lastEdit = [...keys].some(key => evidence.heldEditTargets.has(key));
  return repeatLast(value, lastEdit) ? { keys } : null;
}
