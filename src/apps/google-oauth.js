// Only the main process reads the desktop client file or sees this bundle.
// The file supplies two values. It never chooses a URL, even on refresh.
import { AppProblem } from "./request.js";
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { waitOrAbort } from "../abortable-sleep.js";
import { createPkce, createState } from "../graph/oauth.js";
import { readLimited } from "../http-body.js";
import { requestSignal } from "../request-signal.js";
import { GOOGLE_PERMISSIONS } from "./directory.js";

const scopeUrls = new Map(GOOGLE_PERMISSIONS.map(({ id, scope }) => [id, `https://www.googleapis.com/auth/${scope}`]));
const SIGN_IN_MS = 10 * 60_000;
const TOKEN_MS = 30_000;
const REFRESH_EARLY_MS = 60_000;

// Only fixed descriptions of temporary failures can reach a brief or
// watch. Neither a provider's response body nor a transport error is safe.
export function googleRetryReason(reason) {
  switch (reason) {
    case "rate_limited": return "Google is limiting requests.";
    case "timeout": return "Google did not respond in time.";
    case "unavailable": return "Google Workspace is temporarily unavailable.";
    default: return "";
  }
}

const temporary = reason => new AppProblem(googleRetryReason(reason) + " Try again later.", reason);

function checkGroups(groups) {
  if (!Array.isArray(groups) || !groups.length || groups.length > scopeUrls.size ||
      new Set(groups).size !== groups.length || ![...groups].every(id => scopeUrls.has(id))) {
    throw new AppProblem("Choose one or more Google Workspace permissions.", "permissions");
  }
}

function clientInfo(clientId, clientSecret) {
  if (typeof clientId !== "string" || !/^[a-zA-Z0-9_-]{1,256}\.apps\.googleusercontent\.com$/.test(clientId) ||
      typeof clientSecret !== "string" || !/^[a-zA-Z0-9_.~-]{1,256}$/.test(clientSecret)) {
    throw new AppProblem("Choose the JSON file for a Google OAuth Desktop app client.", "invalid");
  }
  return { clientId, clientSecret };
}

function readClient(json) {
  let file;
  if (typeof json === "string" && json.length <= 65_536) {
    try { file = JSON.parse(json.replace(/^\uFEFF/, "")); } catch { /* A parse error can include the secret. */ }
  }
  const installed = file?.web ? null : file?.installed;
  return clientInfo(installed?.client_id, installed?.client_secret);
}

function checkCancelled(signal) {
  // Cancellation reasons, browser errors and provider messages can contain credentials.
  if (signal?.aborted) throw new DOMException("Google sign-in was cancelled.", "AbortError");
}

function authorizeUrl({ clientId, groups, redirectUri, state, challenge }) {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", state, nonce: createState(),
    code_challenge: challenge, code_challenge_method: "S256",
    scope: ["openid", "email", ...groups.map(id => scopeUrls.get(id))].join(" "),
    access_type: "offline", prompt: "consent select_account",
  }).toString();
  return url.href;
}

function answer(response, status, message) {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close",
    "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  }).end(message);
}

// Google's desktop redirect is a numeric loopback address. Nothing from the
// request is echoed to the browser. Even the success page precedes redemption.
async function authorizationCode({ clientId, groups, challenge, openExternal, signal }) {
  const state = createState();
  const expected = Buffer.from(state);
  const deadline = requestSignal(signal, SIGN_IN_MS);
  const { promise, resolve, reject } = Promise.withResolvers();
  let host, redirectUri;
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.headers.host !== host || !request.url?.startsWith("/?")) {
      return answer(response, 404, "Unknown sign-in page.");
    }
    const params = new URLSearchParams(request.url.slice(2));
    const actual = Buffer.from(params.get("state") ?? "");
    if (params.getAll("state").length !== 1 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return answer(response, 400, "This sign-in link is invalid.");
    }
    if (params.has("error")) {
      answer(response, 400, "Sign-in did not finish. Return to Gizmo.");
      reject(new AppProblem("Google sign-in was declined. Check consent and your organization’s app access settings."));
      return;
    }
    const code = params.get("code");
    if (!code || params.getAll("code").length !== 1) return answer(response, 400, "This sign-in link is incomplete.");
    answer(response, 200, "Return to Gizmo to check your Google connection. You can close this tab.");
    resolve({ code, redirectUri });
  });
  server.on("error", () => reject(new AppProblem("Could not start Google sign-in on this computer.")));
  try {
    server.listen(0, "127.0.0.1", async () => {
      if (deadline.aborted) return;
      host = `127.0.0.1:${server.address().port}`;
      redirectUri = `http://${host}`;
      try {
        const opened = await openExternal(authorizeUrl({ clientId, groups, redirectUri, state, challenge }));
        if (opened !== false) return;
      } catch { /* Do not forward the sign-in URL from the opener. */ }
      reject(new AppProblem("Could not open your browser for Google sign-in."));
    });
    return await waitOrAbort(promise, deadline);
  } catch (error) {
    checkCancelled(signal);
    if (deadline.aborted) throw new AppProblem("Google sign-in timed out. Start again when ready.");
    throw error;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function postToken(form, signal, fetchImpl) {
  const deadline = requestSignal(signal, TOKEN_MS);
  let response, payload, retry;
  try {
    response = await waitOrAbort(fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", redirect: "error", credentials: "omit", signal: deadline,
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    }), deadline);
    // An empty response or an intermediary's error page is common here.
    // Neither can tell us whether the saved grant is still valid.
    if (response.status === 429) retry = "rate_limited";
    else if (response.status === 408) retry = "timeout";
    else if (response.status >= 500) retry = "unavailable";
    if (retry) response.body?.cancel().catch(() => {});
    else {
      const { bytes, truncated } = await waitOrAbort(readLimited(response, 65_536), deadline);
      if (!truncated) payload = JSON.parse(bytes.toString("utf8"));
    }
  } catch (error) {
    checkCancelled(signal);
    throw temporary(deadline.aborted || error?.name === "TimeoutError" ? "timeout" : "unavailable");
  }
  checkCancelled(signal);
  if (retry) throw temporary(retry);
  if (!response.ok || !payload || payload.error) {
    if (payload?.error === "invalid_grant") throw new AppProblem("Google access expired or was revoked. Sign in again.", "expired");
    if (!payload || ["temporarily_unavailable", "server_error"].includes(payload.error)) throw temporary("unavailable");
    throw new AppProblem("Google authorization failed. Check your Desktop app client and sign in again.", "invalid");
  }
  return payload;
}

const isToken = value => typeof value === "string" && value.length <= 16_384 && /^[A-Za-z0-9._~+/-]+=*$/.test(value);

async function exchange(client, grant, groups, signal, fetchImpl) {
  checkCancelled(signal);
  const reply = await postToken({ client_id: client.clientId, client_secret: client.clientSecret, ...grant }, signal, fetchImpl);
  const refreshToken = reply.refresh_token ?? grant.refresh_token;
  if (!grant.refresh_token && !isToken(refreshToken)) throw new AppProblem("Google did not grant offline access. Sign in again and allow access.", "permissions");
  if (!isToken(refreshToken) || !isToken(reply.access_token) || !Number.isSafeInteger(reply.expires_in) || reply.expires_in < 1 ||
      (reply.token_type !== undefined && (typeof reply.token_type !== "string" || reply.token_type.toLowerCase() !== "bearer"))) {
    throw new AppProblem("Google returned invalid sign-in details. Try again later.");
  }
  // A user may grant only some services. Never add an unselected grant,
  // even if the same client has previously been used for other services.
  const scopes = new Set(typeof reply.scope === "string" ? reply.scope.split(/\s+/) : []);
  const granted = grant.refresh_token && reply.scope === undefined ? groups : groups.filter(id => scopes.has(scopeUrls.get(id)));
  if (!granted.length) throw new AppProblem("No selected Google Workspace permissions were granted. Sign in again.", "permissions");
  return { ...client, accessToken: reply.access_token, refreshToken, expiresAt: Date.now() + Math.min(reply.expires_in, 86_400) * 1000, granted };
}

export async function googleSignIn({ clientJson, scopes, openExternal, signal, fetchImpl = globalThis.fetch }) {
  checkCancelled(signal);
  const client = readClient(clientJson);
  checkGroups(scopes);
  const groups = [...scopes];
  const { verifier, challenge } = createPkce();
  const { code, redirectUri } = await authorizationCode({ clientId: client.clientId, groups, challenge, openExternal, signal });
  return exchange(client, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }, groups, signal, fetchImpl);
}

export async function googleAccess(credential, { signal, fetchImpl = globalThis.fetch } = {}) {
  checkCancelled(signal);
  const client = clientInfo(credential?.clientId, credential?.clientSecret);
  checkGroups(credential.granted);
  if (!isToken(credential.refreshToken)) throw new AppProblem("Sign in to Google again to allow offline access.", "expired");
  if (isToken(credential.accessToken) && Number.isSafeInteger(credential.expiresAt) && credential.expiresAt > Date.now() + REFRESH_EARLY_MS) {
    return credential;
  }
  return exchange(client, { grant_type: "refresh_token", refresh_token: credential.refreshToken }, [...credential.granted], signal, fetchImpl);
}
