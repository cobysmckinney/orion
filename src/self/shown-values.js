// What the tools about Gizmo itself may show of an address or a model's name
// (#1540). Both can carry a person's or a company's name: a local model is
// chosen by its path, and an internal server is named after who runs it.
import { isPrivateAddress } from "../web-guard.js";

const INTERNAL_NAME = /\.(localhost|local|localdomain|internal|intranet|corp|home|lan|private|home\.arpa|ts\.net)$/;
const CUSTOM_ADDRESS = "a custom address";

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (/^[\d.]+$/.test(host) || host.includes(":")) return isPrivateAddress(host);
  return !host.includes(".") || INTERNAL_NAME.test(host);
}

// A public address as its host; any other as "a custom address".
export function shownAddress(address) {
  try {
    const { host, hostname } = new URL(address);
    return hostname && !isPrivateHost(hostname) ? host : CUSTOM_ADDRESS;
  } catch { return CUSTOM_ADDRESS; }
}

// A name as saved is cut to this (cleanName, src/providers.js), and so is a
// host used as one.
const NAME_CHARS = 40;
const HOST_SHAPE = /^([a-z\d_-]+(\.[a-z\d_-]+)*\.?|\[[\da-f:.]+\]?)$/i;

// Whether a provider's name may be a private host's. An edited address keeps
// the name its old host gave it. One lower-case word can be a computer's name
// ("jane-pc"), and one cut short no longer shows what it ended in.
function namesPrivateHost(name) {
  const host = name.trim().replace(/^[a-z][a-z\d+.-]*:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (!HOST_SHAPE.test(host)) return false;
  if (!/[.:]/.test(host)) return host === host.toLowerCase();
  return name.length >= NAME_CHARS || isPrivateHost(host);
}

// A provider's own name, or its address's host when that is where the name
// came from or may have.
export function shownProvider({ kind, name, apiUrl }) {
  if (!apiUrl) return !namesPrivateHost(name) ? name : kind === "codex" ? "Codex" : "Claude Code";
  let host = "";
  try { host = new URL(apiUrl).hostname.slice(0, NAME_CHARS); } catch { /* no host to compare */ }
  return name === host || namesPrivateHost(name) ? shownAddress(apiUrl) : name;
}

// A model's id as it is ("meta-llama/llama-4"), of a path only the last name.
export function shownModel(model) {
  const name = String(model ?? "");
  const path = /\\|:\/\/|^[/~.]|^[a-z]:|^file:/i.test(name) || /\/.*\.(gguf|ggml|safetensors|bin|onnx|pth?)$/i.test(name);
  return path ? name.split(/[\\/]+/).findLast(Boolean) ?? "" : name;
}
