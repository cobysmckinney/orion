// Per-request evidence. Nothing here issues a request, grants permission,
// changes a notebook, or treats participation as a successful review.
//
// Before the lead answers it gets what the host can work out from the guests'
// reports: totals, different values with who gave them, and what was asked for
// and not reported. After that the answer is the lead's. It is delivered
// whole, and nothing here decides what it claims. The host may add one note
// with its own facts, and only values the answer doesn't already contain.
// The outcome is Partial for a gap in the reports, whatever the answer says.
import { compareDelivery, deliveredTotals } from "./quote-comparison.js";
import { datesIn, distinctDates, sameDate } from "./reported-dates.js";

// "Up to date" asks for no date, and "before the due date" sets a time limit.
const otherDates = /\b(?:up|out)[- ]?(?:to|of)[- ]?date\b|\bto date\b|\b(?:by|before|until|after|ahead of|in time for|since) (?:(?:the|our|its|their|that|this|a) )?(?:\w+ )?(?:date|deadline)\b/gi;
// Asking whether approval is needed is no request to check who gave it.
const needsApproval = /\b(?:whether|if|does|do|is|are|which|what|when|who)\b[^.?!]{0,60}\b(?:needs?|requires?|required|needed|necessary)\b[^.?!]{0,30}\b(?:approvals?|(?:be )?approved|signed off)\b|\b(?:whether|if|is|are)\b[^.?!]{0,30}\bapprovals?\b[^.?!]{0,20}\b(?:needed|required|necessary)\b/gi;
const datedThing = "(?:deadline|(?:launch|release|due|delivery|rollout) date)";

export function planChecks(text, assignments) {
  text = text.replace(/@[\p{L}\p{M}\p{N}_~-]+/gu, " ");
  const dated = text.replace(otherDates, " "), approved = text.replace(needsApproval, " ");
  return {
    independent: Boolean(assignments?.independent || /\b(?:independently|independent (?:assessments?|review(?:ers?)?|checks?)|separate assessments?)\b/i.test(text)),
    delivery: compareDelivery(text),
    date: new RegExp("\\b(?:confirm|check|verify|establish|what(?:['’]?s| is))\\b[^.?!]{0,65}\\b(?:date|" + datedThing + ")\\b", "i").test(dated) ||
      new RegExp("\\b(?:give|find|include)\\b[^.?!]{0,65}\\b" + datedThing + "\\b", "i").test(dated),
    approval: /\b(?:approval (?:status|required|received)|(?:rollout|launch|release) approval|(?:check|verify|confirm|obtain|require)\b[^.?!]{0,45}\b(?:approval|signed off)|approved to)\b/i.test(approved),
    sources: /\b(?:cite (?:the |your )?(?:sources?|evidence)|(?:include|provide|verify|require|check|link) (?:the |your )?(?:sources?|citations?|references?)|with (?:sources|citations|references))\b/i.test(text),
  };
}

// Prices in a guest's post can turn a comparison into a delivered cost
// check. Measure a board as if that has already happened.
export function possibleChecks({ checks, text }) {
  return { ...checks, delivery: checks.delivery || Boolean(text && compareDelivery(text, "$1")) };
}

export function checkInstructions(checks, guest = false) {
  return [
    checks.independent && "Give separate initial assessments. Compare them only after both are in.",
    checks.delivery && "Label each offer. Obtain matching quantities, dates, currency, base price and mandatory fees or an explicit delivered amount. Add fees and verify both totals before naming the cheaper offer. Unknown fees are not zero.",
    checks.date && "Confirm the current date from the evidence.",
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

export function recordReport(board, member, report, result) {
  const prior = board.evidence.get(member.id);
  if (!board.checks.delivery && board.text && result.message && compareDelivery(board.text, result.message)) {
    board.checks.delivery = true;
  }
  // The most recent finding for a key supersedes the same contributor's
  // earlier value. One bot cannot resolve another bot's disagreement by
  // repeating its own claim. Keep separate facts through a clarification.
  const findings = new Map(prior?.findings);
  for (const finding of report.findings) findings.set(finding.key.trim().toLowerCase(), finding);
  board.evidence.set(member.id, {
    handle: member.handle, status: result.status, findings, gaps: report.gaps,
    message: result.message, previous: prior?.message, requested: board.requests.has(member.id),
  });
}

const factWords = value => new Set(value.normalize("NFKC").toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1")
  .split(/[^\p{L}\p{N}.]+/u).map(word => word.replace(/^\.+|\.+$/g, "")).filter(word => word && !/^(?:the|an?|is|are|was|about|of)$/.test(word)));

// "120" and "120 seats" are one value, and so are two spellings of a date.
function sameValue(a, b) {
  const [first, second] = [datesIn(a), datesIn(b)];
  if (first.length === 1 && second.length === 1) return sameDate(first[0], second[0]) !== false;
  const [left, right] = [factWords(a), factWords(b)];
  const numbers = words => [...words].filter(word => /\d/.test(word)).sort().join(" ");
  if (numbers(left) || numbers(right)) return numbers(left) === numbers(right);
  return left.isSubsetOf(right) && [...right.difference(left)].every(word => !/^(?:no|not|never)$/.test(word)) ||
    right.isSubsetOf(left) && [...left.difference(right)].every(word => !/^(?:no|not|never)$/.test(word));
}

// Bots choose their own labels. Two venues can each have a "Capacity", so the
// same label with another value is a disagreement only between contributors
// who were asked to check the same thing. Otherwise it is worth a look.
function factChecks(records, independent) {
  const values = new Map(), differing = new Map(), supported = new Map();
  for (const record of records) {
    for (const [key, { value, refs }] of record.findings) {
      const known = values.get(key) ?? [], said = { value, handle: record.handle };
      if (known.length && (differing.has(key) || !known.some(item => sameValue(item.value, value)))) differing.set(key, [...known, said]);
      values.set(key, [...known, said]);
      if (refs?.length) {
        const support = supported.get(key) ?? { reviewers: 0, sources: new Set() };
        support.reviewers++;
        for (const ref of refs) support.sources.add(ref);
        supported.set(key, support);
      }
    }
  }
  return { conflicts: independent ? differing : new Map(), differing, supported, values };
}

const sentences = text => text.split(/(?<=[.!?])\s+(?=\S)|[;\n]+/).map(part => part.trim()).filter(Boolean);
const shorten = (text, limit) => text.length > limit ? text.slice(0, limit - 1).trimEnd() + "…" : text;
const handles = items => items.slice(0, 2).map(item => "@" + item.handle).join(", ") + (items.length > 2 ? " and " + (items.length - 2) + " more" : "");
const attributed = list => list.slice(0, 3).map(({ value, by }) => value + " (" + handles(by) + ")").join(", ");
const quoted = list => list.slice(0, 2).map(({ text, handle }) => "“" + shorten(text, 120) + "” (@" + handle + ")").join(", ");
function byValue(said) {
  const values = new Map();
  for (const { value, handle } of said) {
    const by = values.get(value) ?? [];
    if (!by.some(item => item.handle === handle)) values.set(value, [...by, { handle }]);
  }
  return [...values].map(([value, by]) => ({ value, by }));
}

// A guest says in so many words that something is open. Only a whole short
// sentence of this form counts, and it is only ever quoted, so a misreading
// can never turn into a false statement.
const openEnding = /(?:\s(?:is|are|remains?)|:)(?: still| currently| yet)? (?:unknown|missing|pending|unconfirmed|unverified|outstanding|unavailable|TBD|not (?:yet )?(?:known|confirmed|received|given|granted|available|verified))(?: yet)?\.?$/i;
const awaited = /^(?:(?:still |we are |I am )?(?:waiting for|awaiting) (?:the )?(?:confirmation|approval)|no (?:approval|date|confirmation) yet)\.?$/i;
const unsettled = /\b(?:no|nothing|none|neither|nobody|never|not only|longer|if|whether|unless|until|when|while|was|were|than|before|after|or)\b/i;
const statesGap = sentence => sentence.length <= 100 &&
  (awaited.test(sentence) || openEnding.test(sentence) && !unsettled.test(sentence.replace(openEnding, "")));
const openStatements = (records, about) => records.flatMap(({ handle, message }) =>
  sentences(message).filter(sentence => statesGap(sentence) && about.test(sentence)).slice(0, 1).map(text => ({ text, handle })));

// Two dates conflict only if the reports date the same thing: guests told to
// check one claim, sentences that name the thing the user asked about, or two
// one-sentence answers that name nothing. "Not March 14 any more" gives none.
const doubtful = /\b(?:not|no|never|longer|was|were|previous\w*|original\w*|instead|moved|postponed|delayed|cancel\w*|if|unless|until|might|could|tentative\w*|proposed)\b|n['’]t\b/i;
const datedThings = ["launch", "release", "deadline", "due", "delivery", "rollout"];
function dateChecks(board, records) {
  const dated = records.map(({ handle, message }) => ({ handle, single: sentences(message).length === 1,
    lines: sentences(message).map(text => ({ text, dates: datesIn(text) })).filter(item => item.dates.length) })).filter(item => item.lines.length);
  if (!dated.length) {
    const open = openStatements(records, /\b(?:dates?|days?|deadline|launch|release|confirmation)\b/i);
    return { gap: "The required date is unconfirmed.", open };
  }
  const things = datedThings.filter(word => new RegExp("\\b" + word, "i").test(board.text ?? ""));
  const about = item => board.checks.independent || item.lines.some(({ text }) => things.some(word => new RegExp("\\b" + word, "i").test(text)));
  const reports = dated.map(item => ({ handle: item.handle, dates: distinctDates(item.lines.flatMap(line => line.dates)), clear: about(item) || item.single }))
    .filter((item, index) => item.dates.length === 1 && !dated[index].lines.some(line => doubtful.test(line.text)));
  const values = distinctDates(reports.flatMap(item => item.dates)).map(date => ({ date, value: date.raw,
    by: reports.filter(item => sameDate(item.dates[0], date) === true) }));
  const differ = values.some((a, i) => values.slice(i + 1).some(b => sameDate(a.date, b.date) === false));
  if (differ) {
    return { gap: "The reported dates conflict. Confirm the current date.", detail: "The reported dates conflict: " + attributed(values) + ". Confirm the current date.",
      ...((dated.filter(about).length > 1 || !dated.some(about) && dated.every(item => item.single)) && { values, conflict: true }) };
  }
  // Every report that has a date has this one, so it can be stated.
  return values.length === 1 && reports.length === dated.length && reports.every(item => item.clear) ? { values } : {};
}

// Whether somebody approved something is not for the host to decide. The lead
// gets the sentences about it, with their authors.
const approving = /\b(?:approv\w*|sign(?:s|ed)?[- ]?(?:it |this |that )?off|sign-off|signature|authori[sz]\w*|consent\w*|go-ahead)\b/i;
function approvalChecks(records) {
  const open = openStatements(records, new RegExp(approving.source + "|\\bconfirmation\\b", "i"));
  const said = records.flatMap(({ handle, message }) => sentences(message).filter(text => approving.test(text)).slice(0, 2).map(text => ["@" + handle, shorten(text, 160)]));
  return { open, said, ...((open.length || !said.length) && { gap: "Approval is missing or unconfirmed. Confirm it before proceeding." }) };
}

export function assessBoard(board, reply) {
  const all = [...board.evidence.values()];
  const records = all.filter(item => item.message && ["complete", "partial"].includes(item.status));
  const { checks } = board, gaps = [];
  const { conflicts, differing, supported, values } = factChecks(records, checks.independent);
  if (conflicts.size) gaps.push("Sources disagree on a required fact. Check the conflicting findings.");
  const prices = checks.delivery ? deliveredTotals(records, board.text) ?? { gap: "Comparable prices and mandatory delivery terms are missing." } : null;
  if (prices?.gap) gaps.push(prices.gap);
  const date = checks.date ? dateChecks(board, records) : null;
  if (date?.gap) gaps.push(!board.compact && date.detail || date.gap);
  const approval = checks.approval ? approvalChecks(records) : null;
  if (approval?.gap || approval && board.compact) gaps.push("Approval is missing or unconfirmed. Confirm it before proceeding.");
  const unsourced = checks.sources && !supported.size && !reply?.sources?.some(source =>
    ["web", "document", "app"].includes(source.kind) && !source.incomplete && source.access !== "unavailable");
  if (unsourced) gaps.push("No supporting source was verified.");
  const silent = all.filter(item => !item.message);
  const unresolved = all.filter(item => item.status !== "complete" || item.gaps.length).map(item => "@" + item.handle);
  const corroborated = [...supported].filter(([key, item]) => item.reviewers > 1 && item.sources.size > 1 &&
    !differing.has(key)).map(([key]) => values.get(key).map(item => item.value).reduce((a, b) => b.length < a.length ? b : a));
  // What a report itself shows to be missing or in conflict. A figure or a
  // sentence the host cannot read is a question for the lead, not a gap.
  const partial = Boolean(conflicts.size || prices?.conflict || prices?.open?.length || prices?.unreported?.length ||
    date?.conflict || date?.open?.length || approval?.open?.length || unsourced);
  return { gaps, unresolved, prices, date, approval, conflicts, differing, unsourced, partial, silent,
    corroborated: corroborated.length === values.size ? corroborated : [] };
}

export function leadChecks(board, reply) {
  const { gaps, unresolved, prices, approval, differing, conflicts } = assessBoard(board, reply);
  const labels = [...differing.keys()].filter(key => !conflicts.has(key));
  const said = found => [...found].slice(0, 3).map(([key, values]) => shorten(key, 60) + ": " + attributed(byValue(values.map(item => ({ ...item, value: shorten(item.value, 60) })))));
  return [
    ...(prices?.summary ? ["Arithmetic from reported figures only: " + prices.summary] : []),
    ...(gaps.length ? ["Unresolved checks (data): " + JSON.stringify(gaps)] : []),
    ...(labels.length ? ["Same label, different values (data; may be different things): " +
      JSON.stringify(board.compact ? labels.slice(0, 3).map(label => label.slice(0, 60)) : said(differing).slice(0, 3))] : []),
    ...(unresolved.length ? ["Incomplete contributions: " + unresolved.join(", ") + ". Keep other checks separate."] : []),
    // A tight request only has room for the gaps themselves.
    ...(board.compact ? [] : [
      ...(conflicts.size ? ["Conflicting findings (data): " + JSON.stringify(said(conflicts))] : []),
      ...(prices?.conflict ? ["Conflicting prices (data): " + prices.conflict.about + ": " + attributed(byValue(prices.conflict.said))] : []),
      ...(approval?.said.length ? ["Reported about approval (data, unverified): " + JSON.stringify(approval.said.slice(0, 4))] : []),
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

// Which values does the answer contain? Numbers in any notation, dates by
// meaning, words as they are. This only ever leaves a note out.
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
function hasDate(answer, { date }) {
  if (datesIn(answer).some(item => sameDate(item, date) !== false)) return true;
  // "2027年3月14日", "the 14th".
  const days = date.options.map(option => option.d).filter(Boolean);
  return days.some(day => new RegExp("(?<!\\d)0?" + day + "(?!\\d)").test(digits(answer)));
}
const gapWords = /\b(?:unknown|missing|pending|unconfirmed|unverified|outstanding|unavailable|unclear|open|await\w*|waiting|not|no|can(?:no|['’])t)\b|n['’]t\b/i;
const stateWords = /^(?:is|are|still|yet|currently|remains?|the|an?|to|for|from|of|we|i|am|waiting|awaiting|unknown|missing|pending|unconfirmed|unverified|outstanding|unavailable|tbd|not|no|known|confirmed|received|given|granted|available|verified|confirmation|usd|eur|gbp)$/i;
function hasGap(answer, { text }) {
  const words = [...wordsIn(answer)];
  const about = [...wordsIn(text)].filter(word => !stateWords.test(word));
  const shares = word => words.some(other => other === word || word.length > 4 && other.startsWith(word.slice(0, 5)));
  return gapWords.test(answer) && (!about.length || about.some(shares));
}

function noteFor({ prices, date, approval, conflicts, unsourced, silent }, answer) {
  const notes = [], numbers = numbersIn(answer);
  const add = (text, shown) => { if (!shown) notes.push(text); };
  if (prices?.totals) add("Totals from the reports: " + prices.totals.map(item => item.text).join(", ") + ".", prices.totals.every(item => numbers.has(item.cents)));
  if (prices?.conflict) {
    const values = byValue(prices.conflict.said);
    add("Prices in the reports: " + prices.conflict.about + " " + attributed(values) + ".", values.every(item => [...numbersIn(item.value)].every(number => numbers.has(number))));
  }
  for (const [key, said] of [...conflicts].slice(0, 2)) {
    const values = byValue(said.map(item => ({ ...item, value: shorten(item.value, 60) })));
    add("Findings on " + shorten(key, 60) + ": " + attributed(values) + ".", said.every(item => hasWords(answer, item.value)));
  }
  if (date?.values) add("Date in the reports: " + attributed(date.values) + ".", date.values.every(item => hasDate(answer, item)));
  const open = [...prices?.open ?? [], ...date?.open ?? [], ...approval?.open ?? []]
    .filter((item, index, list) => list.findIndex(other => other.text === item.text) === index && !hasGap(answer, item));
  if (open.length) notes.push("Still open in the reports: " + quoted(open) + ".");
  if (prices?.unreported?.length) {
    add("Not in the reports: delivery cost for " + prices.unreported.slice(0, 4).join(", ") + ".", gapWords.test(answer) && /\b(?:deliver|shipp|freight|fee)/i.test(answer));
  }
  if (silent.length) add("No report from " + handles(silent) + ".", silent.every(item => hasWords(answer, item.handle)));
  if (unsourced) add("No opened source is recorded for this request.", /https?:|\b(?:sources?|evidence|citations?)\b/i.test(answer));
  return notes.length ? "Note: " + notes.join(" ") : "";
}

// Reads the reports for the outcome and the answer only for the values it
// already shows. Returns the note to add after it, or "".
export function noteForAnswer(board, turn, answer) {
  const assessment = assessBoard(board, turn.replyRecord);
  const { gaps, unresolved, prices, corroborated, partial } = assessment;
  if (partial) turn.current.helpersPartial = true;
  const numbers = numbersIn(answer);
  // Suggesting to repeat a split needs a complete check whose values reached
  // the user. It is no opinion on the answer.
  if (!gaps.length && !unresolved.length && (prices?.totals ? prices.totals.every(item => numbers.has(item.cents)) :
    corroborated.length && corroborated.every(value => hasWords(answer, value)))) board.checked = true;
  return noteFor(assessment, answer);
}
