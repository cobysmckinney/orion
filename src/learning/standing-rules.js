// Reads the wording of one typed direction to a specialist: whether it can
// hold for later runs, and which earlier direction it really corrects.
// Everything here fails towards keeping the user's words. Two directions
// that might both hold are both kept, and one that might be a single request
// is left to the notebook review.
import { looksLikeCorrection } from "./digest.js";

const stem = word => word.replace(/(?:ing|e?s|e)$/, "").replace(/([^aeiou])\1$/, "$1");
const same = (left, right) => left.length === right.length && left.every((word, index) => word === right[index]);

// Openings that place a direction in the conversation and say nothing about
// the rule. "No, sort by date" opens with one, "No newsletters" does not.
const corrects = /^(?:(?:actually|instead|correction|wrong|not that|that(?:['’]?s| is| was) (?:wrong|incorrect|not (?:it|right))|the (?:total|result|answer) (?:was|is) (?:wrong|incorrect))(?![\w'’-])|(?:nope|no|sorry|wait)(?=\s*(?:[,:;.!–—-]|$)))[\s,:;.!–—-]*/i;
const adds = /^(?:and|also|additionally|in addition(?! to\b)|plus|then)\b[\s,:]+/i;
const addsAfter = /[\s,]+(?:too|as well|also)$/i;
const polite = /^please\b[\s,]*/i;
const lastingLead = /^(?:from now on|going forward|in (?:the )?future|by default|as a rule|always|i (?:always |usually )?prefer to)\b[\s,]*/i;
const lastingTail = /[\s,]+(?:from now on|going forward|in (?:the )?future|by default|each time|every time|please)$/i;
const negates = /^(?:do not|don['’]?t|never|stop)\b\s+/i;

// Remove every match from one end, reporting whether there was any.
function strip(text, ...patterns) {
  let found = false;
  for (let pattern; (pattern = patterns.find(item => item.test(text)));) {
    text = text.replace(pattern, "");
    found = true;
  }
  return [text, found];
}

const filler = /^(?:an?|the|any|all)$/;
const condition = /^(?:for|from|in|on|at|when|if|unless|under|over|above|below|older|newer|than|about|marked|sent)$/;
// More than one instruction or quality. Dropping all of it because a part
// was corrected would lose the rest.
const compound = /[,;:]|\b(?:and|or|but|then|also|plus|with|without|except|unless)\b/i;
const chooses = /^(?:sort|group|order|format|round|cal|addres)$/;

export function readDirection(text) {
  let rest = text.trim().replace(/[\s.!]+$/, "");
  let correction = looksLikeCorrection(text) && !/^\s*no\s+[\p{L}\p{N}]/iu.test(text);
  let additive = false, negative = false, found;
  // "instead of newsletters" and "by sender, not date" name what changes.
  let replaces = null;
  rest = rest.replace(/^instead of ([^,]+),\s*/i, (_, named) => { replaces = named; return ""; })
    .replace(/(?:[,\s]+(?:instead of|rather than)|,\s*not)\s+([^,]+)$/i, (_, named) => { replaces = named; return ""; });
  let instead = /^instead\b/i.test(rest);
  for (let before; before !== rest;) {
    before = rest;
    [rest, found] = strip(rest, corrects);
    correction ||= found;
    [rest, found] = strip(rest, adds);
    additive ||= found;
    [rest] = strip(rest, polite);
    [rest, found] = strip(rest, /[\s,]+instead$/i);
    instead ||= found;
    [rest, found] = strip(rest, addsAfter);
    additive ||= found;
    [rest] = strip(rest, /[\s,]+please$/i);
  }
  const rule = rest;
  for (let before; before !== rest;) {
    before = rest;
    [rest] = strip(rest, lastingLead, lastingTail, polite);
    if (negates.test(rest)) { rest = rest.replace(negates, ""); negative = !negative; }
  }
  rest = rest.replace(/^(?:i (?:always |usually )?)?prefer\s+/i, "use ");
  const raw = rest.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const verb = stem(raw[0] ?? "");
  const words = raw.slice(1).filter(word => !filler.test(word));
  const at = words.findIndex(word => condition.test(word));
  let object = at < 0 ? words : words.slice(0, at);
  let scope = at < 0 ? [] : words.slice(at);
  const noun = object.at(-1) ?? "";
  if (/^(?:skip|omit|exclud)$/.test(verb)) negative = !negative;
  // "Sort deliveries by date" picks one value (date) for deliveries.
  const choice = chooses.test(verb) ? object.findIndex(word => /^(?:by|as|to|me)$/.test(word)) : -1;
  if (choice >= 0) {
    scope = [...object.slice(0, choice), ...scope];
    object = object.slice(choice + 1);
  }
  const stems = list => list.map(stem);
  return {
    rule, noun, instead, additive, negative,
    correction: correction || instead || !!replaces || /^stop\b/i.test(rule),
    replaces: replaces && stems(replaces.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => !filler.test(word)),
    action: /^(?:skip|omit|exclud)$/.test(verb) ? "includ" : /^(?:mak|set)$/.test(verb) ? "us" : verb,
    // "Use a green cover" and "make the cover green" are both about a cover.
    thing: stem((/^(?:mak|set)$/.test(verb) ? object[0] : noun) ?? ""),
    words: stems(words), object: stems(object), scope: stems(scope), choice: choice >= 0, compound: compound.test(rest),
  };
}

// Values of one quality. Two otherwise identical rules can't both hold.
const values = ["red orange yellow green blue purple pink brown black white gray grey", "short brief long detailed",
  "ascending descending", "newest oldest", "portrait landscape", "small medium large", "light dark"]
  .map(group => group.split(" ").map(stem));

function contradicts(earlier, later) {
  if (same(earlier.words, later.words)) return earlier.negative === later.negative || !later.compound;
  if (earlier.negative || later.negative || later.additive || !/^(?:us|sort)$/.test(later.action) ||
      earlier.words.length !== later.words.length) return false;
  const changed = later.words.flatMap((word, index) => word === earlier.words[index] ? [] : [[earlier.words[index], word]]);
  return changed.length === 1 && values.some(group => changed[0].every(word => group.includes(word)));
}

// How a later direction bears on an earlier one:
//   "revises"  the same thing with another value, or the opposite
//   "swaps"    the same action moved to something else ("skip receipts instead")
//   "touches"  a correction of the same action that may leave part of it valid
//   null       a separate direction
function relation(earlier, later) {
  if (!later.action || earlier.action !== later.action) return null;
  if (contradicts(earlier, later)) return "revises";
  if (!later.correction || later.additive && !later.instead) return null;
  if (later.replaces && !later.replaces.every(word => earlier.words.includes(word))) return null;
  const explicit = later.instead || !!later.replaces;
  if (earlier.compound || later.compound) return "touches";
  // A narrower correction ("... for invoices") is an exception to the rule.
  const covers = !later.scope.length || same(earlier.scope, later.scope);
  if (earlier.negative !== later.negative) {
    return !same(earlier.object, later.object) ? null : covers ? "revises" : "touches";
  }
  if (!later.negative && later.choice) return covers && earlier.choice ? "revises" : "touches";
  if (later.action === "us") {
    const named = !!later.thing && earlier.thing === later.thing;
    if (named && covers && !later.negative && earlier.object.length <= later.object.length) return "revises";
    return named || explicit ? "touches" : null;
  }
  return explicit ? "swaps" : null;
}

// One sitting, one document or one occurrence, even inside a correction.
const singleUse = [
  /\b(?:today|tonight|tomorrow|yesterday|now|once|until|while|this|these|that|those|current|attached|just sent|q[1-4])\b/i,
  /\b(?:second|third|fourth|fifth|\d+(?:st|nd|rd|th))\b/i,
  /\b(?:first|last|next|previous|final)\s+(?!names?\b)[\p{L}\p{N}]/iu,
  /\p{L}['’]s\b/iu,
  /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|april|june|july|august|september|october|november|december)\b/i,
  /\b(?:March|May)\b/,
  // "page 2" is a place. "older than 30 days" is a limit.
  /(?<!\b(?:under|over|above|below|than|least|most))\s#?\d/i,
];
const definite = /\b(?:the|my|your|our|his|her|their)\b/i;
const lasting = [
  /^(?:always|never(?! mind)|whenever|i prefer|my preference|as a rule|prefer)\b/i,
  /\b(?:from now on|going forward|by default|each time|every time|in (?:the )?future|for (?:all )?future|on every|for every)\b/i,
];
const orders = /^(?:sort|group|filter) by\s+\S/i;
const filters = /^(?:skip|omit|exclude|avoid|(?:do not|don['’]?t) (?:include|show|list|report|count)|stop (?:including|showing|listing|reporting|counting))\s+\S/i;
const kind = /(?:[^\Wsiu]s|people|mail|email|spam|junk|jargon|slang|emoji|advertising|marketing)$/;

// Without words such as "always", only an order or a filter on a kind of
// thing ("skip newsletters") can hold for later runs. "Skip the appendix",
// "omit appendix B" and "skip page 2" point at one document.
function standsAlone({ rule, noun }) {
  if (lasting.some(pattern => pattern.test(rule))) return true;
  if (definite.test(rule) || singleUse.some(pattern => pattern.test(rule))) return false;
  return orders.test(rule) || filters.test(rule) && kind.test(noun);
}

// Adds a direction to the ones before it, oldest first. It removes an earlier
// one only when it corrects exactly that one. usable: false for wording that
// must never reach an unattended run.
export function addDirection(entries, user, { usable, afterCorrection = false }) {
  const read = readDirection(user);
  read.correction ||= afterCorrection;
  const related = entries.map(entry => ({ entry, how: relation(entry.read, read) })).filter(item => item.how);
  const corrected = related.filter(({ entry, how }) => how !== "touches" && !contradicts(entry.read, read));
  // "Use a green cover instead" after two cover rules doesn't say which.
  const superseded = related.filter(({ entry, how }) => how !== "touches" &&
    (corrected.length < 2 || contradicts(entry.read, read)));
  const revises = superseded.some(item => item.how === "revises");
  // "Include newsletters" can still be a request for this task alone. Only a
  // stated correction carries on the standing rule it corrects.
  const continues = read.correction && related.some(({ entry }) => !entry.reviewOnly) &&
    (revises || !definite.test(read.rule)) && !singleUse.some(pattern => pattern.test(read.rule));
  const standing = usable && (standsAlone(read) || continues);
  // A single request is an exception to a standing rule, not its successor.
  const removed = new Set(superseded.filter(({ entry }) => standing || entry.reviewOnly).map(item => item.entry));
  return [...entries.filter(entry => !removed.has(entry)), { user, reviewOnly: !standing, read }];
}

// "That's wrong." on its own introduces the sentence after it.
export const onlyCorrects = text => {
  const read = readDirection(text);
  return read.correction && !read.rule;
};
