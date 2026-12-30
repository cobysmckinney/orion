// Per-request evidence. Nothing here issues a request, grants permission,
// changes a notebook, or treats participation as a successful review.
import { compareDelivery, deliveredTotals, reportsWinner } from "./quote-comparison.js";

const dates = /\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\b|\b\d{4}-\d\d-\d\d\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/gi;
const missing = /\b(?:unknown|missing|unverified|unconfirmed|unavailable|unspecified|pending|uncertain|not (?:yet )?(?:supplied|available|provided|confirmed|known|verified|found)|TBD)\b/i;
const disputed = /\b(?:conflict\w*|disagree\w*|contradict\w*|inconsistent)\b/i;

export function planChecks(text, assignments) {
  text = text.replace(/@[\p{L}\p{M}\p{N}_~-]+/gu, " ");
  return {
    independent: Boolean(assignments?.independent || /\b(?:independently|independent (?:assessments?|review(?:ers?)?|checks?)|separate assessments?)\b/i.test(text)),
    delivery: compareDelivery(text),
    date: /\b(?:confirm|check|verify|establish|give|find|include|what(?:'s| is))\b[^.?!]{0,65}\b(?:deadline|(?:launch |release |due |delivery |rollout )?date)\b/i.test(text),
    approval: /\b(?:approval (?:status|required|received)|(?:rollout|launch|release) approval|(?:check|verify|confirm|obtain|require)\b[^.?!]{0,45}\b(?:approval|signed off)|approved to)\b/i.test(text),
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

function factChecks(records) {
  const values = new Map(), conflicts = new Set(), supported = new Map();
  for (const record of records) {
    for (const [key, { value, refs }] of record.findings) {
      const normalized = value.trim().toLowerCase();
      if (values.has(key) && values.get(key) !== normalized) conflicts.add(key);
      values.set(key, normalized);
      if (refs?.length) {
        const support = supported.get(key) ?? { reviewers: 0, sources: new Set() };
        support.reviewers++;
        for (const ref of refs) support.sources.add(ref);
        supported.set(key, support);
      }
    }
  }
  return { conflicts, supported, values };
}

function reportedDates(text) {
  return new Set((text.match(dates) ?? []).map(date =>
    (/^[a-z]+$/i.test(date) ? date.slice(0, 3) : date).toLowerCase()));
}

export function assessBoard(board, reply) {
  const all = [...board.evidence.values()];
  const records = all.filter(item => item.message && ["complete", "partial"].includes(item.status));
  const messages = records.map(item => item.message);
  const gaps = [];
  const { conflicts, supported, values } = factChecks(records);
  if (conflicts.size) gaps.push("Sources disagree on a required fact. Check the conflicting findings.");
  const checks = board.checks;
  const prices = checks.delivery && deliveredTotals(records);
  if (prices?.gap) gaps.push(prices.gap);
  if (checks.delivery && !prices) gaps.push("Comparable prices and mandatory delivery terms are missing.");
  let agreedDate;
  if (checks.date) {
    const reported = messages.filter(message => !missing.test(message)).map(reportedDates).filter(set => set.size);
    if (!reported.length) gaps.push("The required date is unconfirmed.");
    else if (reported.every(set => set.size === 1)) {
      const [first] = reported[0];
      if (reported.some(set => !set.has(first))) gaps.push("The reported dates conflict. Confirm the current date.");
      else agreedDate = first;
    }
  }
  if (checks.approval) {
    const approvals = messages.filter(text => /\b(?:approval|approved|sign[- ]?off|signed off)\b/i.test(text));
    if (!approvals.length || approvals.some(text => missing.test(text) || /\b(?:not approved|denied|rejected|no approval|awaiting)\b/i.test(text)) ||
        !approvals.some(text => /\b(?:approved|signed off|approval (?:was )?(?:received|granted))\b/i.test(text))) {
      gaps.push("Approval is missing or disputed. Confirm it before proceeding.");
    }
  }
  if (checks.sources && !reply?.sources?.some(source =>
    ["web", "document", "app"].includes(source.kind) && !source.incomplete && source.access !== "unavailable")) {
    if (!supported.size) gaps.push("No supporting source was verified.");
    else if (supported.size < values.size) gaps.push("A required finding has no verified source.");
  }
  const unresolved = all.filter(item => item.status !== "complete" || item.gaps.length).map(item => "@" + item.handle);
  const corroborated = [...supported].filter(([key, item]) => item.reviewers > 1 && item.sources.size > 1 &&
    !conflicts.has(key)).map(([key]) => values.get(key));
  return { gaps, unresolved, prices, agreedDate, corroborated: corroborated.length === values.size ? corroborated : [] };
}

export function leadChecks(board, reply) {
  const { gaps, unresolved, prices } = assessBoard(board, reply);
  return [
    ...(prices?.summary ? ["Arithmetic from reported figures only: " + prices.summary] : []),
    ...(gaps.length ? ["Unresolved checks (data): " + JSON.stringify(gaps)] : []),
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

export function checkBoardAnswer(board, turn, answer) {
  const { gaps, unresolved, prices, agreedDate, corroborated } = assessBoard(board, turn.replyRecord);
  if (agreedDate && !reportedDates(answer).has(agreedDate)) gaps.push("The final date doesn’t match the reports. Confirm the required date.");
  if (gaps.length) {
    turn.current.helpersPartial = true;
    const named = gaps.every(gap => {
      if (/deliver|price|currency/i.test(gap)) return /\b(?:delivery|terms|fee|currency|shipping)\b/i.test(answer);
      if (/date/i.test(gap)) return /\b(?:date|deadline)\b/i.test(answer);
      if (/approval/i.test(gap)) return /\b(?:approval|approved|sign-off)\b/i.test(answer);
      return /\b(?:source|evidence|citation|conflict)\w*\b/i.test(answer);
    });
    const unsafe = /\b(?:wins?|winner|cheapest|choose|recommend|proceed|approved|verified|complete)\b/i.test(
      answer.replace(/\b(?:no winner|not (?:yet )?(?:approved|verified|complete)|cannot proceed)\b/gi, ""));
    if (named && !unsafe && (missing.test(answer) || disputed.test(answer))) return;
    return "I couldn’t verify the result. " + gaps.join(" ") + (prices?.summary ? "\n\n" + prices.summary : "");
  }
  if (prices?.summary && !reportsWinner(answer, prices)) {
    // A cost comparison cannot silently select the cheaper sticker price.
    // This arithmetic is local and carries no approval to place an order.
    return prices.summary;
  }
  if (!unresolved.length && (prices?.summary || corroborated.length && corroborated.every(value =>
    new RegExp("(?<![\\p{L}\\p{N}])" + RegExp.escape(value) + "(?![\\p{L}\\p{N}])", "iu").test(answer)))) {
    board.checked = true;
  }
}
