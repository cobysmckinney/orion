// The session index is kept parsed between searches and deletes while its
// file is unchanged (#526), and a search redacts only the messages it quotes.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

fixtureHome("session-index-cache", { env: { EDITH_LOG: "1" } });
const { CONFIG_DIR } = await import("../src/constants.js");
const { saveSession } = await import("../src/sessions.js");
const { searchSessions, refreshSessionIndex } = await import("../src/learning/session-index.js");
const { INDEX_PATH, INDEX_VERSION, readIndex, forgetIndexedSessions } = await import("../src/learning/session-index-store.js");
const { default: learning } = await import("../src/features/learning.js");
const { removeTreeSync } = await import("../src/core/remove-tree.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
fs.mkdirSync(CONFIG_DIR, { recursive: true });

const conversation = (text) => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: `Done: ${text}` }], model: "m", toolMode: "native" });

// Counts reads of the index file while fn runs.
function indexReads(fn) {
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try { fn(); } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  return reads.mock.calls.filter((call) => String(call.arguments[0]) === INDEX_PATH).length;
}

test("searches and deletes reuse the parsed index while its file is unchanged", () => {
  const printer = saveSession(conversation("the printer spooler keeps crashing"));
  const mail = saveSession(conversation("mailbox permission for the shared inbox"));
  assert.equal(searchSessions("printer").results[0].session_id, printer.id);
  assert.equal(indexReads(() => {
    assert.equal(searchSessions("printer").results[0].session_id, printer.id);
    assert.equal(searchSessions("mailbox").results[0].session_id, mail.id);
  }), 0, "an unchanged index is not read again");
  assert.equal(indexReads(() => assert.equal(forgetIndexedSessions(["never-indexed"]), 0)), 0);
  assert.equal(indexReads(() => assert.equal(forgetIndexedSessions([mail.id]), 1)), 0);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")).docs, mail.id), false, "the entry left the file");
  assert.equal(Object.hasOwn(readIndex().docs, mail.id), false, "and the kept copy");
});

test("an index another process wrote is read again", () => {
  saveSession(conversation("a conversation about invoices"));
  searchSessions("invoices");
  assert.ok(Object.keys(readIndex().docs).length > 0);
  fs.writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION, docs: {} }));
  assert.deepEqual(readIndex().docs, {});
  fs.rmSync(INDEX_PATH);
  assert.deepEqual(readIndex().docs, {}, "a removed index is not served from memory");
  assert.equal(forgetIndexedSessions(["anything"]), 0);
});

test("an unusable terms table in the cache is rebuilt from the unchanged session", () => {
  const saved = saveSession(conversation("report about sunflowers"));
  searchSessions("sunflowers");
  const index = JSON.parse(fs.readFileSync(INDEX_PATH, "utf8"));
  index.docs[saved.id].tf = null;
  fs.writeFileSync(INDEX_PATH, JSON.stringify(index));
  assert.equal(searchSessions("sunflowers").results[0]?.session_id, saved.id);
  fs.writeFileSync(INDEX_PATH, JSON.stringify({ version: INDEX_VERSION, docs: [] }));
  assert.equal(searchSessions("sunflowers").results[0]?.session_id, saved.id);
  assert.ok(JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")).docs[saved.id]?.tf.sunflower);
  fs.writeFileSync(INDEX_PATH, JSON.stringify(index));
  forgetIndexedSessions([saved.id]);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(INDEX_PATH, "utf8")).docs, saved.id), false, "a deleted session leaves no title, even in a damaged entry");
});

test("a transient session read failure does not permanently hide an unchanged conversation", () => {
  const other = saveSession(conversation("Notes about hazel trees"));
  const saved = saveSession(conversation("Notes about hawthorn trees"));
  const read = fs.readFileSync;
  const failure = mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === saved.file) throw Object.assign(new Error("Temporarily unavailable"), { code: "EIO" });
    return read(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(refreshSessionIndex({ maxReindex: 1 }).index.docs[saved.id]?.invalid, true);
    assert.ok(refreshSessionIndex({ maxReindex: 1 }).index.docs[other.id]?.tf.hazel, "failed reads do not starve other sessions");
  }
  finally { failure.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(searchSessions("hawthorn").results[0]?.session_id, saved.id);
});

test("a snippet is redacted, and a match only in redacted text quotes nothing", () => {
  saveSession({ messages: [
    { role: "user", content: "the router setup: $env:GITHUB_TOKEN = 'routersecretvalue'" },
    { role: "assistant", content: "Configured." },
  ], model: "m", toolMode: "native" });
  const [found] = searchSessions("router").results;
  assert.ok(found.snippets.length > 0);
  for (const snippet of found.snippets) assert.doesNotMatch(snippet.text, /routersecretvalue/);
  assert.match(found.snippets[0].text, /router setup/);
});

test("a slow history is indexed over several searches, each of which keeps its progress", () => {
  forgetIndexedSessions(Object.keys(readIndex().docs));
  for (let index = 0; index < 3; index++) saveSession(conversation("tulip order " + index));
  const total = refreshSessionIndex().index;
  const count = Object.keys(total.docs).length;
  forgetIndexedSessions(Object.keys(total.docs));
  for (let done = 1; done <= count; done++) {
    assert.equal(refreshSessionIndex({ maxMs: 0 }).pending, count - done);
    assert.equal(Object.keys(readIndex().docs).length, done, "saved for the next search");
  }
});

test("a search answers when the index cannot be saved", () => {
  forgetIndexedSessions(Object.keys(readIndex().docs));
  const saved = saveSession(conversation("a question about marigolds"));
  fs.rmSync(INDEX_PATH, { force: true });
  // Windows refuses to replace a file another program holds open.
  const rename = mock.method(fs, "renameSync", (_from, to) => {
    throw Object.assign(new Error("EPERM: operation not permitted, rename " + to), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  try { assert.equal(searchSessions("marigolds").results[0]?.session_id, saved.id); }
  finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(searchSessions("marigolds").results[0]?.session_id, saved.id);
  assert.ok(Object.hasOwn(readIndex().docs, saved.id), "the next search saves it");
});

test("searches that can't save the index still get through a long history, and keep the reason", () => {
  forgetIndexedSessions(Object.keys(readIndex().docs));
  for (let index = 0; index < 4; index++) saveSession(conversation("crocus order " + index));
  const count = Object.keys(refreshSessionIndex().index.docs).length;
  forgetIndexedSessions(Object.keys(readIndex().docs));
  const rename = mock.method(fs, "renameSync", (_from, to) => {
    throw Object.assign(new Error("EPERM: operation not permitted, rename " + to), { code: "EPERM" });
  });
  syncBuiltinESMExports();
  try {
    for (let done = 1; done <= count; done++) {
      const { pending, saveError } = refreshSessionIndex({ maxReindex: 1 });
      assert.equal(pending, count - done);
      assert.match(saveError.message, /EPERM/);
    }
    assert.equal(searchSessions("crocus", 10).results.length, 4);
  } finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(refreshSessionIndex().saveError, undefined);
  assert.equal(Object.keys(readIndex().docs).length, count, "saved once it can be");
});

test("a search records that the index could not be saved, without its path", async () => {
  forgetIndexedSessions(Object.keys(readIndex().docs));
  saveSession(conversation("a question about snowdrops"));
  fs.rmSync(INDEX_PATH, { force: true });
  fs.mkdirSync(join(INDEX_PATH, "in-the-way"), { recursive: true });
  try {
    const found = await learning.handlers.session_search({ query: "snowdrops" }, { signal: new AbortController().signal });
    assert.equal(found.results.length, 1);
    const event = diagnosticEvents().findLast(({ event }) => event === "session_index_unsaved");
    assert.ok(event?.error_fingerprint);
    assert.doesNotMatch(JSON.stringify(event), /sessions|snowdrops/);
  } finally { removeTreeSync(INDEX_PATH); }
});
