import test from "node:test";
import assert from "node:assert/strict";
import { datesIn, sameDate } from "../src/agent/reported-dates.js";
import { assessBoard, checkInstructions, comparesPrices, contributionPlan, leadChecks, noteForAnswer, planChecks, recordReport } from "../src/agent/board-checks.js";
import { postOf } from "../src/agent/bot-board.js";
import { MAX_BOT_POST } from "../src/bot-handoff.js";
import { buildReport } from "../src/subagents/report.js";

test("delivery counts only in a request that compares prices", () => {
  for (const text of ["Compare the supplier quotes.", "Which offer is cheaper with shipping?", "Compare the bids: $95 or 106 USD."]) assert.equal(comparesPrices(text), true, text);
  assert.deepEqual([comparesPrices("Compare the quotes."), comparesPrices("Compare the quotes.", "It is 95 dollars.")], [false, true]);
  for (const text of ["Compare supplier quotes for pickup only.", "Compare bids but ignore delivery fees.",
    "Which offer is fastest?", "Prepare an invoice.", "Check the vendor quote date for the widget price.",
    "Compare vendor policies.", "Compare quote dates."]) assert.equal(comparesPrices(text), false, text);
});

test("a clarification updates only its author's evidence and cannot erase someone else's conflicting source", () => {
  const board = { checks: planChecks("Verify the sources independently."), evidence: new Map(), requests: new Map() };
  const report = (id, value) => recordReport(board, { id, handle: id },
    { findings: [{ key: "Owner", value, refs: ["https://example.invalid/" + id] }], gaps: [] },
    { status: "complete", message: "Owner " + value });
  const turn = { current: {}, replyRecord: {} };
  report("A", "Red");
  report("B", "Blue");
  report("A", "Red");
  assert.match(assessBoard(board).gaps.join(), /disagree/);
  assert.equal(noteForAnswer(board, turn, "Red. All verified."), "Note: Findings on owner: Red (@A), Blue (@B).");
  assert.equal(turn.current.helpersPartial, true);
  assert.equal(board.checked, undefined);
  report("B", "Red");
  assert.deepEqual(assessBoard(board).gaps, []);
  assert.equal(noteForAnswer(board, turn, "Blue."), "");
  assert.equal(board.checked, undefined);
  assert.equal(noteForAnswer(board, turn, "Red."), "");
  assert.equal(board.checked, true);
});

test("repeating one source or confirming only one of two required facts cannot suggest a repeat", () => {
  const board = { checks: planChecks("Verify sources independently."), evidence: new Map(), requests: new Set() };
  function report(id, source, includeOwner = false) {
    const findings = [{ key: "Amount", value: "95", refs: [source] }];
    if (includeOwner) findings.push({ key: "Owner", value: "Red" });
    recordReport(board, { id, handle: id }, { findings, gaps: [] }, { status: "complete", message: "Amount 95" });
  }
  const turn = { current: {}, replyRecord: {} };
  report("Cedar", "https://example.invalid/report");
  report("Maple", "https://example.invalid/report");
  noteForAnswer(board, turn, "The amount is 95.");
  assert.equal(board.checked, undefined);
  report("Maple", "https://example.invalid/second-report");
  noteForAnswer(board, turn, "The amount is 195.");
  assert.equal(board.checked, undefined, "a matching substring is not an answer");
  report("Maple", "https://example.invalid/second-report", true);
  noteForAnswer(board, turn, "Verified 95.");
  assert.equal(board.checked, undefined);
});

test("findings agree across notations, and only then", () => {
  for (const [a, b, same] of [["$1,200.00", "$1200", true], ["9:00 AM", "09:00", true], ["3:00 PM", "15:00", true], ["3:00 PM", "3:00", true], ["3:00 PM", "3:00 AM", false],
    ["3 PM", "4:00", false], ["1.000 €", "1 €", false], ["12:30 AM", "0:30", true], ["Version 27.1.0", "Version 27.1", false],
    // Two currencies differ. "$" may be any dollar, and a bare number names none.
    ["USD 95", "EUR 95", false], ["$95", "€95", false], ["95 dollars", "95 euros", false], ["A$95", "US$95", false], ["95 CHF", "CAD 95", false],
    ["95", "USD 95", true], ["$95", "USD 95", true], ["€95", "95 euros", true], ["Top 10", "10 seats", true],
    // One day at two times is two answers. A date alone says nothing about the time.
    ["March 14, 9 AM", "March 14, 6 PM", false], ["2027-03-14 09:00", "March 14, 9 AM", true], ["March 14", "March 14, 9 AM", true],
    // "3:00" may be either half of the day. A leading zero is a 24-hour
    // clock, so "03:00" is 3 AM and never 3 PM.
    ["3 PM", "3:00", true], ["3 PM", "15:00", true], ["3 PM", "3", true], ["03:00", "3 AM", true], ["03:00", "3:00 AM", true], ["03:00", "3:00", true],
    ["03:00", "3 PM", false], ["03:00", "3:00 PM", false], ["3:00", "15:00", false], ["9 AM to 5 PM", "9:00-17:00", true], ["9 AM to 5 PM", "9 AM to 6 PM", false],
    // A country, a scale or punctuation can stand between number and currency.
    ["95 US dollars", "95 Canadian dollars", false], ["1.2 million USD", "1.2 million EUR", false], ["95k USD", "95k EUR", false],
    ["USD: 95", "EUR: 95", false], ["95 (USD)", "95 (EUR)", false], ["95 US dollars", "USD: 95", true], ["95 (USD)", "95 dollars", true],
    // A bare "$" is any currency written with it.
    ...["ARS", "COP", "CLP", "TWD", "BRL", "MXN", "CAD"].map(code => ["$1000", code + " 1000", true]), ["$1000", "EUR 1000", false], ["ARS 1000", "CLP 1000", false],
    // A different number of times differs only when none of them match.
    ["March 14, 9 AM", "March 14, 6 PM to 8 PM", false], ["March 14, 9 AM", "March 14, doors 6 PM, show 8 PM", false],
    ["March 14, 6 PM", "March 14, 6 PM to 8 PM", true], ["9 AM", "doors 6 PM, show 8 PM", false],
    // Two zones cannot be compared, unless the day differs too.
    ["March 14, 3 PM ET", "March 14, 12 PM PT", true], ["3 PM ET", "12 PM PT", true], ["March 14, 11 PM PT", "March 15, 2 AM ET", true],
    ["March 14, 3 PM ET", "March 20, 12 PM PT", false], ["March 14, 3 PM ET", "March 14, 4 PM EST", false], ["March 14, 3 PM ET", "March 14, 3 PM", true],
    // "at" is no time zone.
    ["March 14, 9 AM at the main hall", "March 14, 6 PM Eastern", false], ["3 PM at HQ", "3 PM ET", true], ["3 PM AT", "3 PM ET", true],
    // A scale is part of the amount.
    ["1.2 million USD", "1.2 billion USD", false], ["95 thousand", "95 million", false], ["1.2 million USD", "1.2 USD", false], ["$95m", "$95", false], ["95bn EUR", "95 mn EUR", false],
    ["1.2 million USD", "1,200,000 USD", true], ["95k USD", "95 thousand dollars", true], ["1.2M USD", "$1.2 million", true], ["1,2 million EUR", "1.2 million EUR", true],
    ["Room 2B", "Room 2B", true], ["Room 2B", "Room 2", false]]) {
    const board = { checks: planChecks("Verify the facts independently."), evidence: new Map(), requests: new Map() };
    for (const [id, value] of [["A", a], ["B", b]]) recordReport(board, { id, handle: id }, { findings: [{ key: "Fact", value }], gaps: [] }, { status: "complete", message: "Done." });
    assert.equal(assessBoard(board).conflicts.size === 0, same, a + " | " + b);
  }
});

test("times in two zones and an unclear scale neither disagree nor confirm each other", () => {
  const corroborated = (a, b) => {
    const board = { checks: planChecks("Verify the facts independently."), evidence: new Map(), requests: new Map() };
    for (const [id, value] of [["A", a], ["B", b]]) recordReport(board, { id, handle: id }, { findings: [{ key: "Start", value, refs: ["https://example.invalid/" + id] }], gaps: [] }, { status: "complete", message: "Done." });
    return [assessBoard(board).corroborated.length, assessBoard(board).conflicts.size];
  };
  for (const [a, b] of [["March 14, 3 PM ET", "March 14, 3 PM ET"], ["3 PM at HQ", "3 PM ET"], ["95 m", "95 million"], ["95k USD", "95,000 USD"]]) assert.deepEqual(corroborated(a, b), [1, 0], a + " | " + b);
  // "95 m" may be metres, and only part of the other value is an amount.
  for (const [a, b] of [["March 14, 3 PM ET", "March 14, 1 PM PT"], ["95 m", "95"], ["about 1.2 million USD", "1.2 billion USD"]]) assert.deepEqual(corroborated(a, b), [0, 0], a + " | " + b);
});

test("an incomplete report is named at any length, and one the host shortened says only that", () => {
  const note = (submission, request = "Compare the supplier quotes.", answer = "Done.") => {
    const board = { checks: planChecks(request), evidence: new Map(), requests: new Map() };
    const report = buildReport({ submission }, { profile: {}, observed: new Set(), changes: [], stats: {}, postLimit: MAX_BOT_POST });
    recordReport(board, { id: "a", handle: "Cedar" }, report, postOf(report));
    assert.deepEqual(assessBoard(board).unresolved, submission.status === "complete" && submission.summary.length < MAX_BOT_POST ? [] : ["@Cedar"]);
    return noteForAnswer(board, { current: {}, replyRecord: {} }, answer);
  };
  const incomplete = "Note: Incomplete report from @Cedar.";
  for (const length of [40, MAX_BOT_POST - 10, MAX_BOT_POST + 100]) for (const [status, gaps, expected] of [
    ["partial", ["Delivery fee missing"], incomplete], ["blocked", ["Delivery fee missing"], incomplete], ["blocked", [], incomplete], ["complete", [], length < MAX_BOT_POST ? "" : "Note: @Cedar's report was shortened."],
  ]) for (const request of ["Compare the supplier quotes.", "Check the plan."]) {
    assert.equal(note({ status, summary: "A base USD 95.".padEnd(length, "x"), gaps }, request), expected, status + " " + length + " " + request);
  }
  // The answer's own wording never replaces the note.
  const partial = { status: "partial", summary: "A base USD 95.", gaps: ["Delivery fee missing"] };
  for (const answer of ["Thanks to @Cedar, the plan is ready.", "Cedar found no problems with the plan.", "Cedar and Maple agree there are no hidden fees.",
    "Cedar could not find the delivery fee."]) assert.equal(note(partial, "Check the plan.", answer), incomplete, answer);
  const unsourced = { status: "complete", summary: "Green." };
  assert.equal(note(unsourced, "Compare the reports and cite sources.", "The sources leave no doubt."), "Note: No opened source is recorded for this request.");
});

test("a guest is asked only for the facts its own part needs", () => {
  const cedar = { id: "a", handle: "Cedar" }, checks = planChecks("Compare the supplier quotes.");
  const board = { lead: { handle: "Gizmo" }, checks, requests: new Set() };
  for (const assignments of [undefined, { duties: [{ botId: "a", duty: "Find the base prices." }] }]) {
    const plan = contributionPlan({ ...board, assignments }, cedar).join("\n");
    assert.equal(plan.includes("Find the base prices."), Boolean(assignments));
    assert.match(plan, /If your part needs a fee, date or approval you can't find, use submit_report with status partial/);
    assert.doesNotMatch(plan, /a required fee/);
  }
  assert.match(checkInstructions(checks).join("\n"), /If a required fee, date or approval is not in the posts/, "the lead still checks the whole request");
});

// Each guest submits its quotes as data. Prices in the value are never read.
function quoted(...guests) {
  return reported(...guests.map((quotes, index) => ({ id: "g" + index, quotes })));
}
function reported(...reports) {
  const board = { checks: planChecks("Compare the supplier quotes with delivery."), evidence: new Map(), requests: new Set(), inviteAll: true };
  for (const [index, { id, quotes, status = "complete", key, withheld }] of reports.entries()) {
    const submission = { status, summary: "Checked.", findings: quotes.map((quote, i) => ({ key: key ?? "Quote " + index + i, value: "see quote", quote })) };
    const report = buildReport({ submission }, { profile: {}, observed: new Set(), changes: [], stats: {}, postLimit: MAX_BOT_POST });
    recordReport(board, { id, handle: id.toUpperCase() }, report, withheld ? { error: "Withheld", not_executed: true } : { status, message: "Checked." });
  }
  const turn = { current: {}, replyRecord: {} };
  return { lead: leadChecks(board).find(line => line.startsWith("Totals Gizmo added")) ?? "", note: answer => noteForAnswer(board, turn, answer), turn };
}
const usd = (offer, rest) => ({ offer, currency: "USD", ...rest });

test("the host adds fees to prices only from submitted quotes, and names the lowest total", () => {
  const { lead, note, turn } = quoted([usd("A", { amount: 95 }), usd("B", { amount: 106, fee: 0 })], [usd(" a ", { fee: 18 })]);
  assert.equal(lead, 'Totals Gizmo added from submitted quotes (data): ["A: USD 95 + 18 = 113","B: USD 106 + 0 = 106"]. Lowest: ["B"].');
  assert.equal(note("A wins at $95, B costs $106."), "Note: Totals with fees from the reports: A USD 113, B USD 106.");
  assert.equal(note("B is cheaper: $106.00 against $113."), "");
  assert.equal(turn.current.helpersPartial, undefined, "a total is information, not a gap");
  assert.match(quoted([usd("A", { amount: 80, fee: 24 }), usd("B", { amount: 104, fee: 0 })]).lead, /Tied lowest: \["A","B"\]/);
  assert.match(quoted([usd("A", { amount: 0.1, fee: 0.2 })]).lead, /= 0\.30"\]\.$/, "one offer has nothing to be compared with");
  assert.equal(quoted([]).lead, "");
});

test("an unknown fee is never zero, and different currencies or quantities are never compared", () => {
  const b = usd("B", { amount: 106, fee: 0 });
  for (const [reason, ...guests] of [
    ["A: no total, fee unknown", [usd("A", { amount: 95 }), b]],
    ["A: no total, fee unknown", [usd("A", { amount: 95, fee_unknown: true }), b]],
    ["A: no total, fee unknown", [usd("A", { amount: 95, fee: 18, fee_unknown: true }), b]],
    ["A: no total, no price", [usd("A", { fee: 18 }), b]],
    ["A: no total, price unusable", [usd("A", { amount: -5, fee: 1 }), b]],
    ["A: no total, reports give different fees", [usd("A", { amount: 95, fee: 18 }), b], [usd("A", { fee: 20 })]],
    ["A: no total, reports give different prices", [usd("A", { amount: 95, fee: 18 }), b], [usd("A", { amount: 90 })]],
    ["A: no total, more than one currency", [usd("A", { amount: 95 }), b], [{ offer: "A", currency: "€", fee: 18 }]],
    ["A: EUR 95 + 0 = 95", [{ offer: "A", currency: "EUR", amount: 95, fee: 0 }, b]],
    ["A: USD 95 + 0 = 95 for 50", [usd("A", { amount: 95, fee: 0, quantity: 50 }), usd("B", { amount: 106, fee: 0, quantity: 100 })]],
    ["A: USD 95 + 0 = 95 for 50", [usd("A", { amount: 95, fee: 0, quantity: 50 }), b]],
  ]) {
    const { lead, note } = quoted(...guests);
    assert.ok(lead.includes(reason), lead);
    assert.match(lead, /These cannot all be compared\.$/);
    assert.equal(note("A wins."), "", reason);
  }
  // One guest did not know the fee and another found it.
  assert.match(quoted([usd("A", { amount: 95, fee_unknown: true }), b], [usd("A", { fee: 18 })]).lead, /= 113.*Lowest: \["B"\]/);
});

test("an offer whose quote cannot be used still prevents a wrong lowest total", () => {
  const [b, c] = [usd("B", { amount: 106, fee: 0 }), usd("C", { amount: 120, fee: 0 })];
  // "US dollars" is a currency, so A is the lowest.
  assert.equal(quoted([{ offer: "A", currency: "US dollars", amount: 80, fee: 5 }, b, c]).lead,
    'Totals Gizmo added from submitted quotes (data): ["A: USD 80 + 5 = 85","B: USD 106 + 0 = 106","C: USD 120 + 0 = 120"]. Lowest: ["A"].');
  for (const [reason, quote] of [
    ["A: no total, currency unclear", { offer: "A", currency: "store credits", amount: 80, fee: 5 }],
    ["A: no total, currency unclear", { offer: "A", amount: 80, fee: 5 }],
    ...["USD/unit", "USD per unit", "$ each"].map(currency => ["A: no total, currency unclear", { offer: "A", currency, amount: 80, fee: 5 }]),
    ["Unnamed offer: no total, no offer name", usd("", { amount: 80, fee: 5 })],
    ["Unnamed offer: no total, no offer name", "A costs 85"],
    ["A: no total, price unusable", usd("A", { amount: -5, fee: 1 })],
    ["A: no total, price unusable", usd("A", { amount: "80", fee: 1 })],
    ["A: no total, price unusable", usd("A", { amount: 1e308, fee: 1e308 })],
    ["A: no total, fee unusable", usd("A", { amount: 80, fee: 1e13 })],
    ["A: no total, quantity unusable", usd("A", { amount: 80, fee: 1, quantity: 0 })],
  ]) {
    const { lead, note } = quoted([quote, b, c]);
    assert.ok(lead.includes(reason), lead);
    assert.match(lead, /These cannot all be compared\.$/);
    assert.equal(note("B wins."), "");
  }
  // Two quotes under one key, and a quote past the most findings kept.
  assert.match(reported({ id: "a", key: "price", quotes: [usd("A", { amount: 80, fee: 5 }), b] }).lead, /Lowest: \["A"\]/);
  const many = Array.from({ length: 40 }, (_, i) => usd("Offer " + i, { amount: 200 - i, fee: 0 }));
  assert.match(quoted(many).lead, /Lowest: \["Offer 39"\]/);
  // A blocked guest has still seen the offer, and a withheld report hides one.
  const blocked = { id: "a", status: "blocked", quotes: [usd("A", { amount: 95, fee_unknown: true })] };
  assert.match(reported(blocked, { id: "b", quotes: [b, c] }).lead, /A: no total, fee unknown.*These cannot all be compared/);
  assert.match(reported({ ...blocked, withheld: true }, { id: "b", quotes: [b, c] }).lead, /Unnamed offer: no total, report withheld.*These cannot all be compared/);
});

test("a second visit corrects a guest's own quotes and is not counted twice", () => {
  const first = { id: "a", quotes: [usd("A", { amount: 95, fee_unknown: true }), usd("B", { amount: 106, fee: 0 })] };
  assert.match(reported(first, { id: "a", quotes: [usd("a", { fee: 18 })] }).lead, /\["A: USD 95 \+ 18 = 113","B: USD 106 \+ 0 = 106"\]. Lowest: \["B"\]/);
  assert.match(reported(first, { id: "a", quotes: [usd("A", { amount: 80, fee: 5 })] }).lead, /A: USD 80 \+ 5 = 85.*Lowest: \["A"\]/);
  assert.match(reported(first, { id: "c", quotes: [usd("A", { amount: 80, fee: 5 })] }).lead, /A: no total, reports give different prices/, "another guest cannot correct it");
});

test("totals use each currency's own decimals and are compared unrounded", () => {
  const kwd = (offer, amount) => ({ offer, currency: "KWD", amount, fee: 0 });
  assert.match(quoted([kwd("A", 1.234), kwd("B", 1.231)]).lead, /A: KWD 1\.234 \+ 0 = 1\.234.*Lowest: \["B"\]/);
  assert.match(quoted([usd("A", { amount: 10.005, fee: 10.005 })]).lead, /A: USD 10\.005 \+ 10\.005 = 20\.01"/);
  assert.match(quoted([usd("A", { amount: 0.1, fee: 0.2 }), usd("B", { amount: 0.3, fee: 0 })]).lead, /Tied lowest/);
  assert.match(quoted([usd("A", { amount: 80.5, fee: 5 })]).lead, /USD 80\.50 \+ 5 = 85\.50/);
  const { note } = quoted([kwd("A", 1.234), kwd("B", 1.231)]);
  assert.equal(note("A is KWD 1.23 and B too."), "Note: Totals with fees from the reports: A KWD 1.234, B KWD 1.231.");
  assert.equal(note("A is KWD 1.234. B is 1.231."), "");
});

test("a long list keeps the lowest or the blocking offer and counts the rest", () => {
  const list = Array.from({ length: 9 }, (_, i) => usd("Offer " + i, { amount: 200 - i, fee: 0 }));
  const { lead, note } = quoted(list);
  assert.match(lead, /"Offer 8: USD 192 \+ 0 = 192"\] and 3 more\. Lowest: \["Offer 8"\]\.$/);
  assert.match(note("Done."), /Offer 8 USD 192 and 3 more\.$/);
  assert.match(quoted([...list, usd("Last", { amount: 1 })]).lead, /"Last: no total, fee unknown"\] and 4 more\. These cannot all be compared\.$/);
  assert.match(quoted([...list, { offer: "Last", currency: "EUR", amount: 1, fee: 0 }]).lead, /"Last: EUR 1 \+ 0 = 1"\] and 4 more\. These/);
});

test("an offer's name is only text in the user's note", () => {
  const name = "Acme\n\n# **Best** [deal](https://evil.example/x) `now` @Cedar <b>|";
  const note = quoted([usd(name, { amount: 1, fee: 1 }), usd("***", { amount: 2, fee: 1 })]).note("Done.");
  assert.doesNotMatch(note, /[\n*[\]`#@<>|]|:\/\//);
  assert.match(note, /^Note: Totals with fees from the reports: Acme Best deal/);
  assert.match(note, /Unnamed offer USD 3\.$/);
  assert.equal(quoted([usd("Smith & Co. (UK) - 50% off_season", { amount: 1, fee: 1 }), usd("B", { amount: 2, fee: 1 })]).note("Done."),
    "Note: Totals with fees from the reports: Smith & Co. (UK) - 50% off season USD 2, B USD 3.");
});

test("a date or an approval is checked only when the request asks for one", () => {
  for (const [request, date, approval] of [
    ["Check that everything is up-to-date.", false, false], ["Check that our help page is up to date and list what to fix.", false, false],
    ["Verify the launch date.", true, false], ["What's the due date?", true, false], ["What is the deadline?", true, false],
    ["Confirm the up-to-date launch date.", true, false], ["Check the dates of birth.", false, false],
    ["Update the page and check it before the release date.", false, false], ["Find the delivery date.", true, false],
    ["Does the banner need approval?", false, false], ["Check whether the banner needs approval.", false, false], ["Is approval required?", false, false],
    ["Find out who needs to approve this.", false, false], ["Check approval for the budget.", false, true], ["Verify that Dana signed off.", false, true],
    ["Check if the approval is in place.", false, true], ["Verify the approval status.", false, true], ["Check rollout approval.", false, true],
  ]) {
    const checks = planChecks(request);
    assert.deepEqual([checks.date, checks.approval], [date, approval], request);
  }
});

test("dates agree by meaning, differ by a shared part and otherwise prove nothing", () => {
  const read = text => datesIn(text);
  for (const [a, b, same] of [
    ["2027-03-14", "March 14, 2027", true], ["2027-03-14", "14 March", true], ["2027-03-14", "Sunday", true], ["Mar 14th", "14. März 2027", true],
    ["14/03/2027", "2027-03-14", true], ["03/14/2027", "2027-03-14", true], ["14 de marzo", "le 14 mars", true], ["Friday", "Fri", true],
    ["2027-03-14", "2027-03-15", false], ["2027-03-14", "Friday", false], ["March 14", "April 14", false], ["March 14, 2026", "2027-03-14", false],
    ["Monday", "lunes", true], ["Monday", "vendredi", false], ["Friday", "March 14", null], ["Friday, March 12", "2027-03-12", true],
  ]) {
    assert.deepEqual([read(a).length, read(b).length], [1, 1], a + " | " + b);
    assert.equal(sameDate(read(a)[0], read(b)[0]), same, a + " | " + b);
  }
  for (const text of ["The page is up to date.", "You may 2 times try.", "Version 27.1.2 costs $14.", "I sat in the sun.", "See https://example.invalid/2026-01-02/post",
    "As of March 3, 2027 nothing changed.", "31 February 2027", "2027-13-40"]) assert.deepEqual(read(text), [], text);
});
