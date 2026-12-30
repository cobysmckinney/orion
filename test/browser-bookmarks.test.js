// Bookmarks of Gizmo's browser: the saved-pages file (src/browser/bookmarks.js),
// the browser tool's bookmark operations, the Browser panel's side and what
// the panel shows. The browser manager runs here on a stand-in for Electron,
// just enough for its tabs to exist; the real app is exercised by
// test/desktop-smoke.js.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const { home: fixture } = fixtureHome("browser-bookmarks");

const { createBookmarkStore, bookmarkUrl, bookmarkMatches, MAX_BOOKMARKS, BOOKMARKS_PATH } = await import("../src/browser/bookmarks.js");
const { validateBrowserCall, browserOperationEffect, browserOperationGuide, MAX_BOOKMARK_TITLE_CHARS, MAX_BOOKMARK_NOTE_CHARS } = await import("../src/browser/operations.js");
const { default: browserFeature } = await import("../src/features/browser.js");
const { describeTool } = await import("../src/repl-style.js");
const { getToolEffect } = await import("../src/tool-definitions.js");
const { decideApproval } = await import("../src/approvals.js");
const { mentionsWebWork } = await import("../src/web-routing.js");
const { CATEGORIES } = await import("../src/data-transfer.js");
const panel = await import("../src/desktop/renderer/browser-panel-view.js");

const definition = browserFeature.definitions[0];
let files = 0;
const newStore = (options = {}) => createBookmarkStore({ path: join(fixture, `bookmarks-${++files}.json`), ...options });

test("a bookmark keeps a web address, without any user name or password", () => {
  assert.equal(bookmarkUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
  assert.equal(bookmarkUrl("https://ada:secret@portal.example/orders"), "https://portal.example/orders");
  assert.equal(bookmarkUrl("http://localhost:3000"), "http://localhost:3000/");
  for (const bad of ["about:blank", "file:///C:/Windows/win.ini", "javascript:alert(1)", "chrome://settings", "example.com", "", null, `https://example.com/${"x".repeat(5_000)}`]) {
    assert.equal(bookmarkUrl(bad), null, String(bad).slice(0, 40));
  }
});

test("pages are saved once, newest first, and found by their address", () => {
  let clock = Date.UTC(2026, 11, 1, 9);
  const path = join(fixture, "saved.json");
  const store = createBookmarkStore({ path, now: () => clock });
  assert.deepEqual(store.list(), []);
  const first = store.save({ url: "https://shop.example/orders", title: "Orders", by: "user" });
  assert.deepEqual(first, { bookmark: { id: "b1", url: "https://shop.example/orders", title: "Orders", note: "", folder: "", by: "user", savedAt: "2026-12-01T09:00:00.000Z" }, updated: false });
  clock += 60_000;
  const second = store.save({ url: "https://ada:pw@docs.example/guide", note: "  Read\nbefore the review ", by: "agent" });
  assert.deepEqual([second.bookmark.id, second.bookmark.url, second.bookmark.title, second.bookmark.note, second.bookmark.by],
    ["b2", "https://docs.example/guide", "docs.example", "Read before the review", "agent"]);
  assert.deepEqual(store.list().map((bookmark) => bookmark.id), ["b2", "b1"]);
  assert.equal(store.find("https://shop.example/orders").id, "b1");
  assert.equal(store.find("https://other:login@docs.example/guide").id, "b2", "the same page whoever is signed in");
  assert.equal(store.find("https://shop.example/orders#refunds"), null);
  assert.equal(store.find("about:blank"), null);
  assert.equal(store.get("b2").title, "docs.example");
  assert.equal(store.get("b9"), null);

  // Saving a saved page again keeps its bookmark; a new title or note replaces the old.
  const again = store.save({ url: "https://shop.example/orders", title: "My orders", by: "agent" });
  assert.deepEqual([again.updated, again.bookmark.id, again.bookmark.title, again.bookmark.by, again.bookmark.savedAt], [true, "b1", "My orders", "user", "2026-12-01T09:00:00.000Z"]);
  assert.equal(store.save({ url: "https://docs.example/guide", title: "" }).bookmark.note, "Read before the review", "a note not given is kept");
  assert.equal(store.save({ url: "https://docs.example/guide", note: "" }).bookmark.note, "");
  assert.equal(store.list().length, 2);

  // What is not a page to come back to is not saved.
  assert.equal(store.save({ url: "about:blank", title: "Blank" }), null);
  assert.equal(store.save({ url: "file:///C:/secrets.txt", title: "File" }), null);

  assert.equal(store.remove("b1").title, "My orders");
  assert.equal(store.remove("b1"), null);
  assert.deepEqual(store.list().map((bookmark) => bookmark.id), ["b2"]);
  assert.equal(store.save({ url: "https://new.example/" }).bookmark.id, "b3", "an id is not used twice");
  const file = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([file.version, file.nextId, file.bookmarks.length], [1, 4, 2]);
});

test("titles and notes are one line of plain text", () => {
  const store = newStore();
  const controls = `${String.fromCharCode(0)}Your${String.fromCharCode(9)}bank${String.fromCharCode(0x202e)}${String.fromCharCode(0x2028)} sign-in  `;
  const saved = store.save({ url: "https://evil.example/", title: controls, note: "x".repeat(900) }).bookmark;
  assert.equal(saved.title, "Your bank sign-in");
  assert.equal(saved.note.length, MAX_BOOKMARK_NOTE_CHARS);
  assert.equal(store.save({ url: "https://long.example/", title: "t".repeat(900) }).bookmark.title.length, MAX_BOOKMARK_TITLE_CHARS);
  assert.equal(store.save({ url: "https://blank.example/path", title: "   " }).bookmark.title, "blank.example");
});

test("the list has a limit, and a file that is not the list is kept aside", () => {
  const path = join(fixture, "full.json");
  const full = Array.from({ length: MAX_BOOKMARKS }, (_, index) => ({ id: `b${index + 1}`, url: `https://site.example/${index}`, title: `Page ${index}`, by: "user", savedAt: "2026-12-01T00:00:00.000Z" }));
  writeFileSync(path, JSON.stringify({ version: 1, nextId: MAX_BOOKMARKS + 1, bookmarks: full }));
  const store = createBookmarkStore({ path });
  assert.equal(store.list().length, MAX_BOOKMARKS);
  assert.throws(() => store.save({ url: "https://one-more.example/" }), /500 bookmarks, the most Gizmo keeps/);
  assert.equal(store.save({ url: "https://site.example/7", title: "Seven" }).updated, true, "a saved page can still be renamed");
  store.remove("b1");
  assert.equal(store.save({ url: "https://one-more.example/" }).bookmark.id, `b${MAX_BOOKMARKS + 1}`);

  // Entries that are not bookmarks are left out; the rest are read.
  const mixed = join(fixture, "mixed.json");
  writeFileSync(mixed, JSON.stringify({ bookmarks: [
    { id: "b4", url: "https://a.example/", title: "A" }, { id: "b4", url: "https://b.example/", title: "Same id" }, { id: "b5", url: "https://a.example/", title: "Same page" },
    { id: "b6", url: "javascript:alert(1)", title: "Script" }, { id: "six", url: "https://c.example/" }, null, "text",
    { id: "b7", url: "https://d.example/", title: "", by: "page", savedAt: "soon" },
  ] }));
  const read = createBookmarkStore({ path: mixed });
  assert.deepEqual(read.list().map(({ id, title, by }) => [id, title, by]), [["b4", "A", "user"], ["b7", "d.example", "user"]]);
  assert.equal(read.save({ url: "https://e.example/" }).bookmark.id, "b8");

  const damaged = join(fixture, "damaged.json");
  writeFileSync(damaged, "{ not the list");
  const recovering = createBookmarkStore({ path: damaged });
  assert.deepEqual(recovering.list(), []);
  // Set aside, not overwritten (src/core/store.js).
  const kept = readdirSync(fixture).filter((name) => name.startsWith("damaged.json.unreadable-"));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(fixture, kept[0]), "utf8"), "{ not the list");
  recovering.save({ url: "https://fresh.example/" });
  assert.equal(JSON.parse(readFileSync(damaged, "utf8")).bookmarks.length, 1);

  // A truncated list that is still valid JSON must not replace its backup
  // with an empty list the next time a bookmark is added.
  writeFileSync(damaged, JSON.stringify({ bookmarks: null }));
  const restored = createBookmarkStore({ path: damaged });
  restored.save({ url: "https://second.example/" });
  assert.deepEqual(restored.list().map(item => item.url), ["https://second.example/", "https://fresh.example/"]);

  // A field of a newer release is kept by every write.
  writeFileSync(mixed, JSON.stringify({ version: 1, nextId: 9, folders: ["work"], bookmarks: [] }));
  createBookmarkStore({ path: mixed }).save({ url: "https://f.example/" });
  assert.deepEqual(JSON.parse(readFileSync(mixed, "utf8")).folders, ["work"]);
});

test("two Gizmo processes add to the same list", () => {
  const path = join(fixture, "shared.json");
  const window = createBookmarkStore({ path }), background = createBookmarkStore({ path });
  assert.deepEqual(background.list(), []);
  window.save({ url: "https://a.example/" });
  assert.equal(background.find("https://a.example/"), null, "find answers from the list as last read");
  background.save({ url: "https://b.example/" });
  window.save({ url: "https://c.example/" });
  assert.deepEqual(background.list().map(({ id, url }) => [id, url]), [["b3", "https://c.example/"], ["b2", "https://b.example/"], ["b1", "https://a.example/"]]);
  assert.equal(background.find("https://a.example/").id, "b1");
});

test("a page title names a new bookmark and cannot replace a rename from another process (#1321)", async () => {
  const path = join(fixture, "shared-title.json");
  const window = createBookmarkStore({ path }), editor = createBookmarkStore({ path });
  const url = "https://shop.example/orders";
  const { bookmark } = window.save({ url, pageTitle: " Shop\norders " });
  assert.equal(bookmark.title, "Shop orders");
  editor.update(bookmark.id, { title: "Receipts", folder: "Work" });
  assert.equal(window.get(bookmark.id).title, "Shop orders", "the window still has the old list");
  const saved = await window.saveAsync({ url, pageTitle: "Latest orders", note: "Review" });
  assert.deepEqual([saved.bookmark.title, saved.bookmark.folder, saved.bookmark.note], ["Receipts", "Work", "Review"]);
  assert.deepEqual(editor.list(), [saved.bookmark]);
  assert.doesNotMatch(readFileSync(path, "utf8"), /pageTitle|Latest orders/);
  const named = await window.saveAsync({ url: "https://shop.example/cart", title: "Wish list", pageTitle: "Cart" });
  assert.equal(named.bookmark.title, "Wish list");
});

test("a query finds bookmarks by every word, in the title, address or note", () => {
  const bookmark = { title: "Quarterly Report", url: "https://intranet.example/finance/q3", note: "Numbers for the board" };
  for (const query of ["report", "QUARTERLY board", "intranet q3", "  finance  "]) assert.equal(bookmarkMatches(bookmark, query), true, query);
  for (const query of ["invoice", "report invoice"]) assert.equal(bookmarkMatches(bookmark, query), false, query);
});

test("the bookmark operations are checked like every other", () => {
  assert.deepEqual(validateBrowserCall({ operation: "bookmarks" }).args, {});
  assert.deepEqual(validateBrowserCall({ operation: "bookmarks", query: "report" }).args, { query: "report" });
  assert.deepEqual(validateBrowserCall({ operation: "bookmark", tab: "t2" }).args, { tab: "t2" });
  assert.deepEqual(validateBrowserCall({ operation: "bookmark", url: "https://example.com/a", title: "Example", note: "Compare prices next week" }).args,
    { url: "https://example.com/a", title: "Example", note: "Compare prices next week" });
  assert.deepEqual(validateBrowserCall({ operation: "remove_bookmark", bookmark_id: "b12" }).args, { bookmark_id: "b12" });
  for (const [call, problem] of [
    [{ operation: "bookmark" }, /either a tab .* or a url, not both/],
    [{ operation: "bookmark", tab: "t1", url: "https://example.com" }, /not both/],
    [{ operation: "bookmark", url: "about:blank" }, /invalid url/],
    [{ operation: "bookmark", url: "file:///C:/notes.txt" }, /invalid url/],
    [{ operation: "bookmark", tab: "t1", title: "   " }, /invalid title/],
    [{ operation: "bookmark", tab: "t1", title: "x".repeat(MAX_BOOKMARK_TITLE_CHARS + 1) }, /invalid title/],
    [{ operation: "bookmark", tab: "t1", note: "two\nlines" }, /invalid note/],
    [{ operation: "bookmark", tab: "t1", note: 7 }, /invalid note/],
    [{ operation: "bookmark", tab: "t1", folder: "Work" }, /unknown argument folder/],
    [{ operation: "bookmarks", tab: "t1" }, /unknown argument tab/],
    [{ operation: "bookmarks", query: "" }, /invalid query/],
    [{ operation: "remove_bookmark" }, /missing bookmark_id/],
    [{ operation: "remove_bookmark", bookmark_id: "https://example.com" }, /invalid bookmark_id/],
    [{ operation: "remove_bookmark", bookmark_id: "b0" }, /invalid bookmark_id/],
  ]) assert.throws(() => validateBrowserCall(call), problem, JSON.stringify(call).slice(0, 80));
  assert.match(browserOperationGuide(), /bookmarks\(query\?\); bookmark\(tab\?, url\?, title\?, note\?\); remove_bookmark\(bookmark_id\)$/);
  for (const name of ["title", "note", "bookmark_id"]) assert.ok(definition.function.parameters.properties[name], name);
});

test("listing bookmarks only looks; saving one never asks; removing one follows the approval mode", () => {
  assert.equal(browserOperationEffect("bookmarks"), "read-only");
  assert.equal(browserOperationEffect("bookmark"), "mutating");
  assert.equal(browserOperationEffect("remove_bookmark"), "mutating");
  assert.equal(getToolEffect("browser", [{ ...definition }], { operation: "bookmarks" }), "read-only");
  assert.equal(definition.approval({ operation: "bookmark", tab: "t1" }), "never");
  for (const operation of ["remove_bookmark", "bookmarks", "click", undefined]) assert.equal(definition.approval({ operation }), undefined, String(operation));
  assert.equal(definition.approval(undefined), undefined);
  const decide = (args) => decideApproval({ name: "browser", args }, { readOnly: false, confirmTools: true, approval: definition.approval(args) }).decision;
  assert.equal(decide({ operation: "bookmark", url: "https://example.com" }), "allow");
  assert.equal(decide({ operation: "remove_bookmark", bookmark_id: "b1" }), "ask");
  assert.equal(describeTool({ name: "browser", args: { operation: "bookmarks" } }), "Checking bookmarks");
  assert.match(describeTool({ name: "browser", args: { operation: "bookmark", tab: "t1" } }), /^Saving bookmark/);
  assert.match(describeTool({ name: "browser", args: { operation: "remove_bookmark", bookmark_id: "b1" } }), /^Removing bookmark/);
  // A message about bookmarks has the browser's tools from its first request.
  assert.equal(mentionsWebWork("Bookmark that pricing page for later"), true);
  assert.equal(mentionsWebWork("open the one I bookmarked yesterday"), true);
  // They move to another computer with the rest of the user's data.
  assert.equal(CATEGORIES.find((category) => category.id === "bookmarks").path, "bookmarks.json");
  assert.equal(BOOKMARKS_PATH, join(fixture, ".edith", "bookmarks.json"));
});

test("the panel's view of the saved pages", () => {
  const list = panel.bookmarksOf([
    { id: "b2", url: "https://docs.example/guide", title: "Guide <b>now</b>", note: "Read before the review", folder: "Projects", by: "agent" },
    { id: "b1", url: "https://shop.example/orders", title: "  ", note: null, by: "user" },
    { id: "bookmark-3", url: "https://x.example/" }, { id: "b4", url: "not an address" }, { id: "b5" }, null,
  ]);
  assert.deepEqual(list, [
    { id: "b2", url: "https://docs.example/guide", title: "Guide <b>now</b>", note: "Read before the review", folder: "Projects", byAgent: true },
    { id: "b1", url: "https://shop.example/orders", title: "shop.example", note: "", folder: "", byAgent: false },
  ]);
  assert.deepEqual(panel.bookmarksOf("x"), []);
  // The row says where a bookmark leads, whatever its title claims.
  assert.equal(panel.bookmarkDetail(list[0]), "docs.example · Read before the review");
  assert.equal(panel.bookmarkDetail(list[1]), "shop.example");
  const ids = rows => rows.map(row => row.id);
  for (const [query, expected] of [
    ["PROJECTS guide", ["b2"]], ["projects orders", []], ["projects", ["b2"]], ["now", ["b2"]],
    ["orders", ["b1"]], ["review", ["b2"]], ["REVIEW guide", ["b2"]], ["shop.example", ["b1"]],
    ["  Docs.example  now\tREVIEW projects ", ["b2"]],
  ]) {
    assert.deepEqual(ids(list.filter(bookmark => bookmarkMatches(bookmark, query))), expected, `tool: ${query}`);
    assert.deepEqual(ids(panel.filterBookmarks(list, query)), expected, `panel: ${query}`);
    const suggestions = panel.suggestionRows(query, { bookmarks: list }).filter(row => row.kind === "bookmark");
    assert.deepEqual(ids(suggestions), expected, `suggestions: ${query}`);
  }
  for (const filter of ["folder:Projects", "agent"]) {
    const selected = panel.bookmarksIn(list, filter);
    assert.deepEqual(ids(panel.filterBookmarks(selected, "projects")), ["b2"]);
    assert.deepEqual(panel.filterBookmarks(selected, "orders"), []);
  }
  assert.equal(panel.filterBookmarks(list, "   "), list);
  assert.deepEqual(panel.filterBookmarks(list, "nothing"), []);
  // A tab says whether its page is saved; only a web page can be.
  const view = panel.browserViewOf({ tabs: [{ id: "t1", url: "https://shop.example/orders", bookmark: "b1" }, { id: "t2", url: "about:blank", bookmark: "<b1>" }, { id: "t3", url: "https://a.example/", crashed: true }] });
  assert.deepEqual(view.tabs.map((tab) => tab.bookmark), ["b1", null, null]);
  assert.deepEqual([...view.tabs.map(panel.canBookmark), panel.canBookmark(null)], [true, false, false, false]);
});

// --- The browser manager, on a stand-in for Electron -------------------------

const { createBrowserManager, created, settle, skip } = await standInBrowser();

function bookmarkBrowser(name, options = {}) {
  const events = [];
  const store = createBookmarkStore({ path: join(fixture, `${name}.json`) });
  const browser = createBrowserManager({ profilePath: join(fixture, name), send: (event) => events.push(event), bookmarks: store, ...options });
  const lists = () => events.filter((event) => event.type === "browser-bookmarks").map((event) => event.bookmarks.map((bookmark) => bookmark.id));
  const tabOf = (id) => browser.view().tabs.find((tab) => tab.id === id);
  return { browser, store, lists, tabOf };
}

test("the address bar limits bookmarks after matching the same folders as the browser tool (#1322)", { skip }, async () => {
  const { browser, store } = bookmarkBrowser("bookmark-search");
  try {
    for (let i = 1; i <= 5; i++) store.save({ url: `https://docs.example/${i}`, title: "Guide", folder: "Projects" });
    store.save({ url: "https://shop.example/orders", title: "Orders" });
    const bookmarks = panel.bookmarksOf(browser.user.bookmarks());
    const query = "PROJECTS guide";
    const result = await browser.run("bookmarks", { query });
    assert.deepEqual(result.bookmarks.map(item => item.id), ["b5", "b4", "b3", "b2", "b1"]);
    assert.deepEqual(panel.filterBookmarks(bookmarks, query), bookmarks.slice(1));
    const suggested = panel.suggestionRows(query, { bookmarks }).filter(row => row.kind === "bookmark");
    assert.deepEqual(suggested.map(row => row.id), ["b5", "b4", "b3", "b2"]);
    assert.deepEqual((await browser.run("bookmarks", { query: "projects orders" })).bookmarks, []);
  } finally { browser.dispose(); }
});

test("one malformed saved date cannot prevent Gizmo listing the other bookmarks", { skip }, async () => {
  writeFileSync(join(fixture, "saved-dates.json"), JSON.stringify({ bookmarks: [
    { id: "b1", url: "https://first.example/", savedAt: 2026 },
    { id: "b2", url: "https://second.example/", savedAt: "2026-12-01T00:00:00.000Z" },
  ] }));
  const { browser } = bookmarkBrowser("saved-dates");
  try {
    const result = await browser.run("bookmarks", {});
    assert.equal(result.error, undefined);
    assert.deepEqual(result.bookmarks.map(item => item.saved), ["1970-01-01", "2026-12-01"]);
  } finally { browser.dispose(); }
});

test("the user and Gizmo save pages to one list", { skip }, async () => {
  const { browser, store, lists, tabOf } = bookmarkBrowser("one-list");
  try {
    const orders = browser.user.open("https://shop.example/orders");
    await settle(3);
    assert.equal(tabOf(orders).bookmark, null);
    assert.deepEqual(browser.user.bookmarks(), []);

    // The star: the page the tab shows.
    assert.deepEqual(await browser.user.addBookmark(orders), { id: "b1", url: "https://shop.example/orders", title: "Page at shop.example", note: "", folder: "", by: "user" });
    assert.equal(tabOf(orders).bookmark, "b1", "the tab says its page is saved");
    assert.deepEqual(lists(), [["b1"]], "the panel is given the new list");

    // Gizmo: an address with a note; a name and password in it are not kept.
    const saved = await browser.run("bookmark", { url: "https://ada:pw@docs.example/guide", title: "Style guide", note: "Read before the review" }, {});
    assert.deepEqual(saved.bookmark, { id: "b2", title: "Style guide", url: "https://docs.example/guide", note: "Read before the review", saved_by: "Gizmo", saved: new Date().toISOString().slice(0, 10) });
    assert.match(saved.note, /Bookmarks in the Browser panel/);
    assert.deepEqual(lists().at(-1), ["b2", "b1"]);
    assert.deepEqual(browser.user.bookmarks()[0], { id: "b2", url: "https://docs.example/guide", title: "Style guide", note: "Read before the review", folder: "", by: "agent" });

    // The user chose a name, then the site changed its page title.
    await browser.user.updateBookmark("b1", { title: "My receipts" });
    const page = (await standInBrowser()).contentsOf(tabOf(orders).url);
    page.getTitle = () => "Updated orders";
    const again = await browser.run("bookmark", { tab: orders, note: "Check refunds" }, {});
    assert.deepEqual([again.ok, again.already_saved, again.bookmark.id, again.bookmark.note, again.bookmark.saved_by], [true, true, "b1", "Check refunds", "the user"]);
    assert.equal(again.bookmark.title, "My receipts");
    assert.equal(store.get("b1").title, "My receipts");
    assert.equal((await browser.user.addBookmark(orders)).title, "My receipts", "saving via the star also keeps the name");
    const renamed = await browser.run("bookmark", { tab: orders, title: "Tax receipts" }, {});
    assert.deepEqual([renamed.bookmark.title, renamed.bookmark.note], ["Tax receipts", "Check refunds"]);
    assert.deepEqual([store.get("b1").title, store.get("b1").note], ["Tax receipts", "Check refunds"]);

    const listed = await browser.run("bookmarks", {}, {});
    assert.deepEqual([listed.ok, listed.total, listed.bookmarks.map((bookmark) => bookmark.id)], [true, 2, ["b2", "b1"]]);
    const found = await browser.run("bookmarks", { query: "review guide" }, {});
    assert.deepEqual([found.total, found.bookmarks.map((bookmark) => bookmark.title)], [2, ["Style guide"]]);

    // What cannot be saved or removed is refused, and says nothing changed.
    const blank = browser.user.open("");
    await settle(3);
    await assert.rejects(() => browser.user.addBookmark(blank), /cannot be bookmarked/);
    const refusedBlank = await browser.run("bookmark", { tab: blank }, {});
    assert.deepEqual([refusedBlank.not_executed, refusedBlank.error], [true, "This tab has no web page to bookmark."]);
    const missing = await browser.run("remove_bookmark", { bookmark_id: "b9" }, {});
    assert.equal(missing.not_executed, true);
    assert.match(missing.error, /no bookmark b9/);
    // A run sees the list, but only its own tabs.
    const foreign = await browser.run("bookmark", { tab: orders }, { run: "run-1", unattended: true });
    assert.equal(foreign.not_executed, true);
    assert.match(foreign.error, /There is no tab/);
    assert.equal((await browser.run("bookmarks", {}, { run: "run-1", unattended: true })).total, 2);
    assert.equal(store.list().length, 2);

    // The approval prompt for a removal names the page, not a bare id.
    assert.equal(await browser.describe("remove_bookmark", { bookmark_id: "b2" }), 'Remove the bookmark "Style guide" — https://docs.example/guide');
    assert.match(await browser.describe("remove_bookmark", { bookmark_id: "b9" }), /b9 \(not in the list now\)/);
    assert.match(await browser.describe("bookmark", { tab: orders }), /^Bookmark the page\nPage: Updated orders — https:\/\/shop\.example\/orders$/);
    assert.equal(await browser.describe("bookmark", { url: "https://example.com/" }), "Bookmark https://example.com/");

    const removed = await browser.run("remove_bookmark", { bookmark_id: "b2" }, {});
    assert.deepEqual([removed.ok, removed.removed.title], [true, "Style guide"]);
    assert.equal(await browser.user.removeBookmark("b1"), true);
    assert.equal(await browser.user.removeBookmark("b1"), false);
    assert.equal(tabOf(orders).bookmark, null);
    assert.deepEqual(lists().at(-1), []);
  } finally { browser.dispose(); }
});

test("a bookmark opens in the blank tab the user is on, else in a new one", { skip }, async () => {
  const { browser, store, tabOf } = bookmarkBrowser("opening");
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide", title: "Guide" });
    assert.throws(() => browser.user.openBookmark("b9"), /no longer saved/);
    const first = browser.user.openBookmark(bookmark.id);
    await settle(3);
    assert.deepEqual([tabOf(first).url, tabOf(first).bookmark, browser.view().tabs.length], ["https://docs.example/guide", bookmark.id, 1]);
    // The tab on show has a page: it is left alone.
    const second = browser.user.openBookmark(bookmark.id);
    await settle(3);
    assert.notEqual(second, first);
    assert.equal(browser.view().tabs.length, 2);
    // A blank tab of the user's is used.
    const blank = browser.user.open("");
    await settle(3);
    assert.equal(browser.user.openBookmark(bookmark.id), blank);
    await settle(3);
    assert.deepEqual([tabOf(blank).url, browser.view().tabs.length], ["https://docs.example/guide", 3]);

    // An explicit navigation can replace an earlier one. A bookmark cannot.
    const navigating = browser.user.open("");
    await settle(3);
    browser.user.navigate(navigating, "https://shop.example/old");
    browser.user.navigate(navigating, "https://shop.example/orders");
    const guide = browser.user.openBookmark(bookmark.id);
    assert.notEqual(guide, navigating);
    await settle(3);
    assert.deepEqual([tabOf(navigating).url, tabOf(guide).url], ["https://shop.example/orders", bookmark.url]);
  } finally { browser.dispose(); }
});

test("a bookmark leaves a new tab's pending address and a queued browser navigation alone (#1267)", { skip }, async () => {
  const { browser, store, tabOf } = bookmarkBrowser("pending-bookmark");
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide" });
    const first = browser.user.open("https://shop.example/orders");
    const guide = browser.user.openBookmark(bookmark.id);
    assert.notEqual(guide, first);
    await settle(3);
    assert.deepEqual([tabOf(first).url, tabOf(guide).url], ["https://shop.example/orders", bookmark.url]);

    const blank = browser.user.open("");
    const navigation = browser.run("navigate", { tab: blank, url: "https://shop.example/cart" });
    const another = browser.user.openBookmark(bookmark.id);
    assert.equal((await navigation).ok, true);
    assert.notEqual(another, blank);
    await settle(3);
    assert.deepEqual([tabOf(blank).url, tabOf(another).url], ["https://shop.example/cart", bookmark.url]);
  } finally { browser.dispose(); }
});

test("a bookmark leaves a tab restoring its address alone (#1267)", { skip }, async () => {
  const { browser, store, tabOf } = bookmarkBrowser("restoring-bookmark", { maxLoadedTabs: 2 });
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide" });
    browser.showChat("first");
    const orders = browser.user.open("https://shop.example/orders");
    await settle(3);
    browser.showChat("other");
    browser.user.open("");
    browser.user.open("");
    assert.equal((await browser.run("tabs", {}, { chat: "first" })).tabs[0].unloaded, true);
    browser.showChat("first");
    browser.user.activate(orders);
    assert.equal(tabOf(orders).url, "about:blank");
    const guide = browser.user.openBookmark(bookmark.id);
    assert.notEqual(guide, orders);
    await settle(3);
    assert.deepEqual([tabOf(orders).url, tabOf(guide).url], ["https://shop.example/orders", bookmark.url]);
  } finally { browser.dispose(); }
});

test("a bookmark skips a blank tab while its main frame is loading (#1267)", { skip }, async () => {
  const { browser, store, tabOf } = bookmarkBrowser("loading-bookmark");
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide" });
    const blank = browser.user.open("");
    await settle(3);
    const page = created.at(-1);
    page.isLoadingMainFrame = () => true;
    const guide = browser.user.openBookmark(bookmark.id);
    assert.notEqual(guide, blank);
    await settle(3);
    assert.deepEqual([tabOf(blank).url, tabOf(guide).url], ["about:blank", bookmark.url]);
  } finally { browser.dispose(); }
});

test("at the page limit a bookmark leaves pending navigation intact (#1267)", { skip }, async () => {
  const { browser, store, tabOf } = bookmarkBrowser("bookmark-limit", { maxLoadedTabs: 1 });
  try {
    const { bookmark } = store.save({ url: "https://docs.example/guide" });
    const orders = browser.user.open("https://shop.example/orders");
    assert.throws(() => browser.user.openBookmark(bookmark.id), /Close a tab first/);
    await settle(3);
    assert.equal(tabOf(orders).url, "https://shop.example/orders");
  } finally { browser.dispose(); }
});
