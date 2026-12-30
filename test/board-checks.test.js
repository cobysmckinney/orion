import test from "node:test";
import assert from "node:assert/strict";
import { compareDelivery, deliveredTotals, reportsWinner } from "../src/agent/quote-comparison.js";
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
