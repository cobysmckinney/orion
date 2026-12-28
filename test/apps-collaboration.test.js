import test from "node:test";
import assert from "node:assert/strict";
import { fixtureHome } from "./helpers/fixture-home.js";
import { COLLABORATION_APPS } from "../src/apps/collaboration.js";
import { COLLABORATION_DIRECTORY } from "../src/apps/collaboration-directory.js";
import { createAppService } from "../src/apps/service.js";

const { root } = fixtureHome("collaboration-apps");
const { createAppAccounts } = await import("../src/apps/accounts.js");
const session = { remember: false, scheduled: false };
const token = "test-only-collaboration-access";
const hidden = "never-return-this";
const query = "R&D / Q3? + #1 &limit=500&withRawSourceUrl=true";
const nodeId = "a1b2c3d4-a1b2-a1b2-c3d4-a1b2c3d4e5f6";
const checks = {
  coda: ["docs.superhuman.com", "Bearer", "/apis/v1/whoami", { name: "Casey", loginId: hidden, tokenName: hidden }, "Casey"],
  typeform: ["api.typeform.com", "Bearer", "/workspaces?page_size=1", { items: [{ id: "ws1", name: "Studio" }] }, "Studio"],
  workflowy: ["workflowy.com", "Bearer", "/api/v1/targets",
    { targets: [{ key: "inbox", type: "system", name: hidden }] }, "Workflowy outline"],
  readwise: ["readwise.io", "Token", "/api/v3/list/?limit=1", { results: [{ id: "a1", title: hidden }] }, "Readwise Reader"],
};

// Exercise the same argument checks, transport, and temporary account store
// as the tool. All responses are fixtures and there is no secret backend.
function sample(reply) {
  const calls = [];
  const accounts = createAppAccounts({ directory: root, vault: null });
  const service = createAppService({
    catalog: COLLABORATION_APPS, accounts,
    fetchImpl: async (address, init) => {
      calls.push({ url: new URL(address), ...init });
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : Response.json(reply);
    },
  });
  return { calls, accounts, service };
}

function checkRequest(call, app, path, params = {}) {
  const [host, scheme] = checks[app];
  assert.equal(call.method, "GET");
  assert.equal(call.redirect, "error");
  assert.equal(call.credentials, "omit");
  assert.equal(call.body, undefined);
  assert.deepEqual(Object.fromEntries(call.headers), { accept: "application/json", authorization: scheme + " " + token });
  assert.equal(call.url.origin + call.url.pathname, "https://" + host + path);
  assert.equal(call.url.username + call.url.password + call.url.hash, "");
  assert.deepEqual([...call.url.searchParams].sort(), [...new URLSearchParams(params)].sort());
}

async function connected(app, reply) {
  const client = sample(reply);
  await client.accounts.connect(app, { accessToken: token }, "Test", session);
  return client;
}

async function read(app, action, args, reply, path, params) {
  const { service, calls } = await connected(app, reply);
  const result = await service.read({ app, action, limit: 1, ...args });
  assert.equal(calls.length, 1, action);
  checkRequest(calls[0], app, path, params);
  assert.equal(result.error, undefined);
  assert.ok(result.data.items.length <= (args.limit ?? 1));
  assert.ok(!JSON.stringify(result).includes(hidden));
  return result.data.items;
}

test("the four public directory entries describe only the access the adapters offer", () => {
  assert.deepEqual(COLLABORATION_DIRECTORY.map(app => app.id), Object.keys(checks));
  assert.equal(COLLABORATION_APPS.length, COLLABORATION_DIRECTORY.length);
  for (const app of COLLABORATION_APPS) {
    const { id, name, description, reads, category, setup, help, actions } = app;
    assert.deepEqual(COLLABORATION_DIRECTORY.find(entry => entry.id === id), { id, name, description, reads, category });
    assert.deepEqual(app.hosts, [checks[id][0]]);
    assert.ok(setup && name && description && reads.length);
    assert.equal(new URL(help).protocol, "https:");
    assert.doesNotMatch(reads.join(" "), /\b(?:query|parent|optional|omit)\b/i);
    assert.ok(Object.keys(actions).length >= 3 && Object.keys(actions).length <= 5);
    for (const [operation, spec] of Object.entries(actions)) {
      assert.match(operation, /^(get|list)_[a-z_]+$/);
      assert.ok(spec.description);
      for (const key of [...spec.required, ...spec.optional]) assert.ok(["id", "parent", "query"].includes(key));
    }
  }
});

test("connect and recheck only read the expected host, keep credentials private and never use document names as identities", async () => {
  for (const [app, [host, , path, reply, expected]] of Object.entries(checks)) {
    const { service, calls } = sample(reply);
    await service.connect(app, token, session);
    await service.check(app);
    assert.equal(calls.length, 2);
    const address = new URL(path, "https://" + host);
    for (const call of calls) checkRequest(call, app, address.pathname, address.searchParams);
    const directory = service.directory();
    assert.equal(directory.apps.find(entry => entry.id === app).connection.account, expected);
    assert.ok(!JSON.stringify(directory).includes(token));
    assert.ok(!JSON.stringify(directory).includes(hidden));
    assert.deepEqual(service.connected({ unattended: true }), []);
  }
  for (const [app, reply] of [["readwise", { results: [] }], ["typeform", { items: [] }]]) {
    const { service } = sample(reply);
    await service.connect(app, token, session);
    assert.equal(service.connected().length, 1);
  }
});

test("malformed or denied account checks cannot create connections or reveal the response", async () => {
  const malformed = {
    coda: { name: { display: hidden } }, typeform: { items: [{ name: hidden }] },
    workflowy: { targets: [null] }, readwise: { results: [{ id: "../bad" }] },
  };
  for (const app of Object.keys(checks)) {
    for (const reply of [malformed[app], { error: hidden }, { ...checks[app][3], echo: token }, new Response(hidden, { status: 401 })]) {
      const { service } = sample(reply);
      await assert.rejects(service.connect(app, token, session), error => !error.message.includes(hidden) && !error.message.includes(token));
      assert.deepEqual(service.connected(), []);
    }
    const { service, calls } = sample(checks[app][3]);
    await assert.rejects(service.connect(app, "Bearer " + token, session), { reason: "invalid" });
    assert.equal(calls.length, 0);
  }
});

test("Coda reads doc structure and selected plain text, excluding owner details, formulas and signed links", async () => {
  const base = "/apis/v1/docs";
  const doc = { id: "aB-c_D", name: "Workshop", owner: hidden, docSize: { pageCount: 3 },
    browserLink: "https://coda.io/d/_daB-c_D?share=" + hidden };
  const [entry] = await read("coda", "list_docs", { query }, { items: [doc, null], nextPageLink: hidden }, base, { query, limit: 1 });
  assert.deepEqual(entry, { id: doc.id, name: "Workshop", page_count: 3, url: "https://coda.io/d/_daB-c_D" });
  const parent = entry.id;
  const page = { id: "canvas-p_1", name: "Outline", contentType: "canvas", authors: [hidden], parent: { id: "canvas-top", href: hidden },
    browserLink: "https://coda.io.example.org/" + hidden };
  const [opened] = await read("coda", "list_pages", { parent }, { items: [page, null] }, `${base}/${parent}/pages`, { limit: 1 });
  assert.deepEqual(opened, { id: page.id, name: page.name, type: "canvas", parent_page_id: "canvas-top" });
  const content = { id: "cl-123", type: "line", itemContent: { format: "plainText", content: "A\nplan", styles: [hidden] } };
  const blocks = await read("coda", "list_page_content", { parent, id: opened.id, limit: 2 }, {
    items: [content, { id: "cl-2", type: "embed", itemContent: { format: "html", content: hidden } }, null],
  }, `${base}/${parent}/pages/${opened.id}/content`, { contentFormat: "plainText", limit: 2 });
  assert.deepEqual(blocks, [{ id: "cl-123", type: "line", text: "A plan" }, { id: "cl-2", type: "embed", text_unavailable: true }]);
  const table = { id: "grid-abc", name: "Issues", tableType: "view", parent: { id: opened.id, authors: hidden } };
  const [view] = await read("coda", "list_tables", { parent }, { items: [table, null] }, `${base}/${parent}/tables`, { limit: 1 });
  assert.deepEqual(view, { id: table.id, name: "Issues", type: "view", page_id: opened.id });
  const column = { id: "c-123", name: "Status", calculated: false, formula: hidden, format: { type: "text", action: hidden } };
  assert.deepEqual(await read("coda", "list_columns", { parent, id: view.id }, { items: [column, null] },
    `${base}/${parent}/tables/${view.id}/columns`, { limit: 1 }), [{ id: column.id, name: "Status", calculated: false, type: "text" }]);
});

test("Typeform searches within a workspace and bounds top-level fields without exposing responses or notification details", async () => {
  const workspace = { id: "ws_1", name: "Labs", forms: { count: 7, href: hidden }, shared: false, members: [hidden] };
  const [entry] = await read("typeform", "list_workspaces", { query }, { items: [workspace, null] },
    "/workspaces", { page_size: 1, search: query });
  assert.deepEqual(entry, { id: "ws_1", name: "Labs", form_count: 7, shared: false });
  const form = { id: "f123", title: "Survey", settings: { is_public: false, notifications: hidden }, _links: { responses: hidden } };
  const [summary] = await read("typeform", "list_forms", { parent: entry.id, query }, { items: [form, null] },
    "/forms", { page_size: 1, workspace_id: workspace.id, search: query });
  assert.deepEqual(summary, { id: form.id, title: form.title, public: false });
  assert.deepEqual(await read("typeform", "list_forms", {}, { items: [] }, "/forms", { page_size: 1 }), []);
  const field = { id: "q3", title: "Why?", type: "short_text", validations: { required: true }, properties: { description: hidden } };
  const [detail] = await read("typeform", "get_form", { id: summary.id }, { ...form, fields: [field, null], hidden: [hidden] },
    "/forms/f123");
  assert.deepEqual(detail, { ...summary, fields: [{ id: "q3", title: "Why?", type: "short_text", required: true }] });
});

test("Workflowy sorts before limiting and reads a note only when a specific bullet is requested", async () => {
  const targets = [{ key: "inbox", type: "system", name: null }, { key: "plans", type: "shortcut", name: "<b>Plans</b>" }, null];
  const [inbox, shortcut] = await read("workflowy", "list_targets", { limit: 2 }, { targets }, "/api/v1/targets");
  assert.deepEqual(inbox, { id: "inbox", type: "system", exists: false });
  assert.deepEqual(shortcut, { id: "plans", type: "shortcut", name: "Plans" });
  const node = { id: nodeId, name: `<b>Check</b> &amp; <a title="a > b" href="${hidden}">review</a>`, note: "Details <a href='" + hidden + "'>here</a>",
    priority: 20, completed: false, data: { layoutMode: "todo", mirror: { origin_id: hidden } } };
  const nodes = [{ id: "other", priority: 50, name: hidden }, node];
  const [summary] = await read("workflowy", "list_nodes", {}, { nodes }, "/api/v1/nodes");
  assert.deepEqual(summary, { id: node.id, name: "Check & review", type: "todo", completed: false });
  for (const parent of [shortcut.id, inbox.id, node.id]) {
    assert.deepEqual(await read("workflowy", "list_nodes", { parent }, { nodes: [] }, "/api/v1/nodes", { parent_id: parent }), []);
  }
  for (const id of [summary.id, summary.id.slice(-12)]) {
    assert.deepEqual(await read("workflowy", "get_node", { id }, { node }, "/api/v1/nodes/" + id),
      [{ ...summary, note: "Details here" }]);
  }
});

test("Reader uses tag keys as literal filters and withholds notes, summaries, original files and external URLs from lists", async () => {
  const [tag] = await read("readwise", "list_tags", {}, { results: [{ name: "Research", key: query, owner: hidden }, null] },
    "/api/v3/tags/");
  assert.deepEqual(tag, { key: query, name: "Research" });
  const id = "01gwfvp9pyaabcdgmx14f6ha0";
  const url = "https://readwise.io/new/read/" + id;
  const record = { id, title: "Research", author: "Sam", reading_progress: 0, url: url + "?key=" + hidden,
    summary: "Findings", notes: "Follow up", html_content: hidden, raw_source_url: hidden, source_url: hidden, tags: { hidden } };
  const summary = { id, title: "Research", author: "Sam", reading_progress: 0, url };
  for (const [action, params] of [["list_documents", {}], ["list_later", { location: "later" }], ["list_shortlist", { location: "shortlist" }]]) {
    const result = await read("readwise", action, { query: tag.key }, { results: [record, null], nextPageCursor: hidden },
      "/api/v3/list/", { ...params, tag: query, limit: 1 });
    assert.deepEqual(result, [summary]);
  }
  assert.deepEqual(await read("readwise", "get_document", { id }, { results: [record] }, "/api/v3/list/", { id, limit: 1 }),
    [{ ...summary, summary: "Findings", notes: "Follow up" }]);
});

test("collaboration reads expose partial results without returning or following opaque next-page values", async () => {
  const row = { id: "abc", title: "Pilot" };
  for (const [app, action, reply, more] of [
    ["coda", "list_docs", { items: [row], nextPageToken: hidden }, true],
    ["coda", "list_docs", { items: [row], nextPageLink: hidden }, true],
    ["typeform", "list_forms", { items: [row], total_items: 1 }, false],
    ["typeform", "list_forms", { items: [row], total_items: 2 }, true],
    ["readwise", "list_documents", { results: [row], nextPageCursor: hidden }, true],
    ["readwise", "list_documents", { results: [row], nextPageCursor: null }, false],
    ["workflowy", "list_targets", { targets: [{ key: "inbox", type: "system" }, null] }, true],
  ]) {
    const { service, calls } = await connected(app, reply);
    const { data } = await service.read({ app, action, limit: 1 });
    assert.equal(data.more, more);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(data).includes(hidden));
  }
  const { service } = await connected("typeform", { ...row, fields: [row, null] });
  const { data } = await service.read({ app: "typeform", action: "get_form", id: row.id, limit: 1 });
  assert.equal(data.more_fields, true);
});

test("no operation accepts extra request settings, unbounded limits or unsafe IDs", async () => {
  for (const { id: app, actions } of COLLABORATION_APPS) {
    const { service, calls } = await connected(app, {});
    const request = async options => { calls.push(options); return {}; };
    for (const [action, spec] of Object.entries(actions)) {
      const fields = [...spec.required, ...spec.optional];
      const args = { app, action, ...Object.fromEntries(fields.map(key => [key, key === "id" ? nodeId : "abc"])) };
      for (const invalid of [{ url: "https://example.invalid/" }, { accessToken: hidden }, { headers: {} }, { method: "POST" },
        { limit: 0 }, { limit: 26 }, { limit: 1.5 }, { query: "q".repeat(501) }, { query: "no\nlines" }]) {
        assert.equal((await service.read({ ...args, ...invalid })).reason, "invalid", action);
      }
      for (const key of spec.required) assert.equal((await service.read({ ...args, [key]: undefined })).reason, "invalid");
      for (const key of fields.filter(field => field !== "query")) {
        for (const bad of [".", "..", "a/b", "a%2Fb", "a\\b", "//malicious.invalid", "a?tag=bad", "x#bad", "a".repeat(257)]) {
          await assert.rejects(spec.run({ ...args, [key]: bad, limit: 1 }, request), /Invalid ID/);
        }
      }
    }
    if (app === "workflowy") assert.ok((await service.read({ app, action: "get_node", id: "export" })).error);
    assert.equal(calls.length, 0);
  }
});

test("a provider error or malformed success cannot turn into an empty list or a successful read", async () => {
  for (const { id: app, actions } of COLLABORATION_APPS) {
    for (const reply of [{}, { error: hidden, results: [], targets: [], items: [], nodes: [] }, new Error(hidden)]) {
      const { service, calls } = await connected(app, reply);
      for (const [action, spec] of Object.entries(actions)) {
        const inputs = Object.fromEntries(spec.required.map(key => [key, key === "id" ? nodeId : "doc1"]));
        const result = await service.read({ app, action, ...inputs });
        assert.equal(result.reason, "unavailable", action);
        assert.ok(!result.error.includes(hidden));
        assert.equal(result.data, undefined);
      }
      assert.equal(calls.length, Object.keys(actions).length);
    }
  }
});

test("empty or mismatched details and malformed nested records never supply another item's contents", async () => {
  for (const [app, action, reply, reason = "unavailable"] of [
    ["readwise", "get_document", { results: [] }, "missing"],
    ["readwise", "get_document", { results: [{ id: "other", notes: hidden }] }],
    ["readwise", "get_document", { results: [{ id: nodeId }, { id: "other", notes: hidden }] }],
    ["readwise", "list_tags", { results: [{ key: "x".repeat(501) }] }],
    ["typeform", "get_form", { id: "other", fields: [], title: hidden }],
    ["typeform", "get_form", { id: nodeId, fields: [null] }],
    ["workflowy", "get_node", { node: { id: "other", note: hidden } }],
    ["workflowy", "get_node", { node: { id: "other-" + nodeId, note: hidden } }],
    ["workflowy", "get_node", { node: { id: nodeId.slice(0, -1) + "7", note: hidden } }],
    ["coda", "list_docs", { items: [{ id: "../bad", name: hidden }] }],
  ]) {
    const { service } = await connected(app, reply);
    const result = await service.read({ app, action, ...(action.startsWith("get_") ? { id: nodeId } : {}) });
    assert.equal(result.reason, reason);
    assert.ok(!JSON.stringify(result).includes(hidden));
  }
});

test("HTTP failures, echoed credentials and oversized bodies stay out of the result", async () => {
  for (const [reply, reason] of [
    [new Response(hidden, { status: 403 }), "permissions"], [new Response(hidden, { status: 404 }), "missing"],
    [new Response(hidden, { status: 429 }), "rate_limited"], [new Response(hidden), "unavailable"],
    [{ items: [{ id: "doc", name: token }] }, "unavailable"], [new Response("x".repeat(4 * 1024 * 1024 + 1)), "too_large"],
  ]) {
    const { service } = await connected("coda", reply);
    const result = await service.read({ app: "coda", action: "list_docs" });
    assert.equal(result.reason, reason);
    assert.ok(!result.error.includes(hidden) && !result.error.includes(token));
  }
});

test("long lists, nested field lists and text are bounded even if the provider ignores a requested limit", async () => {
  const long = "x".repeat(10_000);
  const fields = Array.from({ length: 40 }, (_, i) => ({ id: "q" + i, title: long, type: { detail: hidden } }));
  const [form] = await read("typeform", "get_form", { id: "poll", limit: 25 }, { id: "poll", fields }, "/forms/poll");
  assert.equal(form.fields.length, 25);
  assert.equal(form.fields[24].title.length, 240);
  const results = fields.map(row => ({ ...row, author: { name: hidden }, url: "https://user:" + hidden + "@readwise.io/secret" }));
  const docs = await read("readwise", "list_documents", { limit: 25 }, { results }, "/api/v3/list/", { limit: 25 });
  assert.equal(docs.length, 25);
  assert.deepEqual(Object.keys(docs[0]), ["id", "title"]);
  const node = { id: nodeId, name: 'Safe <a href="' + hidden + long + '">Link</a>', note: long };
  const [detail] = await read("workflowy", "get_node", { id: nodeId }, { node }, "/api/v1/nodes/" + nodeId);
  assert.equal(detail.name, "Safe");
  assert.equal(detail.note.length, 240);
  const doc = { id: "doc", name: long, browserLink: "https://docs.superhuman.com/d/_ddoc#" + hidden };
  const [entry] = await read("coda", "list_docs", {}, { items: [doc] }, "/apis/v1/docs", { limit: 1 });
  assert.equal(entry.name.length, 240);
  assert.equal(entry.url, "https://docs.superhuman.com/d/_ddoc");
});
