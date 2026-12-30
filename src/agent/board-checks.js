// Per-request evidence. Nothing here issues a request, grants permission,
// changes a notebook, or treats participation as a successful review.
//
// The host reads no facts out of prose. Which offer is cheapest, which date
// holds and who approved what is for the lead, which has the posts and the
// checks to make. The host knows only what guests submitted as data: their
// status, their gaps, and findings with sources and quotes. After the answer, which is
// delivered whole, it may add one note with those, and only what the answer
// lacks. The outcome is Partial for a gap in them, whatever the answer says.
import { correctedQuotes, quoteTotals, totalsForLead, totalsNote } from "./board-quotes.js";
import { datesIn, daysApart, sameDate } from "./reported-dates.js";
import { OTHER_ZONE, readScale, sameCurrency, sameTimes, withoutTimes } from "./reported-values.js";

// "Up to date" asks for no date, and "before the due date" sets a time limit.
const otherDates = /\b(?:up|out)[- ]?(?:to|of)[- ]?date\b|\bto date\b|\b(?:by|before|until|after|ahead of|in time for|since) (?:(?:the|our|its|their|that|this|a) )?(?:\w+ )?(?:date|deadline)\b/gi;
// Asking whether approval is needed is no request to check who gave it.
const needsApproval = /\b(?:whether|if|does|do|is|are|which|what|when|who)\b[^.?!]{0,60}\b(?:needs?|requires?|required|needed|necessary)\b[^.?!]{0,30}\b(?:approvals?|(?:be )?approved|signed off)\b|\b(?:whether|if|is|are)\b[^.?!]{0,30}\bapprovals?\b[^.?!]{0,20}\b(?:needed|required|necessary)\b/gi;
const datedThing = "(?:deadline|(?:launch|release|due|delivery|rollout) date)";

const offers = /\b(?:quote|offer|bid|quotation)s?\b/i;
const sellers = /\b(?:supplier|vendor)s?\b/i;
const comparing = /\b(?:compar\w*|cheapest|cheaper|lowest|best price|costs? less|winner|which (?:quote|offer|bid|supplier|vendor)|lower|choose|delivered totals?)\b/i;
const pricing = /\b(?:prices?|costs?|totals?|fees?|cheaper|lowest|cheapest|delivered|delivery|freight|shipping)\b/i;
const amount = /(?:\b(?:USD|EUR|GBP)|[$€£])\s*\d|\d\s*(?:(?:USD|EUR|GBP|dollars?|bucks|euros?|pounds?)\b|[$€£])/i;
const otherAim = /\b(?:quote|offer|bid) (?:dates?|deadlines?|versions?)\b|\b(?:(?:excluding?|ignore|without|omit|disregard) (?:all |the )?(?:delivery|shipping|fees)|(?:pickup|collection|unit price|base price|speed|quality) only|fastest|earliest|shortest)\b/i;

// Whether the request compares prices, so that delivery and fees count.
export function comparesPrices(text, evidence = "") {
  const priced = pricing.test(text) || amount.test(text) || amount.test(evidence);
  return (offers.test(text) ? priced || sellers.test(text) : sellers.test(text) && priced) && comparing.test(text) && !otherAim.test(text);
}

export function planChecks(text, assignments) {
  text = text.replace(/@[\p{L}\p{M}\p{N}_~-]+/gu, " ");
  const dated = text.replace(otherDates, " "), approved = text.replace(needsApproval, " ");
  return {
    independent: Boolean(assignments?.independent || /\b(?:independently|independent (?:assessments?|review(?:ers?)?|checks?)|separate assessments?)\b/i.test(text)),
    delivery: comparesPrices(text),
    date: new RegExp("\\b(?:confirm|check|verify|establish|what(?:['’]?s| is))\\b[^.?!]{0,65}\\b(?:date|" + datedThing + ")\\b", "i").test(dated) ||
      new RegExp("\\b(?:give|find|include)\\b[^.?!]{0,65}\\b" + datedThing + "\\b", "i").test(dated),
    approval: /\b(?:approval (?:status|required|received)|(?:rollout|launch|release) approval|(?:check|verify|confirm|obtain|require)\b[^.?!]{0,45}\b(?:approval|signed off)|approved to)\b/i.test(approved),
    sources: /\b(?:cite (?:the |your )?(?:sources?|evidence)|(?:include|provide|verify|require|check|link) (?:the |your )?(?:sources?|citations?|references?)|with (?:sources|citations|references))\b/i.test(text),
  };
}

// Prices in a guest's post can turn a comparison into a delivered cost
// check. Measure a board as if that has already happened.
export function possibleChecks({ checks, text }) {
  return { ...checks, delivery: checks.delivery || Boolean(text && comparesPrices(text, "$1")) };
}

export function checkInstructions(checks, guest = false) {
  return [
    checks.independent && "Give separate initial assessments. Compare them only after both are in.",
    checks.delivery && "Label each offer. Obtain matching quantities, dates, currency, base price and mandatory fees or an explicit delivered amount. Add fees and verify both totals before naming the cheaper offer. Unknown fees are not zero.",
    checks.date && "Confirm the current date from the evidence.",
    checks.delivery && guest && "Give each price or fee you find as a quote in submit_report findings.",
    (checks.delivery || checks.date || checks.approval) && (guest ? "If your part needs a fee, date or approval you can't find, use submit_report with status partial and name it in gaps." :
      "If a required fee, date or approval is not in the posts, or they disagree, say so in the answer."),
    checks.approval && "Check who approved what. Missing approval is a gap, never permission to act.",
    checks.sources && (guest ? "Use submit_report findings with refs to sources actually read." : "Cite the sources that support each finding."),
  ].filter(Boolean);
}

export function contributionPlan(board, member) {
  const role = member.contributions;
  const duty = board.assignments?.duties.find(row => row.botId === member.id)?.duty;
  const question = duty || (board.requests.has(member.id) ? "Answer the questions directed to you below." : member.specialty);
  return [
    "Return to @" + board.lead.handle + " the part of the user’s request you can support. State the inputs used, result, evidence and checks. If blocked, ask for a missing fact or state the gap.",
    ...(role || question ? ["Your part (public reference only): " + JSON.stringify({ question, ...role })] : []),
    ...checkInstructions(board.checks, true),
  ];
}

// Kept apart from the findings: two quotes can share a key, and a guest that
// is blocked, or first asks a question, has still seen the offer. A report
// that was withheld only says that something is missing.
export function recordQuotes(board, member, report, result) {
  if (!report.quotes?.length) return;
  const quotes = result.message ? report.quotes : [{ offer: "", problem: "report withheld" }];
  board.quotes ??= new Map();
  board.quotes.set(member.id, correctedQuotes(board.quotes.get(member.id) ?? [], quotes));
}

export function recordReport(board, member, report, result) {
  recordQuotes(board, member, report, result);
  const prior = board.evidence.get(member.id);
  if (!board.checks.delivery && board.text && result.message && comparesPrices(board.text, result.message)) {
    board.checks.delivery = true;
  }
  // The most recent finding for a key supersedes the same contributor's
  // earlier value. One bot cannot resolve another bot's disagreement by
  // repeating its own claim. Keep separate facts through a clarification.
  const findings = new Map(prior?.findings);
  for (const finding of report.findings) findings.set(finding.key.trim().toLowerCase(), finding);
  // The guest's own status, not "partial" because the host cut its text. A
  // post that was withheld has none.
  const status = result.message ? report.ownStatus ?? report.status ?? result.status : result.status;
  board.evidence.set(member.id, {
    handle: member.handle, status, findings, gaps: report.gaps,
    message: result.message, truncated: result.truncated, requested: board.requests.has(member.id),
  });
}

const factWords = value => new Set(value.normalize("NFKC").toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1")
  .split(/[^\p{L}\p{N}.]+/u).map(word => word.replace(/^\.+|\.+$/g, "")).filter(word => word && !/^(?:the|an?|is|are|was|about|of)$/.test(word)));

// "$1,200.00" is "$1200", and "3 PM" is "3" when nobody else says which half.
const halfDay = /(\d)\s?[ap]\.?m\b\.?/gi;
const plainValue = value => value.normalize("NFKC").replace(/(?<![\d.,])(\d[\d,]*)\.00?(?![\d.])/g, "$1")
  .replace(/\b(\d{1,2})(?::(\d\d))?\s?([ap])\.?m\b\.?/gi, (_match, hour, minutes = "00", half) => hour % 12 + (/p/i.test(half) ? 12 : 0) + ":" + minutes)
  .replace(/\b0(?=\d:\d\d)/g, "");

// "120" and "120 seats" are one value, and so are two spellings of a date,
// a time, a currency or an amount. Two currencies or two times never are.
// null: times in different zones or a scale that is not clear, so this
// neither agrees nor disagrees.
function sameValue(a, b) {
  const times = sameTimes(a, b);
  if (times === false || !sameCurrency(a, b)) return false;
  const [first, second] = [datesIn(a), datesIn(b)];
  if (first.length === 1 && second.length === 1) {
    if (times !== OTHER_ZONE) return sameDate(first[0], second[0]) !== false;
    // It can already be the next day in one of the zones.
    return sameDate(first[0], second[0]) === false && daysApart(first[0], second[0]) > 1 ? false : null;
  }
  if (times === OTHER_ZONE) return sameValue(withoutTimes(a), withoutTimes(b)) && null;
  if (times) [a, b] = [withoutTimes(a), withoutTimes(b)];
  else if ((a.search(halfDay) < 0) !== (b.search(halfDay) < 0) && plainValue(a.replace(halfDay, "$1")) === plainValue(b.replace(halfDay, "$1"))) return true;
  const numbers = words => [...words].filter(word => /\d/.test(word)).sort().join(" ");
  const [one, other] = [readScale(plainValue(a)), readScale(plainValue(b))];
  if (one.found || other.found) {
    const same = form => numbers(factWords(one[form])) === numbers(factWords(other[form]));
    return same("full") || (same("bare") && !(one.sure && other.sure) ? null : false);
  }
  const [left, right] = [factWords(plainValue(a)), factWords(plainValue(b))];
  if (times || numbers(left) || numbers(right)) return numbers(left) === numbers(right);
  return left.isSubsetOf(right) && [...right.difference(left)].every(word => !/^(?:no|not|never)$/.test(word)) ||
    right.isSubsetOf(left) && [...left.difference(right)].every(word => !/^(?:no|not|never)$/.test(word));
}

// Bots choose their own labels. Two venues can each have a "Capacity", so the
// same label with another value is a disagreement only between contributors
// who were asked to check the same thing. Otherwise it is worth a look.
function factChecks(records, independent) {
  const values = new Map(), differing = new Map(), supported = new Map(), unclear = new Set();
  for (const record of records) {
    for (const [key, { value, refs }] of record.findings) {
      const known = values.get(key) ?? [], said = { value, handle: record.handle };
      const results = known.map(item => sameValue(item.value, value));
      if (known.length && (differing.has(key) || results.every(same => same === false))) differing.set(key, [...known, said]);
      if (results.includes(null)) unclear.add(key);
      values.set(key, [...known, said]);
      if (refs?.length) {
        const support = supported.get(key) ?? { reviewers: 0, sources: new Set() };
        support.reviewers++;
        for (const ref of refs) support.sources.add(ref);
        supported.set(key, support);
      }
    }
  }
  return { conflicts: independent ? differing : new Map(), differing, supported, values, unclear };
}

const shorten = (text, limit) => text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
const handles = items => items.slice(0, 2).map(item => "@" + item.handle).join(", ") + (items.length > 2 ? " and " + (items.length - 2) + " more" : "");
const attributed = list => list.slice(0, 3).map(({ value, by }) => value + " (" + handles(by) + ")").join(", ");
function byValue(said) {
  const values = new Map();
  for (const { value, handle } of said) {
    const by = values.get(value) ?? [];
    if (!by.some(item => item.handle === handle)) values.set(value, [...by, { handle }]);
  }
  return [...values].map(([value, by]) => ({ value, by }));
}

export function assessBoard(board, reply) {
  const all = [...board.evidence.values()];
  const records = all.filter(item => item.message && ["complete", "partial"].includes(item.status));
  const { checks } = board, gaps = [];
  const { conflicts, differing, supported, values, unclear } = factChecks(records, checks.independent);
  if (conflicts.size) gaps.push("Sources disagree on a required fact. Check the conflicting findings.");
  const unsourced = checks.sources && !supported.size && !reply?.sources?.some(source =>
    ["web", "document", "app"].includes(source.kind) && !source.incomplete && source.access !== "unavailable");
  if (unsourced) gaps.push("No supporting source was verified.");
  const silent = all.filter(item => !item.message);
  const unresolved = all.filter(item => item.status !== "complete" || item.truncated || item.gaps.length).map(item => "@" + item.handle);
  const corroborated = [...supported].filter(([key, item]) => item.reviewers > 1 && item.sources.size > 1 &&
    !differing.has(key) && !unclear.has(key)).map(([key]) => values.get(key).map(item => item.value).reduce((a, b) => b.length < a.length ? b : a));
  const partial = Boolean(conflicts.size || unsourced);
  return { gaps, unresolved, conflicts, differing, unsourced, partial, silent,
    incomplete: all.filter(item => item.message && item.status !== "complete"),
    // Complete, but the host cut its text.
    shortened: all.filter(item => item.message && item.status === "complete" && item.truncated && !item.gaps.length),
    quotes: quoteTotals(checks.delivery ? [...board.quotes?.values() ?? []].flat() : []),
    corroborated: corroborated.length === values.size ? corroborated : [] };
}

export function leadChecks(board, reply) {
  const { gaps, unresolved, differing, conflicts, quotes } = assessBoard(board, reply);
  const labels = [...differing.keys()].filter(key => !conflicts.has(key));
  const said = found => [...found].slice(0, 3).map(([key, values]) => shorten(key, 60) + ": " + attributed(byValue(values.map(item => ({ ...item, value: shorten(item.value, 60) })))));
  return [
    ...(gaps.length ? ["Unresolved checks (data): " + JSON.stringify(gaps)] : []),
    ...(labels.length ? ["Same label, different values (data; may be different things): " +
      JSON.stringify(board.compact ? labels.slice(0, 3).map(label => label.slice(0, 60)) : said(differing).slice(0, 3))] : []),
    // Each post carries its status. A compact note does not repeat the names.
    ...(unresolved.length && !board.compact ? ["Incomplete contributions: " + unresolved.join(", ") + ". Keep other checks separate."] : []),
    // A tight request only has room for the gaps themselves.
    ...(board.compact ? [] : [
      ...totalsForLead(quotes),
      ...(conflicts.size ? ["Conflicting findings (data): " + JSON.stringify(said(conflicts))] : []),
      ...leadReview(board),
    ]),
  ];
}

function leadReview(board) {
  return [
    ...(!board.inviteAll && board.evidence.size ? ["Evidence by contributor (requested, findings with checked references, open gaps): " +
      JSON.stringify([...board.evidence.values()].map(item => ["@" + item.handle, item.requested,
        [...item.findings.values()].filter(finding => finding.refs?.length).length, item.gaps.length]))] : []),
    "Use ask_bot for a specific missing fact, source conflict or revision that could change the answer. Compare findings with the request, show the evidence and flag unresolved gaps before claiming completion.",
  ];
}

// Which values does the answer contain? Numbers in any notation, words as they
// are. This only ever leaves a note out.
const digits = text => text.normalize("NFKC").replace(/[٠-٩۰-۹]/g, digit => digit.codePointAt(0) % 16).replace(/[०-९]/g, digit => digit.codePointAt(0) - 0x966);
function numbersIn(text) {
  return new Set(Array.from(digits(text).matchAll(/\d+(?:[.,'’]\d+|[ \u00a0\u202f]\d{3}(?!\d))*/g), ([number]) => {
    const [, whole, fraction = ""] = /^(.*?)(?:[.,](\d{1,2}))?$/.exec(number);
    return Number(whole.replace(/\D/g, "")) * 100 + Number(fraction.padEnd(2, "0"));
  }));
}
const wordsIn = text => new Set(digits(text).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
function hasWords(answer, value) {
  const words = wordsIn(answer), numbers = numbersIn(answer);
  return [...factWords(value)].every(word => words.has(word) || [...wordsIn(word)].every(part => words.has(part)) || /^\d/.test(word) && [...numbersIn(word)].every(number => numbers.has(number)));
}
// Whether the answer itself says that something about this is missing. Read
// only in English: in another language the note is added as well.
const lacking = /\b(?:no|not|none|never|cannot|without|missing|unknown|unclear|unconfirmed|unverified|incomplete|partial(?:ly)?|pending|outstanding|unavailable|fail\w*|gaps?|blocked)\b|n[’']t\b/i;
const admits = (answer, names) => answer.split(/[.!?](?=\s)|\n/).some(sentence => names(sentence) && lacking.test(sentence));

export const NO_ANSWER = "No answer from @ to a question.";

// reasons: what else ended the request Partial (board.reasons), without the
// bots that the note already names for the same thing.
const reasonsText = (reasons, named = []) => [...reasons ?? []].flatMap(([reason, bots]) => {
  const left = reason === NO_ANSWER ? bots.filter(bot => !named.includes(bot.handle)) : bots;
  return bots.length && !left.length ? [] : [reason.replace("@", () => handles(left))];
});
const asNote = notes => notes.length ? "Note: " + notes.join(" ") : "";
export const reasonsNote = reasons => asNote(reasonsText(reasons));

function noteFor({ conflicts, incomplete, shortened, unsourced, silent, quotes }, answer, reasons) {
  const notes = [];
  const add = (text, shown) => { if (!shown) notes.push(text); };
  const admitted = items => items.every(item => admits(answer, sentence => hasWords(sentence, item.handle)));
  for (const [key, said] of [...conflicts].slice(0, 2)) {
    const values = byValue(said.map(item => ({ ...item, value: shorten(item.value, 60) })));
    add("Findings on " + shorten(key, 60) + ": " + attributed(values) + ".", said.every(item => hasWords(answer, item.value)));
  }
  const numbers = numbersIn(answer);
  // Cents are enough to find most amounts. One with more decimals is looked
  // for as it is written.
  const has = (total, text) => Math.round(total * 100) / 100 === total && numbers.has(Math.round(total * 100)) ||
    new RegExp("(?<![\\d.,])" + RegExp.escape(text) + "(?!\\d|[.,]\\d)").test(answer);
  const totals = totalsNote(quotes, has);
  if (totals) notes.push(totals);
  if (incomplete.length) add("Incomplete report from " + handles(incomplete) + ".", admitted(incomplete));
  if (shortened.length) notes.push(shortened.length > 1 ? "The reports from " + handles(shortened) + " were shortened." : handles(shortened) + "'s report was shortened.");
  if (silent.length) add("No report from " + handles(silent) + ".", admitted(silent));
  if (unsourced) add("No opened source is recorded for this request.", admits(answer, sentence => /\b(?:sources?|evidence|citations?)\b/i.test(sentence)));
  return asNote([...notes, ...reasonsText(reasons, silent.map(item => item.handle))]);
}

// Reads the reports for the outcome and the answer only for the values it
// already shows. Returns the note to add after it, or "". A request that ends
// Partial because of its bots always says why, there or in the answer.
export function noteForAnswer(board, turn, answer) {
  const assessment = assessBoard(board, turn.replyRecord);
  // A guest whose only post was a question has no report.
  const asked = (board.members ?? []).filter(member => turn.current.incompleteGuests?.has(member.id) && !board.evidence.has(member.id));
  assessment.incomplete.push(...asked);
  const { gaps, unresolved, corroborated, partial } = assessment;
  if (partial) turn.current.helpersPartial = true;
  // Suggesting to repeat a split needs facts that two contributors support
  // from different sources and that reached the user. It is no opinion on
  // the answer.
  if (!gaps.length && !unresolved.length && corroborated.length && corroborated.every(value => hasWords(answer, value))) board.checked = true;
  return noteFor(assessment, answer, board.reasons);
}
