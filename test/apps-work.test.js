// Exercise only the adapter contract. The request fixture supplies every
// response and checks each origin, verb and path without opening a socket.
import assert from "node:assert/strict";
import test from "node:test";
import { WORK_APPS } from "../src/apps/work.js";

const apps = Object.fromEntries(WORK_APPS.map(app => [app.id, app]));
const privateText = "omit-this-private-value";
const search = 'report & #1 " } mutation { delete } #';
const notionVersion = { "Notion-Version": "2026-12-01" };
const calendlyUser = { resource: { uri: "https://api.calendly.com/users/USER-1", name: "Morgan", email: privateText } };
const clickupUser = { user: { id: 123, username: "Morgan", email: privateText } };

function fixture(app, ...steps) {
  const calls = [];
  async function request({ url, method = "GET", headers, body }) {
    const address = new URL(url);
    assert.equal(address.origin, "https://" + app.hosts[0]);
    assert.equal(address.username + address.password + address.hash, "");
    assert.deepEqual(headers, app.id === "notion" ? notionVersion : undefined);
    const [route, response] = steps.shift() ?? [];
    assert.equal(method + " " + address.pathname, route);
    if (method === "GET") assert.equal(body, undefined);
    calls.push({ params: Object.fromEntries(address.searchParams), body });
    return response;
  }
  return { request, calls, done: () => assert.equal(steps.length, 0) };
}

async function run(app, action, args, ...steps) {
  const fake = fixture(app, ...steps);
  const result = await app.actions[action].run(args, fake.request);
  fake.done();
  if (action.startsWith("get_")) assert.deepEqual(Object.keys(result), ["items"]);
  else {
    assert.ok([true, false, null].includes(result.more), action);
    assert.deepEqual(Object.keys(result), result.note ? ["items", "more", "note"] : ["items", "more"]);
  }
  assert.ok(result.items.length <= (args.limit ?? 10));
  assert.ok(!JSON.stringify(result).includes(privateText), "unexpected private field");
  return { items: result.items, calls: fake.calls, ...fake.calls.at(-1) };
}

test("work apps keep short pages partial and omit continuation URLs, IDs and tokens", async () => {
  for (const [app, name, args, response, more] of [
    ["slack", "list_channels", {}, { ok: true, channels: [], response_metadata: { next_cursor: privateText } }, true],
    ["slack", "list_channels", {}, { ok: true, channels: [], response_metadata: { next_cursor: "" } }, false],
    ["slack", "list_messages", { parent: "C123" }, { ok: true, messages: [], has_more: true }, true],
    ["notion", "search", {}, { results: [], has_more: true, next_cursor: privateText }, true],
    ["notion", "list_blocks", { parent: "abc" }, { results: [], has_more: false }, false],
    ["linear", "my_issues", {}, { data: { viewer: { assignedIssues: { nodes: [], pageInfo: { hasNextPage: true } } } } }, true],
    ["linear", "search_issues", { query: "a" }, { data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }, false],
    ["asana", "list_tasks", { parent: "123" }, { data: [], next_page: { offset: privateText } }, true],
    ["asana", "list_projects", { parent: "123" }, { data: [], next_page: null }, false],
    ["todoist", "due_tasks", {}, { results: [], next_cursor: privateText }, true],
    ["clickup", "list_tasks", { parent: "123" }, { tasks: [], last_page: false }, true],
    ["airtable", "list_bases", {}, { bases: [], offset: privateText }, true],
    ["dropbox", "list_folder", {}, { entries: [], has_more: true, cursor: privateText }, true],
    ["dropbox", "search", { query: "a" }, { matches: [], has_more: false, cursor: privateText }, false],
    ["calendly", "list_event_types", {}, { collection: [], pagination: { next_page: privateText } }, true],
  ]) {
    let calls = 0;
    const result = await apps[app].actions[name].run({ limit: 2, ...args }, async request => {
      calls++;
      if (app === "calendly" && calls === 1) return calendlyUser;
      if (app === "linear") assert.match(request.body.query, /pageInfo\s*\{\s*hasNextPage/);
      return response;
    });
    assert.deepEqual(result, { items: [], more }, app + "." + name);
    assert.equal(calls, app === "calendly" ? 2 : 1);
  }
  const list = apps.todoist.actions.list_projects;
  const result = await list.run({ limit: 1 }, async () => ({ results: [{ id: "1" }, null], next_cursor: null }));
  assert.deepEqual(result, { items: [{ id: "1" }], more: true });
});

test("all nine connections validate identity on their fixed hosts and return only short labels", async () => {
  const checks = [
    ["slack", "slack.com", "bearer", "POST /api/auth.test", { ok: true, team_id: "T4", team: "Sample\nteam" }, "Sample team"],
    ["notion", "api.notion.com", "bearer", "GET /v1/users/me", { id: "bot-1", name: "My pages" }, "My pages"],
    ["linear", "api.linear.app", "raw", "POST /graphql", { data: { viewer: { id: "user-1", name: "Morgan" } } }, "Morgan"],
    ["asana", "app.asana.com", "bearer", "GET /api/1.0/users/me", { data: { gid: "34", name: "Sam" } }, "Sam"],
    ["todoist", "api.todoist.com", "bearer", "GET /api/v1/user", { id: "12", full_name: "Casey", token: privateText }, "Casey"],
    ["clickup", "api.clickup.com", "raw", "GET /api/v2/user", clickupUser, "Morgan"],
    ["airtable", "api.airtable.com", "bearer", "GET /v0/meta/whoami", { id: "usr12", email: privateText }, "Airtable usr12"],
    ["dropbox", "api.dropboxapi.com", "bearer", "POST /2/users/get_current_account", { account_id: "dbid:ID", name: { display_name: "Alex" } }, "Alex"],
    ["calendly", "api.calendly.com", "bearer", "GET /users/me", calendlyUser, "Morgan"],
  ];
  assert.deepEqual(WORK_APPS.map(app => app.id), checks.map(([id]) => id));
  for (const [id, host, auth, route, response, expected] of checks) {
    const app = apps[id];
    assert.deepEqual(app.hosts, [host]);
    assert.equal(app.auth, auth);
    assert.equal(new URL(app.help).protocol, "https:");
    assert.ok(app.name && app.category && app.description && app.setup);
    const fake = fixture(app, [route, { ...response, access_token: privateText }]);
    assert.equal(await app.check(fake.request), expected);
    fake.done();
    if (id === "linear") assert.match(fake.calls[0].body.query, /^query Account .*viewer \{ id name \}/);
    if (id === "dropbox") assert.equal(fake.calls[0].body, undefined);
    if (id === "asana") assert.deepEqual(fake.calls[0].params, { opt_fields: "name" });
    await assert.rejects(app.check(async () => ({ error: privateText })), error => !error.message.includes(privateText));
  }
});

test("Slack lists joined public channels and reads messages without attachments or response metadata", async () => {
  const { items, params } = await run(apps.slack, "list_channels", { limit: 1 }, ["GET /api/users.conversations", {
    ok: true, channels: [{ id: "C21", name: "team", topic: privateText }, { id: "C22" }],
  }]);
  assert.deepEqual(params, { types: "public_channel", exclude_archived: "true", limit: "1" });
  assert.deepEqual(items, [{ id: "C21", name: "team", url: "https://slack.com/app_redirect?channel=C21" }]);
  const messages = await run(apps.slack, "list_messages", { parent: "C21" }, ["GET /api/conversations.history", {
    ok: true, messages: [{ ts: "123.002", user: "U09", text: "Welcome", reply_count: 3, files: [{ url_private: privateText }] }],
  }]);
  assert.deepEqual(messages.params, { channel: "C21", limit: "10" });
  assert.deepEqual(messages.items, [{ id: "123.002", sentAt: "1970-01-01T00:02:03.002Z", authorId: "U09", text: "Welcome", replies: 3 }]);
  await assert.rejects(apps.slack.actions.list_messages.run({ parent: "C21" }, async () => ({
    ok: false, error: "not_in_channel", detail: privateText,
  })), /Invite the Slack app/);
});

test("private Slack conversations are refused before a channel read", async () => {
  for (const parent of ["D123", "G456"]) {
    await assert.rejects(apps.slack.actions.list_messages.run({ parent }, () => assert.fail("No request expected")), /public Slack channel/);
  }
});

test("Notion finds renamed title fields, lists data source pages and reads one level of plain text", async () => {
  const page = {
    id: "pg-4", object: "page", url: "https://www.notion.so/pg-4?auth=" + privateText,
    properties: { Subject: { type: "title", title: [{ plain_text: "A " }, { plain_text: "plan", href: privateText }] }, secret: privateText },
  };
  const source = { id: "src-3", object: "data_source", title: [{ plain_text: "Plans" }] };
  const { body, items } = await run(apps.notion, "search", { query: search }, ["POST /v1/search", { results: [page, source] }]);
  assert.deepEqual(body, { query: search, page_size: 10, sort: { timestamp: "last_edited_time", direction: "descending" } });
  assert.deepEqual(items, [
    { id: "pg-4", title: "A plan", type: "page", url: "https://www.notion.so/pg-4" },
    { id: "src-3", title: "Plans", type: "data_source" },
  ]);
  const recent = await run(apps.notion, "search", {}, ["POST /v1/search", { results: [] }]);
  assert.ok(!("query" in recent.body));
  const pages = await run(apps.notion, "list_pages", { parent: "src-3" }, ["POST /v1/data_sources/src-3/query", { results: [page] }]);
  assert.deepEqual(pages.body, { page_size: 10 });
  assert.deepEqual(pages.items, [items[0]]);
  const blocks = await run(apps.notion, "list_blocks", { parent: "pg-4", limit: 2 }, ["GET /v1/blocks/pg-4/children", {
    results: [
      { id: "b1", type: "to_do", has_children: true, to_do: { checked: false, rich_text: [{ plain_text: "Review" }] } },
      { id: "b2", type: "image", has_children: false, image: { file: { url: privateText } } },
    ],
  }]);
  assert.deepEqual(blocks.params, { page_size: "2" });
  assert.deepEqual(blocks.items, [
    { id: "b1", type: "to_do", text: "Review", hasChildren: true, checked: false },
    { id: "b2", type: "image", hasChildren: false },
  ]);
});

test("Linear sends fixed GraphQL queries with separate variables and rejects partial responses", async () => {
  const issue = {
    id: "uuid", identifier: "ENG-42", title: "Fix", state: { id: "state-1", name: "Open" }, assignee: { name: "Sam", email: privateText },
    url: "https://linear.app/team/issue/ENG-42/fix", description: "Details",
  };
  const route = "POST /graphql";
  const mine = await run(apps.linear, "my_issues", { limit: 1 }, [route, { data: { viewer: { assignedIssues: { nodes: [issue] } } } }]);
  assert.match(mine.body.query, /assignedIssues\(first: \$limit/);
  assert.deepEqual(mine.body.variables, { limit: 1 });
  assert.deepEqual(mine.items, [{ id: "uuid", identifier: "ENG-42", title: "Fix", status: "Open", assignee: "Sam", url: issue.url }]);
  const found = await run(apps.linear, "search_issues", { query: search }, [route, { data: { issues: { nodes: [issue] } } }]);
  assert.doesNotMatch(found.body.query, /mutation|report/);
  assert.match(found.body.query, /containsIgnoreCase: \$query/);
  assert.deepEqual(found.body.variables, { query: search, limit: 10 });
  assert.deepEqual(found.items, mine.items);
  const detail = await run(apps.linear, "get_issue", { id: "ENG-42" }, [route, { data: { issue } }]);
  assert.deepEqual(detail.body.variables, { id: "ENG-42" });
  assert.deepEqual(detail.items, [{ ...mine.items[0], description: "Details" }]);
  await assert.rejects(apps.linear.actions.get_issue.run({ id: "ENG-42" }, async () => ({
    data: { issue }, errors: [{ message: privateText }],
  })), error => /Linear/.test(error.message) && !error.message.includes(privateText));

  const states = { nodes: [issue.state, { id: "state-2", name: "Done" }], pageInfo: { hasNextPage: false } };
  const source = { ...issue, team: { states } };
  const watch = fixture(apps.linear, [route, { data: { issue: source } }], [route, { data: { issue } }]);
  const selected = await apps.linear.watchIssue(watch.request, "ENG-42", true);
  assert.deepEqual(selected, { id: "uuid", identifier: "ENG-42", state: issue.state, states: states.nodes });
  assert.deepEqual(await apps.linear.watchIssue(watch.request, selected.id, false),
    { id: "uuid", identifier: "ENG-42", state: issue.state });
  assert.deepEqual(watch.calls.map(call => call.body.variables), [{ id: "ENG-42" }, { id: "uuid" }]);
  assert.match(watch.calls[0].body.query, /states\(first: 50\)/);
  assert.doesNotMatch(watch.calls[1].body.query, /team|title|description|assignee/);
  for (const { body } of watch.calls) assert.match(body.query, /state \{ id name \}/);
  for (const broken of [{ state: null }, { state: { name: "Open" } }, { state: { id: "state-1" } },
    { state: { id: 123, name: "Open" } }, { id: "" }, { identifier: {} }]) {
    await assert.rejects(apps.linear.watchIssue(async () => ({ data: { issue: { ...issue, ...broken } } }), "uuid", false));
  }
  for (const badPage of [{}, { pageInfo: { hasNextPage: true } }, { nodes: [] },
    { nodes: [...states.nodes, { id: "other", name: "DONE" }] }, { nodes: [issue.state, issue.state] }]) {
    const team = { states: { ...states, ...badPage } };
    if (!Object.keys(badPage).length) delete team.states.pageInfo;
    await assert.rejects(apps.linear.watchIssue(async () => ({ data: { issue: { ...issue, team } } }), "ENG-42", true));
  }
});

test("Asana keeps project and assignee filters separate and requests notes only for a single task", async () => {
  const space = await run(apps.asana, "list_workspaces", {}, ["GET /api/1.0/workspaces", { data: [{ gid: "99", name: "Group" }] }]);
  assert.deepEqual(space.items, [{ id: "99", name: "Group" }]);
  const project = await run(apps.asana, "list_projects", { parent: "99" }, ["GET /api/1.0/workspaces/99/projects", {
    data: [{ gid: "11", name: "Ship", permalink_url: "https://app.asana.com/0/11" }],
  }]);
  assert.equal(project.params.archived, "false");
  assert.deepEqual(project.items, [{ id: "11", name: "Ship", url: "https://app.asana.com/0/11" }]);
  const task = {
    gid: "123", name: "Send", completed: false, notes: "Details", due_on: "2027-01-01", assignee: { name: "Sam" },
    permalink_url: "https://app.asana.com/0/11/123", followers: [privateText],
  };
  const route = ["GET /api/1.0/tasks", { data: [task] }];
  const mine = await run(apps.asana, "my_tasks", { parent: "99", limit: 2 }, route);
  assert.equal(mine.params.workspace, "99");
  assert.equal(mine.params.assignee, "me");
  assert.equal(mine.params.limit, "2");
  assert.ok(!("project" in mine.params));
  assert.ok(Number.isFinite(Date.parse(mine.params.completed_since)));
  assert.doesNotMatch(mine.params.opt_fields, /notes/);
  assert.deepEqual(mine.items, [{ id: "123", name: "Send", due: task.due_on, completed: false, assignee: "Sam", url: task.permalink_url }]);
  const tasks = await run(apps.asana, "list_tasks", { parent: "11" }, route);
  assert.equal(tasks.params.project, "11");
  assert.ok(!("assignee" in tasks.params || "workspace" in tasks.params));
  const detail = await run(apps.asana, "get_task", { id: "123" }, ["GET /api/1.0/tasks/123", { data: task }]);
  assert.match(detail.params.opt_fields, /notes/);
  assert.deepEqual(detail.items, [{ ...mine.items[0], notes: "Details" }]);
});

test("Todoist reads paginated API v1 results and uses a fixed due-today and overdue filter", async () => {
  const projects = await run(apps.todoist, "list_projects", {}, ["GET /api/v1/projects", { results: [{ id: "p1", name: "Home" }] }]);
  assert.deepEqual(projects.items, [{ id: "p1", name: "Home" }]);
  const task = {
    id: "t1", project_id: "p1", content: "Buy milk", checked: false, priority: 4, due: { date: "2026-12-28" },
    description: "Two bottles", token: privateText,
  };
  const results = { results: [task], next_cursor: privateText };
  const tasks = await run(apps.todoist, "list_tasks", { parent: "p1" }, ["GET /api/v1/tasks", results]);
  assert.deepEqual(tasks.params, { project_id: "p1", limit: "10" });
  assert.deepEqual(tasks.items, [{
    id: "t1", projectId: "p1", title: "Buy milk", due: "2026-12-28", priority: "P1", completed: false,
    url: "https://app.todoist.com/app/task/t1",
  }]);
  const due = await run(apps.todoist, "due_tasks", { limit: 3 }, ["GET /api/v1/tasks/filter", results]);
  assert.deepEqual(due.params, { query: "today | overdue", limit: "3" });
  assert.deepEqual(due.items, tasks.items);
  const detail = await run(apps.todoist, "get_task", { id: "t1" }, ["GET /api/v1/tasks/t1", task]);
  assert.deepEqual(detail.items, [{ ...tasks.items[0], description: "Two bottles" }]);
});

test("ClickUp bounds fixed-size pages and filters assignments using the signed-in user", async () => {
  const teams = await run(apps.clickup, "list_workspaces", {}, ["GET /api/v2/team", { teams: [{ id: "5", name: "Group", members: [privateText] }] }]);
  assert.deepEqual(teams.items, [{ id: "5", name: "Group" }]);
  const task = {
    id: "9hx", name: "Fix", status: { status: "open" }, list: { name: "Team" }, priority: { priority: "low" },
    url: "https://app.clickup.com/t/9hx", due_date: "1700000000000", text_content: "Details", attachments: [privateText],
  };
  const route = ["GET /api/v2/team/5/task", { tasks: [task, { id: "omitted", name: privateText }] }];
  const args = { parent: "5", limit: 1 };
  const all = await run(apps.clickup, "list_tasks", args, route);
  assert.deepEqual(all.params, { page: "0", include_closed: "false", order_by: "updated" });
  assert.deepEqual(all.items, [{
    id: "9hx", name: "Fix", list: "Team", status: "open", priority: "low", url: task.url, due: "2023-11-14T22:13:20.000Z",
  }]);
  const mine = await run(apps.clickup, "my_tasks", args, ["GET /api/v2/user", clickupUser], route);
  assert.deepEqual(mine.params, { ...all.params, "assignees[]": "123" });
  const detail = await run(apps.clickup, "get_task", { id: "9hx" }, ["GET /api/v2/task/9hx", task]);
  assert.deepEqual(detail.items, [{ ...all.items[0], description: "Details" }]);
});

test("Airtable only reads a named base and table and projects bounded scalar cells", async () => {
  const bases = await run(apps.airtable, "list_bases", {}, ["GET /v0/meta/bases", { bases: [{ id: "app1", name: "Inventory" }] }]);
  assert.deepEqual(bases.items, [{ id: "app1", name: "Inventory", url: "https://airtable.com/app1" }]);
  const tables = await run(apps.airtable, "list_tables", { parent: "app1" }, ["GET /v0/meta/bases/app1/tables", {
    tables: [{ id: "tbl1", name: "Stock", fields: [privateText] }],
  }]);
  assert.deepEqual(tables.items, [{ id: "tbl1", name: "Stock", url: "https://airtable.com/app1/tbl1" }]);
  const fields = {
    Name: "Paper", Inventory: 0, Delivered: false, Password: privateText, "API key": privateText, access_token: privateText,
    Owner: { email: privateText }, Attachment: [{ url: privateText }], Link: "https://example.org/" + privateText,
    Tag: "Office", Memo: "a".repeat(300), Price: 20, Extra: privateText,
  };
  const result = await run(apps.airtable, "list_records", { parent: "app1", id: "tbl1", limit: 1 }, ["GET /v0/app1/tbl1", {
    records: [{ id: "rec1", fields }], offset: privateText,
  }]);
  assert.deepEqual(result.params, { pageSize: "1", maxRecords: "1" });
  assert.deepEqual(result.items, [{ id: "rec1", url: "https://airtable.com/app1/tbl1/rec1", fields: [
    { name: "Name", value: "Paper" }, { name: "Inventory", value: 0 }, { name: "Delivered", value: false },
    { name: "Tag", value: "Office" }, { name: "Memo", value: "a".repeat(159) + "…" }, { name: "Price", value: 20 },
  ] }]);
});

test("Dropbox uses read-only RPCs, accepts folder IDs and unwraps search metadata without downloading files", async () => {
  const folder = { ".tag": "folder", id: "id:abc_123", name: "Notes", path_display: "/Notes" };
  const file = { ".tag": "file", id: "id:abc-12", name: "Report", size: 2048, sharing_info: { url: privateText } };
  const list = "POST /2/files/list_folder";
  const root = await run(apps.dropbox, "list_folder", {}, [list, { entries: [folder], cursor: privateText }]);
  assert.deepEqual(root.body, { path: "", limit: 10 });
  assert.deepEqual(root.items, [{ id: folder.id, type: "folder", name: "Notes", path: "/Notes" }]);
  const nested = await run(apps.dropbox, "list_folder", { parent: folder.id }, [list, { entries: [file] }]);
  assert.deepEqual(nested.body, { path: folder.id, limit: 10 });
  assert.deepEqual(nested.items, [{ id: file.id, type: "file", name: "Report", bytes: 2048 }]);
  const found = await run(apps.dropbox, "search", { parent: folder.id, query: search }, ["POST /2/files/search_v2", {
    matches: [{ metadata: { ".tag": "metadata", metadata: file } }], cursor: privateText,
  }]);
  assert.deepEqual(found.body, { query: search, options: { path: folder.id, max_results: 10, filename_only: true } });
  assert.deepEqual(found.items, nested.items);
  const detail = await run(apps.dropbox, "get_metadata", { id: file.id }, ["POST /2/files/get_metadata", file]);
  assert.deepEqual(detail.body, { path: file.id });
  assert.deepEqual(detail.items, nested.items);
});

test("Calendly scopes calls to the authenticated user and omits join credentials and secret booking links", async () => {
  const self = ["GET /users/me", calendlyUser];
  const first = new Date().toISOString();
  const events = await run(apps.calendly, "upcoming_events", { limit: 4 }, self, ["GET /scheduled_events", {
    collection: [{
      uri: "https://api.calendly.com/scheduled_events/S1", name: "Meeting", location: { join_url: privateText },
      start_time: "2027-01-01T11:00:00Z", end_time: "2027-01-01T11:30:00Z",
    }], pagination: { next_page: privateText },
  }]);
  const { min_start_time, ...params } = events.params;
  assert.ok(min_start_time >= first && min_start_time <= new Date().toISOString());
  assert.deepEqual(params, { count: "4", status: "active", sort: "start_time:asc", user: calendlyUser.resource.uri });
  assert.deepEqual(events.items, [{ id: "S1", name: "Meeting", start: "2027-01-01T11:00:00Z", end: "2027-01-01T11:30:00Z" }]);
  const type = { uri: "https://api.calendly.com/event_types/A", secret: false, scheduling_url: "https://calendly.com/team/chat", duration: 30 };
  const types = await run(apps.calendly, "list_event_types", {}, self, ["GET /event_types", {
    collection: [type, { ...type, uri: type.uri + "2", secret: true, scheduling_url: "https://calendly.com/" + privateText }],
  }]);
  assert.deepEqual(types.params, { user: calendlyUser.resource.uri, count: "10", active: "true" });
  assert.deepEqual(types.items, [{ id: "A", minutes: 30, url: type.scheduling_url }, { id: "A2", minutes: 30 }]);
  for (const uri of ["https://example.org/users/other", "https://api.calendly.com/users/bad?x=1"]) {
    const fake = fixture(apps.calendly, ["GET /users/me", { resource: { uri } }]);
    await assert.rejects(apps.calendly.actions.upcoming_events.run({}, fake.request), /unexpected response/);
    assert.equal(fake.calls.length, 1);
  }
});

test("malformed inputs fail before the first request, including nested reads and reserved API paths", async () => {
  let requests = 0;
  const noRequest = async () => { requests++; };
  for (const app of WORK_APPS) {
    for (const [name, action] of Object.entries(app.actions)) {
      assert.match(name, /^[a-z]+(?:_[a-z]+)*$/);
      assert.ok(action.description.length > 10);
      assert.ok(Array.isArray(action.required) && Array.isArray(action.optional));
      const valid = { id: "tbl1", parent: "app1", query: "Title" };
      for (const field of action.required) {
        await assert.rejects(action.run({ ...valid, [field]: undefined }, noRequest));
      }
      for (const field of [...action.required, ...action.optional]) {
        const invalid = field === "query" ? [{}, "a".repeat(501)] : [".", "..", "%2f", "a/b", "a?b", "a#b", "\\", "a".repeat(257), 5, {}];
        for (const value of invalid) await assert.rejects(action.run({ ...valid, [field]: value }, noRequest));
      }
      for (const limit of [0, -1, 1.5, 26, "2"]) await assert.rejects(action.run({ ...valid, limit }, noRequest));
    }
  }
  await assert.rejects(apps.linear.actions.search_issues.run({ query: "   " }, noRequest));
  await assert.rejects(apps.slack.actions.list_messages.run({ parent: "D123" }, noRequest));
  await assert.rejects(apps.airtable.actions.list_records.run({ parent: "meta", id: "whoami" }, noRequest));
  await assert.rejects(apps.dropbox.actions.list_folder.run({ parent: "ns:123" }, noRequest));
  assert.equal(requests, 0);
});

test("malformed data cannot masquerade as an empty result or a useful link", async () => {
  for (const result of [null, { results: {} }, { results: [null] }, { results: [{ id: { token: privateText } }] }]) {
    await assert.rejects(apps.todoist.actions.list_tasks.run({}, async () => result), /unexpected response/);
  }
  const links = ["https://attacker.example/", "https://linear.app.evil.example/", "https://u:p@linear.app/", "http://linear.app/", "javascript:alert(1)"];
  const nodes = links.map((url, index) => ({ id: String(index), url, title: "x".repeat(300), assignee: { name: { token: privateText } } }));
  const result = await run(apps.linear, "search_issues", { query: "x" }, ["POST /graphql", { data: { issues: { nodes } } }]);
  assert.ok(result.items.every(row => !("url" in row) && !("assignee" in row) && row.title.length === 240));
});

test("IDs stay in one segment or query parameter and opaque timestamps and labels remain bounded", async () => {
  const id = "a@b:c+=d";
  const result = await run(apps.asana, "get_task", { id }, ["GET /api/1.0/tasks/a%40b%3Ac%2B%3Dd", {
    data: { gid: id, notes: "a".repeat(1998) + "😀" + "b".repeat(50) },
  }]);
  assert.equal(result.items[0].notes.length, 2000);
  assert.ok(result.items[0].notes.isWellFormed());
  const tasks = await run(apps.todoist, "list_tasks", { parent: id }, ["GET /api/v1/tasks", { results: [] }]);
  assert.deepEqual(tasks.params, { limit: "10", project_id: id });
  const detail = await run(apps.clickup, "get_task", { id: "abc" }, ["GET /api/v2/task/abc", {
    id: "abc", due_date: "infinity", description: "Details",
  }]);
  assert.deepEqual(detail.items, [{ id: "abc", description: "Details" }]);
  const long = await apps.notion.check(async () => ({ id: "bot", name: "A".repeat(500) }));
  assert.equal(long.length, 100);
  assert.equal(await apps.notion.check(async () => ({ id: "bot", name: null })), "bot");
});

test("a malformed provider envelope or error never gets forwarded to the caller", async () => {
  await assert.rejects(apps.slack.actions.list_channels.run({}, async () => ({
    ok: false, error: "missing_scope", needed: privateText,
  })), error => /permissions/.test(error.message) && !error.message.includes(privateText));
  await assert.rejects(apps.airtable.check(async () => ({ id: privateText })), /unexpected response/);
  await assert.rejects(apps.airtable.actions.list_records.run({ parent: "app1", id: "tbl1" }, async () => ({
    records: [{ id: "rec1", fields: [privateText] }],
  })), /unexpected response/);
  await assert.rejects(apps.dropbox.actions.search.run({ query: "file" }, async () => ({
    matches: [{ metadata: { ".tag": "other", reason: privateText } }],
  })), /unexpected response/);
  await assert.rejects(apps.notion.actions.search.run({}, async () => ({
    results: [{ object: "error", message: privateText }],
  })), /unexpected response/);
});
