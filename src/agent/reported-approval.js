// What a text says about an approval: given, refused or still open, not
// needed, or only mentioned. Someone may have approved in words this does not
// know, so "mentioned" shows neither that approval exists nor that it is missing.
const topic = /\b(?:approv\w*|unapproved|sign[- ]?off|sign(?:s|ed)? off|signed|green[- ]?li(?:ght|t)|go[- ]ahead|cleared|authori[sz]\w+)\b/i;
const word = "(?:approvals?|sign[- ]?offs?|go[- ]ahead|green light|authori[sz]ation)";
const unneeded = new RegExp([
  `\\bno (?:\\w+ )?${word} (?:is |are |was |were )?(?:needed|required|necessary)`,
  `(?:\\b(?:not|never)|n['’]t) (?:need|require)s?\\b[^.;]{0,30}\\b(?:${word}|to be approved)`,
  `\\b${word} (?:is|are|was|were)(?: not|n['’]t) (?:needed|required|necessary)`,
  `\\bwithout (?:needing |requiring )?(?:any )?${word}`, `\\bexempt from ${word}`, `\\bneeds no ${word}`,
].join("|"), "i");
const open = new RegExp([
  "\\bunapproved\\b", "(?:\\b(?:not|never|nobody|no one|nor)|n['’]t)\\b[^.;]{0,25}\\b(?:approved|signed|cleared|authori[sz]ed|given)",
  `\\bno (?:\\w+ )?${word}\\b`, "\\b(?:denied|rejected|refused|declined|withheld|revoked|awaiting|awaits|pending|outstanding|missing|unconfirmed|unknown|unclear|unverified|TBD)\\b",
  `\\b(?:needs?|requires?|waiting (?:for|on)|subject to|still)\\b[^.;]{0,30}\\b(?:${word}|to (?:approve|sign)|to be (?:approved|signed))`,
  `\\b${word} (?:is |was )?(?:needed|required|not)\\b`, "\\bnot (?:yet )?(?:confirmed|received|available|found|verified)\\b", "\\b(?:will|would|should|may|might|could|can|must) (?:be )?(?:approve|sign)",
].join("|"), "i");
const given = new RegExp([
  "\\b(?:approved|signed[- ]off|sign(?:s|ed) off|signed|cleared|green[- ]?lit|authori[sz]ed)\\b",
  `\\b${word}\\b[^.;]{0,30}\\b(?:received|granted|given|confirmed|obtained|recorded|in place|on file|came (?:in|through))\\b`,
  `\\b(?:gave|given|gives|got|has|have|had|received|obtained|granted|shows?|includes?|contains?|records?|lists?|confirms?|confirmed|with)\\b[^.;]{0,30}\\b${word}\\b`,
  `\\b${word} (?:from|by|:)`,
].join("|"), "i");

function readClause(clause) {
  if (!topic.test(clause)) return null;
  if (unneeded.test(clause)) return "unneeded";
  if (open.test(clause)) return "open";
  return given.test(clause) ? "given" : "mentioned";
}

// Returns a set of the four readings. Questions claim nothing.
export function approvalIn(text) {
  const found = new Set();
  for (const sentence of String(text ?? "").replace(/[*_]/g, "").replace(/[^\S\n]+/g, " ").replace(/\n\s*/g, "\n").split(/(?<=[.!?])\s+|[;\n|]+/)) {
    if (/\?\s*$/.test(sentence)) continue;
    // "Dana approved it, Bo has not" leaves the verb out the second time.
    if (topic.test(sentence) && /[, ](?:has|have|did|is|was|does)(?:n['’]t| not)(?: yet)?[.!]?\s*$/i.test(sentence)) found.add("open");
    for (const clause of sentence.split(/,\s+|\s+(?:but|while|although|though|and)\s+/i)) {
      const reading = readClause(clause);
      if (reading) found.add(reading);
    }
  }
  return found;
}
