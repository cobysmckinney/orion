import { randomUUID } from "node:crypto";
import { isEnvisionAddress, apiDialect, checkEnvisionToken, envisionModel } from "./envision.js";
import { runtimeKind } from "./model-runtimes/common.js";
import { mkdirSync, lstatSync, realpathSync } from "node:fs";
import {
  CONFIG_DIR, CONFIG_PATH, SESSION_DIR,
  TOOLS_DIR, SUBAGENTS_DIR,
} from "./constants.js";
import { readSetting, readSettings, isOpenAiEndpoint, SETTINGS } from "./settings-registry.js";
import { keyStore, keySavedNote } from "./key-store.js";
import { palantirDialect, sameAddress, ENVISION_MODELS } from "./provider-presets.js";
import { botKnowledge, knowledgeDirectory } from "./bot-knowledge.js";
import { defineStore } from "./core/store.js";

export function ensureExtensionDirs() {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(TOOLS_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(SUBAGENTS_DIR, { recursive: true, mode: 0o700 });
    mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
    // A bot creates its folder on first use. A late refresh must not
    // recreate it after the user removed the bot.
    const { id, skills } = botKnowledge();
    if (id === null) mkdirSync(knowledgeDirectory(skills), { recursive: true, mode: 0o700 });
  } catch {}
}

export function parseConfig(text, configPath) {
  const config = Object.create(null);
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();

    if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid configuration at ${configPath}:${index + 1}. Expected KEY=value.`);
    }

    const value = line.slice(separator + 1).trim();
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Invalid configuration at ${configPath}:${index + 1}. Values must be single-line text without null characters.`);
    }

    config[key] = value;
  }

  return config;
}

export function normalizeConfigValue(key, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} cannot be empty.`);
  }

  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${key} must be single-line text without null characters.`);
  }

  if (key === "MODEL_RUNTIME") return runtimeKind(value);

  if (key === "MODEL" && !ENVISION_MODELS.includes(value) && /\s|[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("MODEL must be a model ID without spaces or control characters.");
  }

  if (key !== "API_URL" || isEnvisionAddress(value)) {
    return value;
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("API_URL must be a valid http:// or https:// base URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("API_URL must use http:// or https://.");
  }

  if (url.username || url.password) {
    throw new Error("Put authentication in API_KEY, not in API_URL.");
  }

  if (url.search || url.hash) {
    throw new Error("API_URL must not contain a query string or fragment.");
  }

  return value.replace(/\/+$/, "");
}

// A model ID for a provider of this dialect: an Envision name may have
// spaces (envisionModel), any other ID may not.
export function normalizeModelId(value, dialect = "openai") {
  if (dialect !== "envision") return normalizeConfigValue("MODEL", value);
  if (typeof value !== "string" || !value.trim()) throw new Error("MODEL cannot be empty.");
  return envisionModel(value.trim());
}

// The config file through the store layer (src/core/store.js). Its value is
// the file's text, which must parse: a file that does not (cut short, garbage,
// a line that is not KEY=value) is set aside as config.unreadable-<time> and
// its last good copy, config.bak, put back. An empty file is no settings, as
// it always was: someone who empties it to remove a key does not get the key
// back from config.bak. A symlinked config file is the file it points to, so
// writes go through the link.
const configStore = defineStore({
  name: "config",
  path: () => {
    try { return lstatSync(CONFIG_PATH).isSymbolicLink() ? realpathSync(CONFIG_PATH) : CONFIG_PATH; }
    catch { return CONFIG_PATH; }
  },
  parse: (text) => { parseConfig(text, CONFIG_PATH); return text; },
  format: (text) => text,
  empty: () => "",
  allowEmpty: true,
});

// What was done about the last config file that could not be read, until
// Gizmo saves the config again: readTunables warns about it, so a typo in a
// hand edit is still pointed out although the request goes ahead.
let configDamage = null;

// The file as written, without the keys kept in the protected store.
function readConfigFile() {
  const { value, incident, problem } = configStore.check();
  if (incident) configDamage = { incident, problem };
  return parseConfig(value, CONFIG_PATH);
}

// The settings that hold a secret (API_KEY, SEARCH_API_KEY): kept in the
// protected store (src/key-store.js) and read back here.
const SECRET_KEYS = SETTINGS.filter((entry) => entry.type === "secret").map((entry) => entry.key);
const secretName = (key) => `config:${key}`;
// API_KEY belongs to the address it was saved for; the search key's owner is
// recorded separately (SEARCH_KEY_PROVIDER, src/search-key.js).
const secretBinding = (key, config) => (key === "API_KEY" ? String(config.API_URL ?? "") : null);
const ADDRESS_CHANGED = "The configured address changed. Enter the API key for the selected service.";

// The saved configuration with its keys: a key found in the file is moved to
// the protected store on this first read, and a key held only there is read
// back (API_KEY only for the address it was saved for).
export function readSavedConfig() {
  const config = readConfigFile();
  const store = keyStore();
  if (!store.active) return config;
  const items = SECRET_KEYS.map((key) => ({ name: secretName(key), fileValue: config[key] ?? "", binding: secretBinding(key, config) }));
  const { values, strip } = store.resolve(items, { sameBinding: sameAddress });
  for (const key of SECRET_KEYS) {
    const value = values.get(secretName(key));
    if (value) config[key] = value; else delete config[key];
  }
  if (strip.size) removePlainKeys(SECRET_KEYS.filter((key) => strip.has(secretName(key))), config);
  return config;
}

// Removes keys the store now holds from the file, each only while the file
// still has the value that was stored (another process may have changed it).
// Read and replaced under the file's lock, like every config write.
function removePlainKeys(keys, stored) {
  try {
    configStore.update((text) => {
      const now = parseConfig(text, CONFIG_PATH);
      const gone = new Set(keys.filter((key) => now[key] && now[key] === stored[key]));
      if (!gone.size) return undefined;
      return configLines(text).filter((line) => !gone.has(configLineKey(line))).join("\n") + "\n";
    });
  } catch { /* moved on a later read */ }
}

function configDamageWarning() {
  if (!configDamage) return null;
  const { incident, problem } = configDamage;
  const using = incident.outcome === "set_aside" ? "the defaults" : "its last good copy";
  const kept = incident.kept ? ` Your file is kept as ${incident.kept} beside it: correct it there and copy it back.` : "";
  return `${CONFIG_PATH} could not be read (${problem ?? "damaged"}), so Gizmo uses ${using}.${kept}`;
}

function configLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function configLineKey(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  return trimmed.slice(0, trimmed.indexOf("=")).trim();
}

// A quick pause and resume can fall between two background checks.
// Store the revision with the switch, under the same lock. A comment
// is ignored by older readers and never becomes a model setting.
const scheduleMarker = /^# Gizmo scheduling resumed ([a-f0-9-]{36})$/m;
export function schedulingRevision() {
  return configStore.read().match(scheduleMarker)?.[1];
}

// Read just the switch and revision, without resolving saved credentials
// on every page of a source check.
export function schedulingState() {
  const text = configStore.read();
  return { revision: text.match(scheduleMarker)?.[1], enabled: readSetting("SCHEDULER_ENABLED", parseConfig(text, CONFIG_PATH)) };
}

// A read may outlive a pause and a subsequent resume. Scheduled checks
// require the switch on. A review must keep its original switch state.
export function schedulingGuard(expected = { enabled: true, revision: schedulingRevision() }) {
  return () => {
    const current = schedulingState();
    return current.revision === expected.revision && current.enabled === expected.enabled;
  };
}

// Updates keys where they already appear (every occurrence, since the last
// one wins on read), appends new keys, and keeps comments and ordering.
// The file is read and replaced under its lock, so two Gizmo processes
// saving settings at once both keep their change; it is replaced atomically
// (a same-directory temporary file, flushed, then renamed) and always ends up
// owner-only (0600). Pass forApiUrl when entering a key for an existing
// address, or setupFrom when replacing the connection shown at setup.
// Returns false without saving when the condition no longer holds.
export function saveConfig(config, options) {
  return configStore.update(configChange(config, options)) !== undefined;
}

// saveConfig for the desktop's main process (Settings): waiting for another
// process's lock on the file never holds up the window (updateAsync).
export async function saveConfigAsync(config, options) {
  const change = configChange(config, options);
  if (!Object.hasOwn(config, "SCHEDULER_ENABLED") || String(config.SCHEDULER_ENABLED).trim() === "0") {
    return (await configStore.updateAsync(change)) !== undefined;
  }
  // Settings, the tray and /config resume while the switch is still off.
  // Never hold the config lock across a source check or a user decision.
  const previous = configStore.read();
  const paused = parseConfig(previous, CONFIG_PATH).SCHEDULER_ENABLED === "0";
  const revision = previous.match(scheduleMarker)?.[1];
  let verify;
  if (paused) {
    const { resumeSchedules } = await import("./schedule-resume.js");
    verify = await resumeSchedules(revision, { ...options?.eventSources, reviewMissed: options?.reviewMissed });
    if (!verify) return false;
  }
  return (await configStore.updateAsync(text => {
    if ((parseConfig(text, CONFIG_PATH).SCHEDULER_ENABLED === "0") !== paused || text.match(scheduleMarker)?.[1] !== revision) {
      throw new Error("Scheduling changed. Check the schedule again.");
    }
    verify?.();
    return change(text);
  })) !== undefined;
}

// Settings text with scheduling off and everything else as it was, for an
// import that writes the file itself (src/data-transfer.js).
export const withSchedulingOff = (text) => configChange({ SCHEDULER_ENABLED: "0" })(text);

// Snapshot the request before waiting for the file lock.
// guard(current) may throw to refuse the write, seeing what is saved now.
function configChange(input, { forApiUrl, setupFrom, guard } = {}) {
  const config = { ...input };
  const { API_URL: previousUrl, API_KEY: previousKey } = setupFrom ?? {};
  for (const [key, value] of Object.entries(config)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(String(value))) {
      throw new Error(`Configuration ${key} must be a single-line KEY=value entry.`);
    }
  }
  // A key the protected store took leaves the file (every line of it).
  return (text) => {
    // Check both directions under the lock, before touching either copy of
    // the key. The file may have changed while a prompt or a lock was open.
    const current = parseConfig(text, CONFIG_PATH);
    guard?.(current);
    if (setupFrom && (current.API_URL !== previousUrl || (current.API_KEY && current.API_KEY !== previousKey))) return undefined;
    if (forApiUrl !== undefined && !sameAddress(current.API_URL, forApiUrl)) return undefined;
    if (Object.hasOwn(config, "API_URL") && !Object.hasOwn(config, "API_KEY") &&
        current.API_KEY && !sameAddress(current.API_URL, config.API_URL)) throw new Error(ADDRESS_CHANGED);
    const inFile = keptInFile(config, current);
    configDamage = null;
    const written = new Set();
    const resumed = current.SCHEDULER_ENABLED === "0" && Object.hasOwn(config, "SCHEDULER_ENABLED") &&
      String(config.SCHEDULER_ENABLED).trim() !== "0";
    const lines = configLines(text).flatMap((line) => {
      if (resumed && scheduleMarker.test(line)) return [];
      const key = configLineKey(line);
      if (key === null || !Object.hasOwn(config, key)) return [line];
      if (!inFile(key)) return [];
      written.add(key);
      return [`${key}=${config[key]}`];
    });
    for (const [key, value] of Object.entries(config)) {
      if (!written.has(key) && inFile(key)) lines.push(`${key}=${value}`);
    }
    if (resumed) lines.push(`# Gizmo scheduling resumed ${randomUUID()}`);
    return lines.join("\n") + "\n";
  };
}

// Puts the secrets among the changes into the protected store. Returns
// whether a setting is (also) written to the file: every other setting is,
// and a secret is while copies are kept for earlier releases or when the
// store is missing or fails (src/key-store.js).
function keptInFile(changes, saved) {
  const secrets = SECRET_KEYS.filter((key) => Object.hasOwn(changes, key));
  const store = secrets.length ? keyStore() : null;
  if (!store?.active) return () => true;
  const after = { ...saved, ...changes };
  const items = secrets.map((key) => ({ name: secretName(key), value: String(changes[key] ?? ""), binding: secretBinding(key, after) }));
  const plain = store.keep(items, { sameBinding: sameAddress });
  return (key) => !secrets.includes(key) || plain.has(secretName(key));
}

// ---------------------------------------------------------------------------
// Tunable configuration. Every key is defined once in src/settings-registry.js
// (type, default, range); every tunable is optional and every failure falls
// back to that default with a warning instead of breaking the session, because
// these values are edited by hand in ~/.edith/config.
// ---------------------------------------------------------------------------

export { isOpenAiEndpoint };

// Reads and validates every key in one place so the agent loop has a single,
// already-clamped settings object to use for a request. warnings lists every
// problem in the file (invalid values, unknown keys with the nearest known
// key), whichever part of Gizmo reads that key.
export function readTunables(config = readSavedConfig()) {
  const { values, warnings } = readSettings(config, process.env);
  const damage = configDamageWarning();
  if (damage) warnings.unshift(damage);
  const tunables = {
    maxContextChars: values.MAX_CONTEXT_CHARS,
    keepRecentMessages: values.KEEP_RECENT_MESSAGES,
    // Tool results from earlier turns are sent shortened to this many
    // characters (0 sends them in full). The saved history keeps them whole.
    oldResultChars: values.OLD_RESULT_CHARS,
    requestRetries: values.REQUEST_RETRIES,
    requestTimeoutMs: values.REQUEST_TIMEOUT_MS,
    requestDeadlineMs: values.REQUEST_DEADLINE_MS,
    temperature: values.TEMPERATURE,
    topP: values.TOP_P,
    maxTokens: values.MAX_TOKENS,
    reasoningEffort: values.REASONING_EFFORT,
    // Off by default: marking the static preamble as cacheable only helps
    // against a provider/gateway that understands Anthropic-style
    // cache_control blocks, and could confuse one that does not, so it is
    // opt-in rather than auto-detected.
    promptCaching: values.PROMPT_CACHING,
    // Asks for token counts at the end of each streamed reply. Without a
    // saved STREAM_USAGE the default is decided for the endpoint each request
    // goes to (tunables.streamUsageAuto, applied in src/api.js); this value,
    // for the default endpoint, is what Settings shows.
    streamUsage: values.STREAM_USAGE,
    // A context window in tokens. When set, it replaces MAX_CONTEXT_CHARS
    // using the characters-per-token ratio measured from recent replies.
    contextTokens: values.CONTEXT_TOKENS,
    compaction: values.COMPACTION,
    backgroundCompaction: values.BACKGROUND_COMPACTION,
    autoCompactTokens: values.AUTO_COMPACT_TOKENS,
    // US dollars per million tokens, for cost estimates only.
    prices: {
      input: values.PRICE_INPUT_PER_MTOK,
      cachedInput: values.PRICE_CACHED_INPUT_PER_MTOK,
      output: values.PRICE_OUTPUT_PER_MTOK,
    },
    schedulerEnabled: values.SCHEDULER_ENABLED,
    // The desktop flashes the taskbar and notifies when a chat finishes or
    // needs an answer while Gizmo is not in front (src/desktop/attention.js).
    notifyChats: values.NOTIFY_CHATS,
  };
  // A saved MAX_CONTEXT_CHARS that parsed is the user's own budget and wins
  // over a detected or assumed context window (src/context-window.js).
  tunables.maxContextCharsExplicit = String(config.MAX_CONTEXT_CHARS ?? "").trim() !== "" &&
    tunables.maxContextChars === Number(String(config.MAX_CONTEXT_CHARS).trim());
  // No saved STREAM_USAGE (or an invalid one): each request decides by the
  // endpoint it is sent to, which may not be the default endpoint.
  tunables.streamUsageAuto = !["0", "1"].includes(String(config.STREAM_USAGE ?? "").trim());

  return { tunables, warnings };
}

// The warnings of this read that the last one did not have: a problem in the
// config is reported once, when it appears, not on every request. shown is
// the caller's memory ({ warnings: Set }), updated here.
export function freshConfigWarnings(shown, warnings) {
  const previous = shown.warnings ?? new Set();
  shown.warnings = new Set(warnings);
  return warnings.filter((warning) => !previous.has(warning));
}

export function normalizeToolMode(value) {
  let mode = String(value || "bridge").trim().toLowerCase();
  if (mode === "text") mode = "bridge";
  if (!["native", "bridge"].includes(mode)) {
    throw new Error("TOOL_MODE must be bridge or native. Use /tools bridge or /tools native.");
  }
  return mode;
}

// Values from the environment are used for this process only. Only answers the
// user typed are written, so an API key kept in the environment is never saved.
// Asks until the answer is a valid value for key. An empty answer uses
// fallback when one is given; otherwise it shows emptyMessage (or the
// validation error) and asks again.
export async function promptConfigValue(ui, key, label, { secret = false, askOptions, fallback = "", emptyMessage } = {}) {
  for (;;) {
    const answer = (await ui.ask(label, secret, ...(askOptions ? [askOptions] : []))).trim() || fallback;
    if (!answer && emptyMessage) {
      ui.message("SETUP", emptyMessage);
      continue;
    }
    try {
      return normalizeConfigValue(key, answer);
    } catch (err) {
      ui.message("SETUP", err.message);
    }
  }
}

// An explicit key belongs to this process. A key from the settings file
// stays with its saved address even when the environment overrides API_URL.
export function configuredApiKey(saved, env = process.env) {
  const supplied = env.API_KEY?.trim();
  if (supplied) return supplied;
  const address = env.API_URL?.trim();
  if (!saved.API_URL || (address && !sameAddress(saved.API_URL, address))) return "";
  return saved.API_KEY ?? "";
}

// Only an address and key entered together replace a provider. Other
// answers belong to the active address. An environment key can also start
// a first connection, provided nobody saved an address or key meanwhile.
export function saveApiSetup(entered, saved, apiUrl) {
  const replacing = Boolean(entered.API_URL && entered.API_KEY);
  const firstSetup = !saved.API_URL && !saved.API_KEY && !entered.API_KEY;
  return saveConfig(entered, replacing || firstSetup ? { setupFrom: saved } : { forApiUrl: apiUrl });
}

export async function loadConfig(ui) {
  const saved = readSavedConfig();
  const config = {};
  const entered = {};

  const kind = runtimeKind(process.env.MODEL_RUNTIME || saved.MODEL_RUNTIME || 'api');
  config.MODEL_RUNTIME = kind;
  if (kind === "api" && saved.API_KEY && !configuredApiKey(saved)) {
    throw new Error(ADDRESS_CHANGED);
  }
  const prompts = kind !== 'api' ? { MODEL: 'Model' } : {
    API_KEY: `API key (masked here; ${keySavedNote()})`,
    API_URL: "API base URL (without /chat/completions)",
    MODEL: "Model",
  };

  for (const [key, label] of Object.entries(prompts)) {
    const existing = process.env[key]?.trim() || saved[key] || "";

    if (existing) {
      // API_URL comes before MODEL, so an Envision model's name is known as one.
      config[key] = key === "MODEL" && kind === "api" && isEnvisionAddress(config.API_URL)
        ? normalizeModelId(existing, "envision") : normalizeConfigValue(key, existing);
      continue;
    }

    const value = await promptConfigValue(ui, key, label, { secret: key === "API_KEY", emptyMessage: `${key} cannot be empty.` });
    config[key] = value;
    entered[key] = value;
  }

  config.API_DIALECT = kind === "api" ? apiDialect(config.API_URL, process.env.API_DIALECT || saved.API_DIALECT) : "openai";
  if (palantirDialect(config.API_URL)) checkEnvisionToken(config.API_KEY);
  if (config.API_DIALECT === "envision") {
    checkEnvisionToken(config.API_KEY);
    envisionModel(config.MODEL);
  }
  config.TOOL_MODE = kind !== 'api' || config.API_DIALECT === "envision" ? 'bridge' : normalizeToolMode(
    process.env.TOOL_MODE?.trim() || saved.TOOL_MODE || "bridge"
  );

  if (Object.keys(entered).length) {
    const written = kind === "api" ? saveApiSetup(entered, saved, config.API_URL) : saveConfig(entered);
    ui.activity(written ? `Configuration saved to ${CONFIG_PATH}`
      : "Using this connection for this session. Saved settings are unchanged.");
  }

  Object.assign(process.env, config);
  return config;
}
