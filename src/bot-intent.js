// Shared by the composer and the main process, so a request to work alone
// means the same in both. Read the words as an instruction to the lead.
import { botFollowUpRequest } from './bot-mentions.js';

export const edit = /^(?:revise|rewrite|rework|redo|edit|change|tweak|adjust|improve|fix|polish|rephrase|shorten|expand|trim|simplify|tighten|update|translate|make|keep|use|turn|take out|remove|cut|drop|add|mention|include|replace|swap|move|leave out|reword|put|switch|give|try)\b/i;
export const style = /^(?:a (?:bit|little) |even )?(?:(?:more|less) (?:formal|casual|concise|friendly|direct|professional|personal|detail|specific|stiff|salesy|wordy)|shorter|longer|warmer|friendlier|clearer|simpler|punchier|softer|stronger|briefer|too (?:long|short|formal|casual))\b/i;
export const continuation = /^(?:keep going|continue|go on|another (?:take|version)|one more (?:pass|version)|try (?:that |it )?again|retry|same (?:thing|idea|one))(?=$|[,.!?]|\s+(?:please|but|with|and|from)\b)/i;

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

// Without the composer's choices only general requests count. Leaving
// out one named bot does not rule out the others.
export function workAlone(text, choices = []) {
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
