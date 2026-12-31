// Labs: experimental features that ship switched off until someone turns
// them on in Settings, Labs (#1537). This list is the only place one is
// declared. Settings draws its page from it, src/features/index.js turns off
// everything a feature with this id adds, and test/labs.test.js fails when an
// entry has no tracking issue or its review date has passed.
//
//   id           lowercase words joined by "-", never reused for something else
//   name         what Settings calls it
//   description  one sentence: what turning it on does. Say what it costs or
//                sends if it does either.
//   issue        the number of its tracking issue
//   since        the release line it arrived in, e.g. "27.3"
//   review       YYYY-MM-DD: by then it graduates, is removed or gets a new date
//   graduated    set when it leaves Labs: { since, tab }. It is then on by
//                default and its switch moves to that Settings tab, where old
//                links lead. Whoever turned it off keeps it off. Keep the entry
//                for as long as the switch exists.
//
// To add one:
//   1. Add an entry here.
//   2. Put `lab: "<id>"` on its feature module (src/features/). While the Lab
//      is off the feature has no tools, prompt text, background work or model
//      requests. Its saved state is left alone.
//   3. A built-in skill that belongs to it names the id in
//      src/built-in-skills.js.
//   4. Anything else (a page, an IPC handler, a scheduler step) asks
//      isLabOn("<id>") from src/labs/store.js before it does anything.
// Removing an entry ends the experiment. Its saved choice then does nothing.
//
// Never move a shipped feature here: that would turn it off for the people
// who use it. A Lab is not an approval rule either: its tools still ask.
//
// Plain data with no imports. The renderer reads it too.
export const LABS = Object.freeze([
  { id: "self-knowledge", name: "Ask Gizmo about itself",
    description: "Lets Gizmo read its own settings, status and manual, and open the right Settings page for you.",
    issue: 1540, since: "27.3", review: "2027-03-31" },
  { id: "self-changes", name: "Let Gizmo change itself",
    description: "Lets Gizmo change a few display settings and organize your conversations, asking you each time.",
    issue: 1541, since: "27.3", review: "2027-03-31" },
  { id: "stig-checklists", name: "STIG checklists",
    description: "Lets Gizmo read and update STIG checklists, sending what it reads to your AI provider.",
    issue: 1612, since: "27.3", review: "2027-03-31" },
  { id: "shared-results", name: "Shared results",
    description: "Lets a bot or task you choose publish a result that other bots you choose can read.",
    issue: 1605, since: "27.3", review: "2027-03-31" },
  { id: "read-scans", name: "Read scanned pages",
    description: "Lets Gizmo read printed English text from scanned PDFs and from PNG and JPEG pictures, on this computer, though it can miss text without noticing.",
    issue: 1602, since: "27.3", review: "2027-03-31" },
]);
