import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { appRequest, MAX_APP_RESPONSE } from "../src/apps/request.js";
import { TANIUM_APP } from "../src/apps/tanium.js";
import { chooseTaniumCertificate } from "../src/windows-tanium.js";
import { shellEnvironment } from "../src/shell-environment.js";
import { powerShellChildEnv, powerShellHost } from "../src/windows-system.js";

const host = "gateway.example.invalid";
const url = "https://" + host + "/plugin/products/gateway/graphql";
const thumbprint = "ABCDEF0123".repeat(4);
const accessToken = 'token-private-fixture-$&"%';
const reply = '200{"data":{"currentUser":{"name":"private-name"}}}';
const headers = new Headers({ session: accessToken });
const init = { headers, method: "POST", body: '{"query":"query { currentUser { name } }"}' };
const privateText = /private-|gateway\.example\.invalid|ABCDEF0123/;

// Intercept the exact program, environment and stdin passed to execFile.
// Tests never see the real certificate store or launch a native prompt.
function windows(...answers) {
  const calls = [];
  function start(file, args, options, finish) {
    return { stdin: new Writable({
      write(chunk, encoding, done) {
        calls.push({ file, args, options, input: JSON.parse(chunk) });
        const value = answers.shift();
        if (typeof value === "string") finish(null, Buffer.from(value));
        else finish(Object.assign(new Error("private-windows-error"), { code: value?.code ?? value }), Buffer.from("private-output"));
        done();
      },
    }) };
  }
  const choose = (address = url, signal) => chooseTaniumCertificate(address, signal, { platform: "win32", start });
  return { calls, choose };
}

test("Tanium uses the Windows picker once, and sends the approved certificate and token through stdin only", async () => {
  const { choose, calls } = windows(thumbprint, reply, reply);
  const credential = await TANIUM_APP.credential({ api: "gateway-cac", host, accessToken }, {}, choose);
  const request = appRequest(TANIUM_APP, credential, { fetchImpl: () => assert.fail("no token-only fallback") });
  assert.equal(await TANIUM_APP.check(request, credential.granted), "Tanium Gateway (CAC)");
  assert.equal(await TANIUM_APP.check(request, credential.granted), "Tanium Gateway (CAC)");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0].input, { host });
  assert.deepEqual(calls[1].input, { url, token: accessToken, thumbprint, body: init.body });
  assert.deepEqual(calls[1].input, calls[2].input);
  assert.equal(calls[1].options.maxBuffer, MAX_APP_RESPONSE + 3);
  for (const { file, args, options } of calls) {
    assert.equal(file, powerShellHost().path);
    assert.ok(args.includes("-NoProfile"));
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.windowsHide, true);
    assert.doesNotMatch(args.join(" "), privateText);
    assert.ok(!Object.values(options.env).some(value => String(value).includes(accessToken) || String(value).includes(thumbprint)));
    assert.match(args.at(-1), /X509Store\]::new\('My', 'CurrentUser'\)/);
    assert.match(args.at(-1), /Open\('ReadOnly'\)/);
    assert.match(args.at(-1), /FindByTimeValid.*\n.*FindByApplicationPolicy/);
    assert.match(args.at(-1), /ConstrainedLanguage'\) \{ exit 27 \}[\s\S]*X509Store/);
    assert.doesNotMatch(args.at(-1), /Export\(|\.PrivateKey\b|SkipCertificateCheck|CertificateValidationCallback|Invoke-Expression/i);
  }
  const picker = calls[0].args.at(-1), post = calls[1].args.at(-1);
  assert.match(picker, /SelectFromCollection\([\s\S]*'SingleSelection'/);
  assert.doesNotMatch(picker, /SendAsync|\.token/);
  assert.match(post, /Find\('FindByThumbprint', \$request.thumbprint, \$true\)/);
  assert.match(post, /ClientCertificates.Add\(\$selected\[0\]\)/);
  assert.match(post, /AllowAutoRedirect = \$false/);
  assert.match(post, /UseCookies = \$false/);
  assert.match(post, /Headers.Add\('session', \$request.token\)/);
  assert.doesNotMatch(post, /SelectFromCollection/);
});

test("a Windows CAC request cannot change host, path, protocol, method or selection", async () => {
  const { choose, calls } = windows(thumbprint);
  await assert.rejects(chooseTaniumCertificate(url, undefined, { platform: "linux" }), /require Windows/);
  for (const address of [url.replace("https:", "http:"), url + "?query", url + "/other", url.replace(host, "user@" + host)]) {
    await assert.rejects(choose(address), { reason: "invalid" });
  }
  const cancelled = AbortSignal.abort();
  await assert.rejects(choose(url, cancelled), { name: "AbortError" });
  assert.equal(calls.length, 0);
  const send = await choose();
  await assert.rejects(send(url.replace(host, "other.example.invalid"), init), { reason: "invalid" });
  await assert.rejects(send(url, { ...init, headers: new Headers() }), { reason: "invalid" });
  await assert.rejects(send(url, { ...init, method: "GET" }), { reason: "invalid" });
  await assert.rejects(send(url, { ...init, signal: cancelled }), { name: "AbortError" });
  assert.equal(calls.length, 1);
});

test("picker errors, removed cards and Windows HTTPS failures reveal no child output or private details", async () => {
  for (const [answer, message] of [[20, /no current/i], [21, /cancelled/], [27, /policy restricts/],
    ["private-invalid", /certificate/], [{ code: "ENOENT" }, /PowerShell/]]) {
    const { choose, calls } = windows(answer);
    await assert.rejects(choose(), error => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, privateText);
      return true;
    });
    assert.equal(calls.length, 1);
  }
  for (const [answer, message] of [[22, /selected certificate/], [23, /trusted HTTPS/], [24, /timed out/], [25, /resolve/],
    [26, /reach/], [27, /policy restricts/], [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, /too much/], ["private-junk", /certificate/],
    ["307", /redirect/], ["401", /denied access/], ["200private-login", /browser sign-in/]]) {
    const { choose, calls } = windows(thumbprint, answer);
    const credential = await TANIUM_APP.credential({ api: "gateway-cac", host, accessToken }, {}, choose);
    await assert.rejects(TANIUM_APP.check(appRequest(TANIUM_APP, credential), credential.granted), error => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, privateText);
      return true;
    });
    assert.equal(calls.length, 2);
  }
});

test("the installed Windows PowerShell host parses both CAC programs and loads the picker and HTTP client without opening either",
  { skip: process.platform !== "win32" }, async () => {
    const { choose, calls } = windows(thumbprint, reply);
    const send = await choose();
    await send(url, init);
    const programs = calls.map(call => call.args.at(-1));
    const check = `
      $ErrorActionPreference = 'Stop'
      foreach ($program in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
        [void][scriptblock]::Create($program)
      }
      if ($PSVersionTable.PSEdition -eq 'Core') { Add-Type -AssemblyName System.Windows.Extensions }
      else { Add-Type -AssemblyName System.Security }
      Add-Type -AssemblyName System.Net.Http
      [void][Security.Cryptography.X509Certificates.X509Certificate2UI]
      $handler = [Net.Http.HttpClientHandler]::new()
      try {
        $handler.ClientCertificateOptions = 'Manual'
        $handler.AllowAutoRedirect = $false
        $handler.UseCookies = $false
        [void]$handler.ClientCertificates
      } finally { $handler.Dispose() }
      [Console]::Out.Write('ready')
    `;
    const resolved = powerShellHost();
    const result = spawnSync(resolved.path, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", check],
      { encoding: "utf8", input: JSON.stringify(programs), windowsHide: true, timeout: 30_000, env: powerShellChildEnv(resolved, shellEnvironment()) });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "ready");
  });

test("the Windows request program posts the session and UTF-8 JSON, decompresses replies and refuses redirects",
  { skip: process.platform !== "win32" }, async t => {
    // Keep the HTTP implementation. Replace the whole store lookup with
    // a public test certificate. No private key, store, picker or proxy.
    const { choose, calls } = windows(thumbprint, reply);
    const send = await choose();
    await send(url, init);
    const { file, args, options, input } = calls[1];
    const cert = new X509Certificate(readFileSync(new URL("./fixtures/tls/test-only-cert.pem", import.meta.url)));
    const fixture = "$selected = @([Security.Cryptography.X509Certificates.X509Certificate2]::new(" +
      "[Convert]::FromBase64String('" + cert.raw.toString("base64") + "')))\n";
    const program = args.at(-1).replace(/\$store = [\s\S]*?(?=Add-Type -AssemblyName System\.Net\.Http)/, fixture)
      .replace("$handler.AllowAutoRedirect", "$handler.UseProxy = $false\n$handler.AllowAutoRedirect");
    assert.doesNotMatch(program, /X509Store|SelectFromCollection|FindByThumbprint/);
    assert.match(program, /UseProxy = \$false/);
    const received = [];
    const json = JSON.stringify({ data: { currentUser: { name: "Fixture \u00e9" } } });
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      received.push([request.method, request.url, request.headers.session, request.headers["content-type"], body]);
      if (request.url === "/redirect") response.writeHead(307, { Location: "/unexpected" }).end();
      else response.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync(json));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    function post(path) {
      const url = "http://127.0.0.1:" + server.address().port + path;
      return new Promise((resolve, reject) => {
        const child = execFile(file, [...args.slice(0, -1), program], { ...options, timeout: 30_000 },
          (error, output) => error ? reject(error) : resolve(output.toString("utf8")));
        child.stdin.on("error", reject);
        child.stdin.end(JSON.stringify({ ...input, url }));
      });
    }
    assert.equal(await post("/gateway"), "200" + json);
    assert.equal(await post("/redirect"), "307");
    assert.deepEqual(received, ["/gateway", "/redirect"].map(path => ["POST", path, accessToken, "application/json", init.body]));
  });
