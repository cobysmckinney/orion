// Feature module: show the user a page of Settings (#1540). Part of the Lab
// and tool group of ./gizmo.js, apart because only the desktop app has it.
// It changes nothing, and it never takes the user away from what they are
// doing: src/desktop/main.js refuses while a draft or a question is open or
// another conversation or page is in view, and the reply then names the page.
import { insideElectronMain } from "../launcher-executable.js";
import { gizmoHost } from "../self/host.js";
import { settingsTarget } from "../self/settings.js";
import { param, toolDefinition } from "./tool-definition.js";

const OPEN = "open_gizmo_settings";
const NOT_HERE = "Settings can only be opened from a chat in the desktop app.";

function open({ setting } = {}, { chatId, headless, scheduled, subagent } = {}) {
  const target = settingsTarget(setting);
  if (!target) return { error: "No Settings page or setting has that name. Look it up with gizmo_settings.", not_executed: true };
  const { where, ...page } = target;
  const host = gizmoHost();
  if (!host?.openSettings || !chatId || scheduled || subagent || headless?.()) return { error: NOT_HERE, where, not_executed: true };
  const { opened, reason } = host.openSettings(chatId, page);
  return opened ? { opened: true, where } : { opened: false, reason, where, note: "Tell the user where to find it." };
}

export default {
  name: "gizmo-open",
  lab: "self-knowledge",
  available: () => insideElectronMain(),
  group: { id: "gizmo" },
  definitions: [toolDefinition(OPEN, "Show the user a Settings page or setting when they ask to see or change it. Changes nothing.",
    { setting: param.string("A setting, or a page such as general, from gizmo_settings.", { maxLength: 100 }) }, ["setting"], { subagents: false, evidence: false })],
  readOnly: [OPEN],
  handlers: { [OPEN]: open },
  present: { [OPEN]: { label: "Opening Settings", target: (args) => args.setting ?? "", summary: (result) => result.where ?? "" } },
};
