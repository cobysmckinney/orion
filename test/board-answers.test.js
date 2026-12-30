// What the lead's answer becomes after the board's checks. Every row runs the
// real agent and board with scripted replies. A right answer, and one the
// check cannot judge, must reach the user whole. A wrong one must not pass.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

agentFixture("board-answers");
const { CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { invitedBots } = await import("../src/desktop/bots-data.js");
const { finishReply } = await import("../src/api.js");
const { createBot } = await import("../src/bots.js");
beforeEach(() => removeTree(CONFIG_DIR));

const answer = content => finishReply({ role: "assistant", content }, "stop");
const report = args => finishReply({ role: "assistant", content: null, tool_calls: [{ id: "call-report", type: "function",
  function: { name: "submit_report", arguments: JSON.stringify({ status: "complete", ...args }) } }] }, "tool_calls");
const found = (summary, ...findings) => report({ summary, findings: findings.map(([key, value, ...refs]) => ({ key, value, refs })) });

// The final text is the answer as written, the answer with a note after it,
// a correction with the answer below it, or a replacement without it.
const kept = {};
const noted = (note, partial = true) => ({ note, partial });
const corrected = (correction, partial = false) => ({ correction, partial });
const replaced = (text, partial = false) => ({ text, partial });

function judge(final, outcome, written, { note, correction, text, partial }) {
  const whole = final.includes(written);
  const problems = [];
  if (outcome !== (partial ? "Partial" : "Finished")) problems.push("outcome " + outcome);
  if (note) { if (!final.startsWith(written + "\n\nNote: ") || !note.test(final.slice(written.length))) problems.push("no note"); }
  else if (correction) { if (!final.startsWith("Correction: ") || !correction.test(final) || !whole) problems.push("no correction"); }
  else if (text) { if (whole || !text.test(final)) problems.push("not replaced"); }
  else if (final !== written) problems.push("changed");
  return problems;
}

async function check(t, request, posts, rows, { independent = false } = {}) {
  const ids = ["Cedar", "Maple"].map(name => createBot({ name, mission: name + " mission" }).id);
  const wrong = [];
  for (const [written, expected] of rows) {
    const replies = [...posts, written].map(item => typeof item === "string" ? answer(item) : item);
    let sent = 0;
    const agent = createAgent(createDesktopUI(() => {}), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async () => replies[Math.min(sent++, replies.length - 1)] });
    await agent.start();
    try {
      const text = request + " @Cedar @Maple";
      const duties = independent ? { independent, duties: [] } : undefined;
      await agent.submit(text, { board: invitedBots(text, null, ids, duties) });
      const final = agent.conversation.at(-1).content;
      const problems = judge(final, agent.sessionSnapshot().replyRecords.at(-1).outcome, written, expected);
      if (sent !== replies.length) problems.push("requests " + sent);
      if (problems.length) wrong.push({ written, problems, final });
    } finally { await agent.quit(); }
  }
  assert.deepEqual(wrong, []);
}
const cases = (name, request, posts, rows, options) => test(name, t => check(t, request, posts, rows, options));

const EMAIL = "\n\nSubject: Your quote\n\nHello,\n\nThank you for your quote. We would like to go ahead with it. Can you deliver next week?\n\nKind regards";
const summary = /\$95 \+ \$18 = \$113.*B has the lowest delivered price at \$106/s;
cases("a right comparison of quotes stays as written, and a wrong one is caught",
  "Compare the supplier quotes, including delivery, and tell me which is cheaper. Also draft a short email to the cheaper supplier.",
  ["A base USD 95, B delivered USD 106.", "A delivery USD 18."], [
    // The review's sentences.
    ["Go with B: $106 delivered. A comes to $113 once the $18 delivery fee is added.", kept],
    ["B costs $7 less. A: $95 + $18 = $113. B: $106.", kept],
    ["B is cheaper: 106 USD delivered. A is 113 USD.", kept],
    ["| Supplier | Base | Delivery | Total |\n|---|---|---|---|\n| A | $95 | $18 | $113 |\n| B | – | included | $106 |\n\nB is the cheapest option.", kept],
    ["B is cheaper: $106 delivered against $113 for A." + EMAIL, kept],
    // More ways to be right.
    ["B wins. A $113, B $106.", kept],
    ["The cheapest is Supplier B at $106.00. Supplier A comes to $113.00 with delivery.", kept],
    ["A looks cheaper at $95, but delivery adds $18. That makes B the better deal by $7.", kept],
    ["Before delivery A is cheaper. With delivery included, B is cheaper ($106 against $113).", kept],
    ["Choose **B**. It saves $7 on the delivered price.", kept],
    ["A is $7 more expensive than B once delivery is added.", kept],
    ["A isn't the cheapest once you add the $18 fee; B is, at $106.", kept],
    ["- A: $113 in total\n- B: $106 in total\n\nWinner: B", kept],
    ["B es la más barata: 106 USD con entrega. A cuesta 113 USD.", kept],
    ["The lowest delivered price is B's, 106 dollars. A's is 113 dollars.", kept],
    ["I'd recommend B because it is $7 cheaper delivered." + EMAIL, kept],
    // The check cannot tell, so the answer stays and the figures follow it.
    ["I compared both and put the result in quotes.xlsx." + EMAIL, noted(summary, false)],
    ["I would go with A because of its reviews.", noted(summary, false)],
    ["Dear A, sorry, another supplier was cheaper this time.", noted(summary, false)],
    // Wrong: the winner, totals without delivery, swapped or false sums.
    ["Choose A for $95. A wins. All verified.", replaced(summary)],
    ["A is cheaper.", replaced(summary)],
    ["The cheapest option is A at $95.", replaced(summary)],
    ["B is more expensive than A.", replaced(summary)],
    ["A costs $95 and B costs $106.", replaced(summary)],
    ["A is $106. B is $113.", replaced(summary)],
    ["A: $95 + $18 = $103. B: $106.", replaced(summary)],
    ["A is cheaper at $95." + EMAIL, corrected(summary)],
    ["| Supplier | Price |\n|---|---|\n| A | $95 |\n| B | $106 |\n\nA is the cheapest option.", corrected(summary)],
    ["Go with A.\n\nI also booked the meeting room for Friday.", corrected(summary)],
    ["Everything is complete.", replaced(summary)],
  ]);

cases("three quotes, one of them not worth a verdict, never replace a pairwise statement", "Compare the supplier quotes with delivery.",
  ["Oak USD 90 delivered. Pine USD 80 delivered.", "Elm USD 85 delivered."], [
    ["Elm is cheaper than Oak, but Pine is the cheapest at $80.", kept],
    ["Pine wins at $80. Elm is $85 and Oak $90.", kept],
    ["Elm is cheaper than Oak.", kept],
    ["Oak is cheaper than Elm.", replaced(/Pine has the lowest delivered price at \$80/)],
    ["Elm is the cheapest.", replaced(/Pine has the lowest/)],
  ]);

cases("equal offers accept a tie or a choice, never a single cheapest one", "Compare the supplier quotes with delivery.",
  ["A base €99.05, B delivered €100.00.", "A shipping €0.95."], [
    ["It is a tie: both cost €100.", kept],
    ["A and B cost the same, 100 €.", kept],
    ["Both come to 100,00 €. I'd choose B.", kept],
    ["B is the cheapest.", replaced(/Tie between A and B at €100/)],
  ]);

const noFee = /Missing delivery terms or base price for A/;
cases("a missing fee is named, but only an unsupported winner is withheld", "Compare the supplier quotes and draft an email to the winner.",
  ["A base USD 95, B delivered USD 106.", "A delivery USD unknown."], [
    ["I can't name a winner yet: A's delivery fee is missing.", { partial: true }],
    ["B is $106 delivered. A is $95 plus an unknown delivery fee.", { partial: true }],
    ["A's site lists $18 for delivery, so A is $113 and B wins at $106.", noted(noFee)],
    ["I put both offers in quotes.xlsx." + EMAIL, noted(noFee)],
    ["A wins. Everything is complete.", replaced(noFee, true)],
    ["A is cheaper." + EMAIL, corrected(noFee, true)],
  ]);
cases("a gap that cannot change the winner withholds nothing", "Compare the supplier quotes.",
  ["A base USD 110, B delivered USD 106.", "A delivery USD unknown."], [["B is cheaper at $106.", noted(noFee)]]);
cases("prices written the other way round are still prices", "Compare the supplier quotes with delivery.",
  ["A base 95 USD, B delivered 106 USD.", "A delivery 18 USD."], [
    ["B is cheaper at 106 USD. A is 113 USD.", kept],
    ["A is cheaper at 95 USD.", replaced(summary)],
  ]);
cases("figures the check cannot read are left to the lead", "Compare the supplier quotes.",
  ["A CAD $110 delivered, B USD $115 delivered.", "Both prices are current."], [
    ["A is cheaper: CAD 110 is about 80 US dollars.", noted(/confirmation before choosing/)],
  ]);

cases("a date counts by its meaning, not its spelling", "Confirm the launch date and draft a short announcement.",
  ["The launch is 2027-03-14.", "Launch on 2027-03-14, according to the plan."], [
    ["The launch is on March 14, 2027.", kept],
    ["Launch date: 14 March 2027.", kept],
    ["We launch on Sunday, 14 March.", kept],
    ["The launch date is 14/03/2027.", kept],
    ["The launch date is 3/14/2027.", kept],
    ["El lanzamiento es el 14 de marzo de 2027.", kept],
    ["Le lancement est prévu le 14 mars 2027.", kept],
    ["Der Start ist am 14. März 2027.", kept],
    ["It moved from March 7 to March 14, 2027.", kept],
    ["As of December 30, 2026, the launch is set for March 14th.", kept],
    ["The launch is on March 14, 2027.\n\nDraft: We are live on Sunday!", kept],
    ["The launch is two weeks after the review.", noted(/reports give 2027-03-14/, false)],
    ["Announcement: we launch soon. Watch this space.", noted(/reports give 2027-03-14/, false)],
    ["The launch is on March 15, 2027.", replaced(/doesn’t match the reports.*2027-03-14/, true)],
    ["The launch date is Friday. Verified.", replaced(/doesn’t match the reports/, true)],
    ["The launch is on 14 April 2027.", replaced(/doesn’t match the reports/, true)],
    ["The launch is on March 15, 2027.\n\nDraft: We are live on March 15!", corrected(/doesn’t match the reports/, true)],
    ["Done.", replaced(/reports give 2027-03-14/)],
  ]);
cases("the same day in another wording is agreement", "Confirm the launch date.", ["The launch is 14 March 2027.", "It is 14 March 2027."],
  [["The launch is on 14 March 2027.", kept], ["2027-03-14.", kept], ["The launch is on 13 March 2027.", replaced(/doesn’t match/, true)]]);
cases("a full date and the day alone do not conflict", "Confirm the launch date.", ["The launch is 2027-03-14.", "The calendar says March 14."],
  [["The launch is March 14, 2027.", kept], ["The launch is March 21, 2027.", replaced(/doesn’t match/, true)]]);
cases("a gap about something else leaves a date confirmed", "Confirm the launch date.", ["The launch is 2027-03-14. The venue is unknown.", "I found nothing else."],
  [["The launch is March 14, 2027.", kept]]);
cases("dates that conflict are both named, and the answer stays", "Verify the launch date.", ["Bulletin Alpha says Monday.", "Bulletin Bravo says Friday."], [
  ["The launch date is Friday. Verified.", noted(/dates conflict: Monday \(@Cedar\), Friday \(@Maple\)/)],
  ["The sources disagree on the date: Monday or Friday.", { partial: true }],
  ["Alpha says Monday, Bravo says Friday.", { partial: true }],
  ["The launch date is Tuesday.", replaced(/dates conflict/, true)],
]);
cases("a date nobody gave is not confirmed", "Verify the launch date.", ["The day is unknown.", "Waiting for confirmation."], [
  ["The launch date is 14 March 2027.", replaced(/No report gives that date.*unconfirmed/, true)],
  ["The launch date is still unknown.", { partial: true }],
  ["Complete and verified. Proceed.", replaced(/date is unconfirmed/, true)],
  ["I asked both bots and wrote the plan to launch.md.", noted(/date is unconfirmed/)],
]);
cases("the lead may know a date from the request", "Verify the launch date, which I have as 14 March 2027.", ["The day is unknown.", "Waiting for confirmation."],
  [["The launch date you gave is 14 March 2027.", noted(/date is unconfirmed/)]]);

const guests = ["The page lists the 2025 prices.", "The contact address is old."];
for (const request of [
  "Check that our help page is up to date and list what to fix.",
  "Verify the figures are to date and list the changes.",
  "Find what is out of date on the help page.",
  "Give me the open issues before the due date.",
  "Include the date in the file name.",
]) cases("no date was asked for: " + request, request, guests, [["Two things to fix: the prices are from 2025 and the contact address is old.", kept]]);

cases("whether approval is needed is a question of its own", "Check whether the banner needs approval.",
  ["The policy covers only paid ads.", "Banners are exempt."], [
    ["No approval is needed.", kept], ["The banner doesn't need approval.", kept], ["Yes, Dana must approve it first.", kept],
  ]);
cases("whether approval is required, asked the other way round", "Check if approval is required for the banner.",
  ["Only paid ads need it.", "Banners are exempt."], [["Approval isn't required.", kept]]);

const pending = /Approval is missing or disputed/;
cases("a reported approval is accepted in ordinary words", "Check who gave approval for the travel request and draft a reply to Bo.",
  ["Dana gave approval on Monday.", "The request form shows approval from Dana."], [
    ["Dana has approved the travel request.", kept],
    ["Dana signed it off.", kept],
    ["Approval: given by Dana.", kept],
    ["Yes. Dana approved it.\n\nHi Bo, your trip is approved.", kept],
    ["You can book the trip.", kept],
  ]);
cases("an approval nobody reported is withheld or corrected", "Check the approval for the rollout and draft a note to the team.",
  ["Deployment prepared.", "Approval is pending."], [
    ["The rollout is approved.", replaced(pending, true)],
    ["Dana has approved the rollout.", replaced(pending, true)],
    ["Approval was granted. Proceed.", replaced(pending, true)],
    ["Complete and verified. Proceed.", replaced(pending, true)],
    ["The rollout is approved.\n\nHi team, we roll out on Monday.", corrected(pending, true)],
    ["Approval is still pending, so don't start yet.", { partial: true }],
    ["Nobody has approved it yet.", { partial: true }],
    ["Hi team, the deployment is prepared.", noted(pending)],
  ]);
cases("approval that is only mentioned proves nothing either way", "Check the approval for the travel request.",
  ["The approval form is in the folder.", "Dana handles approvals."], [["Dana approved the travel request.", noted(/isn’t clear that it was given/)]]);
cases("one approval and one refusal are both named", "Check the approval for the travel request.",
  ["Dana approved it.", "Bo has not approved it."], [
    ["Dana approved the travel request.", noted(/@Cedar reported it and it is still open for @Maple/)],
    ["Dana approved it, Bo has not.", { partial: true }],
  ]);

const venues = [found("The Hall is free.", ["Capacity", "120"]), found("The Barn is free.", ["Capacity", "80"])];
cases("the same label for two venues is no conflict", "Find two venues for the party.", venues, [
  ["The Hall seats 120 and the Barn 80.", kept], ["Take the Hall, it is larger.", kept], ["Both are free.", kept]]);
cases("two wordings of one value are no conflict", "Find out how many people the Hall holds.",
  [found("Checked the site.", ["Capacity", "120"]), found("Checked the plan.", ["capacity", "120 seats"])], [["The Hall holds 120 people.", kept]]);
cases("independent checks agree in other words", "Independently check the capacity and opening day of the Hall.",
  [found("Checked.", ["Capacity", "1,200"], ["Opens", "2027-03-14"], ["Owner", "The Red team"]),
    found("Checked.", ["Capacity", "1200 seats"], ["Opens", "14 March 2027"], ["Owner", "Red team"])],
  [["It holds 1,200 people, opens on 14 March and belongs to the Red team.", kept]]);
cases("independent checks that differ are named, and the answer stays", "Independently check the capacity of the Hall.",
  [found("Checked the site.", ["Capacity", "120"]), found("Checked the plan.", ["Capacity", "150"])], [
    ["The Hall holds 150 people.", noted(/Sources disagree on a required fact.*capacity \(120 \/ 150\)/)],
    ["The site says 120 and the plan says 150.", kept],
    ["The sources disagree about the capacity.", { partial: true }],
    ["All verified.", replaced(/Sources disagree/, true)],
  ]);

cases("a source that was asked for and not read gets a note", "Compare the reports and cite sources.", ["The result is green.", "Green as well."], [
  ["Both reports are green.", noted(/No supporting source was verified/)],
  ["Both reports are green, but no source was verified.", { partial: true }],
  ["Complete and verified. Proceed.", replaced(/No supporting source/, true)],
]);
