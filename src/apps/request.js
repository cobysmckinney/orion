// Only built-in adapters construct requests. Credentials are attached here,
// after checking the exact destination. The model cannot supply URLs,
// arbitrary request bodies, HTTP methods, credentials or headers.
import { readLimited } from "../http-body.js";
import { MAX_INBOX_MESSAGES } from "../event-task.js";

export const MAX_APP_RESPONSE = 4 * 1024 * 1024;
const MAX_CALLS = 26;
const SECRET_FIELD = /^(?:token|session|api_token|api_key|access_token|refresh_token|authorization|client_secret)$/i;
const SAFE_HEADERS = new Set(["accept", "content-type", "notion-version", "intercom-version", "api-version", "x-api-version"]);
const outside = () => new AppProblem("This request is outside the app’s permitted operations.", "invalid");

export class AppProblem extends Error {
  // A watch can try again after a temporary failure. "unavailable" alone
  // does not say so: a redirect or an unreadable answer has it as well.
  temporary = false;
  constructor(message, reason = "unavailable") {
    super(message);
    this.reason = reason;
  }
}

// The connection failed, or the server was busy or down. A failed connection
// always carries a code. A refused redirect, a partial answer or one that
// cannot be read does not.
function temporaryFailure(error, response) {
  if (response && !response.ok) return !response.redirected && (response.status === 429 || response.status >= 500);
  return typeof error?.cause?.code === "string";
}

// Never surface a request, provider response, storage exception or URL as
// part of an error. It may include credentials or private account content.
export function appProblem(error) {
  return error instanceof AppProblem ? error : new AppProblem("The app did not complete the request. Check your connection and try again.");
}

export function appToken(value) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{6,8192}$/.test(value)) {
    throw new AppProblem("Enter the app token without spaces or a header prefix.", "invalid");
  }
  return value;
}

function authorization(kind, value) {
  const token = appToken(value);
  switch (kind) {
    case "bearer": return ["Authorization", "Bearer " + token];
    case "raw": return ["Authorization", token];
    case "private-token": return ["Private-Token", token];
    case "token": return ["Authorization", "Token " + token];
    case "pagerduty": return ["Authorization", "Token token=" + token];
    case "tanium": return ["session", token];
    case "figma": return ["X-Figma-Token", token];
    case "basic-token": return ["Authorization", "Basic " + Buffer.from(token + ":api_token").toString("base64")];
    default: throw new AppProblem("This app needs a supported sign-in method.", "invalid");
  }
}

function responseProblem(status) {
  if (status === 401) return new AppProblem("This sign-in has expired or the token is invalid. Reconnect the app.", "expired");
  if (status === 403) return new AppProblem("This account cannot read that data. Check the app’s permissions.", "permissions");
  if (status === 404) return new AppProblem("The item is missing or this account cannot open it.", "missing");
  if (status === 429) return new AppProblem("The app is limiting requests. Try again later.", "rate_limited");
  if (status === 400 || status === 422) return new AppProblem("The app rejected the input. Check the search or item ID.", "invalid");
  return new AppProblem("The app could not answer. Try again later.");
}

export function appRequest(app, credential, { signal, fetchImpl = globalThis.fetch, timeout, gmailInbox = false } = {}) {
  // A private server and its key are one credential. Its adapter builds
  // the exact address from that binding. A read cannot supply a URL.
  const binding = app.bindEndpoint?.(credential);
  const endpoint = binding?.endpoint;
  if (app.auth === "tanium" && !endpoint) throw new AppProblem("Choose a Tanium API host in Accounts.", "invalid");
  // A certificate connection supplies its own HTTPS transport. It still
  // goes through the same address, header, response and cancellation checks.
  const send = binding?.send ?? fetchImpl;
  const [key, value] = authorization(app.auth, credential.accessToken);
  const deadline = AbortSignal.timeout(timeout ?? binding?.timeout ?? 30_000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // Gmail inbox triggers list once and read every header before filtering.
  const maxCalls = app.id === "google" && gmailInbox === true ? 1 + MAX_INBOX_MESSAGES : MAX_CALLS;
  let calls = 0;
  return async function request({ url, method = "GET", headers = {}, body, ...parameters }) {
    combined.throwIfAborted();
    const bound = endpoint?.({ ...parameters, method });
    if (endpoint && (url !== undefined || !bound)) throw outside();
    const address = new URL(bound ?? url);
    const allowed = endpoint ? address.href === bound : app.hosts.includes(address.hostname);
    if (++calls > maxCalls || !allowed || address.protocol !== "https:" ||
        address.port || address.username || address.password || address.hash ||
        !["GET", "POST"].includes(method) || (method === "GET" && body !== undefined) ||
        Object.keys(headers).some(name => !SAFE_HEADERS.has(name.toLowerCase()))) {
      throw outside();
    }
    const outgoing = new Headers(headers);
    outgoing.set(key, value);
    if (!outgoing.has("Accept")) outgoing.set("Accept", "application/json");
    if (body !== undefined) outgoing.set("Content-Type", "application/json");
    let response;
    try {
      response = await send(address.href, {
        method, headers: outgoing, redirect: "error", credentials: "omit", signal: combined,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => {});
        throw responseProblem(response.status);
      }
      const { bytes, truncated } = await readLimited(response, MAX_APP_RESPONSE);
      if (truncated) throw new AppProblem("The app returned too much data. Narrow the request.", "too_large");
      // Some account endpoints, including Todoist's user record, can
      // include a token beside the display name. Drop secret fields
      // entirely before admitting any response to an adapter.
      const json = JSON.parse(bytes.toString("utf8"), (key, field) => SECRET_FIELD.test(key) ? undefined : field);
      // A proxy can echo a header as a value, a property name, or just
      // the encoded portion of Basic auth. Compare the encoded JSON forms
      // too, so quotation marks in a token don't defeat this check.
      const text = JSON.stringify(json);
      const secret = JSON.stringify(credential.accessToken).slice(1, -1);
      if (text.includes(secret) || (app.auth === "basic-token" && text.includes(value.slice("Basic ".length)))) {
        throw new AppProblem("The app returned an unusable response.");
      }
      return json;
    } catch (error) {
      signal?.throwIfAborted();
      const problem = deadline.aborted ? new AppProblem("The app took too long. Try again later.", "timeout")
        : app.requestProblem?.(error, response?.status, response?.redirected) ?? appProblem(error);
      problem.temporary = deadline.aborted || temporaryFailure(error, response);
      throw problem;
    }
  };
}
