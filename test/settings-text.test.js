// Settings rows stay short (#1539): a description or hint is one sentence of
// about 15 words. Edge cases belong in the matching Help topic, which a
// HelpLink opens at the heading it names. This reads the text the components
// contain, every branch of it, so a rarely seen state counts too.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parseSync } from "rolldown/utils";
import { helpTopic } from "../src/help-topics.js";
import { markup } from "./fixtures/renderer-components.js";

const { SettingsPanel } = await import("../src/desktop/renderer/SettingsPanel.jsx");
const { ProvidersSettings } = await import("../src/desktop/renderer/ProvidersSettings.jsx");
const { botChoice } = await import("../src/desktop/renderer/AutomaticWork.jsx");

const MAX_WORDS = 15;
const RENDERER = new URL("../src/desktop/renderer/", import.meta.url);
const FILES = ["SettingsPanel", "AutomaticWork", "ProvidersSettings", "ConnectionsSettings", "SubagentsSettings", "CustomToolsSettings", "ScopedPermissions",
  "DataTransferSettings", "EarlierAgreements", "UpdatesSettings", "LabsSettings", "Dictation"].map((name) => `${name}.jsx`);

// Longer on purpose: what a choice may cost, send or share has to be
// readable where the choice is made. Say why when adding one.
const LONGER = {
  "Bots may message you first. To decide, they send your provider a recent exchange, assignments, notes and task names and statuses.":
    "what idle work sends to the provider",
  "Mail, calendar, contacts, To Do and OneDrive for your bots. Sending, deleting and sharing always ask you first.":
    "what a Microsoft 365 sign-in lets bots do",
  "Any compatible API provider can receive your conversation, tool results and attachments, sometimes two at once. This overrides each API provider’s quota choice.":
    "who receives what, and that two may be billed",
};

const NAMES = /^(description|hint|keyHint|detail|LEARNING_TEXT|schedulingText|modes)$/;

// Every text an expression can become. A value filled in counts as a word.
function texts(node) {
  if (!node || typeof node !== "object") return [];
  switch (node.type) {
    case "Literal": case "StringLiteral": return typeof node.value === "string" ? [node.value] : [];
    case "TemplateLiteral": return [node.quasis.map((part) => part.value.cooked).join("…")];
    case "JSXExpressionContainer": return texts(node.expression);
    case "ConditionalExpression": return [...texts(node.consequent), ...texts(node.alternate)];
    case "LogicalExpression": return [...texts(node.left), ...texts(node.right)];
    case "BinaryExpression": return texts(node.left).concat(texts(node.right));
    case "ParenthesizedExpression": return texts(node.expression);
    case "ArrayExpression": return node.elements.flatMap(texts);
    case "ObjectExpression": return node.properties.flatMap((property) => texts(property.value));
    case "JSXFragment": return [node.children.filter((child) => child.type === "JSXText").map((child) => child.value).join(" ")];
    case "FunctionDeclaration": return node.body.body.flatMap((line) => line.type === "ReturnStatement" ? texts(line.argument) : line.type === "IfStatement" ? texts(line.consequent.argument) : []);
    default: return [];
  }
}

// The descriptions and hints in a file: as attributes, and as the constants
// and functions with those names that attributes use.
function descriptions(source, file) {
  const { program, errors } = parseSync(file, source);
  assert.deepEqual(errors, [], file);
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node.type === "JSXAttribute" && NAMES.test(node.name.name)) found.push(...texts(node.value));
    if (node.type === "VariableDeclarator" && NAMES.test(node.id.name ?? "")) found.push(...texts(node.init));
    if (node.type === "FunctionDeclaration" && NAMES.test(node.id?.name ?? "")) found.push(...texts(node));
    Object.values(node).forEach(visit);
  };
  visit(program);
  return found.map((text) => text.replace(/\s+/g, " ").trim()).filter((text) => text.includes(" "));
}

const words = (text) => text.split(" ").filter((word) => /[\p{L}\p{N}…]/u.test(word)).length;
const sentences = (text) => text.split(/[.!?](?:\s+(?=\S)|$)/).filter((part) => part.trim()).length;
const tooLong = (text) => words(text) > MAX_WORDS || sentences(text) > 1;

test("the check reads every branch and counts words and sentences", () => {
  const found = descriptions("const x = <Toggle description={on ? 'Short one.' : `One two ${n} files. And more.`} label=\"Not this one\" />;", "x.jsx");
  assert.deepEqual(found, ["Short one.", "One two … files. And more."]);
  assert.deepEqual(found.map(tooLong), [false, true]);
  assert.equal(tooLong("a b c d e f g h i j k l m n o"), false);
  assert.equal(tooLong("a b c d e f g h i j k l m n o p"), true);
  assert.equal(tooLong("Needs version 6.4 or newer."), false);
});

test("a Settings description is one sentence of at most 15 words", () => {
  const long = [];
  const seen = new Set();
  let count = 0;
  for (const file of FILES) for (const text of descriptions(readFileSync(new URL(file, RENDERER), "utf8"), file)) {
    count++;
    seen.add(text);
    if (tooLong(text) && !Object.hasOwn(LONGER, text)) long.push(`${file}: ${words(text)} words, "${text}"`);
  }
  assert.ok(count > 50, `read ${count}`);
  assert.deepEqual(long, [], "shorten these, and move the rest to the matching docs/*.md topic");
  assert.deepEqual(Object.keys(LONGER).filter((text) => !seen.has(text)), [], "exceptions no longer needed");
});

test("every file with a Settings row is checked", () => {
  const panel = readFileSync(new URL("SettingsPanel.jsx", RENDERER), "utf8");
  const used = [...panel.matchAll(/import \{[^}]*(?:Settings|Permissions|Agreements)\b[^}]*\} from '\.\/(\w+\.jsx)'/g)].map((match) => match[1]);
  assert.ok(used.length >= 9);
  assert.deepEqual(used.filter((file) => !FILES.includes(file)), []);
});

test("a Help link opens a topic that exists, at a heading it has", () => {
  let links = 0;
  for (const file of readdirSync(RENDERER).filter((name) => name.endsWith(".jsx"))) {
    for (const [, topic, heading] of readFileSync(new URL(file, RENDERER), "utf8").matchAll(/<HelpLink topic="([^"]+)" heading="([^"]+)"/g)) {
      links++;
      const markdown = helpTopic(topic)?.markdown ?? "";
      assert.ok(markdown.split("\n").some((line) => /^#+ /.test(line) && line.replace(/^#+ /, "") === heading), `${file}: ${topic}, ${heading}`);
    }
  }
  assert.ok(links >= 3);
});

// Shortening must not take these away from where the choice is made.
test("cost, privacy and data-sharing facts stay beside their choices", async () => {
  const noop = () => {};
  const settings = await window.orion.getSettings();
  const render = (tab, values = {}, preferences = {}) => markup(SettingsPanel, { values: { ...settings, ...values }, loads: { config: {}, appearance: {}, zoom: {} },
    target: { tab }, onTab: noop, onSave: noop, onError: noop, providers: null, update: {}, preferences, onPreferences: noop })
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  // Read before anything is turned on: what it may cost, send and never do.
  const idle = render("behavior", {}, { automaticChoiceMade: false });
  for (const fact of [/can cost money, even in the tray/, /up to 16 checks, four messages and two private actions/, /can use more requests/,
    /send your provider a recent exchange, assignments, notes and task names/, /sends new filenames to your provider, and document text only if you allow it/,
    /can never replace or delete files, run commands, use connected accounts or message other people/]) assert.match(idle, fact);
  assert.match(render("models", { compaction: "model" }), /each summary can be an extra paid request/);
  assert.match(render("subagents"), /searches go to this service/);
  assert.match(render("system"), /Keys are saved as plain text/);
  const providers = readFileSync(new URL("ProvidersSettings.jsx", RENDERER), "utf8");
  assert.match(providers, /A backup receives your conversation, tool results and attachments\./);
  assert.match(providers, /Any compatible API provider can receive your conversation, tool results and attachments, sometimes two at once/);
  // What a watched folder sends is said for each bot, by its present choice.
  const bot = { id: "a", enabled: true, drafts: true, assignment: true, folder: { scope: "documents" } };
  assert.match(botChoice(bot, { automaticFollowUps: true, automaticActions: true }, "").why, /filenames and eligible document contents can reach the provider/);
});

test("text for a state shows only in that state", async () => {
  const settings = await window.orion.getSettings();
  const noop = () => {};
  const page = (tab, values) => markup(SettingsPanel, { values: { ...settings, ...values }, loads: { config: {}, appearance: {}, zoom: {} },
    target: { tab }, onTab: noop, onSave: noop, onError: noop, providers: null, update: {}, preferences: {}, onPreferences: noop });
  const running = page("behavior", { schedulerEnabled: true });
  assert.match(running, /Turn off to pause schedules/);
  assert.doesNotMatch(running, /you can still message your bots|Paused/);
  assert.match(page("behavior", { schedulerEnabled: false }), /Paused; you can still message your bots/);
  assert.match(page("behavior", { runsDisabled: true }), /Paused by your administrator; your schedule is saved/);
  assert.match(page("behavior", { learningMode: "off" }), /Bots save nothing by themselves/);
  assert.doesNotMatch(page("behavior", { learningMode: "auto" }), /Bots save nothing/);
  // Standing instructions from chats wait unless Auto was chosen, not only the default.
  assert.match(page("behavior", { learningMode: "auto" }), /standing instructions, may wait for review/);
});

// Balancing sends a request to more than the chosen provider, and hides the
// backup choice of API providers with what it says a backup receives.
test("the provider texts say who receives requests, with load balancing off and on", () => {
  const provider = (id, kind = "api") => ({ id, name: id, kind, apiUrl: `https://${id}.invalid/v1`, toolMode: "bridge", keyConfigured: true, models: ["m"] });
  const show = (enabled, providers = [provider("one"), provider("two")]) =>
    markup(ProvidersSettings, { view: { active: "one", model: "m", balance: { enabled, providers: [] }, providers } });
  const only = /Each request goes only to the provider you use, unless you choose a backup/;
  const any = /any compatible API provider can receive your API requests/;
  const receives = /can receive your conversation, tool results and attachments, sometimes two at once/;
  const backup = /A backup receives your conversation, tool results and attachments/;
  for (const text of [only, receives, backup]) assert.match(show(false), text);
  assert.doesNotMatch(show(false), any);
  for (const text of [any, receives]) assert.match(show(true), text);
  for (const text of [only, backup]) assert.doesNotMatch(show(true), text);
  // One saved provider left: the switch still shows, so what it does is said.
  for (const text of [any, receives]) assert.match(show(true, [provider("one")]), text);
});
