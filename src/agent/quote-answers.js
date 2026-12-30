// Reads what an answer claims about reported delivered prices. It looks for
// claims it can test and stays undecided about everything else. A claim is
// only wrong when the reported figures contradict it.
import { answerAmounts, codeFirst } from "./quote-comparison.js";

const cheap = /\b(?:cheap(?:er|est)|lowest|lower|(?:less|least) expensive|best (?:price|value|deal|offer|total|quote|bid)|better (?:price|deal|value|offer)|win(?:s|ner|ning)?|beats?|undercuts?|saves?|less)\b/i;
const dear = /\b(?:(?:more|most) expensive|dearer|costlier|pric(?:i)?er|higher|highest|loses|more)\b/i;
const denied = /\b(?:not|never|no longer|isn['’]?t|wasn['’]?t|doesn['’]?t|don['’]?t|neither|nor|rather than|instead of)\b/i;
// Said about something else than the delivered price, or not asserted.
const aside = /\b(?:if|unless|would|might|may|could|before|without|exclud\w+|ignoring|sticker|base|list(?:ed)? price|headline|at first|first glance|looks?|looked|appears?|appeared|seems?|seemed|alone|upfront|up front)\b/i;
const better = /\b(?:best|better|right|obvious) (?:buy|choice|option|pick|one)\b/i;
const reasons = /\b(?:because|since|due to|reviews?|warranty|quality|faster|fastest|speed|sooner|reliab\w+|service|terms|despite|even though|although|though|rather)\b/i;
const choice = /\b(?:choose|choosing|pick(?:ing)?|go(?:ing)? (?:with|for)|recommend(?:ed|ation)?|select(?:ed|ing)?|prefer(?:red)?|order(?:ing)? from|buy(?:ing)? from|award(?:ed|ing)?|opt(?:ing)? for|take|use)\b/i;
// A clause may lean on the name before it only when it has no subject of
// its own: "Go with B, the cheapest", never "Dear A, another firm is cheaper".
const leaningWords = new Set(("it this that which who is are was has have had being making makes the a an by with at for so our your you overall total " +
  "delivered price cost costs come comes in out also therefore clearly still only just and usd eur gbp").split(" "));
const leaning = text => text.toLowerCase().split(/[^\p{L}]+/u).every(word => !word || leaningWords.has(word));
const verbs = "(?:is|was|does|has|would|will)n['’]t|the|is|comes?|came|costs?|at|totals?|was|has|wins?|would|plus|with|for|needs|and|or|vs|versus|delivered|delivery|total|works|runs|ends|turns|lands|base|lists?|starts|quotes?|quoted|charges?|charged|only|then|adds|looks|looked|seems|appears|still|should|can|may|beats|undercuts|loses|saves|less|because|since|over|instead|than|by|but|offers|offered|gives|gave|says";

function pattern(id) {
  const name = RegExp.escape(id);
  if (!/^[AI]$/i.test(id)) return new RegExp(`(?<![\\p{L}\\p{N}_-])${name}(?:['’]s)?(?![\\p{L}\\p{N}_-])`, id.length > 1 ? "giu" : "gu");
  // "A delivery fee" has an article, "A costs $95" and "choose A" a name.
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${name}(?:['’]s\\b|(?=\\s*(?:[:=,.;|)(!?+–—-]|$|[$€£]|\\d|(?:${verbs})\\b)))`, "gu");
}

function mentions(text, values) {
  return values.flatMap(item => [...text.matchAll(pattern(item.id))].map(match => ({ item, index: match.index, end: match.index + match[0].length })))
    .sort((a, b) => a.index - b.index);
}

// Everything one offer's name governs, up to the next offer's name.
function segments(text, values) {
  return text.split(/\n+|(?<=[.!?])\s+(?=\S)/).flatMap(sentence => {
    const found = mentions(sentence, values);
    return found.map(({ item, end }, i) => ({ item, text: sentence.slice(end, found[i + 1]?.index), sentence }));
  });
}

const amount = "(?:USD|EUR|GBP|[$€£])\\s?\\d[\\d.,]*(?<=\\d)";
const offerWords = "(?:(?:the|supplier|vendor|quote|offer|option|bid)\\s+)*";

// "$113 with A" and "at $113, A" put the figure first. Turn them round, so
// each figure stands after the offer it belongs to.
function figuresLast(text, values) {
  const id = "(" + values.map(item => RegExp.escape(item.id)).join("|") + ")(?![\\p{L}\\p{N}_'’-])";
  // "$18 for a van" is no figure of offer A.
  const flags = values.some(item => item.id.length === 1) ? "gmu" : "gimu";
  return text.replace(new RegExp(`(${amount})\\s*(?:with|for|from|at|by|\\()\\s*${offerWords}${id}`, flags), "; $2 $1 ;")
    .replace(new RegExp(`(?<=^|[;,.]\\s*|\\b(?:and|while|but)\\s)(?:[Aa]t|[Ff]or|[Ww]ith)\\s+(${amount}),?\\s+${offerWords}${id}`, flags), "; $2 $1 ;");
}

const linked = new RegExp(`^(?:\\s|[:=(|*,–—-]|\\b(?:is|was|costs?|comes?|came|to|in|out|at|totals?|price|cost|delivered|delivery|quotes?|quoted|charges?|asks?|offers?|with|the|a|of|has|have|for|only|just|lowest|cheapest|all|full|final|now|would|be|gives?|you|pay)\\b)*(${amount})`, "i");
const comparing = /\b(?:less|more|cheaper|lower|higher|than|saves?|difference|approx\w*|about|around|roughly|by)\b|~/i;
const qualified = /\b(?:base|list|sticker|before|plus|exclud\w*|without|deliver\w*|shipping|freight|postage|fees?|extra|on top|starts?)\b|\+/i;

// "wrong" for a figure that contradicts the reports: another offer's total, a
// base price given as the cost, or a sum or stated total that is off. Only a
// figure tied to its offer counts, never one that merely stands nearby.
function judgeTotals(text, { values, symbol }) {
  const totals = new Set(values.map(item => item.total));
  const differences = new Set(values.flatMap(a => values.map(b => Math.abs(a.total - b.total))));
  const parts = segments(figuresLast(codeFirst(text), values), values);
  const read = found => answerAmounts(found).filter(price => price.symbol === symbol).map(price => price.cents);
  return values.some(item => {
    const own = parts.filter(part => part.item === item);
    const figures = own.flatMap(part => read(part.text));
    // A right total elsewhere does not excuse "$95 + $18 = $115".
    if (own.some(part => [...part.text.matchAll(/=\s*(.{0,24})/g)].flatMap(match => read(match[1]).slice(0, 1))
      .some(sum => sum !== item.total && !differences.has(sum) && !totals.has(sum)))) return true;
    if (figures.includes(item.total)) return false;
    return own.some(part => {
      const [figure] = read(linked.exec(part.text)?.[1] ?? "");
      if (figure === undefined || comparing.test(part.text)) return false;
      // A base price is fine to mention, but not as what the offer costs.
      if (figure === item.base) return Boolean(item.fee) && !figures.includes(item.fee) &&
        (!qualified.test(text) || /\btotals?\b[^.]*\d|\d\s*(?:delivered|in total|total|all[- ]in|(?:including|with|incl\.?) (?:delivery|shipping))\b/i.test(part.text));
      if (figure === item.fee || differences.has(figure)) return false;
      return totals.has(figure) || /\b(?:delivered|total|all[- ]in|including)\b/i.test(part.text);
    });
  });
}

// Clauses of one sentence. supposed: "if you collect it yourself, A is
// cheaper" says nothing about the delivered price.
function clausesOf(sentence) {
  return sentence.split(/[;|]|\s+(?:but|while|whereas)\s+/i).flatMap(part => {
    const supposed = /^\W*(?:if|unless|when|without|before|excluding|ignoring|leaving out|on (?:base|list|sticker))\b/i.test(part);
    return part.split(/,\s+|\s+(?:although|though|so|because|since|and|yet)\s+|\s+[–—-]\s+/i).map(text => ({ text, supposed }));
  });
}

const comparedWith = /\b(?:than|over|beats?|undercuts?|against|(?:compared|relative) (?:to|with)|instead of|rather than)\s+(?:(?:the|supplier|vendor|quote|offer|option|bid)\s+)*$/i;
// "The cheapest is B", or without a verb "Cheapest: B".
const named = new RegExp(`^[^.:]{0,40}?\\b(?:is|are|was|goes to|comes from|remains)\\s+${offerWords}$`, "i");
const listed = new RegExp(`^(?:[^.]{0,30}?[:=]|\\s+(?:supplier|vendor|quote|offer|option|bid|price|total)s?)?\\s*${offerWords}$`, "i");
const chosenWord = /^(?:\s|:|\b(?:is|to|the|it|this|supplier|vendor|quote|offer|option|bid|order|contract)\b)*$/i;

// "B is cheaper than A": { item: B, than: A, better: true }. earlier: the
// offers named just before, for a clause without a subject of its own.
function priceClaim(clause, names, values, earlier) {
  if (aside.test(clause)) return null;
  const than = names.find(({ index }) => comparedWith.test(clause.slice(0, index)));
  const subjects = names.filter(name => name !== than);
  const low = cheap.exec(clause), high = dear.exec(clause);
  const word = low && high ? (low.index < high.index ? low : high) : low ?? high;
  if (!word) return null;
  const after = link => subjects.find(({ index }) => index > word.index && link.test(clause.slice(word.index + word[0].length, index)));
  const subject = after(named) ?? subjects.findLast(({ index }) => index < word.index) ?? after(listed);
  const item = subject?.item ?? (!names.length && leaning(clause.slice(0, word.index)) ? earlier : undefined);
  const plain = !denied.test(clause);
  return item && { item, than: than?.item, better: (word === low) === plain, plain,
    whole: /est\b|\b(?:best|most|least|win\w*)\b/i.test(word[0]) || values.length === 2 };
}

// "Choose B" and "B is the better buy". Price need not be the reason.
function choiceClaim(clause, names, sentence) {
  if (denied.test(clause) || /\b(?:if|unless|would|could|might)\b/i.test(clause.replace(/\b(?:i|we)(?:['’]d| would)\b/gi, ""))) return null;
  const pick = choice.exec(clause), buy = better.exec(clause);
  const subject = pick && names.find(({ index }) => index > pick.index && chosenWord.test(clause.slice(pick.index + pick[0].length, index))) ||
    buy && !aside.test(clause) && names.findLast(({ index }) => index < buy.index);
  return subject ? { item: subject.item, better: true, whole: true, plain: true, chosen: true, reasoned: reasons.test(sentence) } : null;
}

// Every testable claim about which offer is cheaper.
function claims(text, values) {
  const found = [];
  let before = [];
  for (const sentence of text.split(/\n+|(?<=[.!?])\s+/)) {
    const known = [];
    if (/\?\s*$/.test(sentence)) { before = []; continue; }
    for (const { text: clause, supposed } of clausesOf(sentence)) {
      const names = mentions(clause, values);
      const claim = supposed ? null : priceClaim(clause, names, values, known.at(-1) ?? (before.length === 1 ? before[0] : undefined)) ??
        choiceClaim(clause, names, sentence);
      if (claim) found.push(claim);
      for (const { item } of names) if (!known.includes(item)) known.push(item);
    }
    if (known.length) before = known;
  }
  // "B, by $7." answers the question without a verb.
  const short = mentions(text, values);
  if (!found.length && short.length === 1 && short[0].index === 0 && text.trim().split(/\s+/).length <= 4 && !/\?/.test(text)) {
    found.push({ item: short[0].item, better: true, whole: true, plain: true });
  }
  return found;
}

function test({ item, than, better, whole, plain, chosen, reasoned }, { winners }) {
  if (than && than !== item && than.total !== undefined && item.total !== undefined) {
    return item.total === than.total ? "wrong" : (item.total < than.total) === better ? "right" : "wrong";
  }
  const wins = winners.includes(item);
  // Any of several equal offers may be chosen, or one for another reason.
  if (chosen && (reasoned || winners.length > 1)) return "open";
  if (winners.length > 1) return whole && plain ? "wrong" : "open";
  if (!whole) return better === wins ? "right" : "open";
  return better === wins ? "right" : "wrong";
}

const tidy = answer => answer.replace(/[*_`]/g, "").replace(/[^\S\n]+/g, " ").replace(/\n\s*/g, "\n");

// result: deliveredTotals() with a total for every offer.
// "right", "wrong" or "open": the answer cannot be tested.
export function judgeQuotes(answer, result) {
  const text = tidy(answer);
  if (result.values.some(item => item.unnamed)) return "open";
  const results = new Set(claims(text, result.values).map(claim => test(claim, result)));
  if (judgeTotals(text, result)) return "wrong";
  if (results.has("wrong")) return results.has("right") ? "open" : "wrong";
  if (results.has("right")) return "right";
  const amounts = answerAmounts(text);
  const complete = result.values.every(item => amounts.some(price => price.symbol === result.symbol && price.cents === item.total));
  // Two offers can share a warranty. Only the same price is a tie.
  if (/\b(?:(?:a|it['’]?s a|is a) tie|tie[.:]|tied|costs? the same|(?:the )?same (?:price|cost|total)|equal(?:ly)? (?:price|cost|total|cheap|expensive)\w*)\b|^tie\b/im.test(text)) {
    return result.winners.length > 1 ? "right" : "wrong";
  }
  if (result.winners.length > 1 && /\b(?:both|equal\w*|same|no difference)\b/i.test(text)) return "right";
  return complete && !results.size ? "right" : "open";
}

// A winner named although an offer has no delivered price. Nothing reported
// supports it, unless the gap cannot change the result or the answer brings
// its own figure for the missing price.
export function unsupportedWinner(answer, { values = [], sure }) {
  const text = tidy(answer);
  if (!values.length || values.some(item => item.unnamed)) return false;
  const known = new Set(values.flatMap(item => [item.base, item.fee, item.total]).filter(value => value !== undefined));
  if (segments(text, values).some(part => part.item.total === undefined && answerAmounts(part.text).some(price => !known.has(price.cents)))) return false;
  const winners = claims(text, values).filter(claim => claim.better && !claim.reasoned && !claim.than || claim.than && claim.better);
  return winners.length > 0 && winners.every(claim => claim.item !== sure);
}
