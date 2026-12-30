// A short, human-reviewed procedure. These fields are the entire portable
// checklist. They contain no addresses, invitations or permission flags.
export const PROCEDURE_FIELDS = Object.freeze([
  ["trigger", "When to use it (a phrase from the task)", 80],
  ["inputs", "Required inputs", 320],
  ["steps", "Steps", 600],
  ["output", "Expected output", 240],
  ["verify", "How to verify the result", 320],
  ["fallback", "If a check fails", 240],
]);

export function procedureDraft(fields, delivery) {
  if (delivery) return {
    trigger: "supplier quotes",
    inputs: "Current quotes for the same quantity, date and currency, including mandatory delivery terms.",
    steps: "Match each supplier’s base price to its delivery terms. Add mandatory charges once. Compare delivered totals.",
    output: "Show the calculation for each offer and identify the lowest delivered price or tie.",
    verify: "Check quantities, currency, dates and sources. Recalculate each total and check the winner.",
    fallback: "Ask the source for missing or conflicting terms. If unresolved, list the gaps and leave the choice open.",
  };
  return {
    trigger: fields.name, inputs: fields.inputs,
    steps: "Confirm the scope and inputs. Collect the assigned contributions. Compare the findings and resolve disagreements.",
    output: fields.output, verify: fields.verify, fallback: fields.failure,
  };
}

export function checklistText(fields) {
  return PROCEDURE_FIELDS.slice(1).map(([key, label]) => label + "\n" + fields[key]).join("\n\n");
}

// A repeat request is an explicit gesture. A coincidental word, a changed
// objective or two workflows matching the same request is not enough.
const words = text => " " + text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
export function requestsProcedure(text) {
  // A quoted example, including a line pasted by a draft action, is
  // not a request. Keep a placeholder so “Use ‘Name’ workflow” works.
  text = text.replace(/^[ \t]*[>|].*$/gm, "").replace(/“[^“”\n]*”|"[^"\n]*"|\x60[^\x60\n]*\x60/g, "reference");
  return /\b(?:the way we did last time|as (?:before|last time|usual)|same (?:procedure|workflow|checks)|(?:reuse|repeat) (?:our |the |my )?(?:previous |last )?(?:workflow|procedure)|use (?:the |my |our )?[^.!?]{1,80} (?:workflow|procedure))\b/i.test(text) &&
    !/\b(?:alone|instead|except|excluding|ignore|skip|without|only|don['’]t|do not|different|change|new instructions?)\b/i.test(text);
}

export function repeatProcedure(text, plans) {
  if (!requestsProcedure(text)) return null;
  const request = words(text);
  const matches = plans.filter(plan => plan.procedure && (request.includes(words(plan.procedure.trigger)) || request.includes(words(plan.name))));
  return matches.length === 1 ? matches[0] : null;
}
