// One exact host name for Windows sign-in (src/browser/windows-sign-in.js),
// for the user's list, the machine policy and the panel's field alike.
export const MAX_SIGN_IN_HOSTS = 100;
export const SIGN_IN_HOST_HELP = "Enter one exact host name, such as intranet or portal.example.com, without https://, a port, a path or *.";
const LABEL = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;

// The name in lower case, or null for anything else: a wildcard, a suffix
// (".example.com"), an address, a port, a path, a list, an IP address or
// letters outside ASCII (a look-alike must be entered in its xn-- form).
export function signInHost(value) {
  const host = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!host || host.length > 253 || !host.split(".").every((label) => LABEL.test(label))) return null;
  // Chromium reads "10.1" and "0x7f000001" as IP addresses.
  try { return new URL(`http://${host}/`).hostname === host && !/(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(host) ? host : null; } catch { return null; }
}
