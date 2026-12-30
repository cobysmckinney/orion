// Reopening a refusal only permits a fresh one-time prompt. It never
// grants permission, removes a saved refusal or applies to another turn.
// Only the host's user instructions can reopen a question.
import { lstatSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { resolveAbsPath } from "../paths.js";
import { TASK_PAUSE_TEXT, withdrawn } from "../message-input.js";
import { isPlanRequest } from "./plan-controls.js";

const editVerbs = new Set([
  "add", "adjust", "amend", "append", "capitalize", "change", "correct", "cut", "delete", "edit", "fix",
  "format", "include", "insert", "make", "modify", "move", "prepend", "put", "remove", "rename", "replace",
  "revise", "rewrite", "reword", "set", "shorten", "swap", "switch", "update", "use", "write",
]);
// Separate "keep the title in this file" from "keep this file intact".
const preserve = /^(?:(?:i )?(?:do not|don't|never)\s+\S+|(?:make )?no (?:changes?|edits?|modifications?)|nothing (?:in|to|with)|hands off|keep(?:ing)?|preserv(?:e|ing)|retain(?:ing)?|leav(?:e|ing)|protect(?:ing)?|skip(?:ping)?|avoid(?:ing)?|omit(?:ting)?|exclud(?:e|ing)|ignor(?:e|ing))\s+/;

// "The heading should stay as it is" and "the file must not be
// edited" put the protected object before the instruction. Return the
// object alone, so a word in the predicate never matches file content.
const fixedState = / (?:(?:must|should|will|shall|can|could|would|to|is to|are to|has to|have to|needs? to) )?(?:(?:remains?|stays?|be|is|are) )?(?:left )?(?:unchanged|unmodified|untouched|intact|alone|as[- ](?:(?:it|they) )?(?:is|are)|the same|off[- ]limits)\b/;
const noChange = / (?:(?:must|should|will|shall|may|can|could|would|does|do|is|are) not|cannot|(?:must|should|wo|ca|could|would|does|do|is|are)n't) (?:to )?(?:be |get )?(?:chang|modif|edit|updat|touch|rewrit|alter|replac)/;
function restrictionIndex(text) {
  const negative = text.search(noChange);
  const fixed = text.search(fixedState);
  return negative < 0 ? fixed : fixed < 0 ? negative : Math.min(negative, fixed);
}

function protectedSubject(part) {
  const phrase = part.replace(/^(?:i (?:want|need|would like)|i'd like|(?:ensure|make sure)(?: that)?) /, "");
  const index = restrictionIndex(phrase);
  return index > 0 ? phrase.slice(0, index) : null;
}

// A protected file can have a narrower subject ("keep the title in X").
// If the person names the file itself, protecting it doesn't depend on
// the file containing a word like "alone" or "untouched".
function fieldInFile(subject) {
  const prefix = subject.split("\0", 1)[0].trim();
  const selection = /^(.+) (?:of|in|on|for|inside|within)(?: (?:the|my|our|file|document))*$/.exec(prefix);
  if (!selection || /\b(?:anything|everything|nothing)\b/.test(selection[1])) return false;
  // "All headings" names a field. "All of" or "any part of" does not.
  return [...words([selection[1]])].some(word => !/^(?:all|any|every|part|making|changing|editing|touching|modifying)$/.test(word));
}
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
// Recognize a possible destination on every volume, including case-sensitive
// ones. Dropping a differently spelled destination would broaden the request
// to every file. Keep the spelling intact for the actual identity check.
const candidateName = name => name.normalize("NFC").toLowerCase();
const fullName = name => normalize(resolveAbsPath(name));
// Quoted and unquoted components of a path form a single reference.
// For example, the basename in current/"Project Notes.txt" must never
// match the same name under a different directory.
const quotedPart = /"[^"\r\n]+"|'[^'\r\n]+'|“[^“”\r\n]+”|‘[^‘’\r\n]+’|«[^«»\r\n]+»|\x60[^\x60\r\n]+\x60/gu;
const plainPart = /[\\/]|[^\s,;!?()"“”‘’«»\x60\\/]+/u;
const nameTokens = new RegExp("(?:" + quotedPart.source + "|" + plainPart.source + ")+", "gu");

// Keep dates, abbreviations and contact details in the instruction. A
// directory component is sufficient to identify a file, even when its
// name has no extension. Do not probe the filesystem to guess a name.
function fileName(name, quoted, before, after, knownFiles) {
  if (!name || /^(?:[a-z][\w+.-]*:\/\/|www\.|mailto:)|^[^\s/\\]+@[^\s/\\]+\./i.test(name)) return false;
  if (/^\d+(?:[./]\d+)+$/.test(name)) return false;
  if (/[\\/]/.test(name)) return true;
  // A bare name like README can be an actual destination. Use the
  // host's existing records, and avoid treating "the date" as a file.
  const destination = /\b(?:in|of|from|on|for|except|excluding|edit|editing|file|named|called|keep|leave|skip|avoid|touch|touching|modify|ignore|besides|but|preserve)\s+$/i.test(before);
  if (destination && (quoted || /^(?:README|LICENSE|CHANGELOG|CONTRIBUTING|[\p{L}\d]+[-_][\p{L}\d_-]+)$/u.test(name))) return true;
  if (knownFiles.has(candidateName(name))) {
    // A known extensionless name can be lowercase. In "do not change
    // readme" or "readme should stay untouched" it is the protected file.
    const protectedFile = /\b(?:do not|don['’]?t|never|avoid|without)\s+\w+\s+$/i.test(before) ||
      restrictionIndex(after.toLowerCase()) === 0;
    if (quoted || destination || protectedFile || /\p{Lu}/u.test(name)) return true;
  }
  if (!quoted && (/^(?:\p{L}\.)+\p{L}$/u.test(name) || /\.(?:com|org|net|edu|gov|io|co\.uk)$/i.test(name))) return false;
  return /\.[\p{L}\p{N}][\p{L}\p{N}_-]{0,12}$/u.test(name);
}

function fileReferences(text, actions) {
  const knownFiles = new Set();
  for (const action of actions ?? []) {
    if (action.name === "edit_file" && action.target) knownFiles.add(candidateName(basename(action.target)));
  }
  const names = [];
  const value = text.replaceAll("\0", " ").replace(nameTokens, (token, index, input) => {
    const raw = token.replace(/[.:…]+$/, "");
    const name = raw.replace(quotedPart, part => part.slice(1, -1));
    const after = index + token.length;
    if (!fileName(name, name !== raw, input.slice(Math.max(0, index - 32), index), input.slice(after, after + 100), knownFiles)) return token;
    const key = basename(name) === name ? name : fullName(name);
    const id = names.push(key) - 1;
    return "\0" + id + "\0" + token.slice(raw.length);
  });
  return { names, value };
}

// Only at the actual prompt boundary, compare two spellings of a known
// destination. Never enumerate files or read contents. On a case-sensitive
// volume two distinct names are not interchangeable, even on macOS.
function matchesFile(file, name, protectedPart = false) {
  if (name === file || name === basename(file)) return true;
  const requested = basename(name) === name ? join(dirname(file), name) : name;
  if (candidateName(requested) !== candidateName(file)) return false;
  if (protectedPart && (process.platform === "darwin" || process.platform === "win32")) return true;
  if (process.platform === "win32" && !/^[a-z]:\\/i.test(file)) return false;
  try {
    // Windows supports case-sensitive directories too. Use the actual
    // file IDs, not a canonical path that might itself fold case.
    const a = lstatSync(file, { bigint: true });
    const b = lstatSync(requested, { bigint: true });
    return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
      a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
  } catch { return false; }
}

// Keep destinations separate from text matching. A shared extension or
// a word from the file name never justifies a new prompt about a line.
function references({ parts, specific, protectedPart }, names) {
  const files = new Set();
  const subject = parts.join(" ");
  const text = subject.replace(/\0(\d+)\0/g, (_, i) => {
    files.add(names[i]);
    return " ";
  });
  const applies = file => !files.size || [...files].some(name => matchesFile(file, name, protectedPart));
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
const clauseBreak = /[,;!?\n…–—]|\s-\s|:(?=\s)|\.(?=\s|$)|\b(?:but|then)\b/;
function separateExceptions(value) {
  // Capture a list before splitting at a comma or "and". The scope
  // applies to the whole list, including a final "and" after a comma.
  const group = /\0\d+\0(?:\s*(?:,(?:\s*(?:and|or)\b)?|(?:and|or)\b)\s*\0\d+\0)*/g;
  const grouped = value.replace(group, (list, offset) => {
    const paths = list.match(/\0\d+\0/g);
    if (paths.length === 1) return list;
    // In "edit X and Y should stay unchanged", Y starts a separate
    // instruction. In "X and Y should stay unchanged", both are protected.
    const before = value.slice(Math.max(0, offset - 200), offset).split(clauseBreak).at(-1).trim();
    const after = value.slice(offset + list.length, offset + list.length + 100);
    if (restrictionIndex(after) === 0 && before && !preserve.test(before + " ") &&
        !/^(?:(?:the|files?|documents?|my|our) *)+$/.test(before)) {
      return paths[0] + ", " + paths.slice(1).join(" ");
    }
    return paths.join(" ");
  });
  // Interpret an exception as a preservation clause. Keep its subject
  // intact so "without changing the title in X" only protects that field.
  const exception = /\b(?:(?:except|excluding|with the exception of|aside from|apart from|other than|instead of|rather than|besides|without|minus|save for|not including)\b([^,;!?.\n\0]{0,72})|(?:but|not) (?:in |on |for |the |file )*)(\0\d+\0(?: \0\d+\0)*)/g;
  return grouped.replace(exception, (_, subject, paths) => ", keep " + (subject ?? "") + paths + ", ");
}

function editRequest(text, names) {
  const requested = [], kept = [];
  let retracted = false;
  const value = separateExceptions(text);
  for (const clause of value.split(clauseBreak)) {
    if (chatOnly.test(clause)) continue;
    // "Keep the date and change the title" has two instructions.
    // "Why edit the date and change the title?" has none.
    let current;
    // Split "with X untouched", but leave "replace X with Y" intact.
    const separate = clause.replace(/\bwith /g, (word, i) => {
      const following = clause.slice(i + word.length, i + word.length + 160).split(/\band\b/)[0];
      return protectedSubject(following) ? "and " : word;
    });
    for (const phrase of separate.split(/\b(?:and|while|whilst)\b/)) {
      const part = phrase.trim().replace(leadIn, "");
      // Retract earlier requests, never protections. A subsequent
      // instruction can still name a different edit in the same message.
      if (withdrawn(part)) {
        requested.length = 0;
        retracted = true;
        current = null;
        continue;
      }
      const subject = preserve.test(part) ? part.replace(preserve, "") : protectedSubject(part);
      const request = direction(part);
      if (request) {
        current = { parts: [], specific: retracted || request.indirect || /\b(?:only|just)\b/.test(phrase) };
        requested.push(current);
      } else if (subject) {
        current = { parts: [], protectedPart: true };
        kept.push(current);
      } else if (!current && !/^(?:go ahead|continue|try again)?$/.test(part)) break;
      current?.parts.push(request?.subject ?? subject ?? part);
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
  const saving = /^(?:actually[, ]+)?(?:please )?(?:go ahead and )?(?:remember|save|store|record) (?:that|this|the) (preference|memory|notebook entry|notebook change)$/.exec(request);
  if (saving) return tool => tool.name === (saving[1].startsWith("notebook") ? "bot_notebook" : "memory_save");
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
    return !named || matchesFile(file, named);
  };
  const save = /^(?:save|saving)(?: (?:the |this |that )?(?:skill )?([\w-]+))?$/.exec(what);
  if (!save) return null;
  const name = save[1];
  return tool => tool.name === "save_skill" && (!name || name === "skill" || tool.args?.name === name);
}

export function reconsideration(evidence, text) {
  if (!evidence.denials.size || isPlanRequest(text) || text.split("\n\n").includes(TASK_PAUSE_TEXT)) return null;
  const { value: masked, names } = fileReferences(text, evidence.actions);
  const value = masked.trim().toLowerCase().replaceAll("’", "'").replace(/[ \t]+/g, " ");
  if (evidence.heldEditTargets.size) {
    const revision = editRequest(value, names);
    if (revision) return { keys: new Set(evidence.heldEditTargets), revision };
  }
  const keys = evidence.refusedProposal();
  const matches = repeatLast(value, names);
  return keys.size && matches ? { keys, matches } : null;
}
