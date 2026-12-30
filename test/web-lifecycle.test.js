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

const first = { url: "https://first.example/", title: "First" };
const second = { url: "https://second.example/", title: "Second" };
const duplicate = { ...first, title: "Duplicate" };
for (const [providerConfig, details] of [
  [config, { description: "<b>Original</b>", age: "Today" }],
  [{ SEARCH_PROVIDER: "searxng", SEARCH_URL: "https://search.example/" }, { content: "Original", publishedDate: "Today" }],
  [{ SEARCH_PROVIDER: "tavily", SEARCH_KEY_PROVIDER: "tavily", SEARCH_API_KEY: "fixture-only" }, { content: "Original", published_date: "Today" }],
]) {
  const provider = providerConfig.SEARCH_PROVIDER;
  for (const [scenario, results, expected] of [
    ["filters before applying max_results", [{ url: "invalid" }, first, second], [first]],
    ["ignores a trailing null row", [first, null], [first]],
    ["keeps the first result for a repeated URL", [{ ...first, ...details }, duplicate, second], [{ ...first, snippet: "Original", date: "Today" }, second]],
    ["skips malformed rows and normalizes equivalent URLs", [
      null, { url: ["https://array.example/"] }, { url: "https://bad host/" }, { url: "https://user@private.example/" },
      { ...first, url: " HTTPS://FIRST.EXAMPLE:443 " }, duplicate, second,
    ], [first, second]],
  ]) {
    test(`web_search ${scenario} for ${provider}`, async (t) => {
      const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(provider === "brave" ? { web: { results } } : { results }));
      const result = await webSearchTool({ query: "fixture", max_results: expected.length }, { config: providerConfig });
      assert.equal(result.error, undefined);
      assert.equal(result.count, expected.length);
      assert.deepEqual(result.results, expected.map(item => ({ snippet: "", ...item })));
      assert.equal(fetch.mock.callCount(), 1);
    });
  }
}

test("web_search counts distinct DuckDuckGo destinations after unwrapping redirect links", async (t) => {
  const link = (href, title) => `<div class="result"><a class="result__a" href="${href}">${title}</a></div>`;
  const html = link("invalid", "Broken") + link(first.url, first.title) + link(`//duckduckgo.com/l/?uddg=${encodeURIComponent(first.url)}`, "Duplicate") +
    link(second.url, second.title) + link("https://third.example/", "Third");
  t.mock.method(globalThis, "fetch", async () => new Response(html));
  const result = await webSearchTool({ query: "fixture", max_results: 2 }, { config: {} });
  assert.equal(result.count, 2);
  assert.deepEqual(result.results, [first, second].map(item => ({ ...item, snippet: "" })));
});
