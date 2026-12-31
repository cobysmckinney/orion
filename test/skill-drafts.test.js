// Unsaved skill text on the Skills page (#1559). What the page does with it
// is checked in the built renderer (test/helpers/editor-smoke.js).
import test from "node:test";
import assert from "node:assert/strict";
import { clearDraft, createDraftStore, findDraft, putDraft, strandedDrafts, suggestionProblem } from "../src/desktop/renderer/skill-drafts.js";

const place = (owner, id = "report", kind = "skill") => ({ owner, kind, id });

test("a draft belongs to one bot, one kind of item and one name", () => {
  let drafts = putDraft([], place("main"), { initial: "a", text: "b", source: { revision: "r1" } });
  drafts = putDraft(drafts, place("main"), { text: "c" });
  assert.equal(drafts.length, 1);
  assert.deepEqual(findDraft(drafts, place("main")), { owner: "main", kind: "skill", id: "report", initial: "a", text: "c", source: { revision: "r1" } });
  assert.equal(findDraft(drafts, place("aaaaaaaa")), null);
  assert.equal(findDraft(drafts, place("main", "report", "suggestion")), null);
  assert.equal(findDraft(drafts, place("main", "other")), null);
  drafts = putDraft(drafts, place("aaaaaaaa"), { initial: "x", text: "y" });
  assert.deepEqual(clearDraft(drafts, place("main")).map(draft => draft.owner), ["aaaaaaaa"]);
});

test("a draft saves once at a time and keeps a refusal", async () => {
  const store = createDraftStore();
  let drawn = 0;
  const stop = store.subscribe(() => { drawn++; });
  store.put(place("main"), { initial: "a", text: "b" });
  store.put(place("aaaaaaaa"), { initial: "a", text: "c" });
  const calls = [];
  const save = () => store.save(place("main"), draft => {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({ text: draft.text, resolve, reject });
    return promise;
  });
  const first = save();
  await save();
  assert.deepEqual(calls.map(call => call.text), ["b"], "a second save waits for the first to end");
  assert.equal(findDraft(store.all(), place("main")).saving, true);
  assert.equal(findDraft(store.all(), place("aaaaaaaa")).saving, undefined, "another bot's draft is not saving");
  assert.deepEqual(strandedDrafts(store.all(), { owner: "main", kind: "skill" }, []), [], "its own save can take the item off the list");
  calls[0].reject(new Error("Sample refusal"));
  await first;
  const refused = findDraft(store.all(), place("main"));
  assert.deepEqual([refused.text, refused.saving, refused.error], ["b", false, "Sample refusal"]);
  const second = save();
  assert.equal(findDraft(store.all(), place("main")).error, "");
  calls[1].resolve();
  await second;
  assert.deepEqual(store.all().map(draft => draft.owner), ["aaaaaaaa"]);
  await store.save(place("main"), () => assert.fail("nothing is left to save"));
  assert.ok(drawn >= 6);
  stop();
});

test("leaving the page keeps edited text only", () => {
  const store = createDraftStore();
  store.put(place("main", "opened"), { name: "opened" });
  store.put(place("main", "unchanged"), { initial: "a", text: "a" });
  store.put(place("main", "edited"), { initial: "a", text: "b" });
  store.dropUnchanged();
  assert.deepEqual(store.all().map(draft => draft.id), ["edited"]);
});

test("only edited text of the bot on screen is offered once its item is gone", () => {
  let drafts = putDraft([], place("main", "gone"), { initial: "a", text: "b" });
  drafts = putDraft(drafts, place("main", "unchanged"), { initial: "a", text: "a" });
  drafts = putDraft(drafts, place("main", "opened"), { name: "opened" });
  drafts = putDraft(drafts, place("main", "listed"), { initial: "a", text: "b" });
  drafts = putDraft(drafts, place("aaaaaaaa", "gone"), { initial: "a", text: "b" });
  assert.deepEqual(strandedDrafts(drafts, { owner: "main", kind: "skill" }, ["listed"]).map(draft => [draft.owner, draft.id]), [["main", "gone"]]);
});

test("an edited suggestion says why it can no longer be approved", () => {
  const item = { kind: "skill", revision: "r1" };
  const draft = { source: item };
  assert.equal(suggestionProblem(item, null), "");
  assert.equal(suggestionProblem(item, draft), "");
  assert.match(suggestionProblem({ ...item, revision: "r2" }, draft), /changed since you started editing.*Copy any text/);
  assert.equal(suggestionProblem({ ...item, revision: "r2" }, null), "", "without an edit the new comparison is approved as shown");
  for (const [kind, text] of [["skill", /This skill has changed/], ["notebook", /This notebook has changed/], ["merge", /out of date/]]) {
    assert.match(suggestionProblem({ kind, stale: true }, null), text);
    assert.doesNotMatch(suggestionProblem({ kind, stale: true }, null), /Copy/);
    assert.match(suggestionProblem({ kind, stale: true }, draft), /Copy any text you want to keep/);
  }
});
