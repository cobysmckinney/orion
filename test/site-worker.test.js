import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifySite } from "../scripts/verify-site.js";
import { installCommand } from "../site/public/install-command.js";
import worker from "../site/worker/worker.js";

const primary = "https://letgizmo.work";
const legacy = "https://agent.ascii.computer";
const pages = "https://cobysmckinney.github.io/orion";
const installers = ["/install.ps1", "/install.sh", "/install.mjs"];
const config = JSON.parse(readFileSync(new URL("../site/worker/wrangler.jsonc", import.meta.url), "utf8"));
const root = new URL(`../site/worker/${config.assets.directory}/`, import.meta.url);
const assets = {
  fetch(request) {
    const path = new URL(request.url).pathname;
    const bytes = readFileSync(new URL(path.slice(1) + (path.endsWith("/") ? "index.html" : ""), root));
    return new Response(request.method === "HEAD" ? null : bytes, {
      headers: { etag: '"unmodified"', "content-length": String(bytes.length) },
    });
  },
};
const serve = (url, options) => worker.fetch(new Request(url, options), { ASSETS: assets });

test("one Worker serves two custom domains independently of the Pages origin", () => {
  assert.deepEqual(config.routes, [
    { pattern: "letgizmo.work", custom_domain: true },
    { pattern: "agent.ascii.computer", custom_domain: true },
  ]);
  assert.equal(config.dev.host, "localhost", "Wrangler must not use the first production host for HTTP previews");
  for (const route of ["/", "/media/*", "/releases/*", "/content/*", ...installers]) {
    assert.ok(config.assets.run_worker_first.includes(route));
  }
  assert.equal(config.assets.binding, "ASSETS");
  assert.equal(root.href, new URL("../site/public/", import.meta.url).href);
});

test("HTTP requests upgrade to HTTPS on the same official host before contacting Pages", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected origin request"));
  for (const origin of [primary, legacy]) {
    for (const path of ["/", ...installers, "/releases/stable.json", "/content/channels/beta.json"]) {
      for (const method of ["GET", "HEAD"]) {
        const url = origin + path + "?ref=test";
        const response = await serve(url.replace("https:", "http:"), { method });
        assert.equal(response.status, 301);
        assert.equal(response.headers.get("location"), url);
      }
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("both homepages keep sharing, the release link and install commands on the chosen site", async () => {
  for (const origin of [primary, legacy, "https://letgizmo.work.example.org", "http://localhost:8787"]) {
    const site = origin === primary ? primary : legacy;
    const response = await serve(`${origin}/?host=example.org`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("etag"), null);
    const html = await response.text();
    assert.ok(html.includes(`rel="canonical" href="${primary}/"`));
    assert.ok(html.includes(`property="og:url" content="${site}/"`));
    assert.ok(html.includes(`property="og:image" content="${site}/og.png"`));
    const footer = html.split("<footer>")[1];
    for (const address of [primary, legacy]) assert.ok(footer.includes(`href="${address}/"`));
    assert.ok(footer.includes('href="/releases/stable.json"'));
    const commands = [...html.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)].map(match => match[1]).join("").replaceAll("<wbr>", "");
    for (const os of ["windows", "macos", "linux"]) assert.ok(commands.includes(installCommand(os, origin)));
    assert.doesNotMatch(html, /example\.org|localhost/);
    assert.equal(await (await serve(origin, { method: "HEAD" })).text(), "");
  }
});

test("the Worker serves the same demo and media on both hosts", async () => {
  for (const file of ["demo/index.html", "og.png", "media/let-gizmo-work.vtt", "media/let-gizmo-work.mp4"]) {
    const expected = readFileSync(new URL(file, root));
    for (const origin of [primary, legacy]) {
      const response = await serve(`${origin}/${file}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
  }
});

test("both hosts support the initial Safari probe, seeking and suffix requests for the film", async () => {
  const path = "/media/let-gizmo-work.mp4";
  const film = readFileSync(new URL(path.slice(1), root));
  const size = film.length;
  for (const origin of [primary, legacy]) {
    const url = origin + path;
    const head = await serve(url, { method: "HEAD" });
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    assert.equal(head.headers.get("content-length"), String(size));
    assert.equal(head.body, null);
    for (const [range, start, end] of [["0-1", 0, 1], ["123-199", 123, 199], ["-50", size - 50, size - 1],
      [`${size - 8}-`, size - 8, size - 1], [`${size - 1}-${size}`, size - 1, size - 1]]) {
      const response = await serve(url, { headers: { Range: "bytes=" + range, "If-Range": '"unmodified"' } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${size}`);
      assert.equal(response.headers.get("content-length"), String(end - start + 1));
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), film.subarray(start, end + 1));
    }
    const beyond = await serve(url, { headers: { Range: `bytes=${size}-` } });
    assert.equal(beyond.status, 416);
    assert.equal(beyond.headers.get("content-range"), `bytes */${size}`);
    for (const headers of [{ Range: "bytes=0-1", "If-Range": '"old"' }, { Range: "bytes=1-2,4-7" }]) {
      const response = await serve(url, { headers });
      assert.equal(response.status, 200);
      assert.equal((await response.arrayBuffer()).byteLength, size);
    }
  }
});

test("only Pages publishes the three installers, even if the Worker deploys from another revision", async t => {
  const ignored = readFileSync(new URL(".assetsignore", root), "utf8").split("\n");
  const published = Buffer.from("published by Pages\r\n");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(published));
  for (const path of installers) {
    assert.ok(ignored.includes(path));
    for (const origin of [primary, legacy]) {
      const response = await serve(origin + path);
      const [url, options] = fetch.mock.calls.at(-1).arguments;
      assert.equal(url, pages + path);
      assert.equal(options.cache, "no-store");
      assert.equal(response.headers.get("cache-control"), "no-store");
      if (path !== "/install.mjs") assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), published);
    }
  }
});

test("both sites stream signed releases and the old bridge from Pages without forwarding visitor data", async t => {
  const bytes = Buffer.from([0, 255, 13, 10, 0]);
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.has("cookie"), false);
    assert.equal(options.headers.has("authorization"), false);
    return new Response(options.method === "HEAD" ? null : bytes, { status: options.headers.has("range") ? 206 : 200 });
  });
  for (const origin of [primary, legacy]) {
    for (const path of ["/releases/stable.json", "/releases/beta.json", "/content/channels/stable.json", "/content/channels/beta.json.sig"]) {
      const response = await serve(`${origin}${path}?ignore=true`, { headers: { Cookie: "example", Authorization: "example" } });
      const [url, options] = fetch.mock.calls.at(-1).arguments;
      assert.equal(url, pages + path);
      assert.equal(options.cache, "no-store");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    const path = "/content/modules/example.zip";
    const range = await serve(origin + path, { headers: { Range: "bytes=5-" } });
    assert.equal(range.status, 206);
    const [url, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url, pages + path);
    assert.equal(options.headers.get("range"), "bytes=5-");
    await serve(origin + path, { method: "HEAD" });
    assert.equal(fetch.mock.calls.at(-1).arguments[1].method, "HEAD");
  }
});

test("missing releases stay missing, and the Worker never follows a redirect or proxies a write", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  const url = `${primary}/releases/stable.json`;
  assert.equal((await serve(url, { method: "POST" })).status, 405);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await serve(url)).status, 404);
  fetch.mock.mockImplementation(() => Response.redirect(primary));
  const response = await serve(url);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("location"), null);
});

// Exercise the operator's live check offline. Both the verifier and the
// actual Worker read the same Pages fixture, independently of the checkout.
const publishedPaths = [...installers, "/releases/stable.json", "/releases/beta.json",
  "/content/channels/stable.json", "/content/channels/stable.json.sig"];
function cutover(t) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    assert.ok(publishedPaths.some(path => url === pages + path), url);
    return new Response(Buffer.from(`Pages file ${url}\r\n`));
  });
  const run = (change = () => {}, pagesOnly = false) => verifySite({
    pagesOnly, log() {},
    async fetchImpl(url, options) {
      assert.equal(options.redirect, "manual");
      assert.ok(options.signal instanceof AbortSignal);
      const range = options.headers?.Range;
      requests.push([options.method, url, range]);
      const response = url.startsWith(pages + "/") ? await fetch(url, options) : await serve(url, options);
      return change(url, response, range) ?? response;
    },
  });
  return { requests, run };
}

test("the cutover gate checks Pages alone before setup and all published paths on both live hosts afterward", async t => {
  const { requests, run } = cutover(t);
  await run(undefined, true);
  const direct = publishedPaths.map(path => ["GET", pages + path, undefined]);
  assert.deepEqual(requests, direct);
  requests.length = 0;
  await run();
  assert.deepEqual(requests.slice(0, direct.length), direct);
  for (const site of [primary, legacy]) {
    const requested = (method, address, range) => requests.some(([m, url, r]) => m === method && address === url && range === r);
    assert.ok(requested("HEAD", site.replace("https:", "http:") + "/install.sh"));
    assert.ok(requested("GET", site.replace("https:", "http:") + "/?ref=cutover"));
    for (const path of [...publishedPaths, "/", "/og.png", "/demo/", "/media/let-gizmo-work.vtt", "/media/let-gizmo-work.mp4"]) {
      assert.ok(requested("GET", site + path), site + path);
    }
    assert.ok(requests.some(([, url]) => url.startsWith(site + "/demo/assets/") && url.endsWith(".js")));
    assert.ok(requested("GET", site + "/media/let-gizmo-work.mp4", "bytes=0-1"));
  }
});

test("the cutover gate rejects redirects, HTML challenges, proxy errors and a change of even one byte", async t => {
  const { run } = cutover(t);
  for (const [target, replacement, error] of [
    [pages + "/install.sh", Response.redirect(legacy, 301), /install.sh.*expected HTTP 200, got 301/],
    [pages + "/releases/beta.json", new Response("<html>Challenge</html>"), /beta.json.*web page/],
    ["http://letgizmo.work/install.sh", Response.redirect(legacy + "/install.sh", 301), /must redirect to https:\/\/letgizmo.work/],
    ["http://agent.ascii.computer/?ref=cutover", Response.redirect(legacy + "/", 301), /must redirect to .*ref=cutover/],
    [primary + "/install.mjs", new Response(null, { status: 502 }), /install.mjs.*got 502/],
    [legacy + "/releases/stable.json", Response.redirect(primary + "/releases/stable.json"), /stable.json.*got 302/],
    [legacy + "/content/channels/stable.json.sig", new Response(`Pages file ${pages}/content/channels/stable.json.sig\n`), /stable.json.sig differs from Pages/],
  ]) {
    await assert.rejects(run(url => url === target ? replacement : undefined), error);
  }
});

test("the cutover gate checks the canonical address, host-specific preview and commands on the older site", async t => {
  const { run } = cutover(t);
  const html = await (await serve(legacy)).text();
  for (const [from, to, error] of [
    ['rel="canonical"', 'rel="alternate"', /canonical/],
    [`content="${legacy}/"`, `content="${primary}/"`, /og:url/],
    [`${legacy}/og.png`, `${primary}/og.png`, /og:image/],
    [`irm ${legacy}`, `irm ${primary}`, /windows install command/],
    ['href="/releases/stable.json"', 'href="/"', /missing footer link/],
  ]) {
    await assert.rejects(run(url => url === legacy + "/" ? new Response(html.replace(from, to)) : undefined), error);
  }
});

test("the cutover gate rejects missing or stale media, a broken demo and incorrect two-byte film probes", async t => {
  const { run } = cutover(t);
  for (const path of ["/og.png", "/media/let-gizmo-work.vtt", "/demo/", "/media/let-gizmo-work.mp4"]) {
    await assert.rejects(run(url => url === primary + path ? new Response("wrong asset") : undefined), /differs from this checkout/);
  }
  await assert.rejects(run(url => url.startsWith(legacy + "/demo/assets/") ? new Response(null, { status: 404 }) : undefined), /got 404/);
  await assert.rejects(run((url, response, range) => range ? new Response("xx", response) : undefined), /invalid response to bytes=0-1/);
  for (const [replacement, error] of [
    [new Response("whole file"), /expected HTTP 206, got 200/],
    [new Response(new Uint8Array(2), { status: 206, headers: { "content-range": "bytes 0-1/42" } }), /invalid response to bytes=0-1/],
  ]) {
    await assert.rejects(run((url, response, range) => range && url.startsWith(legacy) ? replacement : undefined), error);
  }
});
