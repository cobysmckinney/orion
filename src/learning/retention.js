// Privacy cues in the user's own words. This module can restrict learning,
// never authorize it. The original text stays in the message and preview.
import { withdrawn } from "../message-input.js";

// “I avoid storing food” is a fact. “Avoid storing my details” is a
// restriction. A pronoun, missing object or reference to this exchange
// keeps its restrictive meaning even inside a longer affirmative request.
const storagePhrase = /\b(?:(?:without|avoid|no(?: more)?|stop|refrain from|instead of) (?:ever )?(?:saving|storing|retaining|recording|keeping)|(?:do not|don['’]?t|never) (?:ever )?(?:save|store|keep|retain|record))\b/gi;
const privateObject = /\b(?:this|these|that|those|it|me|us|anything|everything|what|my|our|your|personal|private|confidential|preferences?|instructions?|details?|requests?|information|data|notes?|content|contents|facts?|answers?|names?|addresses?|memories|memory|notebook|conversation|chats?|messages?|rules?)\b/i;
const fileObject = /^(?:(?:a|an|the|any|extra|local|original|temporary|backup) )*(?:cop(?:y|ies)|originals?|reports?|files?|documents?|drafts?|workbooks?|spreadsheets?|presentations?)(?: of the (?:file|export|report|document))?$/i;
function ordinaryActivity(phrase, offset, words) {
  const end = offset + phrase.length;
  const object = words.slice(end, end + 180).split(/[.,;!?]|\b(?:and|or|but|then)\b/i, 1)[0].trim();
  if (!object || privateObject.test(object) || /^(?:of|in|to|for|about|into|please)\b/i.test(object)) return phrase;
  const prefix = words.slice(Math.max(0, offset - 160), offset).split(/[.!?;,]|\b(?:but|then)\b/i).at(-1);
  const subject = /\b(?:i|we|they) (?:(?:normally|typically|usually|always|never|often) )?$/i;
  const indirect = /\b(?:i|we|they) (?!.*\b(?:you|gizmo|please|want|need|ask|prefer|like)\b)/i;
  if (subject.test(prefix) || /^(?:without|instead of) /i.test(phrase) && (fileObject.test(object) || indirect.test(prefix))) return "activity";
  return phrase;
}

export const privacyWords = text => text.normalize("NFKC").replace(/\s+/gu, " ").replace(storagePhrase, ordinaryActivity);

// One explicit restriction wins, even when a later clause suggests a
// save. Bound the lookahead to one clause so unrelated facts stay apart.
const noRequest = /\b(?:(?:not|don['’]?t|never|without|avoid|didn['’]?t|mustn['’]?t|shouldn['’]?t|no need to) (?:(?:want|like|wish|ask|allow|permit) (?:you |gizmo )?to |to )?(?:ever |actually |permanently )?(?:save|remember|store|learn|memori[sz]e|(?:make|take|keep|write|create|leave) (?:any |a |an |new )?(?:permanent |lasting )?(?:notes?|records?)|write (?:any of |all of )?(?:this|that|it)(?: \w+)? down|(?:keep|retain|record) (?:any of |all of )?(?:this|that|it|these|those|my preference))|forget (?:that|this) (?:preference|memory|fact|detail)|(?:isn['’]?t|is not|not) (?:a |my )?(?:lasting |permanent )?preference|out of (?:your )?(?:memory|the notebook))\b/i;
const noRecording = /\b(?:without|avoid|no(?: more)?|stop|refrain from|instead of) (?:ever )?(?:saving|storing|memori[sz]ing|remembering|retaining|learning|recording|keeping|making a note|writing (?:it|this|that)(?: \w+)? down)\b/i;
const noChanges = /\b(?:(?:keep |make )?no (?:more |new |permanent )?(?:records?|notes?|memories|(?:memory|notebook|skill)(?: (?:and|or) (?:memory|notebook|skill))? (?:changes?|updates?|edits?))|under no circumstances (?:should|may|can|must|are) you (?:to )?(?:save|store|retain|record|remember|learn)|keep (?:this|that|it|these|those|everything)(?: \w+)? (?:between us|confidential|private|secret|to yourself)|off the record)\b/i;
const negativeList = /(?:^|[.,;!?] |\b(?:please|you|also|and|but) )(?:do not|don['’]?t|never|must not|should not|mustn['’]?t|shouldn['’]?t)\b[^.!?;]{1,100}(?:,|\bor\b|\bnor\b|\band\b) (?:save|store|retain|remember|record|learn|memori[sz]e)\b/i;
const noRetention = /\b(?:this|that|it|these|those|preferences?|instructions?|details?|requests?|changes?|information|data|notes?|content|facts?|answers?) (?:(?:must|should|shall|will|can|may|is to|are to) (?:not|never)|mustn['’]?t|shouldn['’]?t|can['’]?t|cannot|(?:is |are )?(?:not|never) to) be (?:saved|stored|retained|recorded|learned|remembered|memori[sz]ed|kept|written down)\b/i;
const undesired = /\b(?:(?:(?:do not|don['’]?t|wouldn['’]?t|would not|never) (?:want|like|allow|permit)|prefer not to (?:see|have)|nothing (?:about|from|in)) [^.!?;]{1,100} (?:saved|stored|retained|recorded|learned|remembered|memori[sz]ed|kept|written down)|(?:take back|retract|withdraw|cancel|disregard|ignore|forget|scratch|hold off on) (?:(?:that|this|my|the) )?(?:(?:earlier|last|previous|pending|proposed) )?(?:(?:request|instruction) to )?(?:save|remember|store|learn|memori[sz]e))\b/i;
const currentOnly = /\bonly (?:use|apply|do|keep|treat|consider) (?:this|that|it|these|those) for (?:the current|this|the present) (?:request|task|job|run|conversation|chat|report|order|invoice|session)\b/i;

export function noLearning(words) {
  return noRequest.test(words) || noRecording.test(words) || noChanges.test(words) ||
    noRetention.test(words) || undesired.test(words) || negativeList.test(words) || currentOnly.test(words);
}

export function saveWithdrawn(text, requested) {
  // A later withdrawal wins. A restriction before a new instruction
  // ("don't change this, add a note to your notebook") is separate.
  const parts = text.split(/([,;!?\n…–—]|\s-\s|\.(?=\s|$)|(?<![\w-])(?:and|but|then)(?![\w-]))/i);
  let prior = "";
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index].trim();
    if (!part) continue;
    const separator = parts[index - 1] ?? "";
    const previous = prior;
    prior = part;
    // A conversational "Wait, ..." introduces a new direction. "Run
    // the checks and wait" tells the agent when to stop working. A
    // separate "On second thought, please wait" does rescind the save.
    if (/^(?:please )?(?:wait|stop|pause|hold on|hold off)$/i.test(part) &&
        (parts[index + 2]?.trim() && (parts[index + 1] === "," || /^(?:wait|please wait)$/i.test(part) &&
           /^(?:from now on|i prefer|always|never|use|actually|that|please)\b/i.test(parts[index + 2].trim())) ||
         /^(?:and|then|but)$/i.test(separator) ||
         separator === "," && !/^(?:actually|please|on second thought|instead|sorry)$/i.test(previous))) continue;
    if (requested && (withdrawn(part) ||
        /^(?:(?:actually|please|wait)\s+)?(?:i(?:['’]ve| have)? changed my mind|leave (?:it|this|that) alone|cancel (?:that|this|the) save|(?:just|only) (?:for )?this (?:once|time|request|run|task)|this \w+ only)$/i.test(part.trim()))) return true;
    requested ||= /\b(?:remember|memory|notebook|save|store|note|skill|preference|learn)\b/i.test(part);
  }
  return false;
}
