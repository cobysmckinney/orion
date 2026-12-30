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

// A provider the user did not name is called by its host.
export function shownProvider({ name, apiUrl }) {
  try { return name === new URL(apiUrl).hostname ? shownAddress(apiUrl) : name; } catch { return name; }
}

// A model's id as it is ("meta-llama/llama-4"), of a path only the last name.
export function shownModel(model) {
  const name = String(model ?? "");
  const path = /\\|:\/\/|^[/~.]|^[a-z]:|^file:/i.test(name) || /\/.*\.(gguf|ggml|safetensors|bin|onnx|pth?)$/i.test(name);
  return path ? name.split(/[\\/]+/).findLast(Boolean) ?? "" : name;
}
