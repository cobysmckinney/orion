import test from "node:test";
import assert from "node:assert/strict";
import { datesIn, sameDate } from "../src/agent/reported-dates.js";
import { assessBoard, checkInstructions, comparesPrices, contributionPlan, noteForAnswer, planChecks, recordReport } from "../src/agent/board-checks.js";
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
    ["03:00", "3 PM", false], ["03:00", "3:00 PM", false], ["3:00", "15:00", false], ["9 AM to 5 PM", "9:00-17:00", true], ["9 AM to 5 PM", "9 AM to 6 PM", false]]) {
    const board = { checks: planChecks("Verify the facts independently."), evidence: new Map(), requests: new Map() };
    for (const [id, value] of [["A", a], ["B", b]]) recordReport(board, { id, handle: id }, { findings: [{ key: "Fact", value }], gaps: [] }, { status: "complete", message: "Done." });
    assert.equal(assessBoard(board).conflicts.size === 0, same, a + " | " + b);
  }
});

test("an incomplete report is named at any length, and a complete one the host shortened is not", () => {
  const note = submission => {
    const board = { checks: planChecks("Compare the supplier quotes."), evidence: new Map(), requests: new Map() };
    const report = buildReport({ submission }, { profile: {}, observed: new Set(), changes: [], stats: {}, postLimit: MAX_BOT_POST });
    recordReport(board, { id: "a", handle: "Cedar" }, report, postOf(report));
    assert.deepEqual(assessBoard(board).unresolved, submission.status === "complete" && submission.summary.length < MAX_BOT_POST ? [] : ["@Cedar"]);
    return noteForAnswer(board, { current: {}, replyRecord: {} }, "Done.");
  };
  const incomplete = "Note: Incomplete report from @Cedar.";
  for (const length of [40, MAX_BOT_POST - 10, MAX_BOT_POST + 100]) for (const [status, gaps, expected] of [
    ["partial", ["Delivery fee missing"], incomplete], ["blocked", ["Delivery fee missing"], incomplete], ["blocked", [], incomplete], ["complete", [], ""],
  ]) assert.equal(note({ status, summary: "A base USD 95.".padEnd(length, "x"), gaps }), expected, status + " " + length);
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
