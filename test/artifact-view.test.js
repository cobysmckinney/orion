import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";
import { scaleBounds, MIN_ZOOM_LEVEL } from "../src/desktop/zoom.js";
import { readPreview } from "../src/artifacts/preview.js";

const { home } = fixtureHome("artifact-view");
const browser = await standInBrowser();
const { createArtifactManager } = browser.skip ? {} : await import("../src/desktop/artifact-view.js");
const { skip } = browser;
const path = join(home, "report.html");
writeFileSync(path, "<p>Report</p>");

function panel(t, lookup = (_chatId, id) => ({ id, path, kind: "html", version: 1 })) {
  const window = new browser.StandInWindow();
  const events = [];
  const manager = createArtifactManager({
    lookup, confirmationMs: 15_000,
    send: event => events.push(event),
  });
  t.after(() => manager.dispose());
  manager.attachWindow(window);
  manager.user.setBounds({ x: 0, y: 0, width: 400, height: 500 });
  return { user: manager.user, window, events, manager };
}

test("a failed PDF window constructor withdraws the print page and keeps the Files preview", { skip }, async t => {
  const { createArtifactSession } = await import("../src/desktop/artifact-session.js");
  const { printHtmlToPdf } = await import("../src/desktop/pdf-print.js");
  const artifacts = createArtifactSession();
  t.after(() => artifacts.dispose());
  const request = ({ url }) => artifacts.session.protocol.handler({ url });
  const preview = artifacts.publish({ body: "<p>Preview</p>", type: "text/html" }, "preview.html");
  const publish = t.mock.method(artifacts, "publish");
  const failure = new Error("Cannot create a native window");
  t.mock.method(browser.StandInWindow, "createContents", ({ webPreferences }) => {
    assert.equal(webPreferences.session, artifacts.session);
    assert.equal(request(publish.mock.calls[0].result).status, 200);
    throw failure;
  });
  const signal = new AbortController().signal;
  await assert.rejects(printHtmlToPdf(artifacts, "<p>Print</p>", {}, { signal }), error => error === failure);
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(request(publish.mock.calls[0].result).status, 404);
  const remaining = request(preview);
  assert.equal(remaining.status, 200);
  assert.equal(await remaining.text(), "<p>Preview</p>");
});

test("a tool gets confirmation only for the version and chat actually loaded in the Files panel", { skip }, async t => {
  const { setArtifactHost } = await import("../src/artifacts/host.js");
  const { default: feature, showArtifactTool } = await import("../src/features/artifacts.js");
  const calls = [];
  const state = feature.createState({ ui: { artifact: item => { calls.push(manager.user.show("chat", item.id)); } } });
  const { manager } = panel(t, (_chatId, id) => feature.actions.artifactRecord(state, id));
  setArtifactHost(manager);
  t.after(() => setArtifactHost(null));
  const context = { state, chatId: "chat" };
  const success = await showArtifactTool({ path }, context);
  assert.deepEqual([success.action, success.shown_to_user, success.preview_status], ["artifact_shown", true, "shown"]);
  const invalid = join(home, "bad.pdf");
  writeFileSync(invalid, "fixture");
  const failure = await showArtifactTool({ path: invalid }, context);
  assert.deepEqual([failure.ok, failure.shown_to_user, failure.preview_status], [false, false, "failed"]);
  assert.match((await calls.at(-1)).problem, /not a PDF/);
  // A PDF header can open the viewer even when there are no pages to show.
  writeFileSync(invalid, "%PDF-1.4\n");
  const pdf = await showArtifactTool({ path: invalid }, context);
  assert.deepEqual([pdf.action, pdf.shown_to_user, pdf.preview_status], ["artifact_listed", false, "requested"]);
  assert.match(pdf.note, /cannot confirm/);
  manager.user.setBounds(null);
  const hidden = await showArtifactTool({ path }, context);
  assert.deepEqual([hidden.shown_to_user, hidden.preview_status], [false, "requested"]);
  assert.equal((await Promise.all(calls)).length, 4);
});

test("closing or replacing a file during preview never publishes or confirms stale bytes", { skip }, async t => {
  const record = { id: "a1", path, kind: "html", version: 1 };
  const { manager, user } = panel(t, () => ({ ...record }));
  const count = browser.created.length;
  const waiting = manager.confirmPreview("chat", { ...record });
  const otherChat = manager.confirmPreview("other", { ...record, version: 2 });
  const old = user.show("chat", "a1");
  await browser.settle();
  record.version++;
  assert.equal(await old, null);
  assert.equal(browser.created.length, count);
  const interrupted = user.show("chat", "a1");
  await browser.settle();
  user.clear();
  assert.equal(await interrupted, null);
  assert.equal(browser.created.length, count);
  const fresh = manager.confirmPreview("chat", { ...record });
  await user.show("chat", "a1");
  assert.equal(await fresh, "shown");
  manager.dispose();
  assert.deepEqual(await Promise.all([waiting, otherChat]), ["requested", "requested"]);
});

test("a missing document shows a problem and reload retries the saved file", { skip }, async t => {
  const moved = join(home, "moved.pdf");
  const { user } = panel(t, () => ({ id: "a1", path: moved, version: 1, kind: "pdf" }));
  assert.match((await user.show("chat", "a1")).problem, /moved or deleted/);
  writeFileSync(moved, "%PDF-1.4\n");
  assert.equal((await user.reload()).problem, "");
});

test("only a successfully shown document can be staged and the bridge never gets its path or file identity", { skip }, async t => {
  const { createArtifactStager } = await import("../src/desktop/artifact-actions.js");
  const { discardStagedAttachments } = await import("../src/attachments.js");
  const { makeSessionId } = await import("../src/sessions.js");
  const chatId = "chat-000000000001";
  const conversationId = makeSessionId();
  const chat = { botId: "aabbccdd", agent: { conversationId, ready: true }, staged: new Map() };
  const chats = { activeChatId: chatId, get: () => chat, busy: () => false };
  const document = join(home, "staged.html");
  const lookup = () => ({ id: "a1", version: 1, updatedAt: 123, path: document, kind: "html", botId: chat.botId, conversationId: chat.agent.conversationId });
  const { user, manager } = panel(t, lookup);
  const stage = createArtifactStager({ chats, lookup, displayed: manager.displayed });
  const draft = () => stage(chatId, conversationId, "a1", 1, 123);
  t.after(() => discardStagedAttachments(chat.staged));
  await assert.rejects(draft, /changed/);
  assert.ok((await user.show(chatId, "a1")).problem);
  await assert.rejects(draft, /changed/);
  writeFileSync(document, "<p>New file</p>");
  const view = await user.reload();
  assert.deepEqual(Object.keys(view).sort(), ["chatId", "id", "kind", "note", "problem", "version"]);
  assert.ok(manager.displayed().identity);
  chat.agent.conversationId = makeSessionId();
  // Even the correct new conversation id, with the same a1 and version,
  // cannot turn an old preview into a copy in this conversation.
  await assert.rejects(stage(chatId, chat.agent.conversationId, "a1", 1, 123), /changed/);
  chat.agent.conversationId = conversationId;
  writeFileSync(document, "<p>Edited outside the app</p>");
  await assert.rejects(draft, /changed/);
  await user.reload();
  const [attachment] = await draft();
  assert.equal(attachment.name, "staged.html");
  assert.deepEqual(Object.keys(attachment).sort(), ["id", "kind", "name", "size"]);
  discardStagedAttachments(chat.staged);
  user.clear();
  await assert.rejects(draft, /changed/);
});

test("preview workers enforce hard deadlines and stop on cancellation", async () => {
  const file = { path, kind: "html" };
  assert.match((await readPreview(file, { timeoutMs: 0 })).problem, /too long/);
  const stop = new AbortController();
  const pending = readPreview(file, { signal: stop.signal });
  stop.abort();
  assert.equal(await pending, null);
  assert.equal(await readPreview(file, { signal: stop.signal }), null);
  assert.equal(Buffer.from((await readPreview(file)).body).toString(), "<p>Report</p>");
});

test("a saved preview path that became a FIFO is refused without waiting for a writer", { skip: process.platform === "win32" }, async () => {
  const fifo = join(home, "pipe.html");
  execFileSync("mkfifo", [fifo]);
  const result = await readPreview({ path: fifo, kind: "html" }, { timeoutMs: 5_000 });
  // A regression would leave the worker in a native open even after timeout.
  // Release that reader so the test process can exit and report the failure.
  if (result.problem?.includes("too long")) {
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); }
    catch (error) { if (error.code !== "ENXIO") throw error; }
  }
  assert.match(result.problem, /not a file/);
});

test("a workbook preview leaves the main event loop free and keeps the escaped output", async () => {
  const { buildXlsx, normalizeSheets } = await import("../src/documents/xlsx-writer.js");
  const { parseWorkbook } = await import("../src/artifacts/xlsx-preview.js");
  const { renderWorkbookHtml } = await import("../src/artifacts/preview-html.js");
  const rows = Array.from({ length: 500 }, (_, i) => [i, "name", `<script>row ${i}</script>`, "data".repeat(100)]);
  const bytes = buildXlsx(normalizeSheets([{ name: "Rows", rows }]));
  const book = { title: "Test book", kind: "xlsx", path: join(home, "book.xlsx") };
  writeFileSync(book.path, bytes);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  try {
    const page = await readPreview(book);
    assert.ok(ticks > 0, "other work runs while the worker prepares the preview");
    assert.equal(page.problem, undefined);
    assert.equal(Buffer.from(page.body).toString(), renderWorkbookHtml(parseWorkbook(bytes), { title: book.title }));
    assert.match(page.note, /Formulas/);
  } finally { clearInterval(timer); }
});

test("a small panel at minimum text size still has valid native bounds", { skip }, t => {
  const { user } = panel(t);
  const small = scaleBounds({ x: 12, y: 10, width: 50, height: 50 }, 1.2 ** MIN_ZOOM_LEVEL);
  assert.ok(small.height < 50);
  const tabs = browser.createBrowserManager({ profilePath: join(home, "profile") });
  t.after(() => tabs.dispose());
  for (const panel of [user, tabs.user]) {
    assert.equal(panel.setBounds(small), true);
    assert.throws(() => panel.setBounds({ ...small, width: 0 }), /Invalid .* bounds/);
    assert.throws(() => panel.setBounds({ ...small, x: -1 }), /Invalid .* bounds/);
    assert.throws(() => panel.setBounds({ ...small, height: 20_001 }), /Invalid .* bounds/);
    assert.equal(panel.setBounds(null), true);
  }
});

test("clearing the Files panel while its session starts cancels the pending preview", { skip }, async t => {
  const { user } = panel(t);
  const count = browser.created.length;
  const showing = user.show("chat", "a1");
  user.clear();
  assert.equal(await showing, null);
  assert.equal(browser.created.length, count);
  assert.equal(user.reload(), null);
});

test("closing the window while chats continue releases the preview page", { skip }, async t => {
  const { user, window, events } = panel(t);
  assert.equal((await user.show("chat", "a1")).id, "a1");
  const contents = browser.created.at(-1);
  window.emit("closed");
  assert.equal(contents.isDestroyed(), true);
  assert.equal(user.reload(), null);
  contents.emit("render-process-gone", {}, { reason: "killed" });
  contents.openHandler({ url: "https://example.org/" });
  assert.deepEqual(events, []);
});

test("a closed preview cannot report errors or links over the next one", { skip }, async t => {
  const { user, events } = panel(t);
  await user.show("chat", "a1");
  const previous = browser.created.at(-1);
  user.clear();
  assert.equal((await user.show("another", "a2")).id, "a2");
  previous.emit("render-process-gone", {}, { reason: "killed" });
  previous.openHandler({ url: "https://example.org/" });
  assert.deepEqual(events, []);
  browser.created.at(-1).openHandler({ url: "https://example.com/" });
  assert.deepEqual(events, [{ type: "artifact-link", url: "https://example.com/" }]);
});
