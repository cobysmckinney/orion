// A site or proxy that asks for a user name and password through the browser
// itself (HTTP Basic, Digest, NTLM or Negotiate; #1606). Only the user can
// answer, in the Browser panel. What they type goes from the panel to
// Electron's login callback and nowhere else. The model is told that a site
// asks the user to sign in.
const SIGN_IN_REQUEST_ID = /^s[1-9][0-9]{0,8}$/;
export const MAX_SIGN_IN_NAME = 256;
export const MAX_SIGN_IN_PASSWORD = 1024;
const MAX_SHOWN_HOST = 255;
const hasControls = (value) => /[\u0000-\u001f\u007f]/.test(value);

// The panel's answer: a name and password, or null for the name to cancel.
// Messages never repeat what was typed.
export function checkSignInAnswer(requestId, name, password) {
  if (typeof requestId !== "string" || !SIGN_IN_REQUEST_ID.test(requestId)) throw new Error("Invalid sign-in request.");
  if (name === null) return;
  if (typeof name !== "string" || !name.trim() || name.length > MAX_SIGN_IN_NAME || hasControls(name)) throw new Error("Enter a user name.");
  if (typeof password !== "string" || password.length > MAX_SIGN_IN_PASSWORD || hasControls(password)) throw new Error("Enter a password.");
}

const DEFAULT_PORTS = { "http:": 80, "https:": 443 };
const protocolOf = (url) => { try { return new URL(url).protocol; } catch { return ""; } };
const hostnameOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };

// A host as the prompt shows it. A server can use a name with characters that
// read as something else ("bank!"): those are escaped, never left out. "" for
// one too long to show whole.
function shownHost(host) {
  if (typeof host !== "string") return "";
  const shown = host.replace(/[^A-Za-z0-9.\-:[\]_%]/gu, (character) =>
    [...new TextEncoder().encode(character)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
  return shown.length <= MAX_SHOWN_HOST ? shown : "";
}

// Something in the page asks, not the page being opened.
const isEmbedded = (details, info) => info?.isProxy !== true && !(details?.isMainFrame === true && details?.isRequestForNavigation === true);

// Who asks, for display. details and info are Electron's "login" event's.
//   site       host, with its port unless it is the usual one; "" when it
//              cannot be named, and then nobody is asked
//   proxy      a proxy asks, not the site
//   embedded   something inside the page asks, not the page being opened
//   page       the host of the page it is in, when that is another host
//   encrypted  whether the connection to it is known to be encrypted
//              (Electron does not say for a proxy, and few are)
export function signInAsker(details, info, pageUrl) {
  const proxy = info?.isProxy === true;
  const protocol = protocolOf(details?.url);
  const host = shownHost(info?.host);
  const port = Number(info?.port);
  const site = host && port > 0 && (proxy || DEFAULT_PORTS[protocol] !== port) ? `${host}:${port}` : host;
  const embedded = isEmbedded(details, info);
  const page = embedded ? shownHost(hostnameOf(pageUrl)) : "";
  return { site, proxy, embedded, page: page === host ? "" : page, encrypted: !proxy && (protocol === "https:" || protocol === "wss:") };
}

// Requests that one answer settles: the same challenge from the same place,
// shown to the user in the same words. shown: everything the prompt says
// (signInAsker's result and more), so whatever would read differently, such as
// an unencrypted load of an encrypted site, asks for itself. The scheme is part
// of it too: a password meant for Digest is never sent as Basic.
export const signInKey = (shown, info) => JSON.stringify([shown, info?.scheme, info?.host, info?.port, info?.realm]);

// What failed tries are counted for: the host and port, never the realm, which
// the server can change each time. Frames of other sites count together, as a
// page can hold any number of hosts.
export function signInTriesKey(details, info, pageUrl) {
  if (isEmbedded(details, info) && hostnameOf(pageUrl) !== info?.host) return "frames";
  return JSON.stringify([info?.isProxy === true, info?.host, info?.port]);
}

// Who asks, in a sentence for the model.
export const signInAskerName = ({ site, proxy }) => (proxy ? `The network's proxy ${site}` : site);
export const SIGN_IN_NEED = "asks the user to sign in";

// What the model is told while a site waits for the user to sign in.
export function signInWaitNote(request) {
  return `${signInAskerName(request)} ${SIGN_IN_NEED}. Only the user can, in the Browser panel: call show for this tab and ask the user to sign in there, never in the chat. ` +
    "The page does not continue until they do; afterwards use wait_for or snapshot. Do not try to get around it.";
}
