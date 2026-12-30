// Saves a setting Gizmo proposed and the user approved (#1541), through the
// writers Settings uses. The value the user saw as the old one is compared
// again where the write is locked, so a change made while the approval was
// open is never undone. src/desktop/main.js passes the writers in; the names
// and values are src/self/changeable.js.
import { AUTO_DONE_CHOICES } from './preferences.js';
import { readSettings } from '../settings-registry.js';
import { textSizeView } from './zoom.js';

export const SETTING_CHANGED = 'SETTING_CHANGED';
const onOff = { text: value => (value ? 'on' : 'off'), value: text => text === 'on' };
const same = { text: String, value: text => text };
const days = { text: value => (value === 0 ? 'never' : `${value}_days`), value: text => AUTO_DONE_CHOICES.find(choice => days.text(choice) === text) };

function unchanged(now, expected) {
  if (now !== expected) throw Object.assign(new Error('This setting changed while the request was open.'), { code: SETTING_CHANGED });
}

// savePreferences(changes, { guard }), saveSettings(values, { guard }) and
// saveTextSize(size) are the ones behind Settings; changed() tells the window.
export function createSettingChanges({ preferences, readConfig, textZoom, savePreferences, saveSettings, saveTextSize, changed }) {
  const preference = (key, { text, value }) => ({
    read: () => text(preferences.read()[key]),
    save: (from, to) => savePreferences({ [key]: value(to) }, { guard: view => unchanged(text(view[key]), from) }),
  });
  const config = (key, field, { text, value }) => {
    const shown = saved => text(readSettings(saved).values[key]);
    return { read: () => shown(readConfig()), save: (from, to) => saveSettings({ [field]: value(to) }, { guard: current => unchanged(shown(current), from) }) };
  };
  const textSize = () => { const { size, percent } = textSizeView(textZoom.level()); return size ?? `${percent}%`; };
  const settings = new Map(Object.entries({
    theme: preference('theme', same),
    text_size: { read: textSize, save: (from, to) => { unchanged(textSize(), from); return saveTextSize(to); } },
    notifications: config('NOTIFY_CHATS', 'notifyChats', onOff),
    usage_display: preference('showUsage', onOff),
    closing_window: config('ON_CLOSE', 'onClose', same),
    idle_to_done: preference('autoDoneDays', days),
  }));
  const entry = id => settings.get(id) ?? (() => { throw new Error('Unknown setting.'); })();
  return {
    read: id => entry(id).read(),
    // Returns the value as it is saved afterwards.
    async save(id, from, to) {
      const { read, save } = entry(id);
      await save(from, to);
      changed();
      return read();
    },
  };
}
