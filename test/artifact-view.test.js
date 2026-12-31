import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { closeSync, constants, openSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { standInBrowser } from "./helpers/browser-stand-in.js";

const { home } = fixtureHome("artifact-view");
// The attachment worker finds the data folder by itself. Read ours only
// once the fixture has set the home both of them use.
const { createPreviewReader, readPreview } = await import("../src/artifacts/preview.js");
const { scaleBounds, MIN_ZOOM_LEVEL } = await import("../src/desktop/zoom.js");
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

async function presentation() {
  const { validateDeckSpec, writeDeck } = await import("../src/artifacts/pptx-writer.js");
  const slides = [{ title: "First <review>" }, { title: "Decisions", bullets: ["Keep A & B"], notes: "Confirm the date." }];
  return (await writeDeck(validateDeckSpec({ slides }))).bytes;
}

function countWorkers(t) {
  let workers = 0;
  const started = () => { workers++; };
  process.on("worker", started);
  t.after(() => process.off("worker", started));
  return () => workers;
}

test("showing a presentation shares the registered title and a single parse with the Files panel", { skip }, async t => {
  const { setArtifactHost } = await import("../src/artifacts/host.js");
  const { default: feature, showArtifactTool } = await import("../src/features/artifacts.js");
  const path = join(home, "quarter.pptx");
  writeFileSync(path, await presentation());
  const state = feature.createState({ ui: { artifact: item => { void manager.user.show("chat", item.id); } } });
  const { manager } = panel(t, (_chatId, id) => feature.actions.artifactRecord(state, id));
  setArtifactHost(manager);
  t.after(() => setArtifactHost(null));
  const started = countWorkers(t);
  const result = await showArtifactTool({ path }, { state, chatId: "chat" });
  assert.equal(result.preview_status, "shown");
  assert.equal(result.title, "quarter.pptx");
  assert.match(result.outline, /First <review>.*Notes: Confirm the date\./s);
  assert.equal(started(), 1);
});

test("a presentation's outline and page use one worker per revision, including a same-size replacement", async t => {
  const { default: JSZip } = await import("jszip");
  const { parsePresentation, presentationOutline } = await import("../src/artifacts/pptx-preview.js");
  const { renderPresentationHtml } = await import("../src/artifacts/preview-html.js");
  const file = { path: join(home, "deck.pptx"), kind: "pptx", title: "A < B" };
  const zip = await JSZip.loadAsync(await presentation());
  const part = "ppt/slides/slide1.xml";
  const before = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
  zip.file(part, (await zip.file(part).async("string")).replace("First", "Final"), { createFolders: false });
  const after = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
  assert.equal(after.length, before.length);
  const started = countWorkers(t);
  for (const [index, bytes] of [before, after].entries()) {
    const fresh = file.path + ".tmp";
    writeFileSync(fresh, bytes);
    utimesSync(fresh, 1000, 1000);
    renameSync(fresh, file.path);
    const deck = parsePresentation(bytes);
    const [outline, page] = await Promise.all([readPreview(file, { outline: true }), readPreview(file)]);
    assert.deepEqual(outline, presentationOutline(deck));
    assert.match(outline.text, index ? /Final <review>/ : /First <review>/);
    const expected = renderPresentationHtml(deck, { title: file.title });
    assert.equal(Buffer.from(page.body).toString(), expected);
    assert.match(page.note, /PowerPoint/);
    assert.equal("outline" in page, false);
    assert.deepEqual(await readPreview(file, { outline: true }), outline, "a late caller reuses the completed parse");
    page.body.fill(0);
    assert.equal(Buffer.from((await readPreview(file)).body).toString(), expected, "a caller cannot alter the cached page");
    assert.equal(started(), index + 1);
  }
  const renamed = await readPreview({ ...file, title: "New <title>" });
  assert.match(Buffer.from(renamed.body).toString(), /<title>New &lt;title&gt;<\/title>/);
});

test("a worker refuses a presentation replaced between the panel's file check and open", async () => {
  const { artifactStamp } = await import("../src/desktop/artifact-actions.js");
  const file = { path: join(home, "replaced.pptx"), kind: "pptx" };
  const bytes = await presentation();
  writeFileSync(file.path, bytes);
  const stamp = await artifactStamp(file.path);
  renameSync(file.path, file.path + ".previous");
  writeFileSync(file.path, bytes);
  const result = await readPreview(file, { stamp: Promise.resolve(stamp) });
  assert.match(result.problem, /changed while it was being read/);
  assert.ok((await readPreview(file)).body, "a fresh check can show the new file");
});

// Hold the worker's reply until the test advances a caller's clock or
// cancels a request. No sleep or assumption about real worker startup time.
function controlledPresentation(t) {
  const workers = [];
  const read = createPreviewReader(() => {
    const worker = new EventEmitter();
    worker.terminate = t.mock.fn(async () => {});
    workers.push(worker);
    return worker;
  });
  const file = { kind: "pptx", path: join(home, "controlled.pptx") };
  const stamp = Promise.resolve("same revision");
  const reply = { outline: { text: "Slide 1", truncated: false }, body: new TextEncoder().encode("<p>Page</p>"), note: "Preview" };
  return { read: options => read(file, { stamp, ...options }), workers, reply };
}

test("the outline's ten-second deadline cannot stop a view with time left", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { read, workers, reply } = controlledPresentation(t);
  const a = new AbortController(), b = new AbortController();
  const outline = read({ outline: true, signal: a.signal });
  const page = read({ signal: b.signal });
  await Promise.resolve();
  assert.equal(workers.length, 1);
  const [worker] = workers;
  worker.emit("online");
  t.mock.timers.tick(10_000);
  assert.match((await outline).problem, /too long/);
  assert.equal(getEventListeners(a.signal, "abort").length, 0);
  assert.equal(worker.terminate.mock.callCount(), 0);
  t.mock.timers.tick(9_999);
  worker.emit("message", reply);
  assert.equal(Buffer.from((await page).body).toString(), "<p>Page</p>");
  assert.equal(getEventListeners(b.signal, "abort").length, 0);
  assert.equal(worker.terminate.mock.callCount(), 0);
});

test("only the last departing presentation reader stops its worker, once", async t => {
  const { read, workers, reply } = controlledPresentation(t);
  const a = new AbortController(), b = new AbortController();
  const page = read({ signal: a.signal });
  const outline = read({ outline: true, signal: b.signal });
  await Promise.resolve();
  assert.equal(workers.length, 1);
  const [worker] = workers;
  worker.emit("online");
  a.abort();
  assert.equal(await page, null);
  assert.equal(worker.terminate.mock.callCount(), 0);
  b.abort();
  assert.equal(await outline, null);
  assert.equal(worker.terminate.mock.callCount(), 1);

  // A late reply or exit from that worker cannot satisfy or evict the retry.
  const retry = read({ outline: true });
  await Promise.resolve();
  worker.emit("message", { problem: "obsolete" });
  worker.emit("exit", 1);
  const c = new AbortController();
  const secondPage = read({ signal: c.signal });
  await Promise.resolve();
  assert.equal(workers.length, 2);
  c.abort();
  assert.equal(await secondPage, null);
  workers[1].emit("message", reply);
  assert.deepEqual(await retry, reply.outline);
  assert.equal(workers[1].terminate.mock.callCount(), 0);
});

test("a slow file check, failed worker or expired result cannot leave a stale presentation behind", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { read, workers, reply } = controlledPresentation(t);
  const stamp = Promise.withResolvers();
  const slow = read({ stamp: stamp.promise, timeoutMs: 1 });
  t.mock.timers.tick(1);
  assert.match((await slow).problem, /too long/);
  stamp.resolve("same revision");
  await Promise.resolve();
  assert.equal(workers.length, 0, "do not start work after timeout");

  const pair = Promise.all([read({ outline: true }), read({})]);
  await Promise.resolve();
  workers[0].emit("error", new Error("worker failed"));
  for (const result of await pair) assert.match(result.problem, /stopped unexpectedly/);
  const retry = read({ outline: true });
  await Promise.resolve();
  assert.equal(workers.length, 2, "failed reads are not cached");
  workers[1].emit("message", reply);
  assert.deepEqual(await retry, reply.outline);
  t.mock.timers.tick(60_000);
  const reload = read({});
  await Promise.resolve();
  assert.equal(workers.length, 3, "the completed result is kept only briefly");
  workers[2].emit("message", reply);
  assert.ok((await reload).body);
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

test("two review notes survive restart and a same-length replacement cannot inherit them", { skip }, async t => {
  const { createArtifactReview, createArtifactStager } = await import("../src/desktop/artifact-actions.js");
  const { default: feature } = await import("../src/features/artifacts.js");
  const { registerArtifact, validateSavedArtifacts } = await import("../src/artifacts/store.js");
  const { discardStagedAttachments } = await import("../src/attachments.js");
  const { saveSession, loadSession, makeSessionId } = await import("../src/sessions.js");
  const { prepareFileDraft } = await import("../src/desktop/renderer/file-draft.js");
  const { methodForChannel } = await import("../src/desktop/ipc/index.js");
  const { checkArguments } = await import("../src/desktop/ipc/contract.js");
  const chatId = "chat-000000000001", conversationId = makeSessionId();
  const file = { kind: "html", path: join(home, "quarterly.html") };
  const original = "<p>Overview 2</p><p>Overview 8</p>";
  writeFileSync(file.path, original);
  let state = feature.createState(), savedId;
  for (const at of [100, 200, 300]) registerArtifact(state, file, at);
  const messages = [{ role: "user", content: "Make my report" }];
  const agent = { ready: true, conversationId, featureAction: (name, ...args) => feature.actions[name](state, ...args),
    persistConversation() {
      savedId = saveSession({ conversationId, messages, botChat: chat.botId, artifacts: feature.session.save(state) }).id;
      return savedId;
    } };
  const chat = { agent, botId: "aabbccdd", staged: new Map() };
  const chats = { activeChatId: chatId, get: () => chat, busy: () => false };
  const lookup = () => ({ ...agent.featureAction("artifactRecord", "a1"), botId: chat.botId, conversationId: agent.conversationId });
  const { manager, user } = panel(t, lookup);
  const host = { chats, lookup, displayed: manager.displayed };
  const review = createArtifactReview(host), stage = createArtifactStager(host);
  const ref = [chatId, conversationId, "a1", 3, 300];
  const notes = change => review(...checkArguments(methodForChannel("artifacts:review"), [...ref, change]));
  const attach = selection => stage(...checkArguments(methodForChannel("artifacts:stage"), [...ref, false, selection]));
  t.after(() => discardStagedAttachments(chat.staged));
  await user.show(chatId, "a1");
  const initial = await notes();
  const first = await notes({ action: "add", key: initial.key, section: "Slide 2, Overview", comment: "Update heading" });
  await assert.rejects(notes({ action: "add", key: initial.key, section: "Slide 8", comment: "Late edit" }), /changed/);
  const both = await notes({ action: "add", key: first.key, section: "Slide 8, Overview", comment: "Change 42 to 47" });
  const ids = both.notes.map(note => note.id);
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(Object.keys(both.notes[0]).sort(), ["comment", "id", "resolved", "section", "stale", "version"]);
  assert.ok(!JSON.stringify(agent.featureAction("artifacts")).includes("Update heading"));
  const edited = await notes({ action: "edit", key: both.key, id: ids[0], section: "Slide 2, Overview", comment: "Quarterly results" });
  const closed = await notes({ action: "resolve", key: edited.key, id: ids[0] });
  assert.equal(closed.notes[0].resolved, true);
  await assert.rejects(attach({ key: closed.key, ids }), /changed/);
  await notes({ action: "reopen", key: closed.key, id: ids[0] });
  // Discard every in-memory review, including the displayed preview.
  user.clear();
  state = feature.createState();
  const saved = loadSession(savedId);
  feature.session.restore(state, saved.artifacts);
  const [record] = saved.artifacts;
  const [one] = record.notes;
  assert.deepEqual(saved.messages, messages);
  const malformed = [null, { ...one, identity: "" }, { ...one, revision: "old" }, { ...one, section: [] },
    { ...one, version: 0 }, { ...one, comment: " " }, { ...one, resolved: "yes" }, { ...one, extra: file.path }, one];
  assert.deepEqual(validateSavedArtifacts([{ ...record, notes: malformed }])[0].notes, [one]);
  await user.show(chatId, "a1");
  const restored = await notes();
  assert.deepEqual(restored.notes, edited.notes);
  await assert.rejects(attach({ key: edited.key, ids }), /changed/);
  const drafts = [];
  const draft = () => prepareFileDraft({ chatId, conversationId, artifact: agent.featureAction("artifacts")[0],
    action: "review", current: () => true, review: restored }, {
    api: { artifacts: { stage } }, compose: (...args) => drafts.push(args), savedDraft: () => ({}), input: () => ({}),
    state: () => ({ selectedChatId: chatId, list: [{ id: chatId, conversationId, ready: true }],
      chats: { [chatId]: { hydrated: true, artifacts: agent.featureAction("artifacts") } } }),
  });
  assert.equal(await draft(), true);
  assert.equal(drafts.length, 1);
  assert.match(drafts[0][0], /version 3.*\n\n> Slide 2, Overview — Quarterly results\n> Slide 8, Overview — Change 42 to 47/);
  assert.equal(drafts[0][1].attachments.length, 1);
  assert.equal(chat.staged.size, 1);
  discardStagedAttachments(chat.staged);
  assert.deepEqual(await notes(), restored);
  assert.equal(readFileSync(file.path, "utf8"), original);

  const persist = agent.persistConversation;
  agent.persistConversation = () => null;
  await assert.rejects(notes({ action: "resolve", id: ids[0], key: restored.key }), /could not be saved/);
  agent.persistConversation = persist;
  assert.deepEqual(await notes(), restored, "a failed checkpoint rolls back the edit");
  chat.botId = "abcddcba";
  await assert.rejects(notes(), /changed/);
  await user.reload();
  assert.deepEqual((await notes()).notes, []);
  chat.botId = "aabbccdd";
  agent.conversationId = makeSessionId();
  await user.reload();
  assert.deepEqual((await review(chatId, agent.conversationId, "a1", 3, 300)).notes, []);
  agent.conversationId = conversationId;
  await user.reload();
  const before = await notes();
  const replacement = join(home, "new-report.html");
  writeFileSync(replacement, original.replace("8", "9"));
  renameSync(replacement, file.path);
  await assert.rejects(attach({ key: before.key, ids }), /changed/);
  await assert.rejects(notes({ action: "add", key: before.key, section: "Old", comment: "Wrong file" }), /changed/);
  await user.reload();
  const stale = await notes();
  assert.deepEqual(stale.notes.map(note => note.stale), [true, true]);
  await assert.rejects(attach({ key: stale.key, ids }), /changed/);
  await assert.rejects(notes({ action: "edit", key: stale.key, id: ids[0], section: "New", comment: "Carry over" }), /changed/);
  const fresh = await notes({ action: "add", key: stale.key, section: "Slide 9", comment: "New feedback" });
  await assert.rejects(attach({ key: fresh.key, ids: [ids[0], fresh.notes[2].id] }), /changed/);
  assert.equal(chat.staged.size, 0);
  registerArtifact(state, file, 400);
  await user.reload();
  // Only the bytes decide: the note on this content stays usable in the new version.
  assert.deepEqual((await review(chatId, conversationId, "a1", 4, 400)).notes.map(note => [note.stale, note.version]),
    [[true, 3], [true, 3], [false, 4]]);
});

test("a review note stays usable when the bot shows the same file again, until a byte changes (#1555)", { skip }, async t => {
  const { createArtifactReview, createArtifactStager } = await import("../src/desktop/artifact-actions.js");
  const { setArtifactHost } = await import("../src/artifacts/host.js");
  const { default: feature, showArtifactTool } = await import("../src/features/artifacts.js");
  const { discardStagedAttachments } = await import("../src/attachments.js");
  const { makeSessionId } = await import("../src/sessions.js");
  const { prepareFileDraft } = await import("../src/desktop/renderer/file-draft.js");
  const chatId = "chat-000000000001", conversationId = makeSessionId();
  const file = join(home, "shown-twice.html");
  writeFileSync(file, "<p>Total 42</p>");
  const state = feature.createState({ ui: { artifact: () => {} } });
  const agent = { ready: true, conversationId, persistConversation: () => "saved",
    featureAction: (name, ...args) => feature.actions[name](state, ...args) };
  const chat = { agent, botId: null, staged: new Map() };
  t.after(() => discardStagedAttachments(chat.staged));
  const chats = { activeChatId: chatId, get: () => chat, busy: () => false };
  const lookup = () => ({ ...agent.featureAction("artifactRecord", "a1"), botId: null, conversationId });
  const { manager, user } = panel(t, lookup);
  setArtifactHost(manager);
  t.after(() => setArtifactHost(null));
  const host = { chats, lookup, displayed: manager.displayed };
  const review = createArtifactReview(host), stage = createArtifactStager(host);
  const notes = change => { const { version, updatedAt } = lookup(); return review(chatId, conversationId, "a1", version, updatedAt, change); };
  const context = { state, chatId };
  // The panel is closed at first, so nothing confirms this one.
  const listed = showArtifactTool({ path: file }, { ...context, chatId: undefined });
  assert.equal((await listed).preview_status, "requested");
  await user.show(chatId, "a1");
  const { key } = await notes();
  await notes({ action: "add", key, section: "Total", comment: "Should be 47" });

  const again = await showArtifactTool({ path: file }, context);
  assert.deepEqual([again.preview_status, again.shown_to_user], ["shown", true], "it is still on view");
  // Saving the same bytes changes the dates and the file's identity.
  const copy = join(home, "same-bytes.html");
  writeFileSync(copy, "<p>Total 42</p>");
  renameSync(copy, file);
  utimesSync(file, new Date(5_000), new Date(5_000));
  await showArtifactTool({ path: file }, context);
  const kept = await notes();
  assert.deepEqual(kept.notes.map(note => note.stale), [false]);
  const drafts = [];
  const artifact = agent.featureAction("artifacts")[0];
  const draft = data => prepareFileDraft({ chatId, conversationId, artifact, action: "review", current: () => true, review: data }, {
    api: { artifacts: { stage } }, compose: (...args) => drafts.push(args), savedDraft: () => ({}), input: () => ({}),
    state: () => ({ selectedChatId: chatId, list: [{ id: chatId, conversationId, ready: true }],
      chats: { [chatId]: { hydrated: true, artifacts: [artifact] } } }),
  });
  assert.equal(await draft(kept), true);
  assert.match(drafts[0][0], /Total — Should be 47/);
  discardStagedAttachments(chat.staged);

  writeFileSync(file, "<p>Total 43</p>");
  await assert.rejects(notes({ action: "resolve", key: kept.key, id: kept.notes[0].id }), /changed/);
  await user.reload();
  const changed = await notes();
  assert.deepEqual(changed.notes.map(note => note.stale), [true]);
  await assert.rejects(draft(changed), /this version/);
  // The record still names the old content, so this view confirms nothing.
  const { version } = lookup();
  assert.equal((await showArtifactTool({ path: file }, { ...context, chatId: undefined })).preview_status, "requested");
  assert.equal(lookup().version, version + 1);
});

// A file shown again with the content on record keeps its version, so nothing
// tells the renderer to load it: the panel's own page must follow (#1555).
async function shownAgain(t, name) {
  const { createArtifactReview } = await import("../src/desktop/artifact-actions.js");
  const { setArtifactHost } = await import("../src/artifacts/host.js");
  const { default: feature, showArtifactTool } = await import("../src/features/artifacts.js");
  const { makeSessionId } = await import("../src/sessions.js");
  const chatId = "chat-000000000001", conversationId = makeSessionId();
  const file = join(home, name);
  writeFileSync(file, "<p>Content A</p>");
  const state = feature.createState({ ui: { artifact: () => {} } });
  const agent = { ready: true, conversationId, persistConversation: () => "saved",
    featureAction: (action, ...args) => feature.actions[action](state, ...args) };
  const chat = { agent, botId: null, staged: new Map() };
  const chats = { activeChatId: chatId, get: () => chat, busy: () => false };
  const lookup = (_chatId, id) => {
    const record = agent.featureAction("artifactRecord", id);
    return record && { ...record, botId: null, conversationId };
  };
  const made = panel(t, lookup);
  setArtifactHost(made.manager);
  t.after(() => setArtifactHost(null));
  const review = createArtifactReview({ chats, lookup, displayed: made.manager.displayed });
  const show = (context = {}) => showArtifactTool({ path: file }, { state, chatId, ...context });
  await show({ chatId: undefined });
  await made.user.show(chatId, "a1");
  return { ...made, chatId, file, show, record: () => lookup(chatId, "a1"),
    onView: () => made.manager.displayed()?.revision ?? null,
    states: () => made.events.filter(event => event.type === "artifact-view").map(event => event.state),
    notes: change => { const { version, updatedAt } = lookup(chatId, "a1"); return review(chatId, conversationId, "a1", version, updatedAt, change); } };
}

test("showing a file again replaces other content the panel still has on view (#1555)", { skip }, async t => {
  const { file, user, show, record, onView, states, chatId, notes } = await shownAgain(t, "back-again.html");
  const before = record();
  const first = await notes();
  writeFileSync(file, "<p>Content B</p>");
  await user.reload();
  assert.notEqual(onView(), before.revision, "the panel shows B");
  writeFileSync(file, "<p>Content A</p>");
  const result = await show();
  assert.deepEqual([result.preview_status, result.shown_to_user], ["shown", true]);
  assert.deepEqual([record().version, record().updatedAt], [before.version, before.updatedAt], "not a new version");
  assert.equal(onView(), before.revision, "the panel shows A again");
  // The renderer hears of it. It asks for the notes again, whose key changed.
  assert.deepEqual(states(), [{ chatId, id: "a1", kind: "html", version: before.version, note: "", problem: "" }]);
  const { key } = await notes();
  assert.notEqual(key, first.key);
  assert.equal((await notes({ action: "add", key, section: "Total", comment: "Typed before the reload" })).notes[0].stale, false);
  // Nothing more to load while it stays on view.
  await show();
  assert.equal(states().length, 1);
});

test("showing a restored file again clears the panel's error (#1555)", { skip }, async t => {
  const { file, user, show, record, onView, states } = await shownAgain(t, "restored.html");
  const { version, revision } = record();
  const away = join(home, "restored-away.html");
  renameSync(file, away);
  assert.match((await user.reload()).problem, /./);
  renameSync(away, file);
  assert.equal((await show()).preview_status, "shown");
  assert.deepEqual([record().version, onView()], [version, revision]);
  assert.deepEqual(states().map(state => state.problem), [""]);
});

test("a file restored while the panel was still opening it is loaded again (#1555)", { skip }, async t => {
  const { file, user, show, record, onView, manager } = await shownAgain(t, "restored-late.html");
  const { revision } = record();
  const away = join(home, "restored-late-away.html");
  renameSync(file, away);
  // Hold its page load, once it has read that the file is missing.
  const contents = Object.getPrototypeOf(browser.created.at(-1));
  const { loadURL } = contents;
  let release;
  const held = new Promise(resolve => {
    t.mock.method(contents, "loadURL", async function (url) {
      if (!release) await new Promise(done => { release = done; resolve(); });
      return loadURL.call(this, url);
    });
  });
  const reloading = user.reload();
  await held;
  renameSync(away, file);
  // Let the page load once the bot's request waits for the panel, however
  // long it takes to get there.
  const { confirmPreview } = manager;
  t.mock.method(manager, "confirmPreview", (...args) => {
    const waiting = confirmPreview(...args);
    release();
    return waiting;
  });
  const shown = show();
  assert.equal((await shown).preview_status, "shown");
  assert.equal((await reloading).problem, "");
  assert.equal(onView(), revision);
});

test("a minimized window has the file's current content when it comes back (#1555)", { skip }, async t => {
  const { file, user, show, record, onView, window, states } = await shownAgain(t, "minimized.html");
  writeFileSync(file, "<p>Content B</p>");
  await user.reload();
  writeFileSync(file, "<p>Content A</p>");
  t.mock.method(window, "isMinimized", () => true);
  assert.equal((await show()).preview_status, "requested", "nobody can see it yet");
  for (let turns = 0; turns < 200 && !states().length; turns++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(onView(), record().revision);
});
