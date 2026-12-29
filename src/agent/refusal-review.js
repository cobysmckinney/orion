// Reopening a refusal only permits a fresh one-time prompt. It never
// grants permission, removes a saved refusal or applies to another turn.
// Only the host's user instructions can reopen a question.
import { basename, normalize } from "node:path";
import { resolveAbsPath } from "../paths.js";
import { isPlanRequest } from "./plan-controls.js";

const editVerbs = new Set([
  "add", "adjust", "amend", "append", "capitalize", "change", "correct", "cut", "delete", "edit", "fix",
  "format", "include", "insert", "make", "modify", "move", "prepend", "put", "remove", "rename", "replace",
  "revise", "rewrite", "reword", "set", "shorten", "swap", "switch", "update", "use", "write",
]);
const preserve = /^(?:(?:do not|don't|never|avoid)\s+(?:touch|chang|edit|modif|replac|remov|delet|alter|rewrit)|(?:keep|preserve|retain)\s+|leave\s+.*\b(?:alone|intact|unchanged|as is|in place)\b)/;
const chatOnly = /\b(?:(?:in|to|for|as) (?:this |the |your )?(?:chat|answer|response|reply|message)|(?:answer|reply|respond|message|note|summary)(?: only)? (?:here|below)|chat only)\b/;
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
  const question = command !== part;
  if (question && /\b(?:(?:kinds?|types?|classes|formats?) of|in general)\b/.test(subject)) return null;
  if (/\b(?:unchanged|unmodified|intact|(?:stay|remain|keep) (?:exactly )?the same|as (?:it )?is)\b/.test(subject)) return null;
  const general = question && !/^(?:the|this|that|my|these|those|our|its)\b/.test(subject);
  if (general && /\b(?:documents|files|spreadsheets|reports)\b/.test(subject)) return null;
  if (verb === "make" && /\b(?:don't|won't|not|never)\b/.test(subject)) return null;
  // "Use Final for the title" specifies a value. "Use the browser to
  // look up titles" asks for a different tool.
  if (verb === "use" && /^(?:your (?:judge?ment|discretion)|(?:the )?original)\b|\bto \w+/.test(subject)) return null;
  const indirect = question || ["make", "use", "write"].includes(verb);
  return { subject, indirect };
}

const term = word => word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word;
function words(parts) {
  const tokens = parts.join(" ").match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(tokens.map(term).filter(word =>
    !/^(?:a|an|the|to|of|it|that|this|for|in|on|as|my|please|file|document|instead|change|edit|new|other|only|just)$/.test(word)));
}
// Read names before looking for instructions. A comma or "and" inside a
// quoted name is part of the name, never a boundary between two requests.
// Resolve explicit paths lexically in the workspace. No filesystem access.
const fold = value => process.platform === "win32" ? value.toLowerCase() : value;
const fullName = name => fold(normalize(resolveAbsPath(name)));
const nameTokens = /"[^"\r\n]+"|'[^'\r\n]+'|“[^“”\r\n]+”|‘[^‘’\r\n]+’|«[^«»\r\n]+»|\x60[^\x60\r\n]+\x60|[^\s,;!?()"“”«»\x60]+/gu;

function fileReferences(text) {
  const names = [];
  const value = text.replaceAll("\0", " ").replace(nameTokens, token => {
    const quoted = /^["'“‘«\x60]/.test(token);
    const name = quoted ? token.slice(1, -1) : token.replace(/[.:]$/, "");
    if (!/\.\p{L}[\p{L}\p{N}_-]{0,12}$/u.test(name)) return token;
    const key = basename(name) === name ? fold(name) : fullName(name);
    const id = names.push(key) - 1;
    return "\0" + id + "\0" + (quoted ? "" : token.slice(name.length));
  });
  return { names, value };
}

// Keep destinations separate from text matching. A shared extension or
// a word from the file name never justifies a new prompt about a line.
function references({ parts, specific }, names) {
  const files = new Set();
  const text = parts.join(" ").replace(/\0(\d+)\0/g, (_, i) => {
    files.add(names[i]);
    return " ";
  });
  const applies = file => !files.size || files.has(file) || files.has(basename(file));
  return { applies, terms: words([text]), specific };
}

function mentions(text, terms) {
  // Relative dates in the request can translate to all digits in the file.
  if (terms.has("date") && /\b(?:\d{4}[-/.]\d\d?[-/.]\d\d?|\d\d?[-/.]\d\d?[-/.]\d{2,4})\b/.test(text)) return true;
  for (const [word] of text.matchAll(/[\p{L}\p{N}_]+/gu)) if (terms.has(term(word.toLowerCase()))) return true;
  return false;
}

function editRequest(value, names) {
  const requested = [], kept = [];
  for (const clause of value.split(/[,;!?\n]|:(?=\s)|\.(?=\s|$)|\b(?:but|then)\b/)) {
    if (chatOnly.test(clause)) continue;
    // "Keep the date and change the title" has two instructions.
    // "Why edit the date and change the title?" has none.
    let current;
    for (const phrase of clause.split(/\band\b/)) {
      const part = phrase.trim().replace(leadIn, "");
      const request = direction(part);
      if (request) {
        current = { parts: [], specific: request.indirect || /\b(?:only|just)\b/.test(phrase) };
        requested.push(current);
      } else if (preserve.test(part)) {
        current = { parts: [] };
        kept.push(current);
      } else if (!current && !/^(?:go ahead|continue|try again)?$/.test(part)) break;
      current?.parts.push(request?.subject ?? part);
      if (negative.test(part)) break;
    }
  }
  if (!requested.length) return null;
  const scopeFor = part => references(part, names);
  const changes = requested.map(scopeFor), protectedParts = kept.map(scopeFor);
  // Keep destinations and selections separate. A user can preserve the
  // title in one file and change it in another. A request may identify
  // the old or new value. Do not retain any file contents.
  return (args, refusedSelection) => {
    const file = fullName(args.path);
    const old = typeof args.old_str === "string" ? args.old_str : "";
    if (protectedParts.some(scope => scope.applies(file) && mentions(old, scope.terms))) return false;
    return changes.some(scope => scope.applies(file) && (
      !refusedSelection && !scope.specific || mentions(old, scope.terms) || mentions(args.new_str, scope.terms)));
  };
}

function repeatLast(value, lastEdit) {
  if (/^(?:(?:yes|ok(?:ay)?)[,\s]+(?:please\s+)?(?:do (?:it|that)(?: now)?|go ahead)|(?:please )?go ahead and do (?:it|that))[.! ]*$/.test(value)) return true;
  if (negative.test(value) || /\binstead\b/.test(value) || chatOnly.test(value)) return false;
  // Reopening an identical action requires reconsideration. A new goal
  // ("I now want a summary", "go ahead with the other steps") is not one.
  const changed = /^(?:please )?(?:go ahead with|try again with|i now want) (.*)$/.exec(value);
  if (changed) return !lastEdit && /^(?:this|that|it)\b/.test(changed[1]);
  return /^(?:please\s+)?(?:retry|try (?:.{1,160} )?again|ask (?:me )?again|reconsider|i (?:changed my mind|now allow|approve|authorize)|you (?:may|can) now)\b/.test(value);
}

export function reconsideration(evidence, text) {
  if (!evidence.denials.size || isPlanRequest(text)) return null;
  const { value: masked, names } = fileReferences(text);
  const value = masked.trim().toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ");
  if (evidence.heldEditTargets.size) {
    const revision = editRequest(value, names);
    if (revision) return { keys: new Set(evidence.heldEditTargets), revision };
  }
  const keys = evidence.refusedProposal();
  const lastEdit = [...keys].some(key => evidence.heldEditTargets.has(key));
  return repeatLast(value, lastEdit) ? { keys } : null;
}
