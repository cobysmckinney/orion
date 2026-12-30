// Per-request evidence. Nothing here issues a request, grants permission,
// changes a notebook, or treats participation as a successful review.
//
// An answer is replaced only when the evidence shows it wrong, or when it
// claims a check is done and the asked-for item is absent. When a check
// cannot tell, the answer stays whole with at most a short note after it.
import { compareDelivery, deliveredTotals, reportsWinner } from "./quote-comparison.js";
import { judgeQuotes, unsupportedWinner } from "./quote-answers.js";
import { datesIn, distinctDates, sameDate, today } from "./reported-dates.js";
import { approvalIn } from "./reported-approval.js";

const missing = /\b(?:unknown|missing|unverified|unconfirmed|unavailable|unspecified|pending|uncertain|unclear|not (?:yet )?(?:supplied|available|provided|confirmed|known|verified|found|given|received)|TBD)\b/i;
const disputed = /\b(?:conflict\w*|disagree\w*|contradict\w*|inconsistent|differ(?:s|ent)?)\b/i;
const admits = text => missing.test(text) || disputed.test(text) ||
  /\b(?:can(?:no|['’])t|couldn['’]?t|could not|unable to|don['’]?t (?:know|have)|not sure|still need|waiting (?:for|on)|please confirm|no winner|awaiting)\b/i.test(text);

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
      const known = values.get(key) ?? [];
      if (known.length && !known.some(item => sameValue(item, value))) differing.set(key, [...known, value]);
      values.set(key, [...known, value]);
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

const sentences = text => text.split(/(?<=[.!?])\s+(?=\S)|[;\n]+/);

// Gaps join the lead's measured note, so each is a short fixed text. The
// detail for the user names a few contributors at most.
const handles = items => items.slice(0, 2).map(item => "@" + item.handle).join(", ") + (items.length > 2 ? " and " + (items.length - 2) + " more" : "");

function dateChecks(records) {
  const reports = records.map(({ handle, message }) => {
    const parts = sentences(message);
    const read = open => distinctDates(parts.filter(part => missing.test(part) === open).flatMap(datesIn));
    return { handle, dates: read(false), tentative: read(true) };
  });
  const reported = reports.filter(item => item.dates.length);
  const single = reported.filter(item => item.dates.length === 1);
  const candidates = distinctDates(reported.flatMap(item => item.dates));
  const tentative = reports.flatMap(item => item.tentative);
  const conflict = single.some((a, i) => single.slice(i + 1).some(b => sameDate(a.dates[0], b.dates[0]) === false));
  if (conflict) {
    const said = candidates.slice(0, 3).map(date => date.raw + " (" + handles(single.filter(item => sameDate(item.dates[0], date) === true)) + ")");
    return { candidates, tentative, gap: "The reported dates conflict. Confirm the current date.",
      detail: "The reported dates conflict: " + said.join(", ") + ". Confirm the current date." };
  }
  if (!reported.length) return { candidates, tentative, gap: "The required date is unconfirmed." };
  return { candidates, tentative, agreed: single.length === reported.length ? candidates : undefined };
}

function approvalChecks(records) {
  const readings = records.map(({ handle, message }) => ({ handle, found: approvalIn(message) }));
  const by = reading => readings.filter(item => item.found.has(reading));
  const given = by("given"), open = by("open");
  // A single post can hold an approval and something else still open.
  const disputes = open.some(item => !given.includes(item));
  const gap = "Approval is missing or disputed. Confirm it before proceeding.";
  if (given.length) return disputes ? { gap, detail: `Approval is disputed: ${handles(given)} reported it and it is still open for ${handles(open)}. Confirm it before proceeding.` } : {};
  if (by("unneeded").length && !open.length) return {};
  if (!open.length && by("mentioned").length) return { gap, detail: "Approval is mentioned, but it isn’t clear that it was given. Confirm it before proceeding." };
  return { gap, absent: true };
}

export function assessBoard(board, reply) {
  const all = [...board.evidence.values()];
  const records = all.filter(item => item.message && ["complete", "partial"].includes(item.status));
  const gaps = [];
  const { conflicts, differing, supported, values } = factChecks(records, board.checks.independent);
  const facts = conflicts.size ? "Sources disagree on a required fact. Check the conflicting findings: " +
    [...conflicts].slice(0, 3).map(([key, found]) => key.slice(0, 60) + " (" + found.slice(-3).map(value => value.slice(0, 60)).join(" / ") + ")").join(", ") + "." : "";
  if (facts) gaps.push("Sources disagree on a required fact. Check the conflicting findings.");
  const checks = board.checks;
  const prices = checks.delivery && (deliveredTotals(records) ?? { gap: "Comparable prices and mandatory delivery terms are missing." });
  if (prices?.gap) gaps.push(prices.gap);
  const date = checks.date && dateChecks(records);
  if (date?.gap) gaps.push(date.gap);
  const approval = checks.approval && approvalChecks(records);
  if (approval?.gap) gaps.push(approval.gap);
  let sources = "";
  if (checks.sources && !reply?.sources?.some(source =>
    ["web", "document", "app"].includes(source.kind) && !source.incomplete && source.access !== "unavailable")) {
    if (!supported.size) sources = "No supporting source was verified.";
    else if (supported.size < values.size) sources = "A required finding has no verified source.";
  }
  if (sources) gaps.push(sources);
  const unresolved = all.filter(item => item.status !== "complete" || item.gaps.length).map(item => "@" + item.handle);
  const corroborated = [...supported].filter(([key, item]) => item.reviewers > 1 && item.sources.size > 1 &&
    !differing.has(key)).map(([key]) => values.get(key).reduce((a, b) => b.length < a.length ? b : a).trim().toLowerCase());
  return { gaps, unresolved, prices, date, approval, facts, conflicts, differing, sources,
    corroborated: corroborated.length === values.size ? corroborated : [] };
}

export function leadChecks(board, reply) {
  const { gaps, unresolved, prices, differing, conflicts } = assessBoard(board, reply);
  const labels = [...differing.keys()].filter(key => !conflicts.has(key));
  return [
    ...(prices?.summary ? ["Arithmetic from reported figures only: " + prices.summary] : []),
    ...(gaps.length ? ["Unresolved checks (data): " + JSON.stringify(gaps)] : []),
    ...(labels.length ? ["Same label, different values (data; may be different things): " + JSON.stringify(labels.slice(0, 3).map(label => label.slice(0, 60)))] : []),
    ...(unresolved.length ? ["Incomplete contributions: " + unresolved.join(", ") + ". Keep other checks separate."] : []),
    // A tight request only has room for the gaps themselves.
    ...(board.compact ? [] : leadReview(board)),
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

// Never stream an unchecked comparison. The normal loop validates any
// tool calls first. An answer that needs no guard keeps ordinary streaming.
export function holdForChecks(view) {
  return {
    write() {},
    finish(text, hasTools) {
      if (hasTools) view.write(text);
      view.finish(text, hasTools);
    },
    discard() { view.discard(); },
  };
}

const statusWords = new Set(("all everything it this that is are was were has have been be now and the so yes ok okay great good done complete completed " +
  "finished verified confirmed checked approved ready proceed go ahead to we you can work task result results check checks review report both").split(" "));
const wordsOf = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const statusOnly = text => wordsOf(text).every(word => statusWords.has(word));

// Text that holds nothing but the checked claim can be replaced. Anything
// else, such as a drafted email, was asked for too and must stay.
const checked = {
  price: /[$€£]|\b(?:usd|eur|gbp|win\w*|winner|cheap\w*|lowest|expensive|choose|pick|recommend\w*|go with|deliver\w*|quotes?|totals?|costs?)\b/i,
  date: /\b(?:dates?|deadline|due|launch\w*|release\w*|deliver\w*)\b/i,
  approval: /\b(?:approv\w*|sign\w*|authori[sz]\w*|cleared|proceed)\b/i,
};
function onlyAbout(answer, subjects) {
  if (answer.length > 400 || /\n\s*\S/.test(answer.trim())) return false;
  return sentences(answer).every(sentence => statusOnly(sentence) || subjects.some(subject =>
    (checked[subject].test(sentence) || subject === "date" && datesIn(sentence).length > 0) &&
    sentence.split(/,\s+|\s+(?:and|but)\s+/).every(part => wordsOf(part).filter(word => !statusWords.has(word)).length <= 8) &&
    wordsOf(sentence).length <= 20 && !/\b(?:email|draft\w*|letter|message|also|dear|hi|hello|subject|note|list|summary)\b/i.test(sentence)));
}

// Each verdict: wrong (contradicted, or claims what nobody reported), absent
// (asked for and not there) or note (the check cannot tell), with its text.
function priceVerdict(prices, answer) {
  if (!prices) return null;
  if (!prices.gap) {
    const verdict = judgeQuotes(answer, prices);
    if (verdict === "wrong") return { wrong: prices.summary, summary: true };
    return verdict === "open" ? { note: prices.summary, absent: prices.summary, summary: true } : null;
  }
  const acknowledged = admits(answer) && /\b(?:deliver\w*|terms|fees?|currenc\w*|shipping|freight|price|quotes?|quantit\w*|winner)\b/i.test(answer);
  if (acknowledged) return { partial: true };
  if (prices.missing && unsupportedWinner(answer, prices)) return { wrong: prices.gap, partial: true };
  return { note: prices.gap, absent: prices.gap, partial: true };
}

function dateVerdict(date, answer, own) {
  if (!date) return null;
  const gap = date.detail ?? date.gap;
  const given = distinctDates(datesIn(answer));
  const reads = (list, match) => given.some(item => list.some(other => sameDate(item, other) === match));
  // The lead can know a date from the request or its own reading. Several
  // dates, or one a check cannot compare, prove nothing either.
  const contradicts = list => given.length === 1 && list.every(other => sameDate(given[0], other) === false) &&
    !own().some(other => sameDate(given[0], other) === true) && sameDate(given[0], today()) !== true;
  if (date.gap) {
    const named = date.candidates.length > 1 && date.candidates.every(item => given.some(other => sameDate(item, other) === true));
    if (named || admits(answer) && /\b(?:date|deadline|day|when)\b/i.test(answer)) return { partial: true };
    if (given.length && contradicts([...date.candidates, ...date.tentative])) {
      return { wrong: (date.candidates.length ? "" : "No report gives that date. ") + gap, partial: true };
    }
    return { note: gap, absent: gap, partial: true };
  }
  if (reads(date.candidates, true)) return null;
  const said = "The reports give " + date.candidates.slice(0, 3).map(item => item.raw).join(" and ") + ".";
  if (contradicts(date.candidates)) return { wrong: "The final date doesn’t match the reports. " + said + " Confirm the required date.", partial: true };
  return { note: said, absent: said };
}

function approvalVerdict(approval, answer, own) {
  if (!approval?.gap) return null;
  const gap = approval.detail ?? approval.gap;
  const found = approvalIn(answer);
  if (found.has("open") || found.has("unneeded") || disputed.test(answer)) return { partial: true };
  if (approval.absent && (found.has("given") || /\bproceed\b/i.test(answer)) && !own()) return { wrong: gap, partial: true };
  return { note: gap, absent: gap, partial: true };
}

function factVerdict(assessment, answer) {
  if (!assessment.facts) return null;
  // An answer that gives the different values already shows them.
  const shown = [...assessment.conflicts.values()].every(found => found.every(value =>
    [...factWords(value)].every(word => factWords(answer).has(word))));
  if (shown) return null;
  return disputed.test(answer) ? { partial: true } : { note: assessment.facts, absent: assessment.facts, partial: true };
}

export function checkBoardAnswer(board, turn, answer) {
  const assessment = assessBoard(board, turn.replyRecord);
  const { unresolved, prices, corroborated, sources } = assessment;
  // What the lead had to go on beside the guests' posts.
  let texts;
  const own = () => texts ??= [board.text, ...(turn.history ?? []).map(item => item.content)].filter((text, index) => typeof text === "string" && (!index || !text.includes(board.text)));
  const verdicts = Object.entries({
    fact: factVerdict(assessment, answer),
    price: priceVerdict(prices, answer),
    date: dateVerdict(assessment.date, answer, () => own().flatMap(datesIn)),
    approval: approvalVerdict(assessment.approval, answer, () => own().slice(1).some(text => approvalIn(text).has("given"))),
    source: sources && !(admits(answer) && /\b(?:source|evidence|citation)s?\b/i.test(answer) || /\b(?:no|without) (?:\w+ )?(?:source|evidence|citation)s?\b/i.test(answer)) ? { note: sources, absent: sources, partial: true } :
      sources ? { partial: true } : null,
  }).filter(([, verdict]) => verdict);
  if (verdicts.some(([, verdict]) => verdict.partial)) turn.current.helpersPartial = true;

  const wrong = verdicts.filter(([, verdict]) => verdict.wrong);
  // "Complete and verified" says nothing the user asked for.
  const empty = statusOnly(answer) && verdicts.some(([, verdict]) => verdict.absent);
  if (empty || wrong.length && onlyAbout(answer, wrong.map(([subject]) => subject))) return replacement(verdicts, prices);
  const notes = verdicts.filter(([, verdict]) => !verdict.wrong && verdict.note).map(([, verdict]) => verdict.note);
  if (wrong.length || notes.length) {
    return [wrong.length && "Correction: " + wrong.map(([, verdict]) => verdict.wrong).join(" "), answer.trim(),
      notes.length && "Note: " + notes.join(" ")].filter(Boolean).join("\n\n");
  }
  // Suggesting to repeat a split needs more than an answer nobody can fault.
  if (!assessment.gaps.length && !unresolved.length && (prices?.summary ? reportsWinner(answer, prices) :
    corroborated.length && corroborated.every(value => new RegExp("(?<![\\p{L}\\p{N}])" + RegExp.escape(value) + "(?![\\p{L}\\p{N}])", "iu").test(answer)))) {
    board.checked = true;
  }
}

function replacement(verdicts, prices) {
  const texts = verdicts.map(([, verdict]) => verdict).filter(verdict => !verdict.summary).map(verdict => verdict.wrong ?? verdict.absent).filter(Boolean);
  return [texts.length && "I couldn’t verify the result. " + texts.join(" "), prices?.summary].filter(Boolean).join("\n\n");
}
