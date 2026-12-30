// Which message gives way when a bot's queued chat is full (src/bots.js:
// recordChatExchanges). Dropping the oldest is always safe: nothing before it
// depends on it. Dropping a later one could leave a rule without the message
// that changed it. So a later message goes first only when it is plainly a
// separate request. When in doubt it stays, and the oldest goes.

const smallTalk = /^(?:(?:ok(?:ay)?|yes|yep|thanks?(?: you)?|great|good|perfect|nice|hi|hello|keep going|go on)\b[\s,.!]*)+$/i;
const question = /^(?:what|which|where|when|who|why|how(?! about))\b.*\?$/i;
const task = /^(?:(?:please|then|now)\s+)*(?:add|attach|book|check|compare|copy|count|create|draft|exclude|find|forward|include|list|omit|open|post|prepare|print|read|reply|review|run|send|share|show|skip|summari[sz]e|translate|upload|write|use the .*\b(?:attached|just sent))\b/i;
const oneThing = /\b(?:the|my|your|our|his|her|their|today|tonight|tomorrow|q[1-4])\b|['’]s\b|\d/i;
// Words that make a message lasting, or point back at something said before.
const lastingOrBack = /\b(?:always|never|whenever|every|each|prefer\w*|default|future|now on|rules?|instructions?|it|that|this|those|these|them|ones?|no|not|\w+n['’]t|cannot|dont|only|instead|rather|actually|back|again|any ?more|longer|opposite|before|earlier|previous\w*|same|too|also)\b/i;
const common = /^(?:the|and|for|with|from|into|you|your|our|his|her|their|its|are|was|all|any|please|then|always|use|skip|show|include|exclude|omit)$/;

const words = text => (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])
  .filter(word => !common.test(word)).map(word => word.replace(/(?:ies|es|s|y|e)$/, ""));

function separateRequest(text, earlier) {
  const said = new Set(earlier.flatMap(entry => words(entry.user)));
  return text.split(/\r?\n+|(?<=[.!?;])\s+/).map(part => part.trim()).filter(Boolean).every(part =>
    smallTalk.test(part) || !words(part).some(word => said.has(word)) &&
      (question.test(part) || task.test(part) && oneThing.test(part) && !lastingOrBack.test(part)));
}

export function trimQueue(entries, max) {
  const kept = [...entries];
  while (kept.length > max) {
    // A reviewed message is never shown again, and context (see
    // notebookExchanges) only explains what comes before it.
    let index = kept[0].context ? 0 : kept.findIndex(entry => entry.reviewed);
    if (index < 0) index = kept.findIndex((entry, at) => separateRequest(entry.user, kept.slice(0, at)));
    kept.splice(Math.max(0, index), 1);
  }
  return kept;
}
