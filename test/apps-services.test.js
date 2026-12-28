// Every connection and action uses an injected JSON fixture. Nothing here
// needs credentials, network access or the desktop runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { SERVICES_APPS } from "../src/apps/services.js";

const apps = Object.fromEntries(SERVICES_APPS.map(app => [app.id, app]));
const hidden = "unselected-private-field";
const query = 'a &limit=99#fragment + "β" ?q=xx';
const crm = "/crm/objects/2026-09";

function expectedGet(id, url) {
  const request = { method: "GET", url };
  if (id === "toggl") request.headers = { "Content-Type": "application/json" };
  return request;
}

const checks = {
  gitlab: ["gitlab.com", "private-token", "/api/v4/user", { username: "dev", email: hidden }, "dev"],
  figma: ["api.figma.com", "figma", "/v1/me", { handle: "artist", img_url: hidden }, "artist"],
  hubspot: ["api.hubapi.com", "bearer", `${crm}/contacts?limit=1&properties=hs_object_id`, { results: [] }, "HubSpot contacts"],
  box: ["api.box.com", "bearer", "/2.0/users/me?fields=name", { name: "Box User", login: hidden }, "Box User"],
  bitbucket: ["api.bitbucket.org", "bearer", "/2.0/user?fields=display_name", { display_name: "Coder" }, "Coder"],
  toggl: ["api.track.toggl.com", "basic-token", "/api/v9/me/workspaces", [{ name: "Studio", api_token: hidden }], "Studio"],
  monday: ["api.monday.com", "raw", "/v2", { data: { me: { name: "Planner" } } }, "Planner"],
  webflow: ["api.webflow.com", "bearer", "/v2/sites", { sites: [{ displayName: "Blog" }] }, "Blog"],
  miro: ["api.miro.com", "bearer", "/v2/boards?limit=1", { data: [{ id: "abc=", team: { name: "Lab" } }] }, "Lab"],
  raindrop: ["api.raindrop.io", "bearer", "/rest/v1/user", { result: true, user: { fullName: "Reader", email: hidden } }, "Reader"],
};

function mondayRequest(sent, variables) {
  assert.equal(sent.method, "POST");
  assert.deepEqual(sent.headers, { "API-Version": "2026-10" });
  assert.match(sent.body.query, /^query /);
  assert.doesNotMatch(sent.body.query, /mutation|subscription|\d/);
  assert.deepEqual(sent.body.variables, variables);
}

test("services declare fixed hosts, setup and read actions, and verify access with one minimal request", async () => {
  assert.equal(SERVICES_APPS.length, Object.keys(checks).length);
  for (const [id, [host, auth, path, response, expected]] of Object.entries(checks)) {
    const app = apps[id];
    assert.deepEqual(app.hosts, [host]);
    assert.equal(app.auth, auth);
    assert.ok(app.name && app.description && app.setup);
    assert.equal(new URL(app.help).protocol, "https:");
    assert.match(app.category, /^(Communication|Productivity|Projects|Files|Business|Development|Design)$/);
    for (const [name, action] of Object.entries(app.actions)) {
      assert.match(name, /^(list|get)_[a-z_]+$/);
      assert.ok(action.description && typeof action.run === "function");
      const inputs = [...action.required, ...action.optional];
      assert.equal(new Set(inputs).size, inputs.length);
      for (const key of inputs) assert.ok(["id", "parent", "query"].includes(key));
    }
    const calls = [];
    assert.equal(await app.check(async sent => { calls.push(sent); return response; }), expected);
    assert.equal(calls.length, 1);
    const url = `https://${host}${path}`;
    assert.equal(calls[0].url, url);
    if (id === "monday") {
      mondayRequest(calls[0], {});
      assert.equal(calls[0].body.query, "query { me { name } }");
    } else assert.deepEqual(calls[0], expectedGet(id, url));
    await assert.rejects(app.check(async () => ({ error: hidden })), error => !error.message.includes(hidden));
    await assert.rejects(app.check(async () => { throw new Error("offline"); }), /offline/);
  }
});

// Include extra rows even when the upstream would have honored limit=1.
// Check the complete request (including no extra headers or body) and make
// sure projections discard unknown fields and nested objects.
async function read(id, name, args, reply, path, params = {}, body) {
  const calls = [];
  const result = await apps[id].actions[name].run({ limit: 1, ...args }, async sent => { calls.push(sent); return reply; });
  assert.equal(calls.length, 1);
  const [sent] = calls;
  const url = new URL(sent.url);
  assert.equal(url.origin, `https://${checks[id][0]}`);
  assert.equal(url.username + url.password + url.hash, "");
  assert.equal(url.pathname, path);
  assert.deepEqual([...url.searchParams].sort(), [...new URLSearchParams(params)].sort());
  if (id === "monday") mondayRequest(sent, body);
  else if (body) assert.deepEqual(sent, { method: "POST", url: url.href, body });
  else assert.deepEqual(sent, expectedGet(id, url.href));
  assert.ok(Array.isArray(result.items) && result.items.length <= (args.limit ?? 1));
  if (name.startsWith("list_")) assert.ok([true, false, null].includes(result.more), name);
  assert.ok(!JSON.stringify(result).includes(hidden), name);
  return result.items;
}

test("service lists reduce provider paging data to a flag, including partial pages shorter than requested", async () => {
  for (const [id, name, args, reply, more] of [
    ["box", "list_folder", {}, { entries: [], total_count: 2 }, true],
    ["hubspot", "list_contacts", {}, { results: [], paging: { next: { after: hidden } } }, true],
    ["bitbucket", "list_workspaces", {}, { values: [], next: hidden }, true],
    ["bitbucket", "list_repositories", { parent: "abc" }, { values: [], size: 0 }, false],
    ["miro", "list_boards", {}, { data: [], links: { next: hidden } }, true],
    ["webflow", "list_sites", {}, { sites: [], pagination: { total: 0 } }, false],
    ["monday", "list_items", { parent: "17" }, { data: { boards: [{ items_page: { items: [], cursor: hidden } }] } }, true],
    ["gitlab", "list_projects", {}, [{ id: 1, name: "A" }], null],
    ["gitlab", "list_projects", {}, [{ id: 1, name: "A" }, null], true],
  ]) {
    let calls = 0;
    const data = await apps[id].actions[name].run({ limit: 1, ...args }, async request => {
      calls++;
      if (id === "monday") assert.match(request.body.query, /\bcursor\b/);
      return reply;
    });
    assert.equal(calls, 1);
    assert.equal(data.more, more, id);
    if (more === null) assert.match(data.note, /limit reached/i);
    assert.ok(!JSON.stringify(data).includes(hidden));
  }
});

test("GitLab project searches are literal query values and project-local numbers work for both detail reads", async () => {
  const [project] = await read("gitlab", "list_projects", { query }, [
    { id: 6, name: "Client", path_with_namespace: "lab/client", web_url: "https://gitlab.com/lab/client", owner: hidden }, null,
  ], "/api/v4/projects", { membership: true, simple: true, order_by: "last_activity_at", per_page: 1, search: query });
  assert.deepEqual(project, { id: "6", name: "Client", path: "lab/client", url: "https://gitlab.com/lab/client" });
  for (const [resource, name] of [["issues", "issue"], ["merge_requests", "merge_request"]]) {
    const row = { id: 1111, iid: 7, project_id: 6, title: "Regression", author: { username: "alex", email: hidden },
      description: "x".repeat(5000), web_url: `https://gitlab.com.evil.test/${hidden}` };
    const path = `/api/v4/projects/6/${resource}`;
    const [summary] = await read("gitlab", `list_${resource}`, { parent: project.id, query }, [row, null],
      path, { state: "opened", order_by: "updated_at", per_page: 1, search: query });
    assert.deepEqual(summary, { id: "7", project_id: 6, title: "Regression", author: "alex" });
    const [detail] = await read("gitlab", `get_${name}`, { parent: project.id, id: summary.id }, row, `${path}/7`);
    assert.equal(detail.description.length, 1200);
  }
});

test("Bitbucket reads workspaces and repository slugs without passing through clone credentials or a filter expression", async () => {
  const [workspace] = await read("bitbucket", "list_workspaces", {}, {
    values: [{ workspace: { slug: "abc-org", uuid: hidden }, administrator: true }, null],
  }, "/2.0/user/workspaces", { pagelen: 10 });
  assert.deepEqual(workspace, { id: "abc-org" });
  const repo = { slug: "repo.name", workspace: { slug: workspace.id }, is_private: false, mainbranch: { name: "main" },
    links: { html: { href: "https://bitbucket.org/abc-org/repo.name" }, clone: [{ href: hidden }] } };
  const [result] = await read("bitbucket", "list_repositories", { parent: workspace.id }, { values: [repo, null], next: hidden },
    "/2.0/repositories/abc-org", { pagelen: 10 });
  assert.deepEqual(result, { id: "repo.name", workspace: "abc-org", private: false, default_branch: "main", url: repo.links.html.href });
  assert.deepEqual(await read("bitbucket", "get_repository", { parent: workspace.id, id: result.id }, repo,
    "/2.0/repositories/abc-org/repo.name"), [result]);
});

test("Figma browses v2 folders, projects shallow page names from file keys and reads comment text", async () => {
  const [folder] = await read("figma", "list_folders", { parent: "100" }, { folders: [{ id: "90", name: "Top" }, null] },
    "/v2/teams/100/folders");
  const [nested] = await read("figma", "list_subfolders", { parent: folder.id }, { folders: [{ id: "91", name: "Design" }] },
    "/v2/folders/90/folders");
  const [file] = await read("figma", "list_files", { parent: nested.id }, {
    files: [{ key: "ABcd23", name: "Prototype", thumbnail_url: hidden, branches: [hidden] }, null],
  }, "/v2/folders/91/files");
  assert.deepEqual(file, { id: "ABcd23", name: "Prototype", url: "https://www.figma.com/file/ABcd23" });
  const [detail] = await read("figma", "get_file", { id: file.id }, {
    name: file.name, document: { children: [{ id: "1:2", name: "Preview", children: [hidden] }, null] }, styles: hidden,
  }, "/v1/files/ABcd23", { depth: 1 });
  assert.deepEqual(detail.pages, [{ id: "1:2", name: "Preview" }]);
  const comments = await read("figma", "list_comments", { parent: file.id }, {
    comments: [{ id: "3", message: "Looks good", user: { handle: "Designer", email: hidden }, reactions: hidden }, null],
  }, "/v1/files/ABcd23/comments");
  assert.deepEqual(comments, [{ id: "3", author: "Designer", message: "Looks good" }]);
});

test("HubSpot requests fixed contact and deal properties for lists, free-text searches and individual records", async () => {
  for (const [name, properties, values] of [
    ["contact", ["firstname", "lastname", "email", "company", "jobtitle", "lifecyclestage"], { firstname: "Jess", company: "Studio" }],
    ["deal", ["dealname", "dealstage", "pipeline", "amount", "deal_currency_code", "closedate"], { dealname: "Support", amount: "90" }],
  ]) {
    const path = `${crm}/${name}s`;
    const record = { id: "12", properties: { ...values, ssn: hidden, company_email: hidden }, associations: hidden };
    const page = { results: [record, null], paging: hidden };
    const expected = [{ id: "12", ...values }];
    assert.deepEqual(await read("hubspot", `list_${name}s`, {}, page, path, { limit: 1, properties: properties.join(",") }), expected);
    assert.deepEqual(await read("hubspot", `list_${name}s`, { query }, page, `${path}/search`, {}, { query, limit: 1, properties }), expected);
    assert.deepEqual(await read("hubspot", `get_${name}`, { id: "12" }, record, `${path}/12`, { properties: properties.join(",") }), expected);
  }
});

test("Box starts at the root, follows numeric folder IDs and never requests content or forwards shared links", async () => {
  const fields = "id,type,name,size,modified_at";
  const folder = { id: "10", type: "folder", name: "Docs", shared_link: { url: hidden } };
  const [root] = await read("box", "list_folder", {}, { entries: [folder, null] }, "/2.0/folders/0/items", { fields, limit: 1 });
  assert.equal(root.url, "https://app.box.com/folder/10");
  const file = { id: "11", type: "file", name: "Notes", size: 0, parent: { id: "10", owner: hidden } };
  const [child] = await read("box", "list_folder", { parent: root.id }, { entries: [file, null] }, "/2.0/folders/10/items", { fields, limit: 1 });
  assert.equal(child.url, "https://app.box.com/file/11");
  for (const row of [folder, file]) {
    const [detail] = await read("box", `get_${row.type}`, { id: row.id }, { ...row, description: "Info" },
      `/2.0/${row.type}s/${row.id}`, { fields: `${fields},description,parent` });
    assert.equal(detail.description, "Info");
  }
});

test("Toggl distinguishes running, stopped and absent timers without exposing workspace or sharing details", async () => {
  const path = "/api/v9/me/time_entries";
  const row = { id: 39, billable: false, project_name: "Support", duration: 3600, shared_with: [hidden], user_name: hidden };
  const [entry] = await read("toggl", "list_time_entries", {}, [row, null], path, { meta: true });
  assert.deepEqual(entry, { id: "39", billable: false, project: "Support", duration_seconds: 3600, running: false });
  assert.deepEqual(await read("toggl", "get_time_entry", { id: entry.id }, row, `${path}/39`, { meta: true }), [entry]);
  assert.deepEqual(await read("toggl", "get_current_entry", {}, { id: 44, duration: -1 }, `${path}/current`), [{ id: "44", running: true }]);
  assert.deepEqual(await read("toggl", "get_current_entry", {}, null, `${path}/current`), []);
});

test("monday.com uses fixed queries with variables and bounds the text columns of an item", async () => {
  const board = { id: "12345678901234567", name: "Roadmap", url: `https://team.monday.com/boards/12345678901234567?x=${hidden}` };
  const [summary] = await read("monday", "list_boards", {}, { data: { boards: [board, null] } }, "/v2", {}, { limit: 1 });
  assert.equal(summary.url, "https://team.monday.com/boards/12345678901234567");
  const row = { id: "321", name: "Beta", group: { title: "Soon", owner: hidden }, url: `https://monday.com.example.org/${hidden}` };
  const [task] = await read("monday", "list_items", { parent: summary.id }, {
    data: { boards: [{ items_page: { items: [row, null], cursor: hidden } }] },
  }, "/v2", {}, { board: board.id, limit: 1 });
  assert.deepEqual(task, { id: "321", name: "Beta", group: "Soon" });
  const column_values = [{ text: null }, { column: { title: "Status" }, text: "Pending", value: hidden }, { text: hidden }];
  const [detail] = await read("monday", "get_item", { id: task.id }, { data: { items: [{ ...row, column_values }] } }, "/v2", {}, { id: task.id });
  assert.deepEqual(detail.columns, [{ name: "Status", text: "Pending" }]);
  assert.equal(detail.more_columns, true);
});

test("Webflow site IDs lead to pages and only page metadata is read", async () => {
  const site = { id: "6258612d1ee792848f805dcf", displayName: "Blog", customDomains: [hidden] };
  const [summary] = await read("webflow", "list_sites", {}, { sites: [site, null] }, "/v2/sites");
  const page = { id: "6596da6045e56dee495bcbba", title: "Post", draft: true, siteId: site.id,
    publishedPath: "/post", seo: { title: "Story", description: "News" }, openGraph: hidden };
  const [entry] = await read("webflow", "list_pages", { parent: summary.id }, { pages: [page, null] },
    `/v2/sites/${site.id}/pages`, { limit: 1 });
  assert.deepEqual(entry, { id: page.id, title: "Post", site_id: site.id, draft: true, path: "/post", seo_title: "Story", description: "News" });
  assert.deepEqual(await read("webflow", "get_page", { id: entry.id }, page, `/v2/pages/${page.id}`), [entry]);
});

test("Miro encodes padded board keys, respects the minimum item page size and strips rich text attributes", async () => {
  const board = { id: "uXjV-8_A=", name: "Sprint", team: { name: "Lab" }, viewLink: "https://miro.com/app/board/uXjV-8_A=/", policy: hidden };
  const [summary] = await read("miro", "list_boards", { query }, { data: [board, null] }, "/v2/boards", { query, limit: 1 });
  assert.deepEqual(summary, { id: board.id, name: "Sprint", team: "Lab", url: board.viewLink });
  const path = "/v2/boards/uXjV-8_A%3D";
  assert.deepEqual(await read("miro", "get_board", { id: summary.id }, board, path), [summary]);
  const row = { id: "3074457353169356300", type: "sticky_note", data: { content: `<p>Meet &amp; <b title="${hidden}">plan</b></p>`, url: hidden } };
  const [entry] = await read("miro", "list_items", { parent: board.id }, { data: [row, null] }, `${path}/items`, { limit: 10 });
  assert.deepEqual(entry, { id: row.id, type: "sticky_note", description: "Meet & plan" });
  assert.deepEqual(await read("miro", "get_item", { parent: board.id, id: entry.id }, row, `${path}/items/${row.id}`), [entry]);
  const card = { id: "item-1=", type: "card", data: { title: "Review", description: "This week" } };
  assert.deepEqual(await read("miro", "get_item", { parent: board.id, id: card.id }, card, `${path}/items/item-1%3D`),
    [{ id: card.id, type: "card", title: "Review", description: "This week" }]);
});

test("Raindrop never follows saved links and omits credentials, signed parameters, fragments and oversized tags", async () => {
  const [collection] = await read("raindrop", "list_collections", {}, {
    result: true, items: [{ _id: 18, title: "Study", count: 4, collaborators: hidden }, null],
  }, "/rest/v1/collections");
  assert.deepEqual(collection, { id: "18", title: "Study", count: 4 });
  const row = { _id: 7, title: "Read", link: `https://example.org/story?token=${hidden}#${hidden}`, tags: Array(20).fill("x".repeat(90)),
    collection: { $id: 18, user: hidden }, cache: hidden };
  const response = { result: true, items: [row, null] };
  const [entry] = await read("raindrop", "list_bookmarks", { parent: collection.id }, response, "/rest/v1/raindrops/18", { perpage: 1 });
  assert.deepEqual(await read("raindrop", "list_bookmarks", {}, response, "/rest/v1/raindrops/0", { perpage: 1 }), [entry]);
  assert.equal(entry.url, "https://example.org/story");
  assert.equal(entry.tags.length, 10);
  assert.equal(entry.tags[0].length, 64);
  for (const link of [`https://user:${hidden}@example.org/`, "javascript:alert(1)", "file:///etc/passwd",
    "https://example.org/" + "a".repeat(1024), "https://example.org/" + "α".repeat(200)]) {
    const [detail] = await read("raindrop", "get_bookmark", { id: entry.id }, { result: true, item: { ...row, link } }, "/rest/v1/raindrop/7");
    assert.equal(detail.url, undefined);
  }
});

test("invalid identifiers never reach transport, including the second ID of nested actions", async () => {
  let calls = 0;
  const request = async () => { calls++; return {}; };
  for (const app of SERVICES_APPS) {
    for (const action of Object.values(app.actions)) {
      for (const field of [...action.required, ...action.optional].filter(name => name !== "query")) {
        for (const invalid of [".", "..", "bad/path", "bad%2fpath", "123?x=1", "//example.org", "a".repeat(257)]) {
          await assert.rejects(action.run({ parent: "1", id: "2", limit: 1, [field]: invalid }, request), /Invalid ID/);
        }
      }
    }
  }
  for (const [name, action, id] of [["gitlab", "get_issue", "statistics"], ["toggl", "get_time_entry", "current"],
    ["monday", "get_item", "123) { users }"], ["hubspot", "get_contact", "search"], ["box", "get_file", "content"]]) {
    await assert.rejects(apps[name].actions[action].run({ id, parent: "1", limit: 1 }, request), /Invalid ID/);
  }
  assert.equal(calls, 0);
});

test("malformed JSON shapes and provider-level errors cannot be mistaken for successful reads", async () => {
  const bad = { error: hidden };
  for (const app of SERVICES_APPS) {
    for (const action of Object.values(app.actions)) {
      const valid = app.id === "webflow" ? "6258612d1ee792848f805dcf" : "12";
      await assert.rejects(action.run({ id: valid, parent: valid, limit: 5 }, async () => bad),
        error => !error.message.includes(hidden) && !error.message.includes("Invalid ID"));
    }
  }
  const partial = { data: { me: { name: "Ready" }, boards: [] }, errors: [{ message: hidden }] };
  await assert.rejects(apps.monday.check(async () => partial), /^Error: monday\.com could not complete the query\.$/);
  await assert.rejects(apps.monday.actions.list_boards.run({ limit: 1 }, async () => partial), /could not complete the query\.$/);
  await assert.rejects(apps.monday.actions.list_items.run({ parent: "2", limit: 1 }, async () => ({ data: { boards: [] } })),
    /could not find that board/);
  await assert.rejects(apps.raindrop.actions.list_bookmarks.run({ limit: 1 }, async () =>
    ({ result: false, items: [], errorMessage: hidden })), /could not complete the request\.$/);
  await assert.rejects(apps.toggl.actions.get_time_entry.run({ id: "1" }, async () =>
    ({ id: Number.MAX_SAFE_INTEGER + 1 })), /unexpected response/);
});

test("empty workspaces verify access, while malformed records fail and CRM customer data never labels the account", async () => {
  assert.equal(await apps.miro.check(async () => ({ data: [] })), "Miro boards");
  assert.equal(await apps.toggl.check(async () => []), "Toggl Track");
  assert.equal(await apps.hubspot.check(async () => ({ results: [{ id: "3", properties: { firstname: hidden } }] })), "HubSpot contacts");
  await assert.rejects(apps.hubspot.check(async () => ({ results: [{ properties: hidden }] })), /unexpected response/);
  await assert.rejects(apps.miro.check(async () => ({ data: [null] })), /unexpected response/);
});

test("service data stays bounded and nested objects never replace scalar fields", async () => {
  const long = "x".repeat(20_000);
  assert.equal((await apps.gitlab.check(async () => ({ username: long }))).length, 96);
  const rows = Array.from({ length: 100 }, (_, id) => ({
    id, name: long, path_with_namespace: { detail: hidden }, web_url: `https://${hidden}@gitlab.com/`,
  }));
  const projects = await read("gitlab", "list_projects", { limit: 25 }, rows, "/api/v4/projects",
    { membership: true, simple: true, order_by: "last_activity_at", per_page: 25 });
  assert.equal(projects.length, 25);
  assert.deepEqual(Object.keys(projects[0]), ["id", "name"]);
  assert.equal(projects[0].name.length, 240);
});
