import test from "node:test";
import assert from "node:assert/strict";
import { DESIGN_APPS } from "../src/apps/design.js";
import { DESIGN_DIRECTORY } from "../src/apps/design-directory.js";
import { appRequest } from "../src/apps/request.js";
import { createAppService } from "../src/apps/service.js";

const token = "offline-fixture-key";
const hidden = "private-fixture-field";
const cdn = "https://cdn.example.invalid/file.jpg?signature=" + hidden;
const query = "layout &limit=75?token=x#mañana";
const project = "5db81e73e1e36ee19f138c1a";
const screen = "5dbad85a76ea51c1f35b6f69";
const model = "DxMaW10UQiCmZcuuA-IkkA";
const upload = "q0VNpiNQSkG6z0lif_O1zg";
const apps = Object.fromEntries(DESIGN_APPS.map(app => [app.id, app]));
const checks = {
  contentful: ["api.contentful.com", "bearer", "/users/me", {
    sys: { type: "User", id: "u1" }, firstName: "Alex", lastName: "Lee", email: hidden, avatarUrl: cdn,
  }, "Alex Lee"],
  storyblok: ["mapi.storyblok.com", "raw", "/v1/spaces", {
    spaces: [{ id: 42, name: "Studio", region: "eu", owner_id: hidden, space_roles: [hidden] }],
  }, "Studio"],
  zeplin: ["api.zeplin.dev", "bearer", "/v1/users/me", {
    id: project, username: "designer", email: hidden, avatar: cdn,
  }, "designer"],
  datocms: ["site-api.datocms.com", "bearer", "/site", {
    data: { type: "site", id: "155", attributes: { name: "Store", google_maps_api_token: hidden, domain: hidden } },
  }, "Store"],
};

// Exercise the actual argument, transport and response guards. All account
// state is in memory and each HTTP call receives only the supplied fixture.
function fixture(id, reply, connected = true) {
  const records = new Map();
  const calls = [];
  const accounts = {
    current: key => records.get(key),
    list: () => records,
    load: async () => ({ accessToken: token }),
    connect: async (app, credential, account) => {
      assert.deepEqual(credential, { accessToken: token });
      records.set(app, { ref: app, app, account, scheduled: false });
    },
    checked: async (record, account) => assert.equal(account, record.account),
  };
  if (connected) records.set(id, { ref: id, app: id, account: "Example", scheduled: false });
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    return reply instanceof Response ? reply : Response.json(reply);
  };
  const service = createAppService({ catalog: DESIGN_APPS, accounts, fetchImpl });
  return { service, calls, read: (args, options) => service.read({ app: id, ...args }, options) };
}

function checkCall(id, call, path, params = {}) {
  const [host, auth] = checks[id];
  const address = new URL(call.url);
  assert.equal(address.origin, "https://" + host);
  assert.equal(address.username + address.password + address.hash, "");
  assert.equal(address.pathname, path);
  assert.deepEqual([...address.searchParams].sort(), [...new URLSearchParams(params)].sort());
  assert.equal(call.method, "GET");
  assert.equal(call.body, undefined);
  assert.equal(call.redirect, "error");
  assert.equal(call.credentials, "omit");
  assert.ok(call.signal instanceof AbortSignal);
  assert.deepEqual(Object.fromEntries(call.headers), {
    accept: "application/json", authorization: auth === "raw" ? token : "Bearer " + token,
    ...(id === "datocms" ? { "x-api-version": "3" } : {}),
  });
}

const session = { remember: false, scheduled: false };

test("public Design directory and authenticated checks expose only the intended account labels", async () => {
  assert.deepEqual(DESIGN_DIRECTORY.map(entry => entry.id), Object.keys(checks));
  assert.deepEqual(DESIGN_APPS.map(app => app.id), Object.keys(checks));
  for (const entry of DESIGN_DIRECTORY) {
    const { id, name, category, description, reads } = entry;
    assert.deepEqual(entry, { id, name, category, description, reads });
    assert.equal(category, "Design");
    assert.ok(name && description && reads.length && reads.every(value => typeof value === "string" && value));
    assert.doesNotMatch(reads.join(" "), /\b(?:query|parent|optional|omit)\b/i);
    const app = apps[id];
    const [host, auth, path, identity, account] = checks[id];
    assert.deepEqual(app.hosts, [host]);
    assert.equal(app.auth, auth);
    assert.ok(app.setup && new URL(app.help).protocol === "https:");
    const { service, calls } = fixture(id, identity, false);
    assert.deepEqual(service.connected(), []);
    await service.connect(id, token, session);
    await service.check(id);
    assert.equal(calls.length, 2);
    for (const call of calls) checkCall(id, call, path);
    const visible = service.directory().apps.find(item => item.id === id);
    assert.equal(visible.connection.account, account);
    assert.deepEqual(visible.actions, reads);
    assert.equal(visible.description, description);
    assert.equal(visible.name, name);
    assert.equal(visible.category, category);
    assert.doesNotMatch(JSON.stringify([visible, service.connected()]), /offline-fixture|private-fixture|cdn\.example/);
    assert.deepEqual(service.connected({ unattended: true }), []);
  }
});

test("failed, malformed or echoed identities never establish an account", async () => {
  const malformed = {
    contentful: { sys: { type: "Entry", id: "u1" }, firstName: hidden },
    storyblok: { spaces: [{ id: "wrong", name: hidden }] },
    zeplin: { id: project, username: { text: hidden } },
    datocms: { data: { type: "upload", id: "1", attributes: { name: hidden } } },
  };
  for (const [id, [, , , identity]] of Object.entries(checks)) {
    for (const reply of [malformed[id], {}, null, { ...identity, error: hidden }, { ...identity, echo: token },
      new Response(hidden, { status: 401 }), new Response(token, { status: 403 }), new Response(hidden)]) {
      const { service, calls } = fixture(id, reply, false);
      await assert.rejects(service.connect(id, token, session), error => !error.message.includes(hidden) && !error.message.includes(token));
      assert.deepEqual(service.connected(), []);
      assert.equal(calls.length, 1);
    }
  }
});

test("missing profile names or multiple spaces use neutral account labels", async () => {
  for (const [id, identity, account] of [
    ["contentful", { sys: { type: "User", id: "u1" }, email: hidden }, "u1"],
    ["storyblok", { spaces: [] }, "Storyblok spaces"],
    ["storyblok", { spaces: [{ id: 1, name: hidden }, { id: 2, name: hidden }] }, "Storyblok spaces"],
  ]) {
    const { service } = fixture(id, identity, false);
    await service.connect(id, token, session);
    assert.equal(service.directory().apps.find(app => app.id === id).connection.account, account);
  }
});

const space = { sys: { type: "Space", id: "demo7", updatedAt: "2026-08-04", createdBy: hidden }, name: "Example" };
const entry = {
  sys: { type: "Entry", id: "home.1-a_b", version: 6, publishedVersion: 4, contentType: { sys: { id: "page" } } },
  fields: { title: { "en-US": "Home", fr: hidden }, slug: { "en-US": "home" }, summary: { "en-US": "Start here" },
    body: { "en-US": { content: [hidden] } }, internal: hidden },
};
const entryResult = { id: "home.1-a_b", content_type: "page", locale: "en-US", title: "Home", status: "changed" };
const asset = {
  sys: { type: "Asset", id: "cover", version: 3, publishedVersion: 2 },
  fields: {
    title: { fr: "Couverture" }, description: { fr: "Montagnes", en: hidden },
    file: { fr: { fileName: "cover.jpg", contentType: "image/jpeg", url: cdn, upload: hidden,
      details: { size: 4321, image: { width: 800, height: 600, source: hidden } } } },
  },
};
const assetResult = { id: "cover", title: "Couverture", locale: "fr", status: "published",
  filename: "cover.jpg", media_type: "image/jpeg", size_bytes: 4321, width: 800, height: 600 };
const story = {
  id: 314, name: "News", full_slug: "en/news", published: true, unpublished_changes: false,
  preview_token: { token: hidden }, meta_data: hidden, alternates: [hidden], last_author: { email: hidden },
};
const storyResult = { id: "314", name: "News", full_slug: "en/news", published: true, unpublished_changes: false };
const screenRow = {
  id: screen, name: "Signup", description: "First step", number_of_versions: 2, updated: 1600000000,
  image: { width: 1200, height: 900, original_url: cdn, thumbnails: { large: cdn } }, tags: [hidden],
};
const screenResult = { id: screen, name: "Signup", width: 1200, height: 900, updated_unix: 1600000000 };
const color = { r: 255, g: 0, b: 10, a: 0.7, source: { id: hidden } };
const record = {
  type: "item", id: "91", relationships: { item_type: { data: { id: model, type: "item_type" } }, creator: hidden },
  attributes: { title: "Home", slug: "welcome", description: { es: "Hola", en: hidden }, body: [hidden], image: { url: cdn } },
  meta: { status: "draft", publication_scheduled_at: "2026-08-12", current_version: hidden },
};
const recordResult = { id: "91", model_id: model, title: "Home", slug: "welcome", status: "draft", scheduled_at: "2026-08-12" };
const media = {
  type: "upload", id: upload, attributes: { filename: "hero.jpg", width: 200, height: 320, size: 123, format: "jpg", author: "Artist",
    copyright: "Studio", default_field_metadata: { title: { en: "Hero" }, alt: { en: "Snow" }, custom_data: hidden },
    url: cdn, path: hidden, notes: hidden, md5: hidden, blurhash: hidden },
};
const mediaResult = { id: upload, filename: "hero.jpg", width: 200, height: 320, size_bytes: 123,
  format: "jpg", author: "Artist", copyright: "Studio" };

const environment = "/spaces/demo7/environments/master";
const projectPath = "/v1/projects/" + project;
const cases = {
  contentful: {
    list_spaces: [{ query }, "/spaces", { query, limit: 1 }, { items: [space, null] }, { id: "demo7", name: "Example", updated_at: "2026-08-04" }],
    list_entries: [{ parent: "demo7", query }, environment + "/entries", { limit: 1, query, select: "sys,fields._displayField" },
      { items: [entry, null], pages: { next: hidden } }, entryResult],
    get_entry: [{ parent: "demo7", id: entryResult.id }, environment + "/entries/" + entryResult.id, {}, entry,
      { ...entryResult, slug: "home", description: "Start here" }],
    list_assets: [{ parent: "demo7", query }, environment + "/assets", { limit: 1, query, select: "sys,fields.title,fields.file" },
      { items: [asset, null] }, assetResult],
    get_asset: [{ parent: "demo7", id: "cover" }, environment + "/assets/cover", {}, asset, { ...assetResult, description: "Montagnes" }],
  },
  storyblok: {
    list_spaces: [{}, "/v1/spaces", {}, { spaces: [...checks.storyblok[3].spaces, null] }, { id: "42", name: "Studio", region: "eu" }],
    list_stories: [{ parent: "42", query }, "/v1/spaces/42/stories", { story_only: true, per_page: 1, search: query },
      { stories: [story, null] }, storyResult],
    get_story: [{ parent: "42", id: "314" }, "/v1/spaces/42/stories/314", {},
      { story: { ...story, content: { component: "article", title: "News", summary: "Today", body: [hidden], hero: cdn } } },
      { ...storyResult, component: "article", title: "News", description: "Today" }],
    list_components: [{ parent: "42", query }, "/v1/spaces/42/components", { search: query }, {
      components: [{ id: 10, name: "hero", display_name: "Hero", is_root: false, is_nestable: true, schema: hidden, image: cdn }, null],
      component_groups: [hidden],
    }, { id: "10", name: "hero", display_name: "Hero", is_root: false, is_nestable: true }],
  },
  zeplin: {
    list_projects: [{}, "/v1/projects", { limit: 1 }, [{ id: project, name: "Shop", platform: "web", status: "active",
      number_of_screens: 0, number_of_colors: 4, number_of_text_styles: 2, thumbnail: cdn, organization: hidden }, null],
    { id: project, name: "Shop", platform: "web", status: "active", screens: 0, colors: 4, text_styles: 2 }],
    list_screens: [{ parent: project }, projectPath + "/screens", { limit: 1 }, [screenRow, null], screenResult],
    get_screen: [{ parent: project, id: screen }, projectPath + "/screens/" + screen, {}, screenRow,
      { ...screenResult, description: "First step", versions: 2 }],
    list_colors: [{ parent: project }, projectPath + "/colors", { limit: 1 }, [{ id: screen, name: "Ink", ...color }, null],
      { id: screen, name: "Ink", color: "rgba(255, 0, 10, 0.7)" }],
    list_text_styles: [{ parent: project }, projectPath + "/text_styles", { limit: 1 },
      [{ id: screen, name: "Title", font_family: "Inter", font_size: 34, font_weight: 600, font_style: "normal",
        letter_spacing: -0.4, line_height: 42, color, source: hidden }, null],
      { id: screen, name: "Title", font_family: "Inter", font_size: 34, font_weight: 600, font_style: "normal",
        letter_spacing: -0.4, line_height: 42, color: "rgba(255, 0, 10, 0.7)" }],
  },
  datocms: {
    list_models: [{}, "/item-types", {}, { data: [{ id: model, type: "item_type", attributes: {
      name: "Page", singleton: true, modular_block: false, api_key: hidden, hint: hidden }, relationships: { fields: hidden } }, null] },
    { id: model, name: "Page", block: false, singleton: true }],
    list_records: [{ query, parent: model }, "/items", { "filter[query]": query, "filter[type]": model, "page[limit]": 1 },
      { data: [record, null], links: { next: hidden } }, recordResult],
    get_record: [{ id: "91" }, "/items/91", {}, { data: record }, { ...recordResult, locale: "es", description: "Hola" }],
    list_uploads: [{ query }, "/uploads", { "filter[query]": query, "page[limit]": 1 }, { data: [media, null] }, mediaResult],
    get_upload: [{ id: upload }, "/uploads/" + upload, {}, { data: media }, { ...mediaResult, locale: "en", title: "Hero", alt: "Snow" }],
  },
};

for (const [id, operations] of Object.entries(cases)) {
  test(`${id} reads each fixed endpoint with bounded, scalar-only results`, async () => {
    assert.deepEqual(Object.keys(operations).sort(), Object.keys(apps[id].actions).sort());
    for (const [action, [inputs, path, parameters, reply, expected]] of Object.entries(operations)) {
      const { calls, read } = fixture(id, reply);
      const result = await read({ action, ...inputs, limit: 1 });
      assert.equal(calls.length, 1, action);
      checkCall(id, calls[0], path, parameters);
      const partial = action.startsWith("list_") ? { more: true } : {};
      assert.deepEqual(result.data, { items: [expected], ...partial }, action);
      assert.doesNotMatch(JSON.stringify(result), /offline-fixture|private-fixture|https?:/);
    }
  });
}

test("design lists distinguish known totals and unknown page boundaries without exposing navigation", async () => {
  for (const [id, action, reply, more] of [
    ["contentful", "list_spaces", { items: [space], total: 1 }, false],
    ["contentful", "list_spaces", { items: [space], total: 2 }, true],
    ["datocms", "list_records", { data: [record], links: { next: cdn } }, true],
    ["datocms", "list_records", { data: [record], meta: { total_count: 1 } }, false],
    ["zeplin", "list_projects", [{ id: project, name: "Shop" }], null],
  ]) {
    const { read, calls } = fixture(id, reply);
    const { data } = await read({ action, limit: 1 });
    assert.equal(data.more, more);
    if (more === null) assert.match(data.note, /limit reached/i);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(data), /private-fixture|https?:/);
  }
});

test("every action rejects extra request controls, invalid parameters and disallowed scheduled access before fetch", async () => {
  for (const [id, actions] of Object.entries(cases)) {
    const { calls, read } = fixture(id, {});
    for (const [action, [inputs]] of Object.entries(actions)) {
      const args = { action, ...inputs };
      assert.equal((await read(args, { unattended: true })).reason, "disabled");
      for (const extra of [{ limit: 26 }, { limit: 0 }, { limit: 1.5 }, { limit: "1" }, { method: "DELETE" }, { headers: {} },
        { body: {} }, { url: cdn }, { access_token: token }, { action: "publish" }, { action: "constructor" }]) {
        assert.equal((await read({ ...args, ...extra })).reason, "invalid");
      }
      for (const key of apps[id].actions[action].required) {
        assert.equal((await read({ ...args, [key]: undefined })).reason, "invalid");
      }
      for (const key of Object.keys(inputs)) {
        const invalid = key === "query" ? [" ", "\u0000q", "x".repeat(501), 17, {}]
          : [".", "..", "a/b", "a%2fb", "https://example.invalid", "x?y=z", "bad#id", "a".repeat(257), 1, {}];
        for (const value of invalid) assert.equal((await read({ ...args, [key]: value })).reason, "invalid");
      }
    }
    assert.deepEqual(calls, []);
  }
});

test("provider-specific ID formats block named routes and ambiguous identifiers before dispatch", async () => {
  const ids = {
    contentful: ["abc@x", "x=1", "a".repeat(65)],
    storyblok: ["current", "0", "-2", "01", "9007199254740992", "3.2", "1e9"],
    zeplin: ["me", "personal", "x".repeat(24), "a".repeat(23), "0".repeat(25)],
    datocms: ["bulk", "validate", "a".repeat(21), "a".repeat(23), "0", "1:2", "abc="],
  };
  for (const [id, actions] of Object.entries(cases)) {
    const { calls, read } = fixture(id, {});
    for (const [action, [inputs]] of Object.entries(actions)) {
      for (const key of Object.keys(inputs).filter(key => key !== "query")) {
        for (const value of ids[id]) assert.ok((await read({ action, ...inputs, [key]: value })).error, [id, action, value].join(" "));
      }
    }
    assert.deepEqual(calls, []);
  }
  const { calls, read } = fixture("contentful", {});
  assert.ok((await read({ action: "list_entries", parent: "space.id" })).error);
  assert.deepEqual(calls, []);
});

test("invalid payloads and errors never produce successful reads, even with partial results", async () => {
  for (const [id, actions] of Object.entries(cases)) {
    for (const [action, [inputs, , , reply]] of Object.entries(actions)) {
      for (const bad of [null, {}, { error: hidden }, { ...reply, errors: [{ detail: hidden }] },
        { ...reply, echo: token }, new Response(hidden, { status: 429 })]) {
        const { read, calls } = fixture(id, bad);
        const result = await read({ action, ...inputs });
        assert.equal(calls.length, 1);
        assert.ok(result.error && !result.data);
        assert.doesNotMatch(result.error, /private-fixture|offline-fixture/);
        if (bad instanceof Response) assert.equal(result.reason, "rate_limited");
      }
    }
  }
});

test("detail requests reject unrelated IDs and resource types", async () => {
  for (const [app, action, data] of [
    ["contentful", "get_entry", { ...entry, sys: { type: "Entry", id: "other" } }],
    ["contentful", "get_asset", { ...asset, sys: { type: "Entry", id: "cover" } }],
    ["storyblok", "get_story", { story: { id: 315 } }],
    ["storyblok", "get_story", { story: { id: Number.MAX_SAFE_INTEGER + 1 } }],
    ["zeplin", "get_screen", { ...screenRow, id: project }],
    ["datocms", "get_record", { data: { ...record, type: "item_type" } }],
    ["datocms", "get_upload", { data: { ...media, id: "123" } }],
  ]) {
    const { read } = fixture(app, data);
    assert.ok((await read({ action, ...cases[app][action][0] })).error);
  }
});

test("Contentful distinguishes draft, changed, archived and published data and does not mix locales", async () => {
  const states = [{}, { archivedVersion: 1 }, { publishedVersion: 3 }, { publishedVersion: 4 }, { publishedVersion: hidden }];
  const items = states.map((state, i) => ({
    sys: { id: String(i), type: "Entry", version: 5, ...state },
    fields: { headline: { "pt-BR": "Título", en: hidden }, description: { en: hidden }, slug: { "pt-BR": { detail: hidden } } },
  }));
  const { read, calls } = fixture("contentful", { items });
  const result = await read({ action: "list_entries", parent: "demo7" });
  checkCall("contentful", calls[0], environment + "/entries", { limit: 10, select: "sys,fields._displayField" });
  assert.deepEqual(result.data.items.map(row => row.status), ["draft", "archived", "changed", "published", undefined]);
  const detail = await fixture("contentful", items[0]).read({ action: "get_entry", parent: "demo7", id: "0" });
  assert.deepEqual(detail.data.items[0], { id: "0", title: "Título", locale: "pt-BR", status: "draft" });
  // Contentful omits fields entirely when an entry has no display value.
  const empty = await fixture("contentful", { items: [{ sys: { type: "Entry", id: "untitled" } }] })
    .read({ action: "list_entries", parent: "demo7" });
  assert.deepEqual(empty.data.items, [{ id: "untitled" }]);
});

test("CMS rich text, links, nested secrets and unrelated metadata cannot replace scalar values", async () => {
  const nested = { id: hidden, url: cdn, value: hidden, undefined: hidden };
  const entryData = { sys: { type: "Entry", id: "a".repeat(64) }, fields: { title: nested, slug: nested, description: nested } };
  const contentful = await fixture("contentful", entryData).read({ action: "get_entry", parent: "demo7", id: entryData.sys.id });
  assert.deepEqual(contentful.data.items, [{ id: entryData.sys.id }]);
  const storyData = { id: 314, name: nested, full_slug: nested, content: { component: nested, title: nested, summary: nested }, published: "true" };
  const storyblok = await fixture("storyblok", { story: storyData }).read({ action: "get_story", parent: "42", id: "314" });
  assert.deepEqual(storyblok.data.items, [{ id: "314" }]);
  const badScreen = { id: screen, image: { width: nested, height: "10", original_url: cdn }, name: nested, description: cdn };
  const zeplin = await fixture("zeplin", badScreen).read({ action: "get_screen", id: screen.toUpperCase(), parent: project.toUpperCase() });
  assert.deepEqual(zeplin.data.items, [{ id: screen }]);
  const badRecord = { id: "8", type: "item", attributes: { title: nested, description: nested, slug: nested, name: nested } };
  const datocms = await fixture("datocms", { data: badRecord }).read({ action: "get_record", id: "8" });
  assert.deepEqual(datocms.data.items, [{ id: "8" }]);
});

test("text fields cannot smuggle media links, and dimensions and sizes must be nonnegative integers", async () => {
  const attributes = { filename: cdn, author: "See //cdn.example.invalid/" + hidden, copyright: "data:image/png;base64," + hidden,
    width: -5, height: 4.5, size: 1e25, default_field_metadata: { title: { fil: "Larawan" }, alt: { fil: cdn } } };
  const { read } = fixture("datocms", { data: { id: upload, type: "upload", attributes } });
  assert.deepEqual((await read({ action: "get_upload", id: upload })).data.items, [{ id: upload, title: "Larawan", locale: "fil" }]);
});

test("Zeplin validates every color channel, preserves transparency and omits missing text colors", async () => {
  for (const patch of [{ r: -1 }, { g: 256 }, { b: 0.5 }, { a: 1.1 }, { a: -1 }, { a: null }, { r: "0" }]) {
    const { read } = fixture("zeplin", [{ id: screen, ...color, ...patch }]);
    assert.ok((await read({ action: "list_colors", parent: project })).error);
  }
  const { read } = fixture("zeplin", [{ id: screen, color: { ...color, a: 0 } }, { id: project, font_size: 16 }]);
  assert.deepEqual((await read({ action: "list_text_styles", parent: project })).data.items,
    [{ id: screen, color: "rgba(255, 0, 10, 0)" }, { id: project, font_size: 16 }]);
});

test("maximum search length, provider and local limits, empty collections and optional filters", async () => {
  const long = "a".repeat(10000);
  const title = "x".repeat(500);
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, name: long, published: false }));
  const stories = fixture("storyblok", { stories: rows });
  const result = await stories.read({ action: "list_stories", limit: 25, query: title, parent: "42" });
  checkCall("storyblok", stories.calls[0], "/v1/spaces/42/stories", { per_page: 25, story_only: true, search: title });
  assert.equal(result.data.items.length, 25);
  assert.equal(result.data.items[0].name.length, 240);
  const description = await fixture("storyblok", { story: { id: 42, content: { description: long } } })
    .read({ action: "get_story", id: "42", parent: "1" });
  assert.equal(description.data.items[0].description.length, 1200);
  for (const [id, action, reply, path, params] of [
    ["contentful", "list_spaces", { items: [] }, "/spaces", { limit: 10 }],
    ["storyblok", "list_spaces", { spaces: [] }, "/v1/spaces", {}],
    ["zeplin", "list_projects", [], "/v1/projects", { limit: 10 }],
    ["datocms", "list_records", { data: [] }, "/items", { "page[limit]": 10 }],
  ]) {
    const { calls, read } = fixture(id, reply);
    assert.deepEqual((await read({ action })).data, { items: [], more: null });
    checkCall(id, calls[0], path, params);
  }
});

test("credentials stay on each provider’s exact origin and aborted reads stop before fetch", async () => {
  for (const app of DESIGN_APPS) {
    const [host] = app.hosts;
    let count = 0;
    const request = appRequest(app, { accessToken: token }, { fetchImpl: async () => { count++; return Response.json({}); } });
    for (const url of [`http://${host}/`, `https://${host}.invalid/`, `https://${host}@other.invalid/`, `https://${host}:8000/`, cdn]) {
      await assert.rejects(request({ url }), { reason: "invalid" });
    }
    assert.equal(count, 0);
    const { read, calls } = fixture(app.id, {});
    const action = Object.keys(cases[app.id])[0];
    await assert.rejects(read({ action }, { signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.deepEqual(calls, []);
  }
});
