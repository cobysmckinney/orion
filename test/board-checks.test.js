import test from "node:test";
import assert from "node:assert/strict";
import { compareDelivery, deliveredTotals } from "../src/agent/quote-comparison.js";
import { datesIn, sameDate } from "../src/agent/reported-dates.js";
import { assessBoard, noteForAnswer, planChecks, recordReport } from "../src/agent/board-checks.js";

test("only comparable delivered amounts support a winner, including fees provided separately", () => {
  for (const posts of [
    ["A base USD 95, B delivered USD 106.", "A delivery USD 18."],
    ["A delivery USD 18.", "A base USD 95, B delivered USD 106."],
    ["Supplier A: $95 plus a mandatory $18 delivery fee.", "Supplier B: $106 delivered."],
    ["A: $95 + $18 shipping. B: $106 including delivery."],
    ["A: $95. Mandatory shipping fee $18.", "B: $106 delivered."],
    ["Supplier A: base price $95.\nDelivery: $18", "B base price: $88\nDelivery: $18\nB delivered: $106"],
    ["A is $113.", "A base $95, delivery $18. B delivered $106."],
  ]) {
    const result = deliveredTotals(posts);
    assert.equal(result.winners[0].id, "B", JSON.stringify(posts));
    assert.match(result.summary, /\$95 \+ \$18 = \$113/);
    assert.deepEqual(result.totals.map(item => item.text), ["A $113", "B $106"]);
  }
  assert.deepEqual(deliveredTotals(["Maple: £45.50 plus £8 delivery.", "Cedar: £53 delivered."], "@Inbox Compare the quotes from Maple and Cedar.").totals.map(item => item.text), ["Maple £53.50", "Cedar £53"]);
  assert.equal(deliveredTotals(["A base €99.05", "A shipping €0.95", "B delivered €100.00"]).winners.length, 2);
});

test("missing, disputed, variable and mixed-currency costs never become zero fees", () => {
  for (const posts of [
    ["A $95.", "B $106 delivered."],
    ["A base USD 95, B delivered USD 106.", "A delivery USD unknown."],
    ["A base $90.", "A delivery $12.", "A delivery $20.", "B delivered $107."],
    ["A base $85.", "A delivery $12.", "A delivered $96.", "B delivered $100."],
    ["A €85 delivered.", "B $100 delivered."],
    ["A $95 plus $18 optional shipping.", "B $106 delivered."],
    ["A $95 plus $18 shipping per item.", "B $106 delivered."],
    ["A $95 before tax.", "B $106 delivered."],
    ["A $110 including $15 delivery.", "B $115 delivered."],
    ["A CAD $110 delivered.", "B USD $115 delivered."],
    ["A $95. B $106 delivered.", "Express delivery $30."],
    ["A $95. B $106 delivered.", "Free delivery over $100."],
    ["A $95 delivered. B $106 delivered or $90 at the depot."],
    ["A $95 delivered for 10 units.", "B $106 delivered for 20 units."],
    ["A $95 delivered valid through 2026-05-15.", "B $106 delivered valid through 2026-03-15."],
  ]) {
    const result = deliveredTotals(posts);
    assert.ok(result.gap, JSON.stringify(posts));
    assert.equal(result.winners, undefined);
    assert.equal(result.totals, undefined);
  }
  for (const text of ["Compare supplier quotes for pickup only.", "Compare bids but ignore delivery fees.",
    "Which offer is fastest?", "Prepare an invoice.", "Check the vendor quote date for the widget price.",
    "Compare vendor policies.", "Compare quote dates."]) {
    assert.equal(compareDelivery(text), false, text);
  }
});

test("a price with a word, sign or number the host cannot read gives no total", () => {
  const A = "A base $95, delivery $18.", B = "B delivered $106.";
  for (const posts of [
    ["A base $1.2k, B delivered $1,250.", "A delivery $80."], ["A base $95. Delivery $18, waived for this order.", B], ["A $95 x 3, delivery $18.", "B delivered $290."],
    ["A base $95 (Canadian), delivery $18.", B], ["A $95/unit, delivery $18.", B], ["A base HK$95, delivery $18.", B], ["A base $95 000, delivery $18.", B], ["A base $95, delivery -$18.", B],
    ["A base $95. A $113 with delivery.", B], ["A base $95. B $106 delivered. A $30 delivery fee."], ["Correction: $120 delivered.", "A base $95.", B],
    ...["B has withdrawn the quote.", "B expired yesterday.", "It is sold out.", "Both are a year old.", "Ignore that, I misread it.", "Minimum order 40."].map(text => [A, B + " " + text]),
    ...["B delivered $106?", "B delivered $106 refurbished.", "B delivered $106 plus duty.", "B delivered $106 for 10 units.", "B delivered $106 valid until 2020-01-01."].map(text => [A, text]),
    [{ handle: "Maple", previous: "B delivered USD 106.", message: "Correction: B delivered USD 120." }, A],
    // Every word here is an ordinary one. Only the whole sentence tells.
    ...["A cost $113, including $18 delivery.", "A total $113. A delivery $18.", "A costs $113. A delivery $18.", "A $95, delivery $18 included.", "A $95, delivery $18 (free).",
      "A base $95. Delivery $18. Included.", "A base $95, free delivery $18.", A + " Tax $8.", A + " Minimum: USD 50.", A + " Surcharge $8.", A + " Express delivered USD 120."].map(text => [text, B]),
    // A fee without a name belongs to its own report. Words that are no suppliers.
    ["A: $95.", "Mandatory shipping fee $18.", B], ["A is $113.", "A delivery $18.", B], ["A base $95. B delivered $106. Delivery $18."], ["A base $88. B base $95. Delivery $18."],
    ["A is $120.", A + " " + B], ["Pickup price: $95.", B], [A + " Old price: $120.", B], [A, B + " Refurbished delivered $60."], ["A delivery unknown. A base $95.", "A ships free. " + B],
    [A, "B delivered $106 plus fees."], [A, "B delivered $106, unconfirmed."], [A, "3 delivered $106."],
  ]) {
    const result = deliveredTotals(posts);
    assert.deepEqual([result?.totals, result?.summary, result?.conflict], [undefined, undefined, undefined], JSON.stringify(posts));
    assert.deepEqual([...result?.open ?? [], ...result?.unreported ?? []], [], JSON.stringify(posts));
  }
  for (const posts of [
    ["Checked the supplier page: https://example.com/a?x=1\nA: $95 + $18 shipping.", "Verified today. B: $106 including delivery."],
    ["Here are the results:\nA base price: $95.00\nA delivery fee: $18.00", "B total delivered price: $106"],
    ["A charges $95 and $18 for delivery.", "B quoted $106, delivery included."], ["A is 95 USD plus 18 USD shipping.", "B is 106 dollars delivered."],
    ["A $95 plus $18 delivery for 10 units.", "B $106 delivered for 10 units."], ["A's base price is $95 before delivery. A's delivery fee is $18.", "B's delivered price is $106."],
  ]) assert.deepEqual(deliveredTotals(posts).totals?.map(item => item.text), ["A $113", "B $106"], JSON.stringify(posts));
  assert.deepEqual(deliveredTotals(["Supplier Acme Ltd base $95, delivery $18.", "Birch delivered $106."], "Compare the quotes of Birch and others.").totals.map(item => item.text), ["Acme $113", "Birch $106"]);
});

test("a fee without a name never goes to another report's offer", () => {
  for (const [posts, id] of [
    [["Supplier A: base price $95.", "Supplier B: $106 delivered. Free shipping."], "A"],
    [["Supplier A: base price $95.", "B base price: $88\nDelivery: $18\nB total delivered price: $106"], "A"],
    [["A base price: $95\nDelivery: $18\nA delivered: $113", "B base price: $100"], "B"],
  ]) {
    const result = deliveredTotals(posts);
    assert.deepEqual([result.totals, result.unreported], [undefined, [id]], JSON.stringify(posts));
  }
  // A bot's handle and the first word of the request name no supplier.
  assert.equal(deliveredTotals(["Maple delivered $60.", "Refurbished delivered $50."], "Refurbished is fine. @Maple compare the quotes.").totals, undefined);
});

test("an unknown fee is quoted unless a report may have answered it", () => {
  const open = (...posts) => deliveredTotals(posts).open?.map(item => item.text) ?? [];
  assert.deepEqual(open("A delivery unknown. A base USD 95.", "B delivered $106, great value."), ["A delivery unknown"]);
  assert.deepEqual(open({ handle: "Maple", previous: "A delivery unknown. A base USD 95.", message: "A confirmed USD 18." }, "B delivered $106."), []);
  assert.deepEqual(open("A delivery unknown. A base USD 95.", "B delivered $106. The other one adds $18."), []);
  for (const message of ["Free.", "No charge at all."]) {
    assert.deepEqual(open({ handle: "Maple", previous: "A delivery unknown. A base USD 95.", message }, "B delivered $106."), [], message);
  }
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

test("only a whole sentence that says something is open is quoted as open", () => {
  const open = message => {
    const request = "Check the approval for the rollout.";
    const board = { text: request, checks: planChecks(request), evidence: new Map(), requests: new Map() };
    recordReport(board, { id: "a", handle: "A" }, { findings: [], gaps: [] }, { status: "complete", message });
    return assessBoard(board).approval.open.map(item => item.text);
  };
  for (const text of ["Approval is pending.", "Approval from Lee is still missing", "Lee's sign-off: outstanding.", "The approval is not yet confirmed.", "Waiting for approval."]) {
    assert.deepEqual(open("Checked. " + text), [text]);
  }
  for (const text of ["Approval is no longer pending.", "No approval is missing.", "Approval was pending.", "Is approval pending?", "Nothing about approval is unknown.",
    "If approval is missing, stop.", "Dana approved it although Bo's address is unknown to us.", "Dana approved it after the form was missing.", "The room is unknown."]) assert.deepEqual(open(text), [], text);
});
