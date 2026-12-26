// No network: both DNS and every HTTP response are supplied by the test.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("web-lifecycle");
const { webFetchTool, webSearchTool } = await import("../src/web.js");
const { DOWNLOADS_DIR } = await import("../src/constants.js");
const lookup = async () => [{ address: "93.184.215.14", family: 4 }];
const config = { SEARCH_PROVIDER: "brave", SEARCH_KEY_PROVIDER: "brave", SEARCH_API_KEY: "fixture-only" };

test("Stop while resolving a redirect ends web_fetch even before DNS answers", async (t) => {
  const controller = new AbortController(), waiting = Promise.withResolvers(), dns = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 302, headers: { location: "https://late.example/" } }));
  const request = webFetchTool({ url: "https://first.example/" }, {
    signal: controller.signal,
    lookup: host => {
      if (host !== "late.example") return lookup();
      waiting.resolve();
      return dns.promise;
    },
  });
  await waiting.promise;
  controller.abort(new Error("stopped"));
  const result = await Promise.race([request.catch(error => error), nextTurn("still waiting")]);
  dns.resolve(await lookup());
  await request.catch(() => {});
  assert.equal(result, controller.signal.reason);
  assert.equal(fetch.mock.callCount(), 1, "a late answer never starts the next request");
});

test("a stopped request cannot read from the page cache or send a search", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("page"));
  const args = { url: "https://cache.example/" };
  assert.equal((await webFetchTool(args, { lookup })).content, "page");
  const signal = AbortSignal.abort(new Error("stopped"));
  await assert.rejects(webFetchTool(args, { lookup, signal }), /stopped/);
  await assert.rejects(webSearchTool({ query: "fixture" }, { config, signal }), /stopped/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("a document finishing after Stop is never saved", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull(stream) {
      stream.enqueue(Buffer.from("%PDF fixture"));
      stream.close();
      controller.abort(new Error("stopped"));
    },
  }), { headers: { "content-type": "application/pdf" } }));
  await assert.rejects(webFetchTool({ url: "https://docs.example/file.pdf" }, { lookup, signal: controller.signal }), /stopped/);
  assert.deepEqual(existsSync(DOWNLOADS_DIR) ? readdirSync(DOWNLOADS_DIR) : [], []);
});

test("an authenticated search refuses automatic redirects and releases an unused response", async (t) => {
  let cancelled = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }), { status: 302, headers: { location: "https://other.example/" } }));
  const result = await webSearchTool({ query: "fixture" }, { config });
  assert.match(result.error, /HTTP 302/);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, "manual");
  assert.equal(cancelled, true);
});

test("web_search applies max_results after filtering even when the provider ignores the count", async (t) => {
  const results = ["invalid", "https://first.example/", "https://second.example/"].map(url => ({ url, title: "Fixture" }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ web: { results } }));
  const result = await webSearchTool({ query: "fixture", max_results: 1 }, { config });
  assert.equal(result.count, 1);
  assert.deepEqual(result.results.map(item => item.url), ["https://first.example/"]);
});
