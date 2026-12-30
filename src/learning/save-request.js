// May this draft be saved without asking? Only if nothing had to be guessed:
// the user's last message is itself a plain request to save, and the draft
// says what that message says, word for word apart from "my" and "the user's"
// (statesDraft). Any other request leads to a confirmation that shows the
// exact draft: other wording or languages, which the model quotes in
// save_request, a request with a later message after it, a draft that adds or
// leaves out something. What nobody asked for follows the learning setting.
// Recognizing too much here costs a question and never a save.
export const SAVE_REQUEST = "save_request";
export const SAVE_REQUEST_FIELD = "If the user asked you to save this: their exact sentence asking, with what to save, copied from this turn. Omit for your own idea.";
const HOW_TO_ASK = `If the user asked for this, call again with ${SAVE_REQUEST} set to their exact sentence and the text to save in their own words and language. ` +
  "Otherwise tell them it is not saved. If they only agreed to an offer, ask them to write what to remember.";
// Nobody can confirm a save in an unattended run.
export const howToAsk = headless => headless?.() === true ? "" : ` ${HOW_TO_ASK}`;
const DECLARING_TOOLS = new Set(["memory_save", "bot_notebook", "update_skill"]);

const plainText = text => String(text ?? "").normalize("NFKC").replace(/[’‘]/g, "'");
const leadIn = new RegExp("^(?:" + [
  "hey", "hi", "hello", "ok(?:ay)?", "yes", "thanks", "thank you", "by the way", "btw", "one more thing", "gizmo", "please", "also", "and", "always",
  "(?:can|could|would|will) you", "(?:i|we)(?: would|'d)? (?:want|need|like) you to", "make sure (?:that you|you|to)",
].join("|") + ")(?:[\\s:,.!]+|$)", "i");

function strip(clause) {
  for (let text = clause.trim(); ; ) {
    const rest = text.replace(leadIn, "").trimStart();
    if (rest === text) return text;
    text = rest;
  }
}

const memory = "(?:(?:your|my|the|long[- ]term|permanent) )*memory";
const openers = [
  /^(?:remember|memori[sz]e)(?:\s*:|\s+(?:that|this|the following|the fact that)\b\s*[:,]?|(?=\s+(?!when\b|whether\b|what\b|where\b|if\b|how\b|why\b|who\b|which\b)))\s*/i,
  /^(?:make|take) (?:a |another )?(?:mental )?note(?:\s*:|\s+that\b\s*:?|\s+of (?:this|that)\s*:)\s*/i,
  /^(?:create|make|add|save|store) (?:a |another )?(?:new )?memory(?:\s*:|\s+that\b\s*:?)\s*/i,
  new RegExp("^(?:save|store|put|add|keep|commit) (?:this|that|the following) (?:to|in|into) " + memory + "\\s*[:.]\\s*", "i"),
  /^from now on[,\s]+(?:always\s+)?(?=(?:address me as|call me|refer to me as)\b)/i,
];
const closer = new RegExp("^([\\s\\S]+?)[\\s.,;:–—-]+(?:(?:so|and|also|please)[\\s,]+)*(?:(?:remember|memori[sz]e) (?:this|that|it)|" +
  "(?:save|store|put|add|keep|commit) (?:this|that|it) (?:to|in|into) " + memory + ")(?:,? please)?[\\s.!]*$", "i");
const spanish = /^(?:por favor[, ]+)?recuerda(?:\s+que\b|\s*:|\s+esto\s*:)\s*/i;
const notebookOpener = /^(?:add|save|put|write|note|record) (?:(?:this|that|the following) )?(?:in|into|to) (?:(?:your|my|the|this) )?notebook\s*:\s*/i;
const notebookAround = /^(?:add|save|put|write|note|record) ([\s\S]+) (?:in|into|to) (?:(?:your|my|the|this) )?notebook[\s.!]*$/i;

// What a message asks to save if it holds a request and nothing else, or null.
// text: "don't forget that" already reads "remember that" (corrections.js).
function requestedFact(text, notebook = false) {
  const words = plainText(text).trim();
  if (spanish.test(words)) return { fact: words.replace(spanish, ""), spanish: true };
  const request = strip(words);
  if (notebook) {
    if (notebookOpener.test(request)) return { fact: request.replace(notebookOpener, "") };
    const around = notebookAround.exec(request);
    if (around) return { fact: around[1] };
  }
  const opener = openers.find(pattern => pattern.test(request));
  if (opener) return { fact: request.replace(opener, "") };
  const before = closer.exec(request);
  return before && { fact: before[1] };
}
export const asksToRemember = text => requestedFact(text) !== null;

// The words that carry meaning, in order. Only articles and "is" drop out.
// "The user" is the person who wrote "I" and "my". Everything else counts:
// negations, prepositions, signs and symbols change what a sentence says.
const spanishWords = new Map([["mi", "me"], ["mis", "me"], ["yo", "me"], ["usuario", "me"], ["el", ""], ["la", ""], ["los", ""], ["las", ""], ["es", ""], ["son", ""]]);
const same = new Map([["i", "me"], ["my", "me"], ["mine", "me"], ["our", "we"], ["us", "we"], ["has", "have"], ["does", "do"]]);
function meaning(text, inSpanish = false) {
  const words = plainText(text).replace(/\bcan(?:'t|not)\b/gi, "can not").replace(/\bwon't\b/gi, "will not").replace(/n't\b/gi, " not")
    .replace(/'m\b|'re\b/gi, "").replace(/'ll\b/gi, " will").replace(/'ve\b/gi, " have").replace(/'d\b/gi, " would")
    .replace(/\b(?:the|this) user(?:'s)?(?!\p{L})/giu, "me").replace(/'s\b/gi, "")
    .match(/\p{N}+(?:[.,:/-]\p{N}+)*|[\p{L}\p{M}]+|(?<![\p{L}\p{N}])[-−](?=\p{N})|[^\s\p{L}\p{M}\p{N}.,;:!?'"“”„«»()[\]*_…–—-]/gu) ?? [];
  const found = [];
  for (const [index, word] of words.entries()) {
    const afterNumber = /^\p{N}/u.test(words[index - 1] ?? "");
    if (!afterNumber && /^(?:[Aa]n|a|[Tt]he|[Ii]s|[Aa]re|am)$/.test(word) && index < words.length - 1) continue;
    const lower = word.toLowerCase();
    const plain = inSpanish ? spanishWords.get(lower) ?? lower : word === "US" ? "US" : same.get(lower) ?? lower;
    if (plain) found.push(plain);
  }
  return found;
}

// "I prefer tea" and "The user prefers tea" or "Prefers tea" are one fact.
const thirdPerson = verb => [verb + "s", verb + "es", verb.replace(/y$/, "ies")];
function sameFact(said, draft) {
  if (!said.length || !draft.length) return false;
  const omitted = said[0] === "me" && !draft.includes("me") && said.lastIndexOf("me") === 0;
  const words = omitted ? said.slice(1) : said;
  if (words.length !== draft.length || !words.length) return false;
  let verb = said[0] === "me";
  return words.every((word, index) => {
    if (word === draft[index]) return true;
    const changed = verb && thirdPerson(word).includes(draft[index]);
    if (changed) verb = false;
    return changed;
  });
}

// A name and a description may only sort the fact, not add to it.
const labels = new Set(("location place preference preferences preferred prefers prefer detail details info information fact memory note name number address contact style format " +
  "setting settings choice rule instruction reminder about users user me my s the a an of for and in on to is remembered requested saved mi el la los las de del usuario").split(" "));
const known = (said, text) => plainText(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  .every(word => labels.has(word) || said.some(other => other === word || other + "s" === word || other === word + "s"));

export function statesDraft({ name, args }, text, current) {
  if (name === "bot_notebook") {
    const request = requestedFact(text.replace(/\bstanding instructions?\b/gi, "notebook"), true);
    if (!request || typeof args?.notebook !== "string" || typeof current !== "string") return false;
    // Every earlier rule stays where it was, and what is new is the request.
    const kept = current.split(/\r?\n/).map(line => line.trim()).filter(Boolean), added = [];
    for (const line of args.notebook.split(/\r?\n/).map(line => line.trim()).filter(Boolean)) {
      if (line === kept[0]) kept.shift(); else added.push(line.replace(/^[-*+]\s+/, ""));
    }
    return !kept.length && sameFact(meaning(request.fact, request.spanish), meaning(added.join(" "), request.spanish));
  }
  if (name !== "memory_save" || typeof args?.content !== "string" || args.replaces) return false;
  const request = requestedFact(text);
  if (!request) return false;
  const said = meaning(request.fact, request.spanish);
  return sameFact(said, meaning(args.content, request.spanish)) && [args.name, args.description, args.project, args.application].every(label => known(said, label));
}

const words = text => plainText(text).toLowerCase().match(/\p{N}+|[\p{L}\p{M}]+/gu) ?? [];
const common = new Set(("the and that this with for you your not are was were have has can will please remember save note user users what when where which who how from into about " +
  "que los las una uno por para con del mis les des est une pour dans sur mon ton das ist der die den und ein eine mit von che per non una sono het een dat van").split(" "));
// Scripts without spaces share pairs of characters.
const pieces = text => new Set(words(text).flatMap(word => /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]/u.test(word)
  ? Array.from({ length: Math.max(1, [...word].length - 1) }, (_, i) => [...word].slice(i, i + 2).join("")) : /^\p{N}/u.test(word) || word.length > 2 && !common.has(word) ? [word] : []));
const shares = (text, draft) => !pieces(text).isDisjointFrom(pieces(draft));

// A request in known words is about this draft if they have something in
// common, or if it names the place or points at something said before.
export const mayMean = (text, draft) => /\b(?:this|that|it|these|those|them|above|following|earlier|notebook|instructions?|memor(?:y|ies))\b/i.test(text) || shares(text, draft);

// The quote must be the user's own, name something in the draft and say more
// than the fact: "My office is room 12." states it, "save my office" asks.
export function quotesRequest(quote, messages, draft) {
  const spaced = text => ` ${words(text).join(" ")} `;
  if (!words(quote).length || !messages.some(message => spaced(message).includes(spaced(quote).trim())) || !shares(quote, draft)) return false;
  const stated = new Set(meaning(draft));
  return meaning(quote).some(word => !stated.has(word));
}

// Takes the declaration off the call, so checks, approvals and the tool see
// only the draft, and returns the quoted words.
export function takeSaveRequest(tool) {
  if (!DECLARING_TOOLS.has(tool.name) || tool.invalid || !tool.args || !Object.hasOwn(tool.args, SAVE_REQUEST)) return "";
  const { [SAVE_REQUEST]: quote, ...args } = tool.args;
  tool.args = args;
  return typeof quote === "string" ? quote : "";
}

// A clear "scrap that" with no request after it takes back what came before.
// One this misses still leaves a later message, so the user is asked.
const retraction = new RegExp("^(?:(?:actually|sorry|please|but|no|ok(?:ay)?|wait|and|then|pero|mais|aber|ma|mas|maar)[\\s,]+)*(?:" + [
  "never ?mind|on second thoughts?|(?:i(?:'ve| have)? )?changed my mind",
  "(?:scrap|undo|drop|forget|cancel|delete|discard|ignore|scratch|skip)(?: (?:that|it|this|all that|the last part))(?: (?:please|after all|again|now|later|afterwards))?",
  "(?:leave|keep) .{1,60}\\bout(?: of (?:it|this|that|there|your memory|memory))?",
  "olvidal[oa]\\b.*|mejor no\\b.*|oublie(?:z)?[- ](?:le|la|ca)\\b.*|vergiss (?:es|das)\\b.*|(?:doch|lieber) nicht\\b.*|dimenticalo\\b.*|esquec[ea](?: isso)?\\b.*|vergeet (?:het|dat)\\b.*",
].join("|") + ")$", "i");
const refusal = /\b(?:no|nao|non|ne|n'|nicht|niet|sin|sans|sem|senza|ohne|zonder)\b.{0,30}(?:guard|grab|memori|record|recuerd|anot|apunt|enregistr|sauvegard|conserv|reten|retien|salv|registr|speicher|merken|behalt|opsla|onthoud|bewa)|\b(?:merk|behalt|speicher|onthoud|bewaar)\w*\b.{0,40}\b(?:nicht|niet)\b/i;
// asks: whether a clause requests this kind of save.
export function takesBack(text, asks) {
  const clauses = plainText(text).normalize("NFD").replace(/\p{M}+/gu, "")
    .replace(/\bno (?:te )?olvid\w*|\bnao (?:se )?esquec\w*|\bnon dimentic\w*|\bn'oubli\w+ pas|\b(?:vergiss|vergessen sie) nicht|\bvergeet niet/gi, "remember")
    .split(/[.!?;,\n…]+|\s+[-–—]+\s+|—|\s+(?=(?:pero|but|mais|aber|maar)\s)/).map(clause => clause.trim()).filter(Boolean);
  if (/^(?:no|nope)$/i.test(clauses.at(-1) ?? "")) return true;
  // "No, remember that ..." starts over. "Remember ..., but forget it" does not.
  const at = clauses.findLastIndex(clause => retraction.test(clause) || refusal.test(clause));
  return at >= 0 && !clauses.slice(at + 1).some(asks);
}

// "Add skip newsletters to your notebook": what stands between the verb and
// the notebook is the note, so its own words ("skip", "never") are no
// instruction about the notebook. A second instruction in the same sentence
// that protects something is, and leaves the sentence as it was.
const quotations = /“[^”]*”|"[^"\n]*"|«[^»]*»|„[^“”]*[“”]|`[^`\n]*`|(?<![\p{L}\p{N}])['‘][^'’\n]*['’](?![\p{L}\p{N}])|^[ \t]*>.*$/gmu;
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
