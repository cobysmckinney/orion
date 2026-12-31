// Feature module: what Gizmo can say about itself (#1540). Read-only tools
// over its settings, its status and its manual, in one on-demand group and
// the Lab "self-knowledge". The readers are in src/self/. They return facts
// about Gizmo, never conversation text, tool arguments, credentials or log
// lines. Changing anything is not here, and opening Settings, which only the
// desktop app can do, is ./gizmo-open.js.
import { describeSettings } from "../self/settings.js";
import { gizmoStatus } from "../self/status.js";
import { readManual, searchManual } from "../self/manual.js";
import { gizmoHost } from "../self/host.js";
import { param, toolDefinition } from "./tool-definition.js";

const STATUS = "gizmo_status";
const SETTINGS = "gizmo_settings";
const HELP = "gizmo_help";

function help({ search, topic, section } = {}) {
  const options = { desktop: Boolean(gizmoHost()) };
  if (topic) return readManual(topic, section, options);
  if (!String(search ?? "").trim()) return { error: "Pass search with a few words, or topic with a topic id." };
  const results = searchManual(search, options);
  return results.length ? { results } : { results, note: "Nothing in the manual has all of these words. Try fewer or other words." };
}

// Gizmo's own bookkeeping, not an effect of the task.
const read = { evidence: false };

export default {
  name: "gizmo",
  lab: "self-knowledge",
  group: { id: "gizmo", title: "About Gizmo", summary: "Load for questions about Gizmo's own settings, status or problems, or how to use it.",
    about: "Answer questions about Gizmo’s own settings, status and problems." },
  definitions: [
    toolDefinition(STATUS, "Gizmo's version, updates, model, approvals, scheduled tasks, Labs and recent problems.", {}, [], read),
    toolDefinition(SETTINGS, "Gizmo's settings: value, default, source and where the user changes each. Secrets show only whether they are configured.",
      { search: param.string("A setting or a few words, e.g. text size. Omit to list all.", { maxLength: 100 }) }, [], read),
    toolDefinition(HELP, "Search Gizmo's manual, or read a topic or one of its sections.", {
      search: param.string("A few words.", { maxLength: 100 }), topic: param.string("A topic id from the results.", { maxLength: 64 }),
      section: param.string("A section of that topic.", { maxLength: 200 }) }, [], read),
  ],
  guidance: "About Gizmo itself, answer from gizmo_status, gizmo_settings and gizmo_help, never from memory. Name the Settings page as they give it.",
  readOnly: [STATUS, SETTINGS, HELP],
  handlers: {
    [STATUS]: (_args, context) => gizmoStatus(context),
    [SETTINGS]: ({ search } = {}) => describeSettings(search),
    [HELP]: help,
  },
  present: {
    [STATUS]: { label: "Checking Gizmo's status" },
    [SETTINGS]: { label: "Reading Gizmo's settings", target: (args) => args.search ?? "" },
    [HELP]: { label: "Reading the manual", target: (args) => args.section ?? args.topic ?? args.search ?? "" },
  },
};
