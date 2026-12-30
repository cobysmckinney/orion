// The settings Gizmo may propose to change (#1541): these six and no others.
// Each only changes how the window looks or behaves on this computer. Keys,
// provider addresses, approval rules, connected accounts, and anything that
// costs more or lets bots act on their own never belong here. The names are
// the whole list: no config key, alias or nested key reaches a setting.
// `setting` names it to src/self/settings.js; a value's words are Settings' own.
import { TEXT_SIZES } from "../desktop/zoom.js";

const ON_OFF = { on: "On", off: "Off" };
const IDLE_DAYS = [1, 3, 7, 14, 30];

const LIST = {
  theme: { setting: "theme", name: "Theme", values: { system: "System", light: "Light", dark: "Dark" } },
  text_size: { setting: "textSize", name: "Text size", values: Object.fromEntries(TEXT_SIZES.map(({ id, label }) => [id, label])) },
  notifications: { setting: "NOTIFY_CHATS", name: "Bot notifications", values: ON_OFF },
  usage_display: { setting: "showUsage", name: "Show usage under replies", values: ON_OFF },
  closing_window: { setting: "ON_CLOSE", name: "Closing the window while tasks run",
    values: { ask: "Ask each time", background: "Finish the tasks in the background", stop: "Stop the tasks and quit" } },
  idle_to_done: { setting: "autoDoneDays", name: "Move idle conversations to Done",
    values: { never: "Never", ...Object.fromEntries(IDLE_DAYS.map((days) => [`${days}_days`, `After ${days} ${days === 1 ? "day" : "days"}`])) },
    note: "Conversations idle that long already move to Done at once. You can reopen them." },
};

export const CHANGEABLE = Object.freeze(Object.fromEntries(Object.entries(LIST)
  .map(([id, entry]) => [id, Object.freeze({ id, ...entry, values: Object.freeze(entry.values) })])));

const own = (object, key) => (typeof key === "string" && Object.hasOwn(object, key) ? object[key] : null);
export const changeable = (id) => own(CHANGEABLE, id);
// The words of a value, or the value itself (a text size between two steps).
export const valueWords = (entry, value) => own(entry.values, value) ?? String(value);
export const isValue = (entry, value) => own(entry.values, value) !== null;
