// Unsaved skill text on the Skills page (#1559). What the page does with it
// is checked in the built renderer (test/helpers/editor-smoke.js).
import test from "node:test";
import assert from "node:assert/strict";
import { clearDraft, findDraft, putDraft, strandedDrafts, suggestionProblem } from "../src/desktop/renderer/skill-drafts.js";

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

test("a finished save clears the text it saved, not text typed since", () => {
  const drafts = putDraft([], place("main"), { initial: "a", text: "newer" });
  assert.equal(clearDraft(drafts, place("main"), "older").length, 1);
  assert.equal(clearDraft(drafts, place("main"), "newer").length, 0);
  assert.equal(clearDraft(drafts, place("main")).length, 0);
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
