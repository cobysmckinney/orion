// Gizmo's own settings as its model may read them (#1540): the config
// (src/settings-registry.js) and the window's preferences, each with its value,
// default, where the value came from and the Settings page that changes it.
// A secret is only ever "configured" or "not configured", a Microsoft 365 value
// only "set" or not, an address or a model at most what ./shown-values.js
// allows, and an unusable saved value is reported without repeating it.
import { configuredApiKey, readSavedConfig } from "../config.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "../machine-policy.js";
import { searchKeyConfigured } from "../search-key.js";
import { DATA_DIR_LABEL } from "../data-dir.js";
import { plainLine } from "../approval-wording.js";
import { SETTINGS, parseSetting, settingDefault, settingSource } from "../settings-registry.js";
import { changedInTab, findSettings, SETTINGS_TABS, settingsDestination, settingsPlace as leadsTo, settingsPointer, settingsTab, settingWords } from "../desktop/renderer/settings-tabs.js";
import { findLab, labAnchor } from "../labs/rules.js";
import { readPreferences, readTextSize } from "./preferences.js";
import { shownAddress, shownModel } from "./shown-values.js";

const MAX_FOUND = 12;
const MAX_PAGES = 4;
const MAX_VALUE = 200;
// Rows of the Settings index that show a config key under a name of their own.
const ROWS = { SCHEDULER_ENABLED: "scheduling", ON_CLOSE: "window", LEARNING: "learning" };

// "Settings, General, Text size" for a tab and the row's label.
export function settingsPlace(tab, label) {
  const page = settingsPointer(tab);
  return label && label !== settingsTab(tab)[1] ? `${page}, ${label}` : page;
}

// Only names that are on the page: what changedIn puts in parentheses, else
// the row of the Settings index, else the page alone.
function placeOf(entry, tab, row) {
  if (!tab) return entry.changedIn ?? `${DATA_DIR_LABEL}/config, or /config ${entry.key} in the terminal`;
  const [found, , label] = settingsDestination(row) ?? [];
  return settingsPlace(tab, /\(([^)]+)\)/.exec(entry.changedIn)?.[1] ?? (found === tab ? label : ""));
}

function shownValue(entry, value) {
  if (entry.type === "secret") return value ? "configured" : "not configured";
  if (value === null || value === undefined || value === "") return "not set";
  if (entry.type === "boolean" || entry.type === "flag") return value ? "on" : "off";
  // An application or tenant names the organization.
  if (entry.key.startsWith("GRAPH_")) return "set";
  if (entry.type === "url") return shownAddress(value);
  return plainLine(entry.key === "MODEL" ? shownModel(value) : String(value), MAX_VALUE);
}

function secretSet(key, saved, env) {
  return key === "SEARCH_API_KEY" ? searchKeyConfigured(saved) : Boolean(configuredApiKey(saved, env));
}

// A process copies the saved connection into its environment when it starts
// (src/config.js loadConfig), so the same value in both was saved.
function originOf(entry, saved, env) {
  const origin = settingSource(entry, saved, env);
  if (origin.source !== "environment") return origin.source === "config" ? "saved" : "default";
  if (String(saved[entry.key] ?? "").trim() === String(origin.raw).trim()) return "saved";
  return entry.scope === "provider" ? "this session" : `environment variable ${origin.name}`;
}

// Without this "not configured" reads as something missing.
function signsIn(saved, env) {
  const name = { codex: "Codex", claude: "Claude Code" }[env.MODEL_RUNTIME || saved.MODEL_RUNTIME];
  return name && { note: `The active provider signs in through ${name} and needs no key.` };
}

function configSetting(entry, saved, env, policy) {
  const warnings = [];
  const secret = entry.type === "secret";
  const value = secret ? secretSet(entry.key, saved, env) : parseSetting(entry, settingSource(entry, saved, env).raw, { config: saved, env, warnings });
  const tab = changedInTab(entry.changedIn);
  const row = ROWS[entry.key] ?? entry.key;
  const managed = entry.key === "SCHEDULER_ENABLED" && policy.disableScheduledRuns ? SCHEDULE_BLOCKED : "";
  return {
    setting: entry.key, name: entry.label, value: managed ? "off" : shownValue(entry, value),
    default: shownValue(entry, secret ? false : settingDefault(entry, saved, env)),
    source: managed ? "administrator" : secret && !value ? "default" : warnings.length ? "default" : originOf(entry, saved, env),
    where: placeOf(entry, tab, row),
    about: entry.description,
    ...(managed && { managed }),
    ...(entry.key === "API_KEY" && signsIn(saved, env)),
    ...(warnings.length && { problem: "The saved value is not valid, so the default is used." }),
    row, tab, anchor: entry.key,
  };
}

function preferenceSetting({ key, anchor, place, name, value, default: standard, saved, about }) {
  const [tab, , label] = settingsDestination(anchor) ?? [];
  return { setting: key, name: name ?? label, value, default: standard, source: saved ? "saved" : "default",
    where: tab ? settingsPlace(tab, name ?? label) : place, about, row: anchor, tab: tab ?? null, anchor };
}

// Every setting, in the order of the registry and then the preferences.
export function allSettings({ saved = readSavedConfig(), env = process.env, policy = machinePolicy() } = {}) {
  return [...SETTINGS.map((entry) => configSetting(entry, saved, env, policy)), ...[readTextSize(), ...readPreferences()].map(preferenceSetting)];
}

// Why nobody but an administrator changes this setting, or "".
export function settingLock(name, options) {
  const wanted = String(name ?? "").trim();
  return allSettings(options).find((entry) => sameKey(entry.setting, wanted) || sameKey(entry.name, wanted))?.managed ?? "";
}

const plainEntry = ({ row, tab, anchor, ...entry }) => entry;
const sameKey = (a, b) => a.toLowerCase() === b.toLowerCase();

// The settings a question names: the exact key, then those the Settings
// search finds, then those whose own words hold every word of it.
function matching(settings, search) {
  const exact = settings.filter((entry) => sameKey(entry.setting, search));
  if (exact.length) return { settings: exact, rows: [] };
  const rows = findSettings(search);
  const words = settingWords(search);
  const text = (entry) => `${entry.setting.replaceAll("_", " ")} ${entry.setting} ${entry.name} ${entry.about}`.toLowerCase();
  const found = [...rows.flatMap(([, anchor]) => settings.filter((entry) => anchor && entry.row === anchor)),
    ...(words.length ? settings.filter((entry) => words.every((word) => text(entry).includes(word))) : [])];
  return { settings: [...new Set(found)], rows: rows.filter(([, anchor]) => !settings.some((entry) => anchor && entry.row === anchor)) };
}

// search: words or a key; without it, every setting with its value only.
export function describeSettings(search = "", options = {}) {
  let settings;
  try { settings = allSettings(options); }
  catch { return { error: "Gizmo could not read its settings file. Open Settings to see the problem." }; }
  const query = String(search ?? "").trim();
  if (!query) {
    return { settings: settings.map(({ setting, name, value }) => ({ setting, name, value })),
      note: "Pass search with a setting or a few words for its default, source and where to change it." };
  }
  const found = matching(settings, query);
  const pages = found.rows.slice(0, MAX_PAGES).map(([tab, anchor, label]) => ({ name: label, where: settingsPlace(tab, label), setting: anchor || tab }));
  if (!found.settings.length && !pages.length) return { settings: [], note: "No setting matches. Try other words or search the manual with gizmo_help." };
  return { settings: found.settings.slice(0, MAX_FOUND).map(plainEntry), ...(pages.length && { pages }),
    ...(found.settings.length > MAX_FOUND && { more: found.settings.length - MAX_FOUND }) };
}

// What says only that Settings is meant: "Settings, General", "the web page".
const SETTINGS_WORDS = /\b(settings?|preferences?|page)\b/gi;

// Where a name leads in Settings: { tab, anchor?, where }, or null. Takes a
// setting's key or name, a row or tab of the Settings index, a Lab's id, or a
// place as the tools give it. "Settings" alone is its first page.
export function settingsTarget(name) {
  const wanted = String(name ?? "").trim();
  const exact = wanted && exactTarget(wanted);
  if (!wanted || exact) return exact || null;
  const rest = wanted.replace(SETTINGS_WORDS, " ").replace(/^[\s,]+|[\s,]+$/g, "");
  if (rest !== wanted && !settingWords(rest).length) return exactTarget(SETTINGS_TABS[0][0]);
  const named = exactTarget(rest) ?? exactTarget(rest.split(",").at(-1).trim());
  if (named) return named;
  const [first] = findSettings(rest);
  return first ? { tab: first[0], ...(first[1] && { anchor: first[1] }), where: settingsPlace(first[0], first[2]) } : null;
}

function exactTarget(wanted) {
  const tab = settingsTab(wanted.toLowerCase()) ?? SETTINGS_TABS.find(([, label]) => sameKey(label, wanted));
  if (tab) {
    // A former page, such as "web", is a section of this one now.
    const { anchor } = leadsTo(wanted.toLowerCase());
    return { tab: tab[0], ...(anchor && { anchor }), where: settingsPlace(tab[0], settingsDestination(anchor)?.[2]) };
  }
  const row = settingsDestination(findLab(wanted) ? labAnchor(wanted) : wanted);
  if (row) return { tab: row[0], anchor: row[1], where: settingsPlace(row[0], row[2]) };
  let known = [];
  try { known = allSettings(); } catch { /* only the index */ }
  const setting = known.find((entry) => entry.tab && (sameKey(entry.setting, wanted) || sameKey(entry.name, wanted)));
  return setting ? { tab: setting.tab, anchor: setting.anchor, where: setting.where } : null;
}
