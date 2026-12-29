// Reopening a refusal only permits a new one-time *question*. It never
// grants permission, removes a saved refusal or applies to another turn.
// This runs on user instructions, never on a model's proposal or plan.
import { isPlanRequest } from "./plan-controls.js";

// Look for affirmative directions at a clause boundary. A word like
// "edit" in a question, a refusal or a description isn't a new request.
const editVerbs = new Set([
  "add", "adjust", "amend", "append", "capitalize", "change", "correct", "cut", "delete", "edit", "fix",
  "format", "include", "insert", "make", "modify", "move", "prepend", "put", "remove", "rename", "replace",
  "revise", "rewrite", "reword", "set", "shorten", "swap", "update", "use", "write",
]);
const preserve = /^(?:(?:do not|don't|never|avoid)\s+(?:touch|chang|edit|modif|replac|remov|delet|alter|rewrit)|(?:keep|preserve|retain)\s+|leave\s+.*\b(?:alone|intact|unchanged|as is|in place)\b)/;
const chatOnly = /\b(?:(?:in|to) (?:this |the )?chat|(?:answer|reply|respond|note|summary)(?: only)? (?:here|below)|chat only)\b/;

const leadIn = /^(?:(?:please|now|also|just|only|instead|(?:can|will|could|would) you|i (?:now )?(?:want|need) (?:you )?to)\s+)+/;
// A revision can name new values without a verb, as in "try again with
// a new date and footer". This does not withdraw the original refusal.
const withChanges = /^(?:go ahead with|try again with|i now want) (?!nothing\b|to\b|you to\b|an? (?:answer|explanation)\b)\S/;
const negative = /\b(?:no|not|never|don't|skip|cancel|without|avoid)\b/;

function directsChange(part) {
  if (withChanges.test(part)) return !negative.test(part);
  if (/^leave (?:a |an )?(?:blank|empty|space|gap|room)\b/.test(part)) return true;
  const [, verb, object] = /^(\w+) (.+)$/.exec(part) ?? [];
  if (!editVerbs.has(verb) || /^(?:no|nothing|neither|anything|me|us|sure)\b/.test(object)) return false;
  if (/^(?:documents|files|spreadsheets|reports)(?: in general)?$/.test(object)) return false;
  if (verb === "use" && /^(?:your (?:judge?ment|discretion)|(?:the )?original)\b/.test(object)) return false;
  return true;
}

function editRequest(value) {
  const requested = [], kept = [];
  for (const clause of value.split(/[,;:!?\n]|\.(?=\s|$)|\b(?:but|then)\b/)) {
    if (chatOnly.test(clause)) continue;
    // "Keep the date and change the title" has two instructions.
    // "Why edit the date and change the title?" has none.
    for (const phrase of clause.split(/\band\b/)) {
      const part = phrase.trim().replace(leadIn, "");
      if (directsChange(part)) requested.push(part);
      else if (preserve.test(part)) kept.push(part);
      else if (!/^(?:go ahead|continue|try again)?$/.test(part)) break;
      if (negative.test(part)) break;
    }
  }
  if (!requested.length) return null;

  // During a mixed request, keep a refused selection protected unless the
  // user names it for revision. A formatting constraint on another clause
  // doesn't block a requested title change. No file text is retained.
  const words = parts => new Set(parts.join(" ").match(/[\p{L}\p{N}_]+/gu)?.filter(word =>
    !/^(?:a|an|the|to|of|it|that|this|for|in|on|as|my|please)$/.test(word)));
  if (!kept.length) return () => false;
  const held = words(kept), edits = words(requested);
  function mentions(text, terms) {
    for (const [word] of text.matchAll(/[\p{L}\p{N}_]+/gu)) if (terms.has(word.toLowerCase())) return true;
    return false;
  }
  // A heading can contain "Q1" rather than the word "heading". The
  // requested replacement can also identify what the user wants changed.
  return (old, next) => mentions(old, held) || !(mentions(old, edits) || mentions(next, edits));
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
    const preserveSelection = editRequest(value);
    if (preserveSelection) return { keys: new Set(evidence.heldEditTargets), differentEdits: true, preserveSelection };
  }
  const keys = evidence.refusedProposal();
  const lastEdit = [...keys].some(key => evidence.heldEditTargets.has(key));
  return repeatLast(value, lastEdit) ? { keys } : null;
}
