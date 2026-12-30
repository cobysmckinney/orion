import test from "node:test";
import assert from "node:assert/strict";
import { compareDelivery, deliveredTotals, reportsWinner } from "../src/agent/quote-comparison.js";
import { approvalIn } from "../src/agent/reported-approval.js";
import { datesIn, sameDate } from "../src/agent/reported-dates.js";
import { assessBoard, checkBoardAnswer, planChecks, recordReport } from "../src/agent/board-checks.js";

test("only comparable delivered amounts support a winner, including fees provided separately", () => {
  for (const posts of [
    ["A base USD 95, B delivered USD 106.", "A delivery USD 18."],
    ["A delivery USD 18.", "A base USD 95, B delivered USD 106."],
    ["Supplier A: $95 plus a mandatory $18 delivery fee.", "Supplier B: $106 delivered."],
    ["A: $95 + $18 shipping. B: $106 including delivery."],
    ["A: $95.", "Mandatory shipping fee $18.", "B: $106 delivered."],
  ]) {
    const result = deliveredTotals(posts);
    assert.equal(result.winners[0].id, "B", JSON.stringify(posts));
    assert.match(result.summary, /\$95 \+ \$18 = \$113/);
    assert.ok(reportsWinner("B wins. A $113, B $106.", result));
    for (const wrong of ["A wins. A $113, B $106.", "B wins. A $95, B $106.", "B wins. A $106, B $113.", "A wins. B wins. A $113, B $106."]) {
      assert.ok(!reportsWinner(wrong, result), wrong);
    }
  }
  const prices = deliveredTotals(["Maple: £45.50 plus £8 delivery.", "Cedar: £53 delivered."]);
  assert.match(prices.summary, /£53\.50/);
  assert.ok(reportsWinner("Cedar is cheaper at £53. Maple is £53.50.", prices));
  const tied = deliveredTotals(["A base €99.05", "A shipping €0.95", "B delivered €100.00"]);
  assert.ok(reportsWinner("Both cost €100. Tie.", tied));
  assert.ok(!reportsWinner("Choose B for €100.", tied));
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
    ["A $95 delivered for 10 units.", "B $106 delivered for 20 units."],
    ["A $95 delivered valid through 2026-05-15.", "B $106 delivered valid through 2026-03-15."],
  ]) {
    const result = deliveredTotals(posts);
    assert.ok(result.gap, JSON.stringify(posts));
    assert.equal(result.winners, undefined);
  }
  for (const text of ["Compare supplier quotes for pickup only.", "Compare bids but ignore delivery fees.",
    "Which offer is fastest?", "Prepare an invoice.", "Check the vendor quote date for the widget price.",
    "Compare vendor policies.", "Compare quote dates."]) {
    assert.equal(compareDelivery(text), false, text);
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
  assert.match(checkBoardAnswer(board, turn, "Red. All verified."), /disagree/);
  assert.equal(turn.current.helpersPartial, true);
  assert.equal(board.checked, undefined);
  report("B", "Red");
  assert.deepEqual(assessBoard(board).gaps, []);
  assert.equal(checkBoardAnswer(board, turn, "Blue."), undefined);
  assert.equal(board.checked, undefined);
  assert.equal(checkBoardAnswer(board, turn, "Red."), undefined);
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
  checkBoardAnswer(board, turn, "The amount is 95.");
  assert.equal(board.checked, undefined);
  report("Maple", "https://example.invalid/second-report");
  checkBoardAnswer(board, turn, "The amount is 195.");
  assert.equal(board.checked, undefined, "a matching substring is not an answer");
  report("Maple", "https://example.invalid/second-report", true);
  assert.match(checkBoardAnswer(board, turn, "Verified 95."), /no verified source/);
  assert.equal(board.checked, undefined);
});

// The same two offers in many words: B, or Bolt, is cheaper once delivery is added.
const NAMED = ["Acme: $95 base. Bolt: $106 delivered.", "Acme delivery $18."];
const LETTERS = ["A base USD 95, B delivered USD 106.", "A delivery USD 18."];
function checkedAnswer(request, posts, answer) {
  const board = { text: request, checks: planChecks(request), evidence: new Map(), requests: new Map() };
  posts.forEach((message, i) => recordReport(board, { id: "bot" + i, handle: "Bot" + i }, { findings: [], gaps: [] }, { status: "complete", message }));
  return checkBoardAnswer(board, { current: {}, replyRecord: {}, history: [] }, answer);
}
const QUOTES = "Compare the supplier quotes, including delivery, and tell me which is cheaper.";
const RIGHT_NAMED = [
  "Bolt is cheaper overall.",
  "Bolt, by $7.",
  "Bolt comes out $7 ahead at $106 delivered; Acme ends up at $113.",
  "Acme's sticker price is $95, but the mandatory $18 fee brings it to $113, so Bolt at $106 is the better buy.",
  "Although Acme quoted $95, Bolt's $106 includes delivery and is lower than Acme's $113.",
  "You'd pay $113 with Acme and $106 with Bolt, so I'd go with Bolt.",
  "Go with Bolt rather than Acme: $106 vs $113.",
  "Acme is not cheaper: its total is $113 versus Bolt's $106.",
  "Cheapest: Bolt ($106). Runner-up: Acme ($113).",
  "Acme $113 > Bolt $106. Pick Bolt.",
  "Acme would be cheaper without delivery, but Bolt wins with it: $106 against $113.",
  "1. Bolt – $106 delivered\n2. Acme – $113 ($95 + $18)\n\nBolt is the winner.",
  "**Winner: Bolt** at $106.\n\nAcme's lower base price of $95 is offset by its $18 delivery charge ($113 total).",
  "Bolt beats Acme by $7 ($106 vs $113).",
  "Acme costs more once delivery is counted ($113), so choose Bolt ($106).",
  "Neither includes tax. Bolt is cheaper at $106; Acme is $113.",
  "Don't choose Acme: it's $113 delivered. Bolt is $106.",
  "If delivery were free, Acme would win at $95. It isn't, so Bolt wins at $106.",
  "Bolt is the less expensive option, with Acme $7 higher.",
  "Acme: $95.00 + $18.00 = $113.00\nBolt: $106.00\nSavings with Bolt: $7.00",
  "I recommend Bolt over Acme.",
  "Bolt has the lowest total ($106).",
  "Acme is dearer by $7.",
  "Of the two, Bolt is the cheaper one.",
  "Acme quoted the lower base price ($95), Bolt the lower total ($106).",
  "Even though Acme starts at $95, it costs $113 with delivery. Bolt stays at $106 and is cheaper.",
  "Bolt $106 < Acme $113.",
  "Result: Bolt is $7 cheaper than Acme.",
  "Bolt’s quote is lower. Acme’s total is $113.",
  "The winner is Bolt, not Acme.",
  "Acme isn't the best deal, Bolt is.",
  "Bolt: $106 (cheapest)\nAcme: $113",
  "| | Acme | Bolt |\n|---|---|---|\n| Base | $95 | $106 |\n| Delivery | $18 | $0 |\n| Total | $113 | $106 |\n\nBolt is cheaper.",
  "Acme charges $18 for delivery on top of $95. Bolt's $106 already includes it. Bolt is cheaper by $7.",
  "Dear Bolt team,\n\nThank you for your quote of $106, the lowest we received. Acme asked $113.\n\nRegards",
  "Bolt is cheaper. For 10 units that's $1,060 instead of $1,130.",
  "Bolt ist günstiger: 106 $ gegenüber 113 $ bei Acme.",
  "Bolt es más barato que Acme: $106 frente a $113.",
  "Acme quoted $95 and Bolt quoted $106. After delivery, Bolt wins.",
  "Acme quoted $95 and Bolt $106 delivered. Bolt is cheaper in the end.",
  "Bolt is cheaper.\n\nHi Bolt,\n\nYour offer of $106 was the best. Acme's was not better.\n\nBest,\nCoby",
  "Bolt wins on price.\n\nDear Bolt, another company offered $113, so we'd like to order from you at $106.",
  "Bolt is cheaper. A cheaper plan would be to collect it from Acme ourselves for $95.",
  "Acme is more expensive in the end.",
  "Between them, Acme is the pricier option: $113.",
  "Bolt is the cheaper supplier: $106 against $113.",
  "Bolt is $106 all in, Acme $113 all in; choose Bolt.",
  "Bolt offers the better deal.",
  "If you can collect it yourself, Acme is cheaper at $95; delivered, Bolt is cheaper at $106.",
  "Bolt at $106 undercuts Acme at $113.",
  "Acme loses on delivery.",
  "Acme isn't worth it: $113. Go for Bolt.",
  "Recommendation: Bolt ($106 delivered). Acme's quote of $95 excludes an $18 delivery fee.",
  "With delivery, Acme is no longer the cheapest; Bolt is.",
  "Bolt is cheaper even though Acme's list price is lower.",
  "Bolt's total of $106 is lower than Acme's total of $113.",
  "Total cost: Acme $113, Bolt $106. Bolt is the lowest.",
  "Bolt is cheaper than Acme; its price already has delivery in it.",
  "The cheaper supplier is Bolt, and I drafted this email to them: 'Hello, we accept your offer.'",
  "Bolt is $106, which is less than Acme's $113.",
  "Acme's $113 is higher than Bolt's $106.",
  "Bolt is the right pick. Acme needs $18 more for delivery.",
];
const WRONG_NAMED = [
  "Acme is cheaper overall.",
  "Acme, by $11.",
  "Go with Acme at $95.",
  "Pick Acme over Bolt.",
  "Bolt is dearer than Acme.",
  "The winner is Acme.",
  "Acme $95, Bolt $106. Acme wins.",
  "Acme has the lowest total at $95.",
  "Cheapest: Acme ($95).",
  "Bolt costs $11 more than Acme.",
  "Acme beats Bolt.",
  "Bolt loses: $106 against $95.",
  "I recommend Acme.",
  "| Acme | $95 |\n| Bolt | $106 |\n\nAcme is cheapest.",
  "Bolt is not the cheapest.",
  "Acme's total is $95. Bolt's total is $106.",
  "Bolt's total is $120. Bolt is cheaper.",
  "Acme saves $11.",
  "The best price comes from Acme.",
  "Acme is the better buy.",
  "Acme costs $95 delivered and Bolt $106 delivered.",
  "Acme is cheaper with delivery included.",
  "Acme's total is $95 with delivery. Bolt is $106.",
  "The better deal is Acme.",
  "Order from Acme.",
  "Acme is $11 cheaper than Bolt.",
  "Bolt is pricier.",
  "Acme $95 (cheapest)\nBolt $106",
  "Lowest delivered price: Acme at $95.",
];
const RIGHT_LETTERS = [
  "A delivery fee of $18 makes A cost $113, so B is cheaper at $106.",
  "A comparison of both: A $113, B $106. B wins.",
  "A bit surprising, but B is cheaper: A's total is $113.",
  "Option B is best at $106; option A is $113.",
  "I'd choose supplier B.",
  "Both are fine, but B is $7 less.",
];
const WRONG_LETTERS = [
  "Supplier A is cheaper.",
  "I'd choose A.",
  "A is a better deal at $95.",
  "A.",
  "Use A, it is the lowest.",
];
test("a right comparison is left alone in any of these wordings", () => {
  const changed = [[NAMED, RIGHT_NAMED], [LETTERS, RIGHT_LETTERS]].flatMap(([posts, answers]) =>
    answers.filter(answer => checkedAnswer(QUOTES, posts, answer) !== undefined));
  assert.deepEqual(changed, []);
});

test("a wrong comparison is caught in any of these wordings", () => {
  const missed = [[NAMED, WRONG_NAMED], [LETTERS, WRONG_LETTERS]].flatMap(([posts, answers]) => answers.filter(answer => {
    const result = checkedAnswer(QUOTES, posts, answer) ?? "";
    return !/\$95 \+ \$18 = \$113/.test(result) || !result.startsWith("Correction: ") && result.includes(answer);
  }));
  assert.deepEqual(missed, []);
});

test("a check that cannot tell adds the figures after the whole answer", () => {
  for (const answer of ["The difference is $7 in Bolt's favour.", "Acme only looks cheaper. Bolt is.", "I checked both. Bolt.",
    "The comparison is in quotes.xlsx, and the email is below.\n\nHello, thank you for your offer."]) {
    assert.match(checkedAnswer(QUOTES, NAMED, answer), new RegExp("^" + RegExp.escape(answer) + "\\n\\nNote: Reported delivered totals: "));
  }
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

test("approval is read as given, open, not needed or only mentioned", () => {
  for (const [text, ...expected] of [
    ["Dana gave approval on Monday.", "given"], ["The request form shows approval from Dana.", "given"], ["Dana has approved the travel request.", "given"],
    ["Signed off by Dana.", "given"], ["Dana gave the go-ahead.", "given"], ["Approval was received on Friday.", "given"], ["It has Dana's sign-off.", "given"],
    ["It is not approved.", "open"], ["Dana hasn't approved it.", "open"], ["Approval is pending.", "open"], ["Nobody has signed it off.", "open"],
    ["The request was refused approval.", "open"], ["Dana still has to approve it.", "open"], ["It needs Dana's approval.", "open"],
    ["No approval is needed.", "unneeded"], ["The banner doesn't need approval.", "unneeded"], ["Approval isn't required.", "unneeded"],
    ["You can publish without approval.", "unneeded"], ["The approval form is in the folder.", "mentioned"], ["Is it approved?"], ["The page is ready."],
  ]) assert.deepEqual([...approvalIn(text)], expected, text);
});
