import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { GOOGLE_SCOPES, googleAccess, googleSignIn } from "../src/apps/google.js";

const clientId = "orion-fixture.apps.googleusercontent.com";
const clientSecret = "secret-fixture";
const clientJson = JSON.stringify({ installed: {
  client_id: clientId, client_secret: clientSecret,
  auth_uri: "https://untrusted.invalid/auth", token_uri: "https://untrusted.invalid/token", redirect_uris: ["https://untrusted.invalid"],
} });
const scope = suffix => `https://www.googleapis.com/auth/${suffix}`;
const tokens = { token_type: "Bearer", access_token: "access-fixture", refresh_token: "1//offline-fixture", expires_in: 3600,
  scope: `openid ${scope("userinfo.email")} ${scope("gmail.readonly")}`, id_token: "not-for-storage" };
const expired = { clientId, clientSecret, accessToken: "access-fixture", refreshToken: "1//offline-fixture", expiresAt: 0, granted: ["gmail", "drive"] };
const privateData = /fixture|untrusted|not-for-storage|https?:|oauth2\.googleapis/;

// The browser is a stand-in. Only the ephemeral IPv4 listener is contacted.
function start(t, overrides = {}) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const browser = Promise.withResolvers();
  const calls = [];
  const result = googleSignIn({
    clientJson, scopes: ["gmail", "drive"], signal: controller.signal,
    openExternal: async url => browser.resolve(new URL(url)),
    fetchImpl: async (url, options) => { calls.push({ url, options }); return Response.json(tokens); },
    ...overrides,
  });
  result.catch(browser.reject);
  return { controller, calls, result, opened: browser.promise };
}

function redirectUrl(auth, fields) {
  const redirect = new URL(auth.searchParams.get("redirect_uri"));
  assert.match(redirect.href, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  redirect.search = new URLSearchParams({ state: auth.searchParams.get("state"), ...fields }).toString();
  return redirect;
}

test("desktop OAuth requests just the selected read permissions, PKCE and offline access", async t => {
  const { opened, calls, result } = start(t, { scopes: GOOGLE_SCOPES.map(s => s.id) });
  const url = await opened;
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.doesNotMatch(url.href, /untrusted|secret-fixture|code_verifier/);
  const params = url.searchParams;
  assert.equal(params.get("client_id"), clientId);
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("access_type"), "offline");
  assert.match(params.get("prompt"), /consent/);
  assert.equal(params.has("include_granted_scopes"), false);
  assert.match(params.get("state"), /^[\w-]{32,}$/);
  assert.match(params.get("nonce"), /^[\w-]{32,}$/);
  assert.notEqual(params.get("state"), params.get("nonce"));
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.deepEqual(params.get("scope").split(" "), ["openid", "email", ...[
    "gmail.readonly", "calendar.events.readonly", "drive.metadata.readonly", "documents.readonly",
    "spreadsheets.readonly", "presentations.readonly", "tasks.readonly",
  ].map(scope)]);
  const before = Date.now();
  const page = await fetch(redirectUrl(url, { code: "4/authorization-fixture", scope: scope("drive.metadata.readonly") }));
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.doesNotMatch(await page.text(), privateData);
  const credential = await result;
  assert.equal(calls.length, 1);
  const [{ url: endpoint, options }] = calls;
  assert.equal(endpoint, "https://oauth2.googleapis.com/token");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.equal(options.headers["content-type"], "application/x-www-form-urlencoded");
  const form = Object.fromEntries(new URLSearchParams(options.body));
  assert.deepEqual(form, {
    client_id: clientId, client_secret: clientSecret, code: "4/authorization-fixture", grant_type: "authorization_code",
    redirect_uri: params.get("redirect_uri"), code_verifier: form.code_verifier,
  });
  assert.match(form.code_verifier, /^[\w-]{43,128}$/);
  assert.equal(createHash("sha256").update(form.code_verifier).digest("base64url"), params.get("code_challenge"));
  assert.ok(credential.expiresAt >= before + 3_600_000 && credential.expiresAt <= Date.now() + 3_600_000);
  assert.deepEqual(JSON.parse(JSON.stringify(credential)), { ...expired, expiresAt: credential.expiresAt, granted: ["gmail"] });
});

test("the loopback callback refuses stray requests, wrong host, ambiguous codes and mismatched state", async t => {
  const { opened, calls, result } = start(t);
  const url = await opened;
  assert.equal(url.searchParams.get("scope"), `openid email ${scope("gmail.readonly")} ${scope("drive.metadata.readonly")}`);
  const redirect = redirectUrl(url, { code: "valid-fixture" });
  const wrongHost = await new Promise((resolve, reject) => {
    const req = request(redirect, { headers: { host: "untrusted.invalid" } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(wrongHost, 404);
  assert.equal((await fetch(redirect, { method: "POST" })).status, 404);
  assert.equal((await fetch(new URL("/other" + redirect.search, redirect))).status, 404);
  for (const wrong of [
    redirectUrl(url, { state: "wrong-fixture", code: "stolen-fixture" }),
    redirectUrl(url, {}), redirect + "&code=stolen-fixture", redirect + "&state=wrong-fixture",
  ]) {
    const page = await fetch(wrong);
    assert.equal(page.status, 400);
    assert.doesNotMatch(await page.text(), privateData);
  }
  assert.equal(calls.length, 0);
  assert.equal((await fetch(redirect)).status, 200);
  await result;
  assert.equal(calls.length, 1);
  await assert.rejects(fetch(redirect));
});

test("concurrent sign-ins cannot redeem one another's callbacks", async t => {
  const a = start(t);
  const b = start(t);
  const [first, second] = await Promise.all([a.opened, b.opened]);
  for (const key of ["state", "redirect_uri", "code_challenge"]) assert.notEqual(first.searchParams.get(key), second.searchParams.get(key));
  const mixed = redirectUrl(first, { state: second.searchParams.get("state"), code: "second-fixture" });
  assert.equal((await fetch(mixed)).status, 400);
  assert.equal(a.calls.length + b.calls.length, 0);
  a.controller.abort();
  await assert.rejects(a.result, { name: "AbortError" });
  assert.equal((await fetch(redirectUrl(second, { code: "second-fixture" }))).status, 200);
  await b.result;
  assert.equal(a.calls.length, 0);
  assert.equal(b.calls.length, 1);
});

test("client files and scope IDs are validated before any browser or network access", async () => {
  let calls = 0;
  const options = { clientJson, scopes: ["gmail"], openExternal: () => { calls++; return false; }, fetchImpl: () => { calls++; } };
  for (const json of ["secret-fixture", "null", "", JSON.stringify({ web: JSON.parse(clientJson).installed }),
    JSON.stringify({ installed: { client_id: clientId } }), clientJson.replace(clientId, "https://untrusted.invalid"), clientJson + " ".repeat(65537)]) {
    await assert.rejects(googleSignIn({ ...options, clientJson: json }), /Desktop app/);
  }
  for (const groups of [undefined, [], Array(1), "gmail", ["gmail", "gmail"], ["constructor"], ["drive.readonly"], ["gmail", "invalid"]]) {
    await assert.rejects(googleSignIn({ ...options, scopes: groups }), /permissions/);
  }
  await assert.rejects(googleSignIn({ ...options, signal: AbortSignal.abort(new Error("secret-fixture")) }), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("provider denial and browser errors do not leak messages, URLs or codes", async t => {
  const { opened, result, calls } = start(t);
  const page = await fetch(redirectUrl(await opened, { code: "fixture", error: "access_denied", error_description: "secret-fixture" }));
  assert.equal(page.status, 400);
  assert.doesNotMatch(await page.text(), privateData);
  await assert.rejects(result, /Google sign-in was declined/);
  assert.equal(calls.length, 0);
  for (const openExternal of [async () => false, async url => { throw new Error(url); }]) {
    await assert.rejects(googleSignIn({ clientJson, scopes: ["docs"], openExternal, fetchImpl: assert.fail }), /Could not open your browser/);
  }
});

test("a stalled browser can be cancelled or time out, and the socket is released", async t => {
  const stalled = Promise.withResolvers();
  const controller = new AbortController();
  const result = googleSignIn({ clientJson, scopes: ["docs"], signal: controller.signal, fetchImpl: assert.fail,
    openExternal: async url => { stalled.resolve(new URL(url)); return new Promise(() => {}); } });
  const url = await stalled.promise;
  controller.abort(new Error("secret-fixture"));
  await assert.rejects(result, { name: "AbortError", message: "Google sign-in was cancelled." });
  await assert.rejects(fetch(redirectUrl(url, { code: "fixture" })));
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const slow = start(t);
  await slow.opened;
  timeout.abort();
  await assert.rejects(slow.result, /timed out/);
});

test("sign-in requires a refresh token and a confirmed subset of the chosen permissions", async t => {
  for (const [change, error] of [
    [{ refresh_token: undefined }, /offline access/], [{ scope: undefined }, /permissions/],
    [{ scope: scope("tasks.readonly") }, /permissions/], [{ access_token: "bad\nfixture" }, /invalid sign-in/],
    [{ expires_in: -1 }, /invalid sign-in/], [{ token_type: "other" }, /invalid sign-in/],
  ]) {
    const { opened, result } = start(t, { fetchImpl: async () => Response.json({ ...tokens, ...change }) });
    await fetch(redirectUrl(await opened, { code: "fixture" }));
    await assert.rejects(result, error);
  }
});

test("fresh credentials make no request, and refresh keeps or rotates the offline token without expanding grants", async () => {
  const fresh = { ...expired, expiresAt: Date.now() + 3_600_000 };
  assert.equal(await googleAccess(fresh, { fetchImpl: assert.fail }), fresh);
  let received;
  const renewed = await googleAccess({ ...expired, expiresAt: Date.now() + 10_000 }, { fetchImpl: async (url, options) => {
    received = { url, options };
    return Response.json({ access_token: "new-fixture", expires_in: 3600 });
  } });
  assert.equal(received.url, "https://oauth2.googleapis.com/token");
  assert.equal(received.options.redirect, "error");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(received.options.body)), {
    client_id: clientId, client_secret: clientSecret, refresh_token: expired.refreshToken, grant_type: "refresh_token",
  });
  assert.deepEqual(renewed, { ...expired, accessToken: "new-fixture", expiresAt: renewed.expiresAt });
  const rotated = await googleAccess(expired, { fetchImpl: async () => Response.json({
    ...tokens, refresh_token: "rotated-fixture", scope: `${scope("tasks.readonly")} ${scope("gmail.readonly")}`,
  }) });
  assert.equal(rotated.refreshToken, "rotated-fixture");
  assert.deepEqual(rotated.granted, ["gmail"]);
  assert.deepEqual(expired.granted, ["gmail", "drive"]);
  await assert.rejects(googleAccess({ ...expired, refreshToken: "" }, { fetchImpl: assert.fail }), { message: /offline/, reason: "expired" });
  await assert.rejects(googleAccess({ ...expired, clientId: "" }, { fetchImpl: assert.fail }), { reason: "invalid" });
  await assert.rejects(googleAccess({ ...expired, granted: [] }, { fetchImpl: assert.fail }), { reason: "permissions" });
});

test("Google token failures distinguish throttling, outages, timeouts and a rejected grant before exposing any body", async () => {
  for (const [fetchImpl, reason] of [
    [async () => new Response(null, { status: 429 }), "rate_limited"],
    [async () => Response.json({ error: "invalid_grant" }, { status: 429 }), "rate_limited"],
    [async () => new Response("secret-fixture", { status: 503 }), "unavailable"],
    [async () => Response.json({ error: "invalid_grant" }, { status: 500 }), "unavailable"],
    [async () => Response.json({ error: "temporarily_unavailable" }, { status: 400 }), "unavailable"],
    [async () => Response.json({ ...tokens, refresh_token: "" }), "unavailable"],
    [async () => new Response(null, { status: 408 }), "timeout"],
    [async () => { throw new DOMException("secret-fixture", "TimeoutError"); }, "timeout"],
    [async () => { throw new Error("secret-fixture"); }, "unavailable"],
    [async () => Response.json({ error: "invalid_grant", error_description: "secret-fixture" }, { status: 400 }), "expired"],
  ]) {
    await assert.rejects(googleAccess(expired, { fetchImpl }), error => {
      assert.equal(error.reason, reason);
      assert.doesNotMatch(error.message, privateData);
      if (reason !== "expired") assert.doesNotMatch(error.message, /expired|sign in|reconnect/i);
      return true;
    });
  }
});

test("token responses are bounded and failures and caller cancellation are redacted", async t => {
  for (const fetchImpl of [
    async () => { throw new Error("https://untrusted.invalid/?token=secret-fixture"); },
    async () => Response.json({ error: "invalid_grant", error_description: "secret-fixture" }, { status: 400 }),
    async () => Response.json({ ...tokens, extra: "secret-fixture".repeat(6_000) }),
    async () => new Response("secret-fixture"),
  ]) {
    await assert.rejects(googleAccess(expired, { fetchImpl }), error => {
      assert.doesNotMatch(error.stack, privateData);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  const controller = new AbortController();
  let sentSignal;
  const pending = googleAccess(expired, { signal: controller.signal, fetchImpl: async (_, options) => {
    sentSignal = options.signal;
    return new Promise(() => {});
  } });
  controller.abort(new Error("secret-fixture"));
  await assert.rejects(pending, { name: "AbortError", message: "Google sign-in was cancelled." });
  assert.ok(sentSignal.aborted);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const slow = googleAccess(expired, { fetchImpl: () => new Promise(() => {}) });
  timeout.abort();
  await assert.rejects(slow, { message: /did not respond in time/, reason: "timeout" });
});
