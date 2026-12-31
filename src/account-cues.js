// Whether a message clearly asks for the user's own mail, calendar or a
// connected app, so that its tools can be loaded with the first request
// (requiredGroups, src/features/index.js). A missed cue costs one step, a
// wrong one makes every request of the conversation larger. So when in
// doubt, say no.

// Only the start of a message says what to do. The rest is often a paste.
const REQUEST_CHARS = 600;
const requestOf = text => String(text ?? "").slice(0, REQUEST_CHARS)
  .replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/^\s*>.*$/gm, " ")
  .replace(/https?:\/\/\S+/gi, " ").replace(/(^|\s)@[\p{L}\p{N}_~-]+/gu, "$1");

// Writing software or a text about mail is no reason to open a mailbox.
const BUILDING = /\b(?:write|build|create|make|design|implement|code|fix|debug|refactor|test|add|develop)\b[^.?!\n]{0,60}\b(?:functions?|scripts?|code|regex|components?|apps?|web ?sites?|web ?pages?|templates?|APIs?|SQL|HTML|CSS|class|tests?|endpoints?|schemas?|parsers?|forms?|widgets?|plugins?|bots?|integrations?)\b/i;
const HOW_TO = /\bhow (?:do|does|can|could|should|would|to)\b|\bwhat (?:is|are) (?:an? )?\w+\??$/i;
const notAccountWork = text => BUILDING.test(text) || HOW_TO.test(text);

const MAIL_WORD = "(?:e-?mails?|mails?)";
const NOT_MAILBOX = "(?!\\s+(?:address(?:es)?|signatures?|passwords?|templates?|clients?|apps?|servers?|providers?|lists?|newsletters?|campaigns?|marketing|copy|etiquette|validation|zero)\\b)";
const any = (...parts) => new RegExp(parts.map(part => `\\b(?:${part})`).join("|"), "i");
const READ_MAIL = any(
  // "Proofread my email" is about a draft in the message.
  `(?:my|our)\\s+(?:(?:work|personal|school|shared|unread|new|latest|last|recent|other|outlook|gmail)\\s+){0,2}(?:inbox|mailbox|e-?mails|mails)\\b${NOT_MAILBOX}`,
  `(?:check|search|scan|triage|look (?:in|at|through)|in|from)\\s+(?:my|our)\\s+(?:(?:work|personal|school|outlook|gmail)\\s+)?(?:e-?)?mail\\b${NOT_MAILBOX}`,
  `(?:check|open|triage|sort|clear|clean(?:\\s+(?:up|out))?|review|scan|summari[sz]e|read|go through|look (?:in|at|through))\\s+(?:the\\s+)?(?:inbox|mailbox)\\b${NOT_MAILBOX}`,
  `unread\\s+(?:outlook\\s+|gmail\\s+)?${MAIL_WORD}\\b`,
  `(?:any|new|latest|last|recent|the)\\s+(?:outlook\\s+|gmail\\s+)?${MAIL_WORD}\\s+(?:from|sent by)\\b`,
  `(?:reply|respond)\\s+to\\s+(?:the |that |his |her |their )?(?:(?:last|latest|newest|unread)\\s+)?(?:[\\w'’]+\\s+)?${MAIL_WORD}\\b${NOT_MAILBOX}`,
  `(?:search|check|look (?:in|through))\\s+(?:the |all )?${MAIL_WORD}\\s+(?:for|from|about)\\b`,
);
const SEND_MAIL = any(`send\\s+(?:an?|the|this|that|it)\\s+(?:(?:short|quick|reminder|follow-?up)\\s+)?(?:(?:as|by|in)\\s+(?:an\\s+)?)?${MAIL_WORD}\\s+to\\b`);

const MEETING = "(?:meetings?|appointments?|calls?)";
const READ_CALENDAR = any(
  "(?:my|our)\\s+(?:(?:work|personal|shared|outlook|google)\\s+)?calendar\\b(?!\\s+(?:apps?|widgets?|views?|templates?|pages?)\\b)",
  "(?:check|open|look (?:in|at))\\s+the\\s+calendar\\b",
  "(?:meetings?|appointments?|calendar events?)\\b[^.?!\\n]{0,30}\\b(?:do (?:I|we) have|have (?:I|we) got|are on my)\\b",
  "(?:do (?:I|we) have|have (?:I|we) got)\\s+(?:any|a|an|other|more)?\\s*(?:\\w+\\s+)?(?:meetings?|appointments?)\\b",
  "my\\s+(?:(?:next|first|last|upcoming|today['’]s|tomorrow['’]s)\\s+)?(?:meetings?|appointments?)\\b(?!\\s+(?:notes?|minutes|agendas?|templates?|rooms?|summary)\\b)",
  "am I (?:free|busy|available)\\b",
);
const BOOK = any(`(?:schedule|book|set up|arrange|move|reschedule|cancel)\\s+(?:an?|the|my|our)\\s+(?:[\\w'’-]+\\s+){0,2}${MEETING}\\s+(?:with|for|on|at|to|tomorrow|today|next)\\b`);

const GOOGLE = /\b(?:gmail|google)\b/i;
const MICROSOFT = /\b(?:Outlook|OneDrive|Exchange|(?:Microsoft|Office) 365)\b/;

// { mail, calendar }: false, "read" or "write". A message that names one of
// the two services means that one.
export function accountWork(text, service) {
  const request = requestOf(text);
  const other = service === "google" ? MICROSOFT : GOOGLE, own = service === "google" ? GOOGLE : MICROSOFT;
  if (notAccountWork(request) || (other.test(request) && !own.test(request))) return { mail: false, calendar: false };
  return {
    mail: READ_MAIL.test(request) ? "read" : SEND_MAIL.test(request) && "write",
    calendar: READ_CALENDAR.test(request) ? "read" : BOOK.test(request) && "write",
  };
}

// Names people say for an app whose full name is longer.
const SHORT_NAMES = { coda: ["Coda"], readwise: ["Readwise"], gitlab: ["GitLab"], bitbucket: ["Bitbucket"],
  toggl: ["Toggl"], raindrop: ["Raindrop"], betterstack: ["Better Stack"] };
export const appNames = ({ app, name }) => [name, ...(SHORT_NAMES[app] ?? [])];

// Also ordinary words: only a capital makes one a name.
const ORDINARY = new Set(["Box", "Linear", "Notion", "Render", "Outlook"]);
const LOOKING = /\b(?:search|check|read|open|look|find|show|list|get|pull|fetch|summari[sz]e|review|reply|forward|catch (?:me )?up|what|who|when|which|any|did|has|have|is|are)\b/i;
const FILLER = "(?:(?:me|in|at|through|on|from|the|my|our|all|any|new|latest|last|recent|unread|open|this|that|to)\\s+){0,4}";
const BEFORE = `(?:search|check|read|open|browse|scan|review|summari[sz]e|find|show|list|get|pull|fetch|look|reply|forward|in|on|from|via|using|my|our)\\s+${FILLER}`;
const ITEMS = "(?:e-?mails?|mails?|messages?|threads?|channels?|inbox|calendar|issues?|tickets?|projects?|boards?|tasks?|pages?|files?|folders?|docs?|documents?|spreadsheets?|designs?|deals?|contacts?|events?|incidents?|alerts?|deploys?|deployments?|bookmarks?|notes?|workspace|account)";
const AFTER = `(?=\\s*(?:$|[.,;:!?)\\n]|['’]s\\b|(?:for|about|and|or|with|that|today|yesterday|tomorrow|since|this|last|when|where)\\b|${ITEMS}\\b))`;

// Whether the message asks to look something up in an app by its name.
export function asksForApp(text, name) {
  const request = requestOf(text);
  if (notAccountWork(request) || !LOOKING.test(request)) return false;
  const found = new RegExp(`(?:^|[^\\p{L}\\p{N}])${BEFORE}(${RegExp.escape(name)})${AFTER}`, "iu").exec(request);
  return Boolean(found) && (!ORDINARY.has(name) || found[1] === name);
}

// "the loan tracker", "my trackers": words that may name a saved tracker, or
// null when the message is not about one of the user's own.
const TRACKER = /\b(?:the|my|our|this)\s+((?:[\p{L}\p{N}&'’-]+\s+){0,3}?)trackers?\b(?!\s+(?:apps?|templates?|software|tools?)\b)/iu;
const stem = word => word.toLowerCase().replace(/(?:['’]s|s)$/, "");
const words = text => text.match(/[\p{L}\p{N}]+/gu)?.map(stem) ?? [];
export function trackerCue(text) {
  const request = requestOf(text);
  const found = !notAccountWork(request) && TRACKER.exec(request);
  return found ? words(found[1]) : null;
}
export const namesTracker = (cue, name) => cue.every(word => words(name).includes(word));
