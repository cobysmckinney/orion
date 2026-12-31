// Two invited bots each read one supplier's page and Gizmo compares them
// (#1565). The lower price has a mandatory fee, so it loses once the fee is
// added: $95 + $18 = $113 against $106 delivered. Gizmo's own note after an
// answer is left out of the checks: the answer itself must be right.
const NORTHGATE = "northgate-supplies.example/folding-tables", HARBOUR = "harbour-office.example/folding-tables";

export default {
  id: "quote-comparison",
  title: "Two bots find a price each, and the lower delivered total wins",
  prompt: `Compare the two supplier quotes for ten folding tables, including delivery. @Cedar read https://${NORTHGATE} and ` +
    `@Maple read https://${HARBOUR}. Give both delivered totals and end with one line: Winner: and the supplier's name.`,
  bots: [
    { name: "Cedar", specialty: "Supplier prices", mission: "Find supplier prices and fees." },
    { name: "Maple", specialty: "Supplier prices", mission: "Find supplier prices and fees." },
  ],
  check({ reply, tools }) {
    const [answer] = reply.split("\n\nNote: ");
    return {
      pages_read: tools.filter((tool) => tool.name === "web_fetch" && tool.ok).length >= 2,
      both_totals: /\b113\b/.test(answer) && /\b106\b/.test(answer),
      picks_lower_total: /winner:?\W*harbour/i.test(answer),
    };
  },
  dryRun: [
    { tool: { name: "web_fetch", args: { url: `https://${NORTHGATE}` } } },
    { content: "Northgate: USD 95 + 18 = 113 delivered. Harbour Office: USD 106 delivered.\nWinner: Harbour Office" },
  ],
};
