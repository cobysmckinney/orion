// A site or proxy that asks for a user name and password through the browser
// itself (HTTP Basic, Digest, NTLM or Negotiate; #1606). Only the user can
// answer, in the Browser panel. What they type goes from the panel to
// Electron's login callback and nowhere else. The model is told that a site
// asks the user to sign in.
const SIGN_IN_REQUEST_ID = /^s[1-9][0-9]{0,8}$/;
export const MAX_SIGN_IN_NAME = 256;
export const MAX_SIGN_IN_PASSWORD = 1024;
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

// Who asks, for display. details and info are Electron's "login" event's.
//   site       host, with its port unless it is the usual one
//   proxy      a proxy asks, not the site
//   embedded   something inside the page asks, not the page being opened
//   page       the host of the page it is in, when that is another host
//   encrypted  whether the connection to it is known to be encrypted
//              (Electron does not say for a proxy, and few are)
export function signInAsker(details, info, pageUrl) {
  const proxy = info?.isProxy === true;
  const protocol = protocolOf(details?.url);
  const host = /^[A-Za-z0-9.\-:[\]_]+$/.test(info?.host ?? "") ? info.host.slice(0, 255) : "";
  const port = Number(info?.port);
  const site = host && port > 0 && (proxy || DEFAULT_PORTS[protocol] !== port) ? `${host}:${port}` : host;
  const embedded = !proxy && !(details?.isMainFrame === true && details?.isRequestForNavigation === true);
  const page = embedded ? hostnameOf(pageUrl) : "";
  return { site, proxy, embedded, page: page === host ? "" : page, encrypted: !proxy && (protocol === "https:" || protocol === "wss:") };
}

// Requests that one answer settles: the same challenge from the same place.
export const signInKey = (info) => JSON.stringify([info?.isProxy === true, info?.scheme, info?.host, info?.port, info?.realm]);

const asker = ({ site, proxy }) => (proxy ? `The network's proxy ${site}`.trim() : site || "The site");
export const SIGN_IN_NEED = "asks the user to sign in";

// What the model is told while a site waits for the user to sign in.
export function signInWaitNote(request) {
  return `${asker(request)} ${SIGN_IN_NEED}. Only the user can, in the Browser panel: call show for this tab and ask the user to sign in there, never in the chat. ` +
    "The page does not continue until they do; afterwards use wait_for or snapshot. Do not try to get around it.";
}
