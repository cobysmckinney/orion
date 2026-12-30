// A suggestion in the composer, never an invitation on its own. Prefer
// editing the last item over guessing a new specialty from "shorter".
// Leave other topics and ambiguous requests to the lead. The picker
// works for any wording or language.
import { containsSecret } from '../../learning/redact.js';
import { botFollowUpRequest, isBotRetry } from '../../bot-mentions.js';

// Match an instruction to the lead, not words the user is asking it to
// put in a draft (for example, “a flyer that says no specialists needed”).
const solo = /^(?:work (?:on (?:this|it) )?alone|no (?:other )?(?:bots|helpers|specialists)(?: needed)?|keep (?:it|this) (?:private|between us))(?: please| this time)?$/i;
const exclusion = /^(?:(?:don['’]t|do not) (?:ask|use|involve|invite|consult)|without(?: (?:asking|using|involving|inviting|consulting))?|(leave|keep)) /i;
const guests = /^(?:(?:anyone|anybody)(?: else)?|others|(?:any |the |another |a )?(?:other )?(?:bots?|helpers?|specialists?|agents?))\b/i;
const clauseEnd = /[,:;.!?…—–\n]| - |\b(?:but|and)\b|$/gi;
// An apostrophe inside a word (don't, don’t) doesn't close a quote.
const quoted = /"[^"]*"|“[^“”]*”|`[^`]*`|‘(?:[^‘’]|’(?=\w))*’|(?<!\w)'(?:[^'\n]|'(?=\w))*'(?!\w)/g;
const literalLine = /\b(?:add a line|to say|to read|example):[^.!?\n]*/g;
const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[^\S\n]+/g, ' ');

// Match the whole name before looking for the end of the instruction.
// “Dr. Writer” and “Research and Writing” both contain clause breaks.
function excludesGuest(request, choices) {
  const prefix = exclusion.exec(request);
  if (!prefix) return false;
  const who = request.slice(prefix[0].length);
  const ending = prefix[1] ? /^ out(?: of (?:it|this))?$/ : /^(?: (?:again )?(?:for|to) help)?(?: please| this time| again| in this)?$/;
  const matches = name => {
    if (!who.startsWith(name)) return false;
    const rest = who.slice(name.length);
    return ending.test(rest.slice(0, rest.search(clauseEnd)).trimEnd());
  };
  const group = guests.exec(who)?.[0];
  if (group && matches(group)) return true;
  const named = value => {
    const name = normalized(value);
    return matches(name) || matches('the ' + name);
  };
  return choices.some(choice => choice.local && choice.bots.some(bot => named(bot.name) || named(bot.handle)));
}

function workAlone(text, choices) {
  const value = normalized(text).replace(quoted, '""').replace(literalLine, '""');
  let start = 0;
  for (const end of value.matchAll(clauseEnd)) {
    const clause = value.slice(start, end.index).trimStart().replace(/^(?:(?:please|can you|could you|would you|will you|just) )+/i, '');
    start = end.index + end[0].length;
    // Keep "No other bots" intact before dropping an introductory "no".
    if (solo.test(clause.trimEnd())) return true;
    const request = botFollowUpRequest(clause);
    // Keep the rest of the message available in case this clause ends mid-name.
    const full = value.slice(end.index - request.length);
    if (solo.test(request.trimEnd()) || excludesGuest(full, choices)) return true;
    const action = request.split(/\bwithout\b/, 1)[0].trimEnd();
    if (!edit.test(action) && !style.test(action) && !continuation.test(action) &&
        !/^(?:do|handle|write|answer|retry|continue)\b/i.test(action)) continue;
    if (/\b(?:yourself|on your own)(?: please| this time)?$/i.test(request.trimEnd())) return true;
    for (const match of request.matchAll(/\bwithout\b/g)) {
      if (excludesGuest(full.slice(match.index), choices)) return true;
    }
  }
  return false;
}

const separate = /\b(?:new (?:task|topic|question|subject|request|project|conversation)|unrelated|start (?:over|fresh)|something else|separately|different (?:task|topic|question)|change (?:of )?subject)\b/i;
const edit = /^(?:revise|rewrite|rework|redo|edit|change|tweak|adjust|improve|fix|polish|rephrase|shorten|expand|trim|simplify|tighten|update|translate|make|keep|use|turn|take out|remove|cut|drop|add|mention|include|replace|swap|move|leave out|reword|put|switch|give|try)\b/i;
const reference = /\b(?:in (?:it|that|this)|draft|version|greeting|salutation|sign[- ]?off|wording|tone|paragraph|sentence|opening|closing|ending|intro|outro|(?:first|second|last|subject) line)\b/i;
const ambiguous = /\b(?:instead|again|original|previous|earlier|same|above|last)\b/i;
const style = /^(?:a (?:bit|little) |even )?(?:(?:more|less) (?:formal|casual|concise|friendly|direct|professional|personal|detail|specific|stiff|salesy|wordy)|shorter|longer|warmer|friendlier|clearer|simpler|punchier|softer|stronger|briefer|too (?:long|short|formal|casual))\b/i;
const continuation = /^(?:keep going|continue|go on|another (?:take|version)|one more (?:pass|version)|try (?:that |it )?again|retry|same (?:thing|idea|one))(?=$|[,.!?]|\s+(?:please|but|with|and|from)\b)/i;
const newSubject = /^(?:change|update|add|move|remove|replace|switch|use|fix|give me) (?:my|your|our|a new|the default) |^make it to\b/i;
const editPronoun = /^(?:revise|rewrite|rework|redo|edit|tweak|adjust|improve|polish|rephrase|shorten|expand|trim|simplify|tighten|translate|reword) (?:it|this|that|those|them|these)\b/i;
const newAction = /^(?:add|put|move|remove|change|edit|update|drop|turn|make|keep|fix) (?:it|that|this|those|these)\b[^.!?\n]{0,60}\b(?:calendars?|meetings?|events?|appointments?|tasks?|contacts?|reminders?|files?|folders?|outlook|to-do list)\b/i;

// "Make it" or "keep this" can start a completely different task.
// Require a direction about the writing, such as tone or length.
function styleChange(request) {
  const direction = /^(?:make|keep) (?:it|this|that|those|them|these)\s+(.+)/i.exec(request)?.[1];
  return direction && (style.test(direction) ||
    /^(?:sound|read|feel|better|nicer|brief|short|simple|clear|concise|professional|friendly|formal|casual|polite|direct|warm|(?:under|to|within) \d+ (?:words|lines|characters))\b/i.test(direction));
}

export function followUpIntent(text, choices = []) {
  const value = text.trim();
  if (!value || value.startsWith('/')) return null;
  if (workAlone(value, choices)) return 'solo';
  if (value.length > 800 || /(?:^|[\s,(])@/u.test(value) || separate.test(value) || containsSecret(value)) return null;
  const request = botFollowUpRequest(value);
  if (style.test(request) || continuation.test(request)) return 'continue';
  if (!edit.test(request) || newSubject.test(request) || newAction.test(request)) return null;
  if (reference.test(request) || editPronoun.test(request) || styleChange(request) ||
      /^use (?:the )?(?:first|second|last) one instead\b/i.test(request) ||
      /^(?:change|replace|swap) .+ (?:to|with|for) .+ instead\b/i.test(request) ||
      /^fix (?:it|this|that)(?: please)?[.!?]*$/i.test(request)) return 'continue';
  if (/^(?:change|replace|swap) (?:the (?:date|time|name|subject|title)|\S+|["“][^"”]+["”]) (?:to|with|for) \S/i.test(request) ||
      /^(?:add|mention|include) (?:a note |something |a little more |more )?(?:about|that(?! (?:to|as|in|on|into|from)\b))\b/i.test(request) ||
      /^(?:adjust|revise|rewrite|edit|tweak|polish|rework|shorten|expand) (?:the |your )?(?:email|message|reply|response|text)\b/i.test(request) ||
      /^make (?:an? |one )?(?:small |quick |minor )?(?:adjustment|change|edit)\b/i.test(request)) return 'continue';
  // "Previous" can refer to something outside this conversation.
  return ambiguous.test(request) ? 'offer' : null;
}

const label = bot => bot.qualifiedName ?? bot.name;

// Only the active conversation can suggest a recipient. Resuming work
// from another bot's chat always takes a deliberate choice of that reply.
export function followUpChoices(chats, profiles, chatId, botId) {
  const choices = [];
  const roster = new Map(profiles.map(bot => [bot.id, bot]));
  for (const chat of chats.filter(item => item.handoff).sort((a, b) => b.lastActivity - a.lastActivity)) {
    const { replyId, members, direct, authorId, authorIds = authorId ? [authorId] : [] } = chat.handoff;
    const local = chat.id === chatId;
    const retryIds = local ? chat.handoff.retryIds ?? [] : [];
    const lead = roster.get(chat.botId ?? 'main');
    if (!lead || (local && direct)) continue;
    const visible = members.map(member => {
      const profile = roster.get(member.id);
      return profile && !profile.folderUnavailable && profile.handle === member.handle && profile.name === member.name &&
        profile.id !== (botId ?? 'main') ? profile : null;
    }).filter(Boolean);
    // A group is one choice. Never replace a missing author with another
    // contributor, the rest of the team or a bot with the same name.
    const same = (a, b) => a.length === b.length && a.every(id => b.includes(id));
    const add = botIds => {
      const bots = botIds.map(id => visible.find(bot => bot.id === id));
      if (bots.some(bot => !bot)) return;
      const selection = { chatId: chat.id, replyId, botIds };
      const writers = same(botIds, authorIds);
      choices.push({ key: [chat.id, replyId, ...botIds].join('/'), selection, bots, writers, preferred: local && writers,
        ...(retryIds.length && { retry: same(botIds, retryIds) }),
        local, direct, label: bots.map(label).join(', '), from: local ? 'This chat' : chat.botId ? label(lead) : chat.title });
    };
    if (authorIds.length > 1) add(authorIds);
    if (retryIds.length > 1 && !same(retryIds, authorIds)) add(retryIds);
    for (const bot of visible) add([bot.id]);
  }
  return choices.sort((a, b) => Number(b.local) - Number(a.local) || Number(b.preferred) - Number(a.preferred));
}

export function followUpTarget(choices, choice, text, attached, chat) {
  if (choice === 'solo') return { handoff: 'solo' };
  if (choice === 'normal') return {};
  if (choice) {
    const selected = choices.find(item => item.key === choice);
    return selected ? { selected, handoff: selected.selection } : { stale: true };
  }
  const intent = followUpIntent(text, choices);
  if (intent === 'solo') return { handoff: 'solo' };
  if (intent === 'offer' && !attached) return { offer: true };
  if (intent !== 'continue' || attached) return {};
  const last = chat?.handoff;
  if (chat && !chat.conversationId && !last && !choices.length) return {};
  // A retry belongs to the contributors who received the failed edit.
  // An ordinary new edit still goes to the author of the draft.
  const retry = isBotRetry(text) && (last?.retryIds?.length || choices.some(item => item.retry !== undefined));
  const selected = choices.find(item => retry ? item.retry : item.preferred);
  if (selected) return { selected, handoff: selected.selection };
  if (retry || last?.authorIds?.length || last?.authorId) return { stale: true };
  // An uncertain edit stays with the lead unless a contributor is chosen.
  return { offer: true, handoff: 'solo' };
}

// "@Writer, shorten it" should work too. Strip only parsed mentions
// for intent matching. The actual message and guest list stay intact.
export function mentionedFollowUp(choices, { invited, recipients }, text) {
  if (!invited.length || text.length > 800) return {};
  const spans = invited.flatMap(bot => bot.tokens).sort((a, b) => b.start - a.start);
  for (const { start, end } of spans) text = text.slice(0, start) + text.slice(end);
  if (followUpIntent(text.replace(/^[\s,;:.-]+/, '')) !== 'continue') return {};
  const chosen = recipients.map(bot => choices.find(option =>
    option.local && option.bots.length === 1 && option.bots[0].id === bot.id)).filter(Boolean);
  if (!chosen.length) return { handoff: 'named' };
  const handoff = { ...chosen[0].selection, botIds: chosen.map(option => option.bots[0].id) };
  return { handoff, returning: chosen.map(option => option.label).join(', ') };
}
