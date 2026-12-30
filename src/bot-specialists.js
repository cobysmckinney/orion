// Use the shareable draft and the roles already in the bot directory.
// A match is advice for the current bot, never authority to invite anyone.
import { setImmediate as yieldToHost } from "node:timers/promises";
import { prepareEmbeddingModel, embed, similarity } from "./memory-embedding.js";
import { tokenize } from "./search-terms.js";
import { savedSpecialty, savedContributions } from "./bot-profile.js";
import { MAX_INVITES } from "./bot-mentions.js";

const MAX_TERMS = 64;

// Ordinary requests and the default mission share a lot of wording that
// says nothing about a specialty. Leave numbers and identifiers out too.
const GENERAL = new Set(("ask answer help need want before after start starting send here task request bot specialist " +
  "like now today tomorrow get tell show give make work take check find look review read see use know something " +
  "anything again more first last next recent new latest keep create provide using thank thanks hi hello " +
  "time day report document summarize flag write").split(" "));

const SYNONYMS = new Map([["email", "mail"], ["inbox", "mail"], ["appointment", "calendar"]]);

// “Write an email” asks for a draft. “Check my email” asks for the
// mailbox. Preserve the action for correspondence without making every
// use of “write” a match for any bot that writes reports.
const compose = /\b(write|draft|compose|rewrite|polish|revise|edit)\s+(?:(?!(?:from|about|with|to|on|using)\b)[\w’-]+\s+){0,5}(?:e-?mails?|letters?|messages?|notes?|reply|invitations?)\b/i;
const writerTitle = /\b(?:writer|writing|copywriter|copywriting|copyeditor)\b/i;
const notesToMail = /\b(?:turn|convert)\b[^.]{0,45}\bnotes\b[^.]{0,45}\b(?:e-?mails?|letters?|messages?)\b/i;

function topics(text) {
  return tokenize(text).filter(word => !GENERAL.has(word) && /^\p{L}+$/u.test(word))
    .map(word => SYNONYMS.get(word) ?? word);
}

const TIME_WORDS = new Set(("monday tuesday wednesday thursday friday saturday sunday today tomorrow tonight " +
  "morning afternoon evening noon midnight").split(" "));

// Look for an availability question about a person or time slot. “Free”
// by itself can refer to a price or to freeing disk space.
function availabilityWord(text) {
  const person = /\b(?:am i|are we|will (?:i|we) be)\s+(?:still\s+)?(free|available|busy)\b/i;
  const personal = person.exec(text)?.[1] ?? /\b(free)\s+(?:time|slots?)\b/i.exec(text)?.[1];
  if (personal) return personal;

  // The time must be the whole subject. “Is shipping on Monday free?”
  // asks about shipping, even though it contains “Monday free”.
  const slot = /\bis\s+([\w.: ]{1,60})\s+(free|available|busy|open)\b/i.exec(text);
  if (!slot) return;
  const parts = slot[1].toLowerCase().replace(/\b(?:the|this|next|at|on|still)\b/g, " ").trim().split(/\s+/);
  const clockOrDate = /^(?:\d{1,2}(?::\d{2})?(?:[ap]m|st|nd|rd|th)?|[ap]\.?m\.?)$/;
  if (parts.every(part => TIME_WORDS.has(part) || clockOrDate.test(part))) return slot[2];
}

// Preserve the user's words for the hint. Search terms can be stemmed,
// and a handle the user already chose is not a topic to route again.
function messageTopics(text) {
  const labels = new Map();
  const message = text.normalize("NFKC").replace(/@[\p{L}\p{M}\p{N}_~-]+/gu, " ");
  const availability = availabilityWord(message);
  const drafting = compose.exec(message);
  const lookup = drafting && /^draft$/i.test(drafting[1]) &&
    /\b(?:find|check|open|read|show)\b[^.!?]{0,30}$/i.test(message.slice(0, drafting.index));
  for (const { 0: word, index } of message.matchAll(/[\p{L}\p{N}_]+/gu)) {
    const term = !lookup && index === drafting?.index ? "writing" : topics(word)[0];
    if (term) labels.set(word === availability ? "calendar" : term, word);
    if (labels.size === MAX_TERMS) break;
  }
  return labels;
}

function roleMatch(bot, words, query) {
  const { id } = bot;
  const fields = savedContributions(bot.contributions);
  // An edited public scope outranks a misleading name or an old mission.
  // Explicit handles are resolved separately. Limitations describe what a
  // bot cannot do. Never route work by them.
  const scope = [savedSpecialty(bot.specialty), fields?.inputs, fields?.outputs, fields?.checks].filter(Boolean).join(" ");
  const name = scope ? "" : bot.name;
  const description = scope || bot.prompt;
  const title = topics(name);
  const role = [...new Set(topics(description))];
  const terms = new Set([...title, ...role]);
  const writer = words.includes("writing") &&
    (writerTitle.test(name) || writerTitle.test(description) || compose.test(description) || notesToMail.test(description));
  if (writer) terms.add("writing");
  const shared = words.filter(word => terms.has(word));
  const named = shared.some(word => title.includes(word));
  // The opening of a mission usually describes the job. Keep the local
  // encoding bounded even for forty long profiles. Word search covers all
  // instructions and still works if the optional model is unavailable.
  const vector = query && embed(role.slice(0, MAX_TERMS).join(" "));
  const related = vector ? similarity(query, vector) : 0;
  // Require a closer paraphrase when there's no shared word. One shared
  // word in a long mission also needs some context to support it.
  const explicit = Boolean(scope && shared.length);
  if (!writer && !named && !explicit && shared.length < 2) {
    if (!shared.length && related < (words.length === 1 ? 0.58 : 0.42)) return null;
    if (shared.length && vector && related < 0.3) return null;
  }
  return { id, shared, score: related + (explicit ? 0.55 : 0) + 0.12 * shared.length + (named ? 0.2 : 0) + (writer ? 0.6 : 0) };
}

export async function matchSpecialists(text, bots, signal) {
  const labels = messageTopics(text);
  const words = [...labels.keys()];
  if (!words.length || !bots.length) return [];
  await prepareEmbeddingModel();
  signal.throwIfAborted();
  const query = embed(words.join(" "));
  const ranked = [];
  let started = performance.now();
  for (const bot of bots) {
    if (bot.available === false || bot.folderUnavailable) continue;
    const match = roleMatch(bot, words, query);
    if (match) ranked.push(match);
    if (performance.now() - started >= 8) {
      await yieldToHost(undefined, { signal });
      started = performance.now();
    }
  }
  ranked.sort((a, b) => b.score - a.score);

  // Rank the lead and seated guests too. A second match for the same work
  // should not replace someone already helping or a bot the user declined.
  // Only return ids and matching words taken from the user's own message.
  const covered = new Set(), matches = [];
  for (const { id, shared, score } of ranked) {
    const extra = shared.filter(word => !covered.has(word));
    // A weak one-word association ("order" while tracking a package)
    // should not recruit a second specialist for the same question.
    if (matches.length && (!extra.length || score < 0.55)) continue;
    matches.push({ id, topics: extra.slice(0, 3).map(term => labels.get(term)) });
    for (const word of extra) covered.add(word);
    if (matches.length === MAX_INVITES) break;
  }
  return matches;
}
