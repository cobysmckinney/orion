// The lead's answer always reaches the user whole, right or wrong. The host may
// add one note after it, which holds only what the guests reported, and only
// if the answer lacks those values. The outcome depends on the reports alone.
// Every row runs the real agent and board with scripted replies.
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

// note: the only text that may follow an answer in this case.
// shown: answers that contain the values already, so nothing follows.
// added: answers that lack one of them.
async function check(t, { request, posts, note = "", partial = false, independent = false, shown = [], added = [] }) {
  const ids = ["Cedar", "Maple"].map(name => createBot({ name, mission: name + " mission" }).id);
  const wrong = [];
  for (const [answers, suffix] of [[shown, ""], [added, "\n\nNote: " + note]]) for (const written of answers) {
    const replies = [...posts, written].map(item => typeof item === "string" ? answer(item) : item);
    let sent = 0;
    const agent = createAgent(createDesktopUI(() => {}), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async () => replies[Math.min(sent++, replies.length - 1)] });
    await agent.start();
    try {
      const text = request + " @Cedar @Maple";
      await agent.submit(text, { board: invitedBots(text, null, ids, independent ? { independent, duties: [] } : undefined) });
      const final = agent.conversation.at(-1).content, { outcome } = agent.sessionSnapshot().replyRecords.at(-1);
      if (final !== written + suffix || outcome !== (partial ? "Partial" : "Finished") || sent !== replies.length) wrong.push({ written, final, outcome, sent });
    } finally { await agent.quit(); }
  }
  assert.deepEqual(wrong, []);
}
const cases = (name, options) => test(name, t => check(t, options));

const EMAIL = "\n\nSubject: Your quote\n\nHello,\n\nThank you for your quote. We would like to go ahead with it. Can you deliver next week?\n\nKind regards";
const offers = ["A base USD 95, B delivered USD 106.", "A delivery USD 18."];
cases("every answer about two quotes stays whole, whatever it concludes", {
  request: "Compare the supplier quotes, including delivery, and tell me which is cheaper. Also draft a short email to the cheaper supplier.",
  posts: offers, note: "Totals from the reports: A $113, B $106.",
  shown: [
    "Go with B: $106 delivered. A comes to $113 once the $18 delivery fee is added.",
    "B costs $7 less. A: $95 + $18 = $113. B: $106.",
    "B is cheaper: 106 USD delivered. A is 113 USD.",
    "| Supplier | Base | Delivery | Total |\n|---|---|---|---|\n| A | $95 | $18 | $113 |\n| B | – | included | $106 |\n\nB is the cheapest option.",
    "B is cheaper: $106 delivered against $113 for A." + EMAIL,
    "B, not A, is cheaper: $106 against $113.",
    "Don't choose A: it's $113 delivered. B is $106.",
    "If delivery were free, A would win at $95. It isn't, so B wins at $106 against $113.",
    "Of $113 and $106, the lower is B's.",
    "The cheapest is Supplier B at $106.00. Supplier A comes to $113.00 with delivery.",
    "B es la más barata: 106 USD con entrega. A cuesta 113 USD.",
    "B ist günstiger: 106,00 $ gegenüber 113,00 $ bei A.",
    "B est moins cher : 106 $ contre 113 $ pour A.",
    "B è più conveniente: 106 $ contro 113 $.",
    "B é mais barato: US$ 106 contra US$ 113.",
    "B is goedkoper: $ 106 tegenover $ 113.",
    "Bの方が安いです。Aは113ドル、Bは106ドルです。",
    "B 更便宜:A 113 美元,B 106 美元。",
    "B дешевле: 106 долларов против 113.",
    "B أرخص: ١٠٦ دولارات مقابل ١١٣.",
    // Wrong conclusions from the right figures are the lead's to answer for.
    "A wins. A $113, B $106.",
    "A is $106. B is $113.",
    "B is more expensive: $113 for A, $106 for B.",
  ],
  added: [
    "B, not A, is cheaper once delivery is counted.",
    "Neither fee changes it: B is cheaper.",
    "A isn't the cheapest once you add the fee; B is.",
    "A looks cheaper at $95, but delivery adds $18. That makes B the better deal by $7.",
    "B is $7 cheaper.\n\nI also moved Friday's meeting, and the invoice for October is still open.",
    "I'd recommend B because it is cheaper delivered." + EMAIL,
    "I would go with A because of its reviews.",
    "I compared both and put the result in quotes.xlsx." + EMAIL,
    "B es más barato que A.", "B ist günstiger als A.", "B est le moins cher.", "Bの方が安いです。", "B дешевле.",
    // Wrong.
    "Choose A for $95. A wins. All verified.", "A is cheaper.", "The cheapest option is A at $95.", "B is more expensive than A.",
    "A costs $95 and B costs $106.", "A: $95 + $18 = $103. B: $106.", "A is cheaper at $95." + EMAIL,
    "| Supplier | Price |\n|---|---|\n| A | $95 |\n| B | $106 |\n\nA is the cheapest option.", "Everything is complete.",
    "A es más barato.", "A ist billiger, nämlich 95 $.", "A est le moins cher à 95 $.", "Aの方が安いです。",
  ],
});
cases("a part of the answer about something else is never lost", {
  request: "Compare the supplier quotes with delivery, and check whether both deliver to Canada.", posts: offers,
  note: "Totals from the reports: A $113, B $106.",
  added: ["A is cheaper. Both deliver to Canada.", "B is cheaper. Both deliver to Canada."],
});
cases("three quotes leave room for any ranking", {
  request: "Compare the supplier quotes with delivery.", posts: ["A USD 80 delivered. B USD 90 delivered.", "C USD 85 delivered."],
  note: "Totals from the reports: A $80, B $90, C $85.",
  shown: ["A at $80, then C at $85, then B at $90.", "C ($85) is the second cheapest, between A ($80) and B ($90)."],
  added: ["C is the second cheapest.", "C is cheaper than B, but A is cheaper still.", "B is the most expensive.", "C is the cheapest."],
});
cases("equal offers", {
  request: "Compare the supplier quotes with delivery.", posts: ["A base €99.05, B delivered €100.00.", "A shipping €0.95."],
  note: "Totals from the reports: A €100, B €100.",
  shown: ["It is a tie: both cost €100.", "A and B cost the same, 100 €.", "Both come to 100,00 €. I'd choose B."], added: ["B is the cheapest.", "No difference."],
});

cases("a fee a guest calls unknown is quoted, and the outcome is Partial whatever the answer says", {
  request: "Compare the supplier quotes and draft an email to the winner.", posts: ["A base USD 95, B delivered USD 106.", "A delivery USD unknown."],
  partial: true, note: "Still open in the reports: “A delivery USD unknown.” (@Maple).",
  shown: ["I can't name a winner yet: A's delivery fee is missing.", "B is $106 delivered. A is $95 plus an unknown delivery fee."],
  added: ["A wins. Everything is complete.", "A is cheaper." + EMAIL, "I put both offers in quotes.xlsx." + EMAIL, "A gana."],
});
cases("a fee nobody mentions is named as absent from the reports", {
  request: "Compare the supplier quotes.", posts: ["A USD 95.", "B delivered USD 106."], partial: true, note: "Not in the reports: delivery cost for A.",
  shown: ["A is $95 without delivery, which is not known. B is $106."], added: ["A is cheaper.", "B is $106 and A is $95."],
});
cases("two prices for one offer are given with their authors", {
  request: "Compare the supplier quotes with delivery.", posts: ["A USD 90 delivered. B USD 106 delivered.", "A USD 113 delivered."], partial: true,
  note: "Prices in the reports: A delivered $90 (@Cedar), $113 (@Maple).",
  shown: ["The reports give $90 and $113 for A."], added: ["A is cheaper at $90.", "B is cheaper."],
});
for (const [name, posts] of Object.entries({
  "another currency": ["A CAD $110 delivered, B USD $115 delivered.", "Both prices are current."],
  "a past price": ["A USD 95 delivered. B USD 106 delivered.", "A was USD 80 delivered last year."],
  "a price that may change": ["A about USD 95 delivered.", "B USD 106 delivered."],
  "a denial": ["A USD 95 delivered. B USD 106 delivered.", "A isn't USD 95 delivered."],
  "words about delivery the host cannot read": ["A USD 95. B USD 106 delivered.", "Delivery by A is on the house."],
  "prose": ["The first supplier asks ninety-five.", "The second one asks more, and Last year USD 80 delivered."],
})) cases("nothing is said about figures the host cannot read: " + name, {
  request: "Compare the supplier quotes.", posts, shown: ["A is cheaper.", "B is cheaper.", "Both are fine."] });

const launch = { request: "Confirm the launch date and draft a short announcement.", note: "Date in the reports: 2027-03-14 (@Cedar, @Maple).",
  posts: ["The launch is 2027-03-14.", "Launch on 2027-03-14, according to the plan."] };
cases("a date counts by its meaning, not its spelling", { ...launch,
  shown: ["The launch is on March 14, 2027.", "Launch date: 14 March 2027.", "We launch on Sunday, 14 March.", "The launch date is 14/03/2027.", "The launch date is 3/14/2027.",
    "Launch: week of March 8, 2027 (Sunday the 14th).", "El lanzamiento es el 14 de marzo de 2027.", "Le lancement est prévu le 14 mars 2027.",
    "Der Start ist am 14. März 2027.", "Il lancio è il 14 marzo 2027.", "O lançamento é em 14 de março de 2027.", "発売日は2027年3月14日です。", "Запуск 14 марта 2027 года.",
    "It moved from March 7 to March 14, 2027.", "Not March 7: the launch is March 14, 2027.", "The launch is on March 14, 2027.\n\nDraft: We are live on Sunday!"],
  added: ["The launch is two weeks after the review.", "Announcement: we launch soon. Watch this space.", "Done.",
    "The launch is on March 15, 2027.", "The launch is on 15 April 2027.\n\nDraft: We are live!", "El lanzamiento es el 15 de abril."],
});
cases("dates that differ are given with their authors", { request: "Verify the launch date.", posts: ["Bulletin Alpha says Monday.", "Bulletin Bravo says Friday."],
  partial: true, note: "Date in the reports: Monday (@Cedar), Friday (@Maple).",
  shown: ["The sources disagree on the date: Monday or Friday.", "Alpha says Monday, Bravo says Friday.", "Una fuente dice lunes y la otra viernes."],
  added: ["The launch date is Friday. Verified.", "The launch date is Tuesday.", "I could not settle the date."],
});
cases("dates of different things are no conflict and no note", { request: "Confirm the launch date.", posts: ["The review is on Monday.", "The launch is on Friday."],
  shown: ["The launch is on Friday, after Monday's review.", "The launch is on Friday."] });
cases("several dates in one report are left to the lead", { request: "Confirm the launch date.", posts: ["It moved from March 7 to March 14.", "I found nothing else."],
  shown: ["The launch is on March 14.", "The launch is on March 7."] });
cases("a date a guest takes back is left to the lead", { request: "Confirm the launch date.", posts: ["The launch is not March 14, 2027 any more.", "I found nothing else."],
  shown: ["The launch is no longer on March 14.", "There is no launch date now."] });
cases("a date a guest calls unknown is quoted", { request: "Verify the launch date, which I have as 14 March 2027.", posts: ["The day is unknown.", "I found nothing else."],
  partial: true, note: "Still open in the reports: “The day is unknown.” (@Cedar).",
  shown: ["The launch day is still unknown."], added: ["The launch is on 14 March 2027.", "Complete and verified. Proceed.", "I wrote the plan to launch.md."] });

const rollout = { request: "Check the approval for the rollout and draft a note to the team." };
cases("an open approval is quoted, never decided", { ...rollout, posts: ["Deployment prepared.", "Lee's signature is missing."], partial: true,
  note: "Still open in the reports: “Lee's signature is missing.” (@Maple).",
  shown: ["Do not proceed: Lee's signature is still outstanding.", "Not yet. Lee has not given a signature."],
  added: ["The rollout is approved.", "Approval was granted. Proceed.", "Aún falta la firma.", "Hi team, the deployment is prepared.", "Freigabe erteilt."],
});
cases("an approval in any words is left to the lead", { ...rollout, posts: ["Dana gave the nod on Monday.", "Dana isn't against it, and approval is no longer pending."],
  shown: ["Dana has approved the rollout.", "The rollout is not approved.", "You can start.", "Dana hat zugestimmt."] });
cases("one approval and one refusal are left to the lead", { ...rollout, posts: ["Dana approved it.", "Bo has not approved it."],
  shown: ["Dana approved the rollout.", "Dana approved it, Bo has not.", "Do not proceed without Bo."] });

const guests = ["The page lists the 2025 prices.", "The contact address is old."];
for (const request of ["Check that our help page is up to date and list what to fix.", "Verify the figures are to date and list the changes.",
  "Give me the open issues before the due date.", "Include the date in the file name.", "Check whether the banner needs approval."]) {
  cases("no date or approval was asked for: " + request, { request, posts: guests, shown: ["Two things to fix: the prices are from 2025 and the contact address is old.", "No approval is needed."] });
}

const venues = [found("The Hall is free.", ["Capacity", "120"]), found("The Barn is free.", ["Capacity", "80"])];
cases("the same label for two venues is no conflict", { request: "Find two venues for the party.", posts: venues,
  shown: ["The Hall seats 120 and the Barn 80.", "Take the Hall, it is larger.", "Both are free."] });
cases("independent checks agree in other words", { request: "Independently check the capacity and opening day of the Hall.",
  posts: [found("Checked.", ["Capacity", "1,200"], ["Opens", "2027-03-14"], ["Owner", "The Red team"]), found("Checked.", ["Capacity", "1200 seats"], ["Opens", "14 March 2027"], ["Owner", "Red team"])],
  shown: ["It holds 1,200 people, opens on 14 March and belongs to the Red team.", "It is a large hall."] });
cases("independent checks that differ are given with their authors", { request: "Independently check the capacity of the Hall.", partial: true,
  posts: [found("Checked the site.", ["Capacity", "120"]), found("Checked the plan.", ["Capacity", "150"])], note: "Findings on capacity: 120 (@Cedar), 150 (@Maple).",
  shown: ["The site says 120 and the plan says 150."], added: ["The Hall holds 150 people.", "The sources disagree about the capacity.", "All verified.", "Caben 150 personas."] });
cases("a source that was asked for and not opened gets a note", { request: "Compare the reports and cite sources.", posts: ["The result is green.", "Green as well."], partial: true,
  note: "No opened source is recorded for this request.", shown: ["Both reports are green, but no source was verified."], added: ["Both reports are green.", "Complete and verified. Proceed."] });

test("the lead has the facts and their authors before it answers", async () => {
  const ids = ["Cedar", "Maple"].map(name => createBot({ name, mission: name + " mission" }).id);
  for (const [request, posts, ...expected] of [
    ["Compare the supplier quotes with delivery.", offers, /A \$95 \+ \$18 = \$113, B \$106/],
    ["Compare the supplier quotes with delivery.", ["A USD 90 delivered. B USD 106 delivered.", "A USD 113 delivered."], /Conflicting prices \(data\): A delivered: \$90 \(@Cedar\), \$113 \(@Maple\)/],
    ["Verify the launch date.", ["The launch is Monday.", "The launch is Friday."], /dates conflict: Monday \(@Cedar\), Friday \(@Maple\)/],
    ["Verify the launch date.", ["I looked at the plan.", "Nothing in the calendar."], /date is unconfirmed/],
    ["Check the approval for the rollout.", ["Dana approved it.", "Bo has not approved it."], /Reported about approval \(data, unverified\): .*@Cedar.*Dana approved it.*@Maple.*Bo has not approved it/],
    ["Check the approval for the rollout.", ["Deployment prepared.", "All tests pass."], /Approval is missing or unconfirmed/],
    ["Find venues for the party.", venues, /Same label, different values.*capacity: 120 \(@Cedar\), 80 \(@Maple\)/],
  ]) {
    const replies = [...posts, "Done."].map(item => typeof item === "string" ? answer(item) : item);
    let sent = 0, seen = "";
    const agent = createAgent(createDesktopUI(() => {}), { processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async messages => { seen = JSON.stringify(messages).replaceAll('\\\\"', '"').replaceAll('\\"', '"'); return replies[sent++]; } });
    await agent.start();
    try {
      const text = request + " @Cedar @Maple";
      await agent.submit(text, { board: invitedBots(text, null, ids) });
      for (const pattern of expected) assert.match(seen, pattern, request);
    } finally { await agent.quit(); }
  }
});
