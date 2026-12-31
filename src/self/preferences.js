// The desktop window's preferences (src/desktop/preferences.js) and its text
// size, as the tools about Gizmo itself name them. `anchor` is the row in the
// Settings index (src/desktop/renderer/settings-tabs.js), which knows the page
// and the label, so an answer follows a row that moves.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { PREFERENCES_PATH, preferencesStore } from "../automatic-access.js";
import { createPreferences, preferencesView } from "../desktop/preferences.js";
import { createZoomStore, textSizeView, TEXT_SIZES } from "../desktop/zoom.js";

const onOff = (value) => (value ? "on" : "off");
const count = (list, word) => `${list.length} ${list.length === 1 ? word : `${word}s`}`;
const days = (value) => (value === 0 ? "never" : `after ${value} ${value === 1 ? "day" : "days"}`);

// Names people chose (bot groups, looks) are counted, never listed.
export const PREFERENCES = Object.freeze([
  { key: "theme", anchor: "appearance", name: "Theme", about: "The window's colors: system, light or dark.", show: String },
  { key: "animateBots", anchor: "animate-bots", about: "Bot avatars move while they work.", show: (value) => onOff(value !== false) },
  { key: "autoDoneDays", anchor: "idle-cleanup", about: "When a conversation left idle moves to Done.", show: days },
  { key: "modelDone", anchor: "suggest-finish-setting", about: "Gizmo may offer to finish a conversation after a reply.", show: onOff },
  { key: "showUsage", anchor: "show-usage", about: "Token and cost totals under replies.", show: onOff },
  { key: "automaticFollowUps", anchor: "automatic-work", name: "Let bots message first", about: "Bots may send a follow-up on their own.", show: onOff },
  { key: "mutedFollowUps", anchor: "automatic-work", name: "Bots that may not message first", about: "Bots left out of automatic follow-ups.", show: (value) => count(value, "bot") },
  { key: "automaticActions", anchor: "automatic-work", name: "Private work when idle", about: "Follow-ups may include private drafts and checklists.", show: onOff },
  { key: "mutedActions", anchor: "automatic-work", name: "Bots that may only send a message", about: "Bots left out of private work.", show: (value) => count(value, "bot") },
  { key: "botLooks", place: "each bot's settings", name: "Bot appearance", about: "Bots with a look of their own.", show: (value) => count(Object.keys(value ?? {}), "bot") },
  { key: "botGroups", place: "the sidebar", name: "Bot groups", about: "Groups of bots in the sidebar.", show: (value) => count(value, "group") },
  { key: "pinnedBots", place: "the sidebar", name: "Pinned bots", about: "Bots pinned in the sidebar.", show: (value) => count(value, "bot") },
].map(Object.freeze));

// [{ ...entry, value, default, saved }] as this computer has them.
export function readPreferences() {
  const view = createPreferences().read();
  const saved = preferencesStore(PREFERENCES_PATH).read();
  const standard = preferencesView();
  return PREFERENCES.map((entry) => ({ ...entry, value: entry.show(view[entry.key]), default: entry.show(standard[entry.key]),
    saved: Object.hasOwn(saved, entry.key) }));
}

export const ZOOM_PATH = join(CONFIG_DIR, "desktop-zoom.json");

// Text size is the window's zoom level, in a file of its own.
export function readTextSize() {
  const { size, percent, level } = textSizeView(createZoomStore(ZOOM_PATH).level());
  const label = TEXT_SIZES.find((step) => step.id === size)?.label;
  return { key: "textSize", anchor: "text-size", about: "The size of everything in the window. Ctrl+= and Ctrl+- (Cmd on a Mac) change it too.",
    value: label ? `${label} (${percent}%)` : `${percent}%`, default: "Default (100%)", saved: level !== 0 };
}
