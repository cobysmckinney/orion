// The offline board comparison (eval/compare-boards.js) builds real boards
// with functions from all over src/. Running its current conditions here
// shows a change that breaks it. The comparison with the engine from Git
// history stays manual: CI does not check out that history.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the board comparison runs its current conditions and answers every task", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["eval/compare-boards.js", "--current"], { cwd: root });
  const { rows, reference } = JSON.parse(stdout);
  assert.equal(reference, undefined, "no engine from Git history is needed");
  assert.deepEqual(Object.keys(rows), ["plain", "assigned", "reviewed"]);
  for (const [method, row] of Object.entries(rows)) {
    assert.deepEqual([row.jobs, row.correct, row.verificationFailures, row.duplicatePosts, row.idleCalls], [6, 6, 0, 0, 0], method);
  }
});
