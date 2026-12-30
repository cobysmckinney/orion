import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installCommand } from "../site/public/install-command.js";
import worker from "../site/worker/worker.js";

const primary = "https://letgizmo.work";
const legacy = "https://agent.ascii.computer";
const config = JSON.parse(readFileSync(new URL("../site/worker/wrangler.jsonc", import.meta.url), "utf8"));
const root = new URL(`../site/worker/${config.assets.directory}/`, import.meta.url);
const assets = {
  fetch(request) {
    const path = new URL(request.url).pathname;
    const bytes = readFileSync(new URL(path === "/" ? "index.html" : path.slice(1), root));
    return new Response(bytes, { headers: { etag: "unmodified" } });
  },
};
const serve = (url, options) => worker.fetch(new Request(url, options), { ASSETS: assets });

test("one Worker serves both sites and leaves the GitHub Pages origin behind the existing route", () => {
  assert.deepEqual(config.routes, [
    { pattern: "letgizmo.work", custom_domain: true },
    { pattern: "agent.ascii.computer/*", zone_name: "ascii.computer" },
  ]);
  assert.ok(config.compatibility_flags.includes("global_fetch_private_origin"));
  assert.ok(config.assets.run_worker_first.includes("/"));
  assert.equal(config.assets.binding, "ASSETS");
  assert.equal(root.href, new URL("../site/public/", import.meta.url).href);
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

test("the Worker serves the same installer bytes, demo and media on both hosts", async () => {
  const headers = readFileSync(new URL("_headers", root), "utf8");
  for (const file of ["install.ps1", "install.sh"]) {
    assert.ok(headers.includes(`/${file}\n  Content-Type: text/plain; charset=utf-8`));
  }
  for (const file of ["install.ps1", "install.sh", "install.mjs", "demo/index.html", "og.png", "media/let-gizmo-work.vtt", "media/let-gizmo-work.mp4"]) {
    const expected = readFileSync(new URL(file, root));
    for (const origin of [primary, legacy]) {
      const response = await serve(`${origin}/${file}`);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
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
      assert.equal(url, legacy + path);
      assert.equal(options.cache, "no-store");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    const path = "/content/modules/example.zip";
    const range = await serve(origin + path, { headers: { Range: "bytes=5-" } });
    assert.equal(range.status, 206);
    const [url, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(url, legacy + path);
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
