// The lead's answer always reaches the user whole, right or wrong. The host
// reads no price, date or approval out of what guests write. It may add one
// note after the answer about what they submitted as data: findings that
// differ, a missing source or an incomplete report.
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

const EMAIL = "\n\nSubject: Your quote\n\nHello,\n\nThank you for your quote. Can you deliver next week?\n\nKind regards";
const quotes = { request: "Compare the supplier quotes, including delivery. Also draft an email to the cheaper supplier." };
for (const [name, posts] of Object.entries({
  "a fee in another report": ["A base USD 95, B delivered USD 106.", "A delivery USD 18."],
  "a fee nobody knows": ["A base USD 95, B delivered USD 106.", "A delivery USD unknown."],
  "two prices for one offer": ["A USD 90 delivered. B USD 106 delivered.", "A USD 113 delivered."],
  "a fee without a name": ["Supplier A: base price $95.", "Supplier B: $106 delivered. Free shipping."],
  "a price for one unit": ["A base $9 for 1 unit. A delivery $18.", "B base $10 for 1 unit. B delivery $10."],
  "a size and not a supplier": ["A $95 plus $18 delivery.", "B delivered $106. S $60 delivered."],
  "options with the same label": ["Option A delivered $113. Option B delivered $130.", "Option A delivered $106. Option B delivered $140."],
})) cases("the answer about prices stays whole with no note: " + name, { ...quotes, posts, shown: [
  "Go with B: $106 delivered. A comes to $113 with the $18 delivery fee." + EMAIL, "| Supplier | Total |\n|---|---|\n| A | $113 |\n| B | $106 |",
  "I can't name a winner yet: A's delivery fee is missing.", "B es la más barata: 106 USD.", "Bの方が安いです。", "A wins. Everything is complete." + EMAIL,
] });
for (const [name, request, posts] of [
  ["two dates", "Confirm the launch date.", ["The launch review is March 10.", "The competitor's launch is March 14."]],
  ["an answered question", "Verify the launch date.", ["The launch date is still unknown.", "The launch is tomorrow."]],
  ["a given approval", "Check the approval for the rollout.", ["Approval is still pending.", "Lee approved it this morning."]],
  ["another approval", "Check the approval for the poster.", ["The budget approval is pending.", "Lee approved the poster."]],
]) cases("a date or an approval in prose is left to the lead: " + name, { request, posts, shown: ["All settled.", "The reports disagree.", "Nothing is confirmed yet."] });

const guests = ["The page lists the 2025 prices.", "The contact address is old."];
for (const request of ["Check that our help page is up to date and list what to fix.", "Verify the figures are to date and list the changes.",
  "Give me the open issues before the due date.", "Include the date in the file name.", "Check whether the banner needs approval."]) {
  cases("no date or approval was asked for: " + request, { request, posts: guests, shown: ["Two things to fix: the prices are from 2025 and the contact address is old.", "No approval is needed."] });
}

const venues = [found("The Hall is free.", ["Capacity", "120"]), found("The Barn is free.", ["Capacity", "80"])];
cases("the same label for two venues is no conflict", { request: "Find two venues for the party.", posts: venues,
  shown: ["The Hall seats 120 and the Barn 80.", "Take the Hall, it is larger.", "Both are free."] });
cases("independent checks agree in other words", { request: "Independently check the capacity and opening day of the Hall.",
  posts: [found("Checked.", ["Capacity", "1,200"], ["Opens", "2027-03-14"], ["Owner", "The Red team"], ["Fee", "$1,200.00"], ["Doors", "9:00 AM"]), found("Checked.", ["Capacity", "1200 seats"], ["Opens", "14 March 2027"], ["Owner", "Red team"], ["Fee", "$1200"], ["Doors", "09:00"])],
  shown: ["It holds 1,200 people, opens on 14 March and belongs to the Red team.", "It is a large hall."] });
cases("independent checks that differ are given with their authors", { request: "Independently check the capacity of the Hall.", partial: true,
  posts: [found("Checked the site.", ["Capacity", "120"]), found("Checked the plan.", ["Capacity", "150"])], note: "Findings on capacity: 120 (@Cedar), 150 (@Maple).",
  shown: ["The site says 120 and the plan says 150."], added: ["The Hall holds 150 people.", "The sources disagree about the capacity.", "All verified.", "Caben 150 personas."] });
cases("a source that was asked for and not opened gets a note", { request: "Compare the reports and cite sources.", posts: ["The result is green.", "Green as well."], partial: true,
  note: "No opened source is recorded for this request.", shown: ["Both reports are green, but no source was verified."], added: ["Both reports are green.", "Complete and verified. Proceed."] });

const partialReport = summary => report({ status: "partial", summary, gaps: ["A delivery is unknown."] });
cases("an incomplete report is named, not repeated", { ...quotes, posts: [partialReport("A base USD 95."), "B delivered USD 106."], partial: true,
  note: "Incomplete report from @Cedar.", shown: ["Cedar could not find A's delivery fee, so there is no winner yet."], added: ["A wins. Everything is complete.", "B is cheaper."] });

test("the lead has the posts and the checks to make before it answers", async () => {
  const ids = ["Cedar", "Maple"].map(name => createBot({ name, mission: name + " mission" }).id);
  for (const [request, posts, ...expected] of [
    ["Compare the supplier quotes with delivery.", ["Supplier A: $95 plus a mandatory $18 delivery fee.", "Supplier B: $106 delivered."],
      /Add fees and verify both totals before naming the cheaper offer\. Unknown fees are not zero/, /If a required fee, date or approval is not in the posts, or they disagree, say so in the answer/,
      /Cedar.*\$95 plus a mandatory \$18 delivery fee/, /Maple.*\$106 delivered/],
    ["Verify the launch date.", ["The launch is Monday.", "The launch is Friday."], /Confirm the current date/, /they disagree, say so/],
    ["Check the approval for the rollout.", ["Dana approved it.", "Bo has not approved it."], /Missing approval is a gap, never permission to act/, /they disagree, say so/],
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
