// Settings grouped by task (#756, #1538): every setting in
// src/settings-registry.js that the desktop changes is on the tab its
// changedIn names, and what was there before the last regroup
// (test/fixtures/settings-before-regroup.json) is still reached by its old
// tab id, link and search.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markup } from "./fixtures/renderer-components.js";
import { SETTINGS } from "../src/settings-registry.js";
import { SETTINGS_TABS, shownTabs, settingsPlace, settingsTab, settingsPointer, tabAfterKey, findSettings } from "../src/desktop/renderer/settings-tabs.js";

const { SettingsPanel } = await import("../src/desktop/renderer/SettingsPanel.jsx");
const settings = await window.orion.getSettings();
const before = JSON.parse(readFileSync(new URL("./fixtures/settings-before-regroup.json", import.meta.url), "utf8"));
const noop = () => {};

const render = (tab, values = settings, props = {}) => markup(SettingsPanel, {
  values, loads: { config: { data: values }, appearance: {}, zoom: {} }, target: { tab },
  onTab: noop, onSave: noop, onError: noop, providers: null, update: {}, preferences: {}, onPreferences: noop, ...props,
});
const shown = (html) => new Set([...html.matchAll(/data-setting="([^"]+)"/g)].flatMap((match) => match[1].split(" ")));

// The tab a changedIn names: "Settings, AI model" (and anything after a
// parenthesis or semicolon) is the AI model tab.
function tabNamed(changedIn) {
  const label = /^Settings, ([^(;]+?)\s*(?:\(|;|$)/.exec(changedIn)?.[1];
  return label ? SETTINGS_TABS.find((entry) => entry[1] === label)?.[0] : undefined;
}

// Each tab's settings, rendered: Web search once for a provider with a key
// and once for SearXNG, which shows its address instead.
const onTabs = new Map(SETTINGS_TABS.map(([id]) => [id, shown(render(id))]));
for (const provider of ["brave", "searxng"]) for (const key of shown(render("subagents", { ...settings, searchProvider: provider }))) onTabs.get("subagents").add(key);

test("every setting the desktop changes names a tab that exists", () => {
  const named = SETTINGS.filter((setting) => setting.changedIn?.startsWith("Settings, "));
  assert.ok(named.length >= 20, `found ${named.length}`);
  for (const setting of named) assert.ok(tabNamed(setting.changedIn), `${setting.key}: ${setting.changedIn}`);
});

test("every Settings field is on the tab its changedIn names, and on no other", () => {
  const fields = SETTINGS.filter((setting) => setting.field);
  assert.deepEqual(fields.map(setting => setting.key).sort(), [
    "AUTO_COMPACT_TOKENS", "BACKGROUND_COMPACTION", "COMPACTION", "CONTEXT_TOKENS", "LEARNING", "MAX_WORKING_CHATS", "NOTIFY_CHATS", "ON_CLOSE",
    "PRICE_CACHED_INPUT_PER_MTOK", "PRICE_INPUT_PER_MTOK", "PRICE_OUTPUT_PER_MTOK", "SCHEDULER_ENABLED",
    "SEARCH_API_KEY", "SEARCH_PROVIDER", "SEARCH_URL", "STREAM_USAGE",
  ]);
  for (const setting of fields) {
    const tab = tabNamed(setting.changedIn);
    assert.ok(tab, `${setting.key} names no tab: ${setting.changedIn}`);
    const where = [...onTabs].filter(([, keys]) => keys.has(setting.key)).map(([id]) => id);
    assert.deepEqual(where, [tab], `${setting.key} (${setting.changedIn})`);
  }
  // Nothing on the page names a key the registry does not have.
  const known = new Set(SETTINGS.map((setting) => setting.key));
  for (const [id, keys] of onTabs) for (const key of keys) assert.ok(known.has(key), `${id}: ${key}`);
});

// Settings changed through a form of their own: the provider form (AI model)
// and the Microsoft 365 sign-in (Accounts) load what they show, so their
// rows are checked in the source that the tab renders.
test("the provider and account settings are in the forms their tabs show", () => {
  const panel = readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8");
  const providers = readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8");
  const accounts = readFileSync(new URL("../src/desktop/renderer/ConnectionsSettings.jsx", import.meta.url), "utf8");
  assert.match(panel, /id === 'models' && <ProvidersSettings/);
  assert.match(panel, /id === 'connections' && <ConnectionsSettings/);
  const formOf = { API_DIALECT: /presetConnection\(preset, values\.apiUrl\)/, MODEL_RUNTIME: /kind === 'codex'|values\.kind/, API_URL: /values\.apiUrl/, API_KEY: /apiKey/, TOOL_MODE: /values\.toolMode/ };
  for (const setting of SETTINGS.filter((entry) => !entry.field && entry.changedIn?.startsWith("Settings, "))) {
    const tab = tabNamed(setting.changedIn);
    if (tab === "models") assert.match(providers, formOf[setting.key] ?? /^$/, setting.key);
    else if (tab === "connections") assert.match(accounts, new RegExp(`setting="${setting.key}"`), setting.key);
    else if (tab === "subagents") assert.equal(setting.key, "SEARCH_KEY_PROVIDER", "saved with the search key");
    else assert.fail(`${setting.key}: no check for ${tab}`);
  }
});

test("shared settings omit retired controls and keep scheduling available", () => {
  const bots = render("behavior", { ...settings, schedulerEnabled: false });
  assert.match(bots, /you can still message your bots/);
  assert.doesNotMatch(bots + render("general"), /Folder instructions|Save progress automatically|Default approval mode|Stay awake|Start at sign-in/);
  const accounts = readFileSync(new URL("../src/desktop/renderer/ConnectionsSettings.jsx", import.meta.url), "utf8");
  assert.match(accounts, /label="Organization \(tenant\)"/);
  assert.doesNotMatch(accounts, /label="Tenant"/);
});

test("one list of pages by task, the same in the rail and the compact menu", () => {
  const html = render("general");
  const rail = /<div role="tablist"[^>]*aria-label="Settings">(.*?)<\/div>/.exec(html)?.[1] ?? "";
  const labels = [...rail.matchAll(/id="settings-tab-([^"]+)"/g)].map((match) => settingsTab(match[1])[1]);
  assert.deepEqual(labels.filter((label) => label !== "Labs"),
    ["General", "AI model", "Bots and automation", "Accounts", "Permissions", "Extensions", "Data", "Updates"]);
  const menu = /<select class="settings-compact"[^>]*>(.*?)<\/select>/.exec(html)?.[1] ?? "";
  assert.deepEqual([...menu.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]), shownTabs("general").map(([id]) => id));
  // Only the chosen tab takes Tab; the arrows move between the rest.
  assert.equal([...html.matchAll(/role="tab"[^>]*tabindex="0"/g)].length, 1);
  assert.match(html, /id="settings-tab-general"[^>]*aria-selected="true"/);
});

test("the arrow keys, Home and End move along the pages and wrap", () => {
  assert.equal(tabAfterKey("general", "ArrowDown"), "models");
  assert.equal(tabAfterKey("models", "ArrowDown"), "behavior");
  assert.equal(tabAfterKey("permissions", "ArrowDown"), "subagents");
  assert.equal(tabAfterKey("behavior", "ArrowUp"), "models");
  const last = shownTabs("general").at(-1)[0];
  assert.equal(tabAfterKey(last, "ArrowRight"), "general", "wraps");
  assert.equal(tabAfterKey("general", "ArrowLeft"), last);
  assert.equal(tabAfterKey("behavior", "Home"), "general");
  assert.equal(tabAfterKey("general", "End"), last);
  assert.equal(tabAfterKey("general", "Enter"), null);
});

test("a settings search favors direct matches and includes folded sections and configuration keys", () => {
  assert.deepEqual(findSettings("  "), []);
  assert.deepEqual(findSettings("unavailable-key"), []);
  for (const [query, tab, anchor] of [
    ["model", "models", "providers"], ["API key", "models", "providers"], ["Web Search", "subagents", "web-search"],
    ["troubleshooting", "models", "providers"], ["tool mode", "models", "providers"], ["check connection", "models", "providers"],
    ["GitHub", "connections", ""], ["pause all", "behavior", "scheduling"],
    ["max_working_chats", "behavior", "MAX_WORKING_CHATS"], ["backup", "system", "transfer"], ["text SIZE", "general", "text-size"],
    ["Microsoft", "connections", ""], ["KEY SEARCH", "subagents", "web-search"], ["dictation", "general", "dictation"],
    ["dark mode", "general", "appearance"],
    ["how do I change Gizmo text size", "general", "text-size"], ["Orion text size", "general", "text-size"],
    ["stop when I pause", "general", "dictation"],
    ["What's new", "updates", "release-notes"], ["what’s new", "updates", "release-notes"],
    ["voice typing", "general", "dictation"], ["sign out of Outlook", "connections", ""],
    ["turn off all scheduled tasks", "behavior", "scheduling"], ["include API keys", "system", "transfer"],
    ["Apearance", "general", "appearance"], ["notificatoins", "general", "NOTIFY_CHATS"],
    ["reduced motion", "general", "animate-bots"],
    ["show usage and cost", "general", "show-usage"],
    ["usage and cost", "models", "prices"], ["API URL", "models", "providers"],
  ]) assert.deepEqual(findSettings(query)[0]?.slice(0, 2), [tab, anchor], query);
  for (const [id, label] of shownTabs("general")) {
    assert.ok(findSettings(label).some(([dest]) => dest === id), label);
  }
});

test("the active bot is clearly separate from settings for all bots", () => {
  const bot = { id: 'research', name: 'Research <notes>' };
  const markup = render("behavior", settings, { bot, onManageBot: noop });
  assert.doesNotMatch(markup, /Selected bot|settings-bot|Research/);
  assert.match(markup, /All bots[\s\S]+SCHEDULER_ENABLED/);
  assert.doesNotMatch(render("general"), /SCHEDULER_ENABLED|MAX_WORKING_CHATS/);
});

test("a search for a conditional setting explains an unavailable control at the destination", () => {
  const search = (tab, anchor, props = {}) => render(tab, settings, { target: { tab, anchor }, ...props });
  assert.match(search("general", "dictation"), /id="settings-dictation-title"/);
  assert.doesNotMatch(render("models"), /settings-context-window/);
  assert.match(search("models", "context-window"), /No models need a window size/);
  const updateStatus = { current: { version: "6.1.1" }, channel: "stable", blocker: "Use your source checkout." };
  const release = search("updates", "release-notes", { update: { view: updateStatus } });
  assert.match(release, /id="settings-release-notes-title"/);
  assert.match(release, /id="settings-update-details-title"[\s\S]*Use your source checkout/);
  assert.doesNotMatch(release, /(?:Gizmo|Orion) checks every few hours/);
});

// Every place of the old pages: opened by its old link, found by its old name.
// Only text was reworded: a row here has the name it had.
const RENAMED = { "group Replies": "group Conversations" };
const everything = { automaticChoiceMade: true, automaticFollowUps: true, automaticActions: true, autoDoneDays: 7, showUsage: true, modelDone: true, theme: "system" };
const providers = await window.orion.providers();
const textOf = (html) => html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

// What a page offers, in the fixture's words: "setting KEY", "id X" of a
// control or section, "group Title" and "row Label".
function offered(tab) {
  const found = new Set();
  const all = (html, pattern, add) => { for (const match of html.matchAll(pattern)) add(match[1]); };
  for (const searchProvider of ["duckduckgo", "brave", "searxng"]) {
    const html = render(tab, { ...settings, searchProvider }, { providers, preferences: everything, textSize: { size: "default", percent: 100 }, onTextSize: noop,
      target: { tab, anchor: { general: "dictation", models: "context-window" }[tab] } });
    const panel = html.slice(html.indexOf('role="tabpanel"'));
    all(panel, /data-setting="([^"]+)"/g, (keys) => keys.split(" ").forEach((key) => found.add(`setting ${key}`)));
    all(panel, /<(?:input|select|textarea|button|section)[^>]* id="([^"]+)"/g, (id) => found.add(`id ${id}`));
    all(panel, /<h3[^>]*>(.*?)<\/h3>/g, (title) => found.add(`group ${textOf(title)}`));
    all(panel, /<(?:div|label) class="setting-(?:row|toggle)[^>]*>.*?<strong>(.*?)<\/strong>/g, (label) => found.add(`row ${textOf(label)}`));
  }
  return found;
}

test("every setting of the old pages is on exactly one new page", () => {
  const pages = new Map(SETTINGS_TABS.map(([id]) => [id, offered(id)]));
  let compared = 0;
  for (const [tab, entries] of Object.entries(before.shown)) for (const old of entries) {
    const entry = RENAMED[old] ?? old;
    const places = [...pages].filter(([, found]) => found.has(entry)).map(([id]) => id);
    assert.equal(places.length, 1, `${entry} (was on ${tab}): ${places}`);
    // The old link to it, by the tab and the row's own id, opens that page.
    const [, kind, name] = /^(\w+) (.*)$/.exec(entry);
    if (kind === "id") assert.equal(settingsPlace(tab, name.replace(/^settings-/, "")).tab, places[0], `link to ${tab}, ${name}`);
    compared++;
  }
  assert.ok(compared > 60, `compared ${compared}`);
});

// These load what they show, so the page that renders each is what counts.
test("the sections that load by themselves are still on a page", () => {
  const panel = readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8");
  for (const [id, sections] of Object.entries({ connections: ["ConnectionsSettings"], updates: ["UpdatesSettings"], subagents: ["SubagentsSettings", "CustomToolsSettings", "WebSettings"],
    system: ["DataTransferSettings", "Storage", "EarlierAgreements"], permissions: ["Permissions"], models: ["ProvidersSettings", "ContextWindowSettings", "ModelDetails"] })) {
    for (const section of sections) assert.ok(panel.split("\n").some((line) => line.includes(`id === '${id}'`) && line.includes(`<${section} `)), `${section} on ${id}`);
  }
});

test("every old search result is still found by its name, its page's old name and Advanced", () => {
  const leads = (query, [tab, anchor]) => findSettings(query).some((item) => item[0] === tab && (item[1] ?? "") === (anchor ?? ""));
  for (const [oldTab, oldAnchor, label] of before.links) {
    const place = settingsPlace(oldTab, oldAnchor);
    const to = [place.tab, place.anchor];
    assert.ok(leads(label, to), `${label}: ${to}`);
    if (["behavior", "model-details", "web", "subagents"].includes(oldTab)) assert.ok(leads("advanced", to), `advanced: ${label}`);
    if (["behavior", "model-details"].includes(oldTab)) assert.ok(leads(before.tabs[oldTab], to), `${before.tabs[oldTab]}: ${label}`);
  }
  for (const [id, label] of Object.entries(before.tabs)) assert.ok(findSettings(label).some(([tab]) => tab === settingsPlace(id).tab), label);
});

test("a link to a page that is now a section goes to that section", () => {
  assert.deepEqual(settingsPlace("model-details"), { tab: "models", anchor: "message-history" });
  assert.deepEqual(settingsPlace("model-details", "prices"), { tab: "models", anchor: "prices" });
  assert.deepEqual(settingsPlace("web"), { tab: "subagents", anchor: "web-search" });
  assert.deepEqual(settingsPlace("behavior", "show-usage"), { tab: "general", anchor: "show-usage" });
  assert.deepEqual(settingsPlace("behavior"), { tab: "behavior", anchor: undefined });
  // The same names given as the setting to show, on whichever page.
  for (const tab of ["subagents", "web", "general"]) assert.deepEqual(settingsPlace(tab, "web"), { tab: "subagents", anchor: "web-search" });
  for (const tab of ["models", "model-details"]) assert.deepEqual(settingsPlace(tab, "model-details"), { tab: "models", anchor: "message-history" });
  assert.match(render("models"), /id="settings-message-history"/);
  assert.match(render("subagents"), /id="settings-web-search"/);
});

// A row can show several keys: a link to any of them opens the fold it is in.
test("a link to one of a row's keys finds the row", () => {
  assert.match(render("models"), /<details class="settings-more"[^]*data-setting="PRICE_INPUT_PER_MTOK [^"]+"/);
  assert.match(readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8"), /\[data-setting~="\$\{key\}"\]/);
});

test("search finds the old page names and the rows people ask for in their own words", () => {
  const found = (query) => findSettings(query).map(([, anchor]) => anchor);
  for (const anchor of ["legacy-roles", "transfer", "storage"]) assert.ok(found("data and transfer").includes(anchor), anchor);
  assert.equal(found("Move to another computer")[0], "transfer");
  assert.equal(found("Use a prepared summary at")[0], "AUTO_COMPACT_TOKENS");
});

// Links in approvals, notices and docs name a tab by an id kept from before
// the regroup; each opens the place that now holds what it pointed to.
test("every old tab id still opens the right place", () => {
  const now = { general: "General", models: "AI model", "model-details": "AI model", behavior: "Bots and automation", connections: "Accounts",
    permissions: "Permissions", subagents: "Extensions", web: "Extensions", system: "Data", updates: "Updates" };
  assert.deepEqual(Object.keys(before.tabs).sort(), Object.keys(now).sort());
  for (const [id, label] of Object.entries(now)) {
    assert.equal(settingsPointer(id), `Settings, ${label}`);
    assert.match(render(id), new RegExp(`<h2 class="settings-panel-title">${label}</h2>`), id);
  }
  // An id no tab has opens General rather than nothing.
  assert.match(render("storage"), /<h2 class="settings-panel-title">General<\/h2>/);
});

test("failed settings reads replace loading text and offer separate retries only where needed", () => {
  const error = "Unavailable <img src=x>";
  const loads = { config: { error }, appearance: { error }, zoom: { error } };
  const general = render("general", null, { loads });
  assert.doesNotMatch(general, /Loading settings|<img src=x>/);
  for (const label of ["settings", "your preferences", "text size"]) assert.ok(general.includes(`Retry loading ${label}`));
  assert.match(general, /id="animate-bots"/);
  const bots = render("behavior", null, { loads });
  assert.match(bots, /Retry loading settings/);
  assert.doesNotMatch(bots, /Retry loading text size/);
  assert.doesNotMatch(render("system", null, { loads }), /Retry loading settings/);
});

test("a problem in the settings file is listed above every tab", () => {
  const warnings = ["CONTEXT_TOKENS=lots is not a number; using the default.", "Unknown key CONFRIM_TOOLS; did you mean CONFIRM_TOOLS?"];
  for (const [id] of SETTINGS_TABS) {
    const html = render(id, settings, { configWarnings: warnings });
    assert.match(html, /id="settings-config-warnings"[^>]*role="status"/, id);
    assert.match(html, /2 problems in your settings file/);
    assert.match(html, /CONTEXT_TOKENS=lots is not a number/);
  }
  assert.match(render("general", settings, { configWarnings: [warnings[0]] }), /A problem in your settings file/);
  assert.doesNotMatch(render("general"), /settings-config-warnings/);
  // Model text in a warning is text, never markup.
  assert.doesNotMatch(render("general", settings, { configWarnings: ["<img src=x>"] }), /<img src=x>/);
});
