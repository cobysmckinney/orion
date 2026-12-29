// Only an ordinary message from the composer can invite bots. Both sides
// of the desktop bridge resolve exactly the same words before sharing it.
import { templateSpecialty, savedSpecialty } from "./bot-profile.js";

export const MAIN_BOT_IDENTITY = Object.freeze({ id: "main", name: "Gizmo", enabled: true, specialty: "General help and coordination" });
export const MAX_INVITES = 4;

const keyOf = text => text.normalize("NFKC").toLowerCase();
export const handleOf = name => Array.from(name.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}_]+/gu, "-"))
  .slice(0, 40).join("").replace(/^-|-$/g, "") || "bot";

// A suggested display name should also leave its @handle free.
export const botNameKey = name => keyOf(handleOf(name));

// Reserve ~ for duplicate names, so a bot named "Inbox-1" can't take
// another's handle. Renaming or reordering a duplicate never swaps them.
export function botRosterHandles(bots, suggestion = bot => bot.inferredSpecialty) {
  const members = [MAIN_BOT_IDENTITY, ...(bots ?? [])].map(bot => ({
    id: bot.id, name: bot.name, handle: handleOf(bot.name),
    specialty: savedSpecialty(bot.specialty) || templateSpecialty(bot.prompt ?? bot.mission) || savedSpecialty(suggestion(bot)),
  }));
  const counts = new Map();
  for (const { handle } of members) {
    const key = keyOf(handle);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const member of members) {
    if (member.id !== MAIN_BOT_IDENTITY.id && counts.get(keyOf(member.handle)) > 1) member.handle += "~" + member.id;
  }
  return members;
}

const endsHandle = (text, end) => end === text.length || /^[\s,;:!?)…。，、！？]|^\.(?![\p{L}\p{N}_-])/u.test(text.slice(end));

// Keep original UTF-16 offsets for the textarea. Skip code and quoted
// lines. A handle is a whole word, never part of a URL or email address.
function* tokens(text) {
  let fence = "", offset = 0;
  for (const line of text.split("\n")) {
    const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
    } else if (!fence && !/^\s*>/.test(line)) {
      let ticks = "";
      for (const match of line.matchAll(/(\x60+)|(?:^|[\s(,])@([\p{L}\p{M}\p{N}_~-]*)/gu)) {
        if (match[1]) {
          if (!ticks || ticks === match[1]) ticks = ticks ? "" : match[1];
          continue;
        }
        const end = match.index + match[0].length;
        if (ticks || !endsHandle(line, end)) continue;
        yield { start: offset + end - match[2].length - 1, end: offset + end, word: match[2] };
      }
    }
    offset += line.length + 1;
  }
}

// A group is one editable mention, but never a seat on the board. Keep the
// first occurrence of each recipient, even if also mentioned individually.
export function invitationPeers(profiles = [], groups = [], leadId) {
  const other = bot => bot.id !== (leadId ?? MAIN_BOT_IDENTITY.id);
  const peers = (profiles ?? []).filter(other);
  if (!groups.length) return peers;
  const reserved = new Set((profiles ?? []).map(bot => botNameKey(bot.name)));
  for (const group of groups) {
    const peer = { ...group, members: group.members.filter(other) };
    // Also accept a typed "@Admin Team" when only spaces differ from
    // the handle. Never reinterpret @Admin, even if Admin is the lead.
    const space = group.name.indexOf(" ");
    if (space > 0 && group.name.replaceAll(" ", "-") === group.handle) {
      const first = keyOf(group.name.slice(0, space));
      if (!reserved.has(first)) peer.firstWord = first;
    }
    peers.push(peer);
  }
  return peers;
}

// Match the longest complete name and keep the original span so removing
// the chip takes out both words, leaving following punctuation in place.
function spelledGroup(text, token, candidates) {
  if (!candidates || text[token.end] !== " ") return;
  const start = token.start + 1;
  for (const group of candidates) {
    const end = start + group.name.length;
    if (!endsHandle(text, end) || keyOf(text.slice(start, end)) !== keyOf(group.name)) continue;
    token.end = end;
    token.word = group.name;
    return group;
  }
}

export function botMentions(text, peers, caret = -1) {
  const invited = new Map();
  let active = null;
  if (peers.length && text.includes("@") && !text.trimStart().startsWith("/")) {
    const byHandle = new Map(peers.map(bot => [keyOf(bot.handle), bot]));
    const names = Map.groupBy(peers.filter(bot => bot.firstWord).sort((a, b) => b.name.length - a.name.length), bot => bot.firstWord);
    for (const token of tokens(text)) {
      const key = keyOf(token.word);
      // A full group name beats a shorter group handle. Bot handles
      // already took priority when invitationPeers reserved their names.
      const bot = spelledGroup(text, token, names.get(key)) ?? byHandle.get(key);
      if (caret > token.start && caret <= token.end) active = token;
      if (!bot) continue;
      if (!invited.has(bot.id)) invited.set(bot.id, { ...bot, tokens: [] });
      invited.get(bot.id).tokens.push(token);
    }
  }
  const recipients = new Map();
  for (const target of invited.values()) {
    for (const bot of target.members ?? [target]) {
      if (!recipients.has(bot.id)) recipients.set(bot.id, bot);
    }
  }
  return { invited: [...invited.values()], recipients: [...recipients.values()], active };
}

export function invitationProblem({ invited, recipients }) {
  const incomplete = invited.find(target => target.members && target.unavailable);
  if (incomplete) return `Some bots in @${incomplete.handle} are unavailable. Wait for them to return or edit the group.`;
  const empty = invited.find(target => target.members?.length === 0);
  if (empty) return `@${empty.handle} has no other bots to invite. Edit the group or remove the mention.`;
  if (recipients.length > MAX_INVITES) return `Choose up to ${MAX_INVITES} other bots per message.`;
  return "";
}

export function matchingBots(peers, { active, invited, recipients }) {
  if (!active) return [];
  const query = keyOf(active.word);
  const exact = invited.find(member => member.tokens.includes(active));
  if (exact) {
    // Keep @Admin first while also offering @Admin-Team. Choosing the
    // longer handle replaces the token under the cursor.
    const longer = peers.filter(bot => bot.members?.length && bot.id !== exact.id && keyOf(bot.handle).startsWith(query));
    return exact.members?.length === 0 ? longer : [exact, ...longer];
  }
  if (recipients.length >= MAX_INVITES) return [];
  const chosen = new Set(recipients.map(bot => bot.id));
  // A specialty can suggest a bot, but only its exact handle invites it.
  // Keep handle and name matches ahead of specialty matches.
  const matches = [[], [], []];
  for (const bot of peers) {
    if (!(bot.members ?? [bot]).some(member => !chosen.has(member.id))) continue;
    const handle = keyOf(bot.handle);
    if (handle.startsWith(query)) matches[0].push(bot);
    else if (handle.includes(query) || keyOf(bot.name).includes(query)) matches[1].push(bot);
    else if (query.length >= 2 && keyOf(bot.rosterSpecialty ?? bot.specialty ?? "").includes(query)) matches[2].push(bot);
  }
  return matches.flat();
}

// Complete the whole token at the cursor. Keep the rest of the draft in
// place, including any punctuation or existing space after the handle.
export function insertMention(text, { start, end }, handle = "") {
  const before = text.slice(0, start), after = text.slice(end);
  const prefix = before && !/[\s(,]$/u.test(before) ? " @" : "@";
  const head = before + prefix + handle;
  const tail = (handle || after) && !/^[\s,;:!?)]|^\.(?![\p{L}\p{N}_-])/u.test(after) ? " " + after : after;
  const next = head + tail;
  if (!handle) {
    // The toolbar must not break a fence or unquote a line. If the picker
    // wouldn't open here, put the invitation above the original message.
    const line = text.slice(before.lastIndexOf("\n") + 1);
    if (!/^[^\S\n]*(?:>|\x60{3}|~{3})/.test(line)) {
      for (const token of tokens(next)) {
        if (token.end === head.length) return { text: next, caret: head.length };
        if (token.end > head.length) break;
      }
    }
    return { text: "@\n" + text, caret: 1 };
  }
  return { text: next, caret: head.length + Number(tail.startsWith(" ")) };
}

// One pass over the original offsets, even for a long pasted message.
// A selection endpoint inside a removed handle lands at that handle's start.
export function removeMention(text, { tokens }, from = 0, to = from) {
  const parts = [];
  let offset = 0, left = from, right = to;
  for (const { start, end } of tokens) {
    parts.push(text.slice(offset, start));
    offset = end + Number(text[end] === " ");
    left -= Math.max(0, Math.min(from, offset) - start);
    right -= Math.max(0, Math.min(to, offset) - start);
  }
  parts.push(text.slice(offset));
  return { text: parts.join(""), start: left, end: right };
}
