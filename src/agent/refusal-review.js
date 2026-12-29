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
// Separate "keep the title in this file" from "keep this file intact".
const preserve = /^(?:(?:do not|don't|never)\s+\S+|(?:make )?no (?:changes?|edits?|modifications?)|keep|preserve|retain|leave|protect|skip|avoid|omit|exclude)\s+/;
const unchanged = /^\0\d+\0(?: \0\d+\0)* (?:must |should |will |shall )?(?:remain|stay|be|is|are) (?:unchanged|unmodified|untouched|intact|as is|off limits)\b/;

// A protected file can have a narrower subject ("keep the title in X").
// If the person names the file itself, protecting it doesn't depend on
// the file containing a word like "alone" or "untouched".
function fieldInFile(subject) {
  const prefix = subject.split("\0", 1)[0].trim();
  const selection = /^(.+) (?:of|in|on|for|inside|within)(?: (?:the|my|our|file|document))*$/.exec(prefix);
  return selection && !/\b(?:anything|everything|nothing|all|any)\b/.test(selection[1]) && words([selection[1]]).size > 0;
}
const withdrawn = /(?:^|[.!?,;]\s*|\bbut\s+)(?:actually[, ]+)?(?:never ?mind|cancel (?:it|that)|scratch that|forget (?:it|that)|stop)[. !]*$/;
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
// Quoted and unquoted components of a path form a single reference.
// For example, the basename in current/"Project Notes.txt" must never
// match the same name under a different directory.
const quotedPart = /"[^"\r\n]+"|'[^'\r\n]+'|“[^“”\r\n]+”|‘[^‘’\r\n]+’|«[^«»\r\n]+»|\x60[^\x60\r\n]+\x60/gu;
const plainPart = /[\\/]|[^\s,;!?()"“”‘’«»\x60\\/]+/u;
const nameTokens = new RegExp("(?:" + quotedPart.source + "|" + plainPart.source + ")+", "gu");

// Keep dates, abbreviations and contact details in the instruction. A
// directory component is sufficient to identify a file, even when its
// name has no extension. Do not probe the filesystem to guess a name.
function fileName(name, quoted, before, knownFiles) {
  if (!name || /^(?:[a-z][\w+.-]*:\/\/|www\.|mailto:)|^[^\s/\\]+@[^\s/\\]+\./i.test(name)) return false;
  if (/^\d+(?:[./]\d+)+$/.test(name)) return false;
  if (/[\\/]/.test(name)) return true;
  // A bare name like README can be an actual destination. Use the
  // host's existing records, and avoid treating "the date" as a file.
  const destination = /\b(?:in|of|from|on|except|excluding|edit|editing|file|named|called|keep|leave|skip|avoid|touch|besides|but|preserve)\s+$/i.test(before);
  if ((quoted || destination) && knownFiles.has(fold(name))) return true;
  if (!quoted && (/^(?:\p{L}\.)+\p{L}$/u.test(name) || /\.(?:com|org|net|edu|gov|io|co\.uk)$/i.test(name))) return false;
  return /\.[\p{L}\p{N}][\p{L}\p{N}_-]{0,12}$/u.test(name);
}

function fileReferences(text, actions) {
  const knownFiles = new Set();
  for (const action of actions ?? []) {
    if (action.name === "edit_file" && action.target) knownFiles.add(basename(action.target));
  }
  const names = [];
  const value = text.replaceAll("\0", " ").replace(nameTokens, (token, index, input) => {
    const raw = token.replace(/[.:]$/, "");
    const name = raw.replace(quotedPart, part => part.slice(1, -1));
    if (!fileName(name, name !== raw, input.slice(Math.max(0, index - 32), index), knownFiles)) return token;
    const key = basename(name) === name ? fold(name) : fullName(name);
    const id = names.push(key) - 1;
    return "\0" + id + "\0" + token.slice(raw.length);
  });
  return { names, value };
}

// Keep destinations separate from text matching. A shared extension or
// a word from the file name never justifies a new prompt about a line.
const matchesFile = (files, file) => files.has(file) || files.has(basename(file));
function references({ parts, specific, protectedPart }, names) {
  const files = new Set();
  const subject = parts.join(" ");
  const text = subject.replace(/\0(\d+)\0/g, (_, i) => {
    files.add(names[i]);
    return " ";
  });
  const applies = file => !files.size || matchesFile(files, file);
  const terms = words([text]);
  const entire = protectedPart && files.size > 0 && !fieldInFile(subject);
  return { applies, terms, entire, specific: specific || terms.has("date") };
}

function mentions(text, terms) {
  // Relative dates in the request can translate to all digits in the file.
  if (terms.has("date") && /\b(?:\d{4}[-/.]\d\d?[-/.]\d\d?|\d\d?[-/.]\d\d?[-/.]\d{2,4})\b/.test(text)) return true;
  for (const [word] of text.matchAll(/[\p{L}\p{N}_]+/gu)) if (terms.has(term(word.toLowerCase()))) return true;
  return false;
}

// Split exceptions before classifying positive instructions. Neither
// "all files except X" nor "in Y instead of X" proposes an edit to X.
// The tokens are indexes into the original, case-preserving file list.
function separateExceptions(value, names) {
  const excluded = new Set();
  // Capture a list before splitting at a comma or "and". The scope
  // applies to the whole list, including a final "and" after a comma.
  const group = /\0\d+\0(?:\s*(?:,(?:\s*(?:and|or)\b)?|(?:and|or)\b)\s*\0\d+\0)*/g;
  const grouped = value.replace(group, list => list.match(/\0\d+\0/g).join(" "));
  const exception = /\b(?:(?:except|excluding|with the exception of|aside from|apart from|other than|instead of|rather than|besides|without|minus|save for|not including)\b[^,;!?.\n\0]{0,72}|(?:but|not) (?:in |on |for |the |file )*)(\0\d+\0(?: \0\d+\0)*)/g;
  const instruction = grouped.replace(exception, (_, paths) => {
    for (const match of paths.matchAll(/\0(\d+)\0/g)) excluded.add(names[match[1]]);
    return " ";
  });
  return { instruction, excluded };
}

function editRequest(text, names) {
  const requested = [], kept = [];
  const { instruction: value, excluded } = separateExceptions(text, names);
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
      } else if (preserve.test(part) || unchanged.test(part)) {
        current = { parts: [], protectedPart: true };
        kept.push(current);
      } else if (!current && !/^(?:go ahead|continue|try again)?$/.test(part)) break;
      current?.parts.push(request?.subject ?? part.replace(preserve, ""));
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
    if (matchesFile(excluded, file)) return false;
    const old = typeof args.old_str === "string" ? args.old_str : "";
    if (protectedParts.some(scope => scope.applies(file) && (scope.entire || mentions(old, scope.terms)))) return false;
    return changes.some(scope => scope.applies(file) && (
      !refusedSelection && !scope.specific || mentions(old, scope.terms) || mentions(args.new_str, scope.terms)));
  };
}

// The host already holds the exact proposal's hashes. Match any additional
// constraints in a retry against the actual next call, without retaining
// another copy of the declined operation or allowing a paraphrase of it.
const sameProposal = () => true;
function repeatLast(value, names) {
  if (value.length > 512 || negative.test(value) || /\binstead\b/.test(value) || chatOnly.test(value)) return null;
  const request = value.replace(/[.!? ]+$/, "").replace(/,? please$/, "")
    .replace(/^(?:yes|ok(?:ay)?)[, ]+/, "").replace(modal, "").replace(/^please[, ]+/, "");
  if (/^(?:retry|try(?: (?:it|that|this))? again|ask (?:me )?again|reconsider|i changed my mind|(?:go ahead and )?do (?:it|that)(?: now)?|go ahead)$/.test(request)) return sameProposal;
  // A request to try *reading* a file again says nothing about a
  // declined edit. Never discard the words between “try” and “again”.
  const retry = /^(?:try (.+) again|(?:retry|reconsider|ask (?:me )?again about|go ahead with|i now (?:want|allow)|i approve|i authorize|you (?:may|can) now) (.+))$/.exec(request);
  if (!retry) return null;
  const what = (retry[1] ?? retry[2]).replace(/^(?:the|that|this|same) /, "")
    .replace(/^(?:(?:previously|last|just) )?(?:denied|refused|declined|rejected) /, "")
    .replace(/ (?:now that|since|because) (?:approval|permission|access) (?:is|was|has been) (?:available|granted|restored)$/, "");
  // A row retry still needs the feature's normal source, identity,
  // destination and outcome checks, and a new one-time approval.
  if (/^(?:(?:batch|csv) )?row$/.test(what)) return tool => typeof tool.args?.batch_link === "string";
  if (/^(?:it|this|that|(?:same )?(?:action|operation|request))$/.test(what)) return sameProposal;
  if (/^(?:(?:create|creating) (?:the )?)?(?:folder|directory)(?:\. create it)?$/.test(what)) return tool => tool.name === "make_directory";
  const edit = /^(?:edit(?:ing)?|chang(?:e|ing))(?: (?:the )?file)?(?: \0(\d+)\0)?$/.exec(what);
  if (edit) return tool => {
    if (tool.name !== "edit_file" || typeof tool.args?.path !== "string") return false;
    const file = fullName(tool.args.path);
    const named = names[edit[1]];
    return !named || named === file || named === basename(file);
  };
  const save = /^(?:save|saving)(?: (?:the |this |that )?(?:skill )?([\w-]+))?$/.exec(what);
  if (!save) return null;
  const name = save[1];
  return tool => tool.name === "save_skill" && (!name || name === "skill" || tool.args?.name === name);
}

export function reconsideration(evidence, text) {
  if (!evidence.denials.size || isPlanRequest(text)) return null;
  const { value: masked, names } = fileReferences(text, evidence.actions);
  const value = masked.trim().toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ");
  if (withdrawn.test(value)) return null;
  if (evidence.heldEditTargets.size) {
    const revision = editRequest(value, names);
    if (revision) return { keys: new Set(evidence.heldEditTargets), revision };
  }
  const keys = evidence.refusedProposal();
  const matches = repeatLast(value, names);
  return keys.size && matches ? { keys, matches } : null;
}
