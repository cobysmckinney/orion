// Did the user ask for something to be saved? Three answers, never a guess:
//   yes      their own message asks in words the host knows (asksToRemember,
//            asksForNotebook): the save goes ahead;
//   perhaps  the model declares a request and quotes it. The quote is checked
//            against the user's messages in this turn, then the user confirms
//            the exact draft. This covers every other wording and language;
//   no       the save is the model's own idea and follows the learning setting.
// Wording is too varied to refuse a save on a pattern alone, so a result that
// saved nothing tells the model how to declare the request (HOW_TO_ASK).
export const SAVE_REQUEST = "save_request";
export const SAVE_REQUEST_FIELD = "If the user asked you to save this: their exact words asking, copied from this turn. Omit for your own idea.";
const HOW_TO_ASK = `If the user asked for this, call again with ${SAVE_REQUEST} set to their exact words. Otherwise tell them it is not saved.`;
// Nobody can confirm a save in an unattended run.
export const howToAsk = headless => headless?.() === true ? "" : ` ${HOW_TO_ASK}`;
const DECLARING_TOOLS = new Set(["memory_save", "bot_notebook", "update_skill"]);

const quotations = /“[^”]*”|"[^"\n]*"|«[^»]*»|„[^“”]*[“”]|`[^`\n]*`|(?<![\p{L}\p{N}])['‘][^'’\n]*['’](?![\p{L}\p{N}])|^[ \t]*>.*$/gmu;
const clauses = /[.!?;,\n…]+|\s+[-–—]+\s+|—|(?<![\w-])(?:and|also|then|but|so)(?![\w-])/i;
const leadIn = new RegExp("^(?:" + [
  "hey", "hi", "hello", "ok(?:ay)?", "oh", "yes", "yeah", "sure", "btw", "by the way", "fyi", "ps", "one more thing", "actually", "gizmo",
  "please", "kindly", "just", "always", "maybe", "now", "(?:can|could|would|will) (?:you|we)", "you (?:should|must|need to|have to|can|could|may|might want to)",
  "(?:i|we)(?: would|['’]d)? (?:want|need|like|love|prefer|ask)(?: for)? you to", "(?:make|be) sure (?:that you|you|to)", "try to", "go ahead",
  "(?:it is|it['’]s) important (?:that you|to)", "let['’]?s", "i(?: would|['’]d) appreciate it if you(?: would| could)?",
].join("|") + ")(?:[\\s:]+|$)", "i");
const kept = "(?:your|my|our|the|gizmo['’]s|(?:the|this) bot['’]s|its|long[- ]term|permanent|persistent)";
const requests = [
  /^remember\b(?!\s+(?:when|whether|what|where|if|how|why|who|which)\b)/i,
  /^memori[sz]e\b(?!\s+(?:when|whether|what|where|if|how|why)\b)/i,
  /^(?:make|take|keep|leave) (?:yourself )?(?:a |another )?(?:(?:mental|quick|small|permanent|lasting|new) )*note(?: for yourself)?\s*(?::|that\b|of (?:this|that|it|my|our|the fact)\b)/i,
  /^(?:create|make|add|save|store|start|write|record) (?:me )?(?:a |an |another |one )?(?:(?:new|lasting|permanent|long[- ]term) )*memory\s*(?::|$|(?:that|about|of|for|saying|with|called|named|from)\b)/i,
  new RegExp("^(?:add|save|store|put|keep|record|write|log|enter|commit|include) .*\\b(?:to|in|into) (?:" + kept + " )+memor(?:y|ies)\\b(?! (?:card|stick|chip|module|usage|leak))", "i"),
  /^(?:commit|save) .*\bto memory\b/i,
  /^(?:save|keep|store|record) (?:this|that|it|these|those) (?:for|in) (?:(?:all |any )?(?:the )?future|next time|later (?:chats|conversations|tasks))\b/i,
  /^(?:update|edit|change|correct|fix) (?:your|my|our|the|gizmo['’]s) memor(?:y|ies)\b/i,
];
// Only the plain forms, on text without accents. Anything else is declared.
const politely = "^(?:(?:por favor|quiero que|puedes|podrias|s'il (?:te|vous) plait|peux-tu|bitte|per favore|voce pode|quero que|alsjeblieft)[, ]+)*";
const elsewhere = [
  "(?:(?:recuerda|recuerde|recuerdes|memoriza|memorice|memorices|apunta|apunte|anota|anote|acuerdate de|no (?:te )?olvides?(?: de)?|toma nota de)(?: que\\b| esto\\b| ?:))",
  "(?:(?:souviens[- ]toi|souvenez[- ]vous|rappelle[- ]toi|rappelez[- ]vous|retiens|retenez|memorise|memorisez|n['’]oublie pas|n['’]oubliez pas)(?: bien)?(?: que\\b| qu['’]| de ceci\\b| ceci\\b| cela\\b| ?:))",
  "(?:(?:merke? dir|merken sie sich|vergiss nicht|vergessen sie nicht)(?:\\s*[,:]|\\s+(?:dass|bitte|das)\\b))",
  "(?:(?:lembre(?:-se)?|lembra-te|memorize|anote|nao (?:se )?esqueca)(?: de)?(?: que\\b| isto\\b| isso\\b| ?:))",
  "(?:(?:ricorda(?:ti)?|memorizza|annota|non dimenticare)(?: che\\b| questo\\b| ?:))",
  "(?:(?:onthoud|vergeet niet)(?: dat\\b| dit\\b| ?:))",
].map(pattern => new RegExp(politely + pattern, "i"));
// A refusal anywhere sends those languages to the confirmation instead.
const refusals = /\b(?:no|nao|non|ne|n['’]|nicht|niet|sin|sans|sem|senza|ohne|zonder)\b.{0,30}(?:guard|grab|memori|record|recuerd|anot|apunt|enregistr|sauvegard|conserv|reten|retien|salv|registr|speicher|merken|behalt|opsla|onthoud|bewa)|\b(?:merk|behalt|speicher|onthoud|bewaar)\w*\b.{0,40}\b(?:nicht|niet)\b/i;

const ownWords = text => text.normalize("NFKC").replace(quotations, " “” ");

function strip(clause) {
  for (let text = clause.trim(); ; ) {
    const rest = text.replace(leadIn, "").trimStart();
    if (rest === text) return text;
    text = rest;
  }
}

// text: the user's message, with "don't forget that" already read as
// "remember that" and refusals already ruled out (corrections.js).
export function asksToRemember(text) {
  const words = ownWords(text);
  // A whole sentence too: "Add my office, room 12, to your memory".
  const parts = [...words.split(clauses), ...words.split(/[.!?;\n…]+/)];
  if (parts.some(part => requests.some(request => request.test(strip(part))))) return true;
  const plain = words.normalize("NFD").replace(/\p{M}+/gu, "");
  return !refusals.test(plain.replace(/\bno (?:te )?olvid|\bnao (?:se )?esquec|\bnon dimentic|\bn['’]oubli\w+ pas|\b(?:vergiss|vergessen sie) nicht|\bvergeet niet/gi, "")) &&
    plain.split(/[.!?;\n…]+|\s+[-–—]+\s+|—/).some(sentence => elsewhere.some(request => request.test(sentence.trim())));
}

// "Add skip newsletters to your notebook": what stands between the verb and
// the notebook is the note, so its own words ("skip", "never") are no
// instruction about the notebook. A second instruction in the same sentence
// that protects something is, and leaves the sentence as it was.
const addition = /^((?:add|save|put|record|write|log|note|include|append|insert|enter|jot down)\s+)(?!(?:in|into|to|on)\b)(.+?)(?<!\b(?:not|except|never|or|nor|than|of))\s+(?:in|into|to|on)\s+((?:(?:your|the|this|my|our|its|(?:the|this) bot['’]s)\s+)?notebook)\b/i;
const protects = /(?:,|\b(?:and|but|then|also|or|just)\b)[\s\S]*\b(?:do not|don['’]?t|never|without|avoid|stop|leave|keep|preserve|skip|exclude|except|not)\b/i;
export function plainNotebookAdditions(text) {
  return text.split(/((?<=[.!?;])\s+|\n)/).map(sentence => {
    const instruction = strip(sentence);
    const match = addition.exec(instruction);
    if (!match || protects.test(match[2].replace(quotations, "“”")) || protects.test(instruction.slice(match[0].length))) return sentence;
    return `Add this to ${match[3]}` + instruction.slice(match[0].length);
  }).join("");
}

const plain = text => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Takes the declaration off the call, so checks, approvals and the tool see
// only the draft, and returns the quoted words.
export function takeSaveRequest(tool) {
  if (!DECLARING_TOOLS.has(tool.name) || tool.invalid || !tool.args || !Object.hasOwn(tool.args, SAVE_REQUEST)) return "";
  const { [SAVE_REQUEST]: words, ...args } = tool.args;
  tool.args = args;
  return typeof words === "string" ? words : "";
}

// The quote must be the user's own, and must say more than the fact itself:
// "My office is room 12." states something, "save my office number" asks.
export function quotesRequest(words, messages, draft) {
  const quote = plain(words);
  if (quote.length < 2 || !messages.some(message => plain(message).includes(quote))) return false;
  const stated = new Set(plain(draft).split(" "));
  return quote.split(" ").some(word => !stated.has(word));
}
