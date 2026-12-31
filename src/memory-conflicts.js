// Finds saved memories that give another answer than a new one ("the scanner
// runs on SCAN01" and "... on SCAN02"), from the words alone: no model
// request, no index on disk. A warning is a clue for the user or the model.
// Nothing here changes, hides or merges a memory.
//
// Each statement is read as a subject and what is said of it. Two disagree
// when the same subject gets different values of one kind (two servers, two
// weekdays) or when one denies the other. The rules prefer missing a conflict
// to warning about two facts that agree: test/memory-conflicts.test.js
// measures both on made-up memories.
import { createHash } from "node:crypto";
import { tokenize } from "./search-terms.js";
import { oneLine } from "./plain-text.js";

export const MAX_SIMILAR = 3;
const MAX_PAIRS = 100;
// The subject of a long note is near its start.
const MAX_TEXT = 1_500;
const MAX_STATEMENTS = 20;
const NEAR_DUPLICATE = 0.75;

const words = text => new Set(text.split(" "));
// Words that name a value's slot rather than another subject.
const SLOTS = words("host server machine computer name address location site current currently now new environment env");
// "The backup host" and "the host" are two things; so are these in what is said.
const LIMITS = words("backup secondary second spare test staging temporary old former except unless until during when if only planned next last some");
// The same service in two environments is two things. A fact that names none
// is about production. Words of the second list are often said in passing.
const environments = list => list.flatMap(line => line.split("|").map((word, _, group) => [word, group[0]]));
const CLEAR = new Map(environments(["|prod|production", "development|dev", "test|qa", "staging|preprod", "acceptance|uat", "sandbox"]));
const LOOSE = new Map(environments(["test|testing", "reporting", "training", "demo", "recovery"]));
const ENVIRONMENTS = new Map([...LOOSE, ...CLEAR]);
// What may stand between an environment and its thing ("the test environment
// database") or follow it ("for testing purposes").
const FILLERS = words("environment env system systems instance cluster area purposes server host machine");
const LINK = /(?<![\p{L}\p{N}_-])(?:(is|are|=|equals?|remains?|stays?|moved to)|(was|were|had|used to)|(runs?|lives?|sits?|resides?)|(uses?|has|have|includes?|contains?|supports?|needs?|requires?|owns?|manages?|likes?|works?|knows?|covers?|serves?|handles?|drinks?|speaks?)|(starts?|begins?|ends?|opens?|closes?|expires?|renews?|costs?|takes?|keeps?|leaves?|arrives?|happens?|meets?|reports?|sends?|goes|go|prefers?|wants?|allows?|blocks?|listens?|points?|connects?|exports?|signs?))(?![\p{L}\p{N}_-])|:(?=\s)/iu;
const PLACE = /(?<=\S\s)(?:on|at|in|to|by)(?=\s)/i;
const DENIAL = /\b(?:not|never|no longer|cannot|\w+n['’]t)\b/i;
const CHOICES = [
  ["short", "brief", "concise", "|", "long", "detailed", "thorough"], ["light", "|", "dark"], ["morning", "|", "afternoon", "|", "evening"],
  ["hourly", "|", "daily", "nightly", "|", "weekly", "|", "monthly", "|", "quarterly", "|", "yearly"],
  ["enabled", "on", "|", "disabled", "off"], ["metric", "|", "imperial"], ["formal", "|", "informal", "casual", "friendly"],
  ["open", "|", "closed"], ["required", "mandatory", "|", "optional"], ["allowed", "|", "blocked", "forbidden"],
];
const choices = new Map();
for (const [group, list] of CHOICES.entries()) {
  let side = 0;
  for (const word of list) if (word === "|") side++; else if (word !== "on" && word !== "off") choices.set(word, [group, String(side)]);
}
const DAY = "mon|tues|wednes|thurs|fri|satur|sun";
const MONTH = "january|february|march|april|may|june|july|august|september|october|november|december";
// In order: a longer form is taken before the number inside it.
const VALUES = [
  ["address", /\bhttps?:\/\/[^\s,;]+|\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\\\\[^\s,;]+|\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d+)?\b/gi],
  ["date", new RegExp(`\\b\\d{4}-\\d\\d(?:-\\d\\d)?\\b|\\b(?:${MONTH}) \\d{1,2}\\b|\\b\\d{1,2} (?:${MONTH})\\b`, "gi")],
  ["time", /\b\d{1,2}:\d\d(?:\s?[ap]m)?\b|\b\d{1,2}\s?[ap]m\b/gi],
  ["day", new RegExp(`\\b(?:${DAY})days?\\b`, "gi")],
  ["month", new RegExp(`\\b(?:${MONTH.replace("|may", "")})\\b`, "gi")],
  ["id", /\b[a-z]{2,16}-?\d{1,12}\b/gi],
  ["version", /\bv?\d+(?:\.\d+)+\b/gi],
  ["number", /\b\d[\d,-]*\b/g],
  ["name", /(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}-]+(?: \p{Lu}[\p{L}\p{N}-]+)*/gu],
];

function statementsOf({ description = "", content = "" }) {
  const split = text => oneLine(text.slice(0, MAX_TEXT).replace(/[\r\n]+/g, ". ")).split(/(?<!\bDr|\bMr|\bMs|\bMrs)[.;!?](?:\s|$)/);
  return [...split(description).map(text => ({ text, head: true })), ...split(content).map(text => ({ text, head: false }))]
    .map(item => ({ ...item, text: item.text.trim() })).filter(item => item.text).slice(0, MAX_STATEMENTS);
}

// What a statement says: its values by kind, and its other words.
function reading(text) {
  const values = new Map();
  const add = (kind, value) => values.set(kind, (values.get(kind) ?? new Set()).add(value));
  let rest = text;
  for (const [kind, pattern] of VALUES) {
    rest = rest.replace(pattern, (match, ...args) => {
      const offset = args.find(Number.isInteger), whole = args.find((arg, i) => i > args.indexOf(offset) && typeof arg === "string");
      let key = kind;
      // "30 days" and "30 users" are not two answers to one question.
      if (kind === "number") key += " " + (tokenize(whole.slice(offset + match.length))[0] ?? "");
      add(key, match.toLowerCase().replace(/^(\w+day)s$/, "$1"));
      return " ";
    });
  }
  const others = new Set();
  for (const word of tokenize(rest)) {
    const choice = choices.get(word);
    if (choice) add("choice " + choice[0], choice[1]);
    else if (!SLOTS.has(word)) others.add(word);
  }
  return { values, others };
}

// The environment a text gives to a subject, and the text without it:
// "production web server", "web server for reporting", "database (test)". Not
// "seen while testing the update". setting is null when it names none.
// isSubject(word): one of the subject's own words.
function environmentIn(text, isSubject) {
  const parts = [...text.matchAll(/[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu)].map(({ 0: word, index }) => ({ word: word.toLowerCase(), index }));
  const word = index => parts[index]?.word ?? "";
  const isWord = index => /[\p{L}\p{N}_]/u.test(word(index));
  const skip = (index, step) => { while (FILLERS.has(word(index))) index += step; return index; };
  // Nothing more is said of it after this place.
  const ends = index => !isWord(skip(index, 1));
  const describes = index => {
    const next = skip(index + 1, 1), clear = CLEAR.has(word(index));
    if (isSubject(word(next))) {
      if (clear) return true;
      // "Testing scanner updates" is about the testing.
      let end = next;
      while (isWord(end) && (isSubject(word(end)) || FILLERS.has(word(end)) || SLOTS.has(word(end)))) end++;
      if (!isWord(end)) return true;
    } else if (!isWord(next) && parts.slice(index + 1, next).some(part => isSubject(part.word))) return true;
    if (!ends(index + 1)) return false;
    let last = index - 1;
    if (["the", "our"].includes(word(last))) last--;
    const joined = ["for", "in", "on", "(", "-", "–"].includes(word(last));
    if (!joined && !clear) return false;
    last = skip(joined ? last - 1 : last, -1);
    return isSubject(word(last)) || SLOTS.has(word(last));
  };
  const found = parts.filter(({ word }, index) => ENVIRONMENTS.has(word) && describes(index));
  let rest = text;
  for (const { word, index } of found.toReversed()) rest = rest.slice(0, index) + " " + rest.slice(index + word.length);
  return { rest, setting: found.length ? [...new Set(found.map(({ word }) => ENVIRONMENTS.get(word)))].sort().join(" ") : null };
}
// "... runs on SQL03 for reporting", at the end of what is said.
const SAID_FOR = new RegExp(`\\s(?:for|in)\\s+(?:the\\s+)?(${[...ENVIRONMENTS.keys()].filter(Boolean).join("|")})(?:\\s+(?:${[...FILLERS].join("|")}))?\\s*$`, "i");

const isOwnWord = word => !ENVIRONMENTS.has(word) && tokenize(word).length > 0;
const isValueOnly = ({ values, others }) => !others.size && (values.has("name") || values.has("id"));

function parseStatement({ text, head }) {
  const denied = DENIAL.test(text);
  const plain = text.replace(DENIAL, " ").replace(/\b(?:does|do|did|can)\b/gi, " ");
  let link = LINK.exec(plain);
  // "Compliance scanner on SCAN01" has no verb.
  link ??= PLACE.exec(plain);
  if (!link) return null;
  const [, be, past, stay, many, other] = link;
  // What was true before does not contradict what is true now.
  if (past) return null;
  let subject = plain.slice(0, link.index), setting, said = plain.slice(link.index + link[0].length);
  // "Omar Diaz is the network lead" answers "who is the network lead?".
  if (be && /^\s+(?:the|our|my)\s/i.test(said) && isValueOnly(reading(subject))) [subject, said] = [said, " " + subject];
  const relation = many || other ? tokenize(link[0])[0] ?? link[0].toLowerCase() : "is";
  ({ rest: subject, setting } = environmentIn(subject, isOwnWord));
  said = said.replace(SAID_FOR, (_, word) => { setting ??= ENVIRONMENTS.get(word.toLowerCase()); return ""; });
  const about = tokenize(subject);
  const { values, others } = reading(said);
  const core = about.filter(word => !SLOTS.has(word));
  const named = new Set(core.length ? core : about);
  // "Prefers short replies": the object says what the preference is about.
  if (!named.size) {
    if (!others.size) return null;
    for (const word of others) named.add(word);
  }
  return { key: [relation, ...[...named].sort()].join(" "), many: Boolean(many), denied, values, others, head, named, setting };
}

const disjoint = (a, b) => ![...a].some(value => b.has(value));
const without = (a, b) => [...a].filter(value => !b.has(value));

// A word can be written longer elsewhere (scan, scanner). beginnings: every
// start of a term, so that looking one up does not go through them all.
function vocabulary(terms) {
  const beginnings = new Set();
  for (const term of terms) for (let end = 4; end <= term.length; end++) beginnings.add(term.slice(0, end));
  return { terms, beginnings };
}
function known(word, { terms, beginnings }) {
  if (terms.has(word) || beginnings.has(word)) return true;
  for (let end = 4; end < word.length; end++) if (terms.has(word.slice(0, end))) return true;
  return false;
}

// The environment a note's heading gives to a statement that names none.
function headingEnvironment({ name = "", description = "" }, head, named) {
  const subject = vocabulary(named);
  const own = word => tokenize(word).some(term => known(term, subject));
  const slug = name.replaceAll("-", " ");
  const setting = environmentIn(description, own).setting ?? environmentIn(slug, own).setting;
  if (setting !== null || [...named].some(word => known(word, head))) return setting ?? "";
  // "Production backups": the statement is about whatever the heading names.
  // Only a word that hardly ever means anything else counts here.
  const clear = CLEAR.get(tokenize(description).find(word => CLEAR.has(word)));
  return environmentIn(description, isOwnWord).setting === clear ? clear : "";
}

export function memoryFacts(memory) {
  const head = vocabulary(new Set(tokenize([memory.name?.replaceAll("-", " "), memory.description].join(" "))));
  const statements = statementsOf(memory).map(parseStatement).filter(Boolean);
  for (const statement of statements) {
    const { denied, values, others, named } = statement;
    statement.setting ??= headingEnvironment(memory, head, named);
    // Two statements of one kind can only disagree when this differs.
    statement.sense = JSON.stringify([denied, statement.setting, [...values].map(([kind, list]) => [kind, [...list].sort()]).sort(), [...others].sort()]);
  }
  return { statements, head, terms: vocabulary(new Set([...head.terms, ...tokenize((memory.content ?? "").slice(0, MAX_TEXT))])),
    wording: new Set(tokenize(memory.description)) };
}

// "Retention is 30 days" is about whatever its note is about. "Ledger runs
// on APP04" says so itself when both notes are about Ledger.
function sameTopic(a, b, { named }) {
  if ([...named].every(word => known(word, a.head) && known(word, b.head))) return true;
  const own = (x, y) => [...x.head.terms].some(word => /\p{L}/u.test(word) && !known(word, y.terms));
  return !own(a, b) || !own(b, a);
}

function disagree(a, b) {
  if (a.key !== b.key) return false;
  const [onlyA, onlyB] = [without(a.others, b.others), without(b.others, a.others)];
  // Each names a case of its own ("for staff", "for contractors").
  if ((onlyA.length && onlyB.length) || [...onlyA, ...onlyB].some(word => LIMITS.has(word))) return false;
  const shared = [...a.values.keys()].filter(kind => b.values.has(kind));
  const clash = shared.filter(kind => disjoint(a.values.get(kind), b.values.get(kind)));
  if (a.denied !== b.denied) return !onlyA.length && !onlyB.length && !clash.length && a.values.size === b.values.size;
  // Someone can use, own or support several things at once.
  return !a.denied && clash.some(kind => !a.many || kind.startsWith("number") || kind.startsWith("choice"));
}

// What the notes around two disagreeing statements say about them.
const sameMatter = (a, x, b, y) => x.setting === y.setting && ((x.head && y.head) || sameTopic(a, b, x));

function factsConflict(a, b) {
  for (const x of a.statements) for (const y of b.statements) {
    if (disagree(x, y) && sameMatter(a, x, b, y)) return true;
  }
  return false;
}

function overlap(a, b) {
  const shared = [...a].filter(word => b.has(word)).length;
  return shared < 2 ? 0 : shared / (a.size + b.size - shared);
}

export const sameMemoryScope = (a, b) => a.project === b.project && a.application === b.application;

// The saved memories closest to a new one: those that seem to disagree, then
// near copies of it. facts(memory) gives each one's parsed facts, and
// keep(a, b) tells whether the user has already judged a pair.
export function similarMemories(memory, memories, { facts = memoryFacts, keep = () => false } = {}) {
  const own = memoryFacts(memory);
  const found = [];
  for (const other of memories) {
    if (other.name === memory.name || other.name === memory.replaces || !sameMemoryScope(other, memory)) continue;
    const theirs = facts(other);
    const score = overlap(own.wording, theirs.wording);
    const conflict = factsConflict(own, theirs);
    if ((conflict || score >= NEAR_DUPLICATE) && !keep(memory, other)) found.push({ memory: other, conflict, score });
  }
  return found.sort((a, b) => Number(b.conflict) - Number(a.conflict) || b.score - a.score || a.memory.name.localeCompare(b.memory.name))
    .slice(0, MAX_SIMILAR);
}

// { pairs, more }: the pairs that seem to disagree, for the Memory page.
// more: there are others beyond the first MAX_PAIRS. Only statements about
// one subject are compared, and those that say the same thing only once.
export function conflictPairs(memories, { facts = memoryFacts, keep = () => false } = {}) {
  const parsed = memories.map(memory => facts(memory));
  const subjects = new Map();
  for (const [index, memory] of memories.entries()) {
    for (const statement of parsed[index].statements) {
      const place = [memory.project, memory.application, statement.key].join("\n");
      if (!subjects.has(place)) subjects.set(place, new Map());
      const senses = subjects.get(place);
      if (!senses.has(statement.sense)) senses.set(statement.sense, []);
      senses.get(statement.sense).push({ index, statement });
    }
  }
  const seen = new Set(), pairs = [];
  // Whether the list is full.
  function add(a, b) {
    const [first, second] = [Math.min(a.index, b.index), Math.max(a.index, b.index)];
    const id = first * memories.length + second;
    if (first === second || seen.has(id) || !sameMatter(parsed[a.index], a.statement, parsed[b.index], b.statement)) return false;
    seen.add(id);
    const pair = [memories[first], memories[second]];
    if (keep(...pair)) return false;
    if (pairs.length === MAX_PAIRS) return true;
    pairs.push(pair);
    return false;
  }
  for (const senses of subjects.values()) {
    const groups = [...senses.values()];
    for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
      if (!disagree(groups[i][0].statement, groups[j][0].statement)) continue;
      for (const a of groups[i]) for (const b of groups[j]) if (add(a, b)) return { pairs, more: true };
    }
  }
  return { pairs, more: false };
}

// A pair the user has judged, as a digest: it names no memory and stops
// matching once either text changes.
export function pairKey(a, b) {
  const text = [a, b].map(({ name, description, content }) => JSON.stringify([name, description, content])).sort().join("\n");
  return createHash("sha256").update(text).digest("hex");
}
