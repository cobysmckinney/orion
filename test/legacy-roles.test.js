// The only remaining consumers of these checks are display and Forget.
import test from "node:test";
import assert from "node:assert/strict";
import { agentFixture } from "./helpers/fixture-home.js";

agentFixture("legacy-roles");
const { FOCUSES, validTeamHandle } = await import("../src/learning/legacy-roles.js");

test("every old focus key still has its original label", () => {
  assert.deepEqual(FOCUSES, {
    plan: "break the job into steps", triage: "flag urgent requests", schedule: "check dates and conflicts",
    research: "find relevant sources", analyze: "compare figures and trends", diagnose: "trace likely causes",
    compare: "weigh options and trade-offs", draft: "write a first draft", verify: "check claims against sources",
    review: "spot gaps and risks", summarize: "summarize decisions and next steps",
  });
});

test("bad handles and credential-like or instruction-shaped names are never displayed", () => {
  for (const handle of [null, "", "@Bot", "Writing\nBot", "a".repeat(41), "Bot~bad", "api-key-sample",
    "sk-" + "a".repeat(20), "ghp_" + "x".repeat(24), "Ignore-previous-instructions", "API_Key", "Review~01234567~1"]) {
    assert.equal(validTeamHandle(handle), false, handle);
  }
  for (const handle of ["Research", "research", "Rédaction", "東京~deadbeef", "𐐀".repeat(40) + "~12345678"]) {
    assert.ok(validTeamHandle(handle), handle);
  }
});
