// Both sides of the desktop bridge agree on the bots chosen in a draft.
// A bot's own @handle proposal uses the same parser and needs approval.
import { MAX_BOTS } from "./bot-tasks.js";
import { templateSpecialty, savedSpecialty, savedContributions } from "./bot-profile.js";

export const MAIN_BOT_IDENTITY = Object.freeze({ id: "main", name: "Gizmo", enabled: true, specialty: "General help and coordination" });
export const MAX_INVITES = 4;
export const ALL_GROUP_ID = "group-all";
export const invitationLimit = inviteAll => inviteAll ? MAX_BOTS : MAX_INVITES;

// Strip the same conversational opening when recognizing an edit in
// the composer and when restoring a failed edit for its recipient.
const opening = /^(?:(?:ok(?:ay)?|thanks?|actually|also|now|then|so|please|and|instead|yes|no|let['’]s|(?:can|could|would|will) (?:you|we)|i(?:['’]d| would) like (?:you )?to|i want (?:you )?to)[\s,.!:-]+)+/i;
export const botFollowUpRequest = text => text.replace(opening, "");

// A new direction after "try again" is an edit in its own right.
export function isBotRetry(text) {
  if (text.length > 160) return false;
  const request = text.trim().replace(/^@[\p{L}\p{M}\p{N}_~-]+[\s,;:]+/u, "");
  return /^(?:try (?:that |it )?again|retry)(?:[ ,]+please)?[.!? ]*$/i.test(botFollowUpRequest(request));
}

const keyOf = text => text.normalize("NFKC").toLowerCase();
export const handleOf = name => Array.from(name.normalize("NFKC").replace(/[^\p{L}\p{N}\p{M}_]+/gu, "-"))
  .slice(0, 40).join("").replace(/^-|-$/g, "") || "bot";

// A suggested display name should also leave its @handle free.
export const botNameKey = name => keyOf(handleOf(name));

// Reserve ~ for duplicate names, so a bot named "Inbox-1" can't take
// another's handle. Renaming or reordering a duplicate never swaps them.
export function botRosterHandles(bots, suggestion = bot => bot.inferredSpecialty) {
  const members = [MAIN_BOT_IDENTITY, ...(bots ?? [])].map(bot => {
    const contributions = savedContributions(bot.contributions);
    return {
      id: bot.id, name: bot.name, handle: handleOf(bot.name),
      specialty: savedSpecialty(bot.specialty) || templateSpecialty(bot.prompt ?? bot.mission) || savedSpecialty(suggestion(bot)),
      ...(contributions && { contributions }),
    };
  });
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
  const members = (profiles ?? []).filter(other);
  const peers = [...members];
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
  // The broadcast has a separate command. Keep existing typed handles,
  // including when the lead or a saved group is named All.
  if (profiles?.length) {
    const taken = reserved.has("all") || groups.some(group => keyOf(group.handle) === "all");
    const handle = taken ? "All~everyone" : "All";
    // Guard the lead and saved groups too. Valid group mentions win below.
    const conflicts = new Set();
    if (!taken) for (const { name } of [...profiles, ...groups]) {
      const key = keyOf(name);
      if (!key.startsWith("all")) continue;
      const prefix = namePrefixAfterAll(key.slice(handle.length));
      if (prefix) conflicts.add(prefix);
    }
    peers.push({ id: ALL_GROUP_ID, name: "All", handle, members, conflicts });
  }
  return peers;
}

function matchesName(text, token, name) {
  const start = token.start + 1, end = start + name.length;
  return text[token.end] === " " && endsHandle(text, end) && keyOf(text.slice(start, end)) === keyOf(name);
}

// "All Sales & Ops" is ambiguous as soon as the whole word "Sales"
// appears. Keep the separator so "@All, Sales" remains an explicit
// broadcast, and never match across a line break.
function namePrefixAfterAll(text) {
  const prefix = /^[^\p{L}\p{M}\p{N}_\r\n]+[\p{L}\p{M}\p{N}_]+/u.exec(text);
  return prefix && keyOf(prefix[0].replace(/\s+/gu, " "));
}

export function botMentions(text, peers, caret = -1) {
  const invited = new Map();
  let active = null;
  if (peers.length && text.includes("@") && !text.trimStart().startsWith("/")) {
    const byHandle = new Map(peers.map(bot => [keyOf(bot.handle), bot]));
    const names = Map.groupBy(peers.filter(bot => bot.firstWord).sort((a, b) => b.name.length - a.name.length), bot => bot.firstWord);
    for (const token of tokens(text)) {
      const key = keyOf(token.word);
      // Match the longest complete group name before a shorter handle.
      // Keep the original span so removing the chip takes out both words.
      const group = names.get(key)?.find(candidate => matchesName(text, token, candidate.name));
      const bot = group ?? byHandle.get(key);
      if (group) {
        token.end = token.start + 1 + group.name.length;
        token.word = group.name;
      }
      if (caret > token.start && caret <= token.end) active = token;
      if (!bot) continue;
      if (!invited.has(bot.id)) invited.set(bot.id, { ...bot, tokens: [] });
      const target = invited.get(bot.id);
      if (bot.id === ALL_GROUP_ID && bot.conflicts.size && bot.conflicts.has(namePrefixAfterAll(text.slice(token.end)))) {
        target.ambiguous = true;
      }
      target.tokens.push(token);
    }
  }
  const recipients = new Map();
  for (const target of invited.values()) {
    for (const bot of target.members ?? [target]) {
      if (!recipients.has(bot.id)) recipients.set(bot.id, bot);
    }
  }
  return { invited: [...invited.values()], recipients: [...recipients.values()], active, inviteAll: invited.has(ALL_GROUP_ID) };
}

export function invitationProblem({ invited, recipients, inviteAll }) {
  if (invited.some(target => target.ambiguous)) {
    return "That could be a bot or group name. Pick its @handle, or put a comma or a new line after @All to invite everyone.";
  }
  const incomplete = invited.find(target => target.members && target.unavailable);
  if (incomplete) return `Some bots in @${incomplete.handle} are unavailable. Wait for them to return or edit the group.`;
  const missing = recipients.find(bot => bot.folderUnavailable);
  if (missing) return `The folder for @${missing.handle} is unavailable. Restore it or change the recipients.`;
  const empty = invited.find(target => target.members?.length === 0);
  if (empty?.id === ALL_GROUP_ID) return "There are no other bots to invite. Remove the mention to send this message.";
  if (empty) return `@${empty.handle} has no other bots to invite. Edit the group or remove the mention.`;
  if (recipients.length > invitationLimit(inviteAll)) return inviteAll ? "Too many bots to invite everyone."
    : `Choose up to ${MAX_INVITES} other bots. Remove a name or choose Invite everyone in the @ menu.`;
  return "";
}

export function canInviteMore({ recipients, inviteAll }, available) {
  return !inviteAll && recipients.length < Math.min(MAX_INVITES, available);
}

// A broadcast is never a completion, even for a full handle or an
// unavailable saved group called All. It stays in the parser above.
const suggestible = bot => bot.id !== ALL_GROUP_ID && !bot.unavailable && bot.members?.length !== 0;

export function matchingBots(peers, mentions) {
  const { active, invited, recipients } = mentions;
  if (!active) return [];
  const query = keyOf(active.word);
  const exact = invited.find(member => member.tokens.includes(active));
  if (exact) {
    // Keep @Admin first while also offering @Admin-Team. Choosing the
    // longer handle replaces the token under the cursor.
    if (exact.unavailable) return [];
    const longer = peers.filter(bot => suggestible(bot) && bot.id !== exact.id && (bot.members || exact.id === ALL_GROUP_ID) &&
      keyOf(bot.handle).startsWith(query));
    return suggestible(exact) ? [exact, ...longer] : longer;
  }
  if (recipients.length >= MAX_INVITES || mentions.inviteAll) return [];
  const chosen = new Set(recipients.map(bot => bot.id));
  // A specialty can suggest a bot, but only its exact handle invites it.
  // Keep handle and name matches ahead of specialty matches.
  const matches = [[], [], []];
  for (const bot of peers) {
    if (!suggestible(bot)) continue;
    const added = (bot.members ?? [bot]).filter(member => !chosen.has(member.id)).length;
    if (!added || recipients.length + added > MAX_INVITES) continue;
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

// The recipient menu can reopen a single slot, switch to a saved group,
// or add an explicit broadcast without erasing individual assignments.
// Work on the parsed spans only, including a pending @ at the caret.
export function menuInvitation(text, peers, caret, replacing, group) {
  const { active, invited } = botMentions(text, peers, caret);
  const cut = replacing.flatMap(bot => bot.tokens);
  if (active && !invited.some(bot => bot.tokens.includes(active)) &&
      (!active.word || (group && keyOf(group.handle).startsWith(keyOf(active.word))))) cut.push(active);
  const at = replacing[0]?.tokens[0].start ?? active?.end ?? caret;
  const draft = removeMention(text, { tokens: cut.sort((a, b) => a.start - b.start) }, at);
  const marker = insertMention(draft.text, { start: draft.start, end: draft.start });
  if (!group) return marker;
  const next = insertMention(marker.text, { start: marker.caret - 1, end: marker.caret }, group.handle);
  // A following word could form a longer saved name, e.g. @All Hands.
  // Put the chosen handle on its own line if it would be reinterpreted.
  const chosen = botMentions(next.text, peers).invited.find(bot => bot.id === group.id);
  return chosen && !chosen.ambiguous ? next : { text: "@" + group.handle + "\n" + draft.text, caret: group.handle.length + 2 };
}
