import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { diagnosticEvents, errorFingerprint } from "../src/diagnostics.js";
import { createReplUI } from "../src/repl.js";
import { createTuiController } from "../src/tui/controller.js";
import {
  busyCommand, optionAnswer, runDetails, approvalText, toolFinishedOutput, continuationText, credentialPrompt, isWarningActivity, terminalPrompts, RETRY_HINT,
} from "../src/terminal-ui-shared.js";

for (const [name, create] of [
  ["readline", () => createReplUI({ stdin: new PassThrough(), stdout: new PassThrough() })],
  ["Ink", () => createTuiController().ui],
]) {
  test(`${name} retains the last 300 messages by identity and records the displayed error once`, (t) => {
    const ui = create();
    t.after(() => ui.close());
    const start = diagnosticEvents().length;
    const errors = () => diagnosticEvents().slice(start).filter(({ event }) => event === "ui_error");
    const first = ui.message("THINKING", "same");
    const second = ui.message("THINKING", "same");
    for (let i = 2; i < 300; i++) ui.message("THINKING", i);
    assert.notEqual(first, second);
    for (const entry of [first, second]) {
      ui.append(entry, " text");
      assert.equal(entry.text, "same text");
    }

    const error = ui.message("ERROR", "fixture", { retry: true });
    assert.equal(error.text, `fixture\n${RETRY_HINT}`);
    assert.equal(errors().length, 1);
    assert.equal(errors()[0].error_fingerprint, errorFingerprint(error.text));
    assert.doesNotMatch(JSON.stringify(errors()), /fixture|\/continue/);
    ui.append(first, " evicted");
    ui.append(second, " retained");
    assert.equal(first.text, "same text");
    assert.equal(second.text, "same text retained");

    ui.reset();
    ui.append(second, " after reset");
    assert.equal(second.text, "same text retained");
    ui.message("SYSTEM", "ERROR in the text");
    assert.equal(errors().length, 1, "only the role marks an error");
  });
}

test("commands typed while a task runs are recognised the same way by both terminal interfaces", () => {
  assert.equal(busyCommand(" /stop "), "stop");
  assert.equal(busyCommand("/STOP"), "stop");
  assert.equal(busyCommand("/update use the other file"), "steer");
  assert.equal(busyCommand("/BTW what time is it"), "steer");
  assert.equal(busyCommand("/task"), "steer");
  assert.equal(busyCommand("/taskforce"), null);
  assert.equal(busyCommand("/activity"), "activity");
  assert.equal(busyCommand("/thinking"), "thinking");
  assert.equal(busyCommand("/status"), "status");
  assert.equal(busyCommand(" /Status "), "status");
  assert.equal(busyCommand("hello"), null);
});

test("a terminal prompt accepts its displayed default only on an empty answer", async () => {
  const answers = ["", "another", "", null];
  const prompts = terminalPrompts({ read(label) {
    assert.equal(label, "Model ID [default: current]");
    return answers.shift();
  } });
  const ask = () => prompts.ask("Model ID", false, { initial: "current" });
  assert.equal(await ask(), "current");
  assert.equal(await ask(), "another");
  assert.equal(await prompts.ask("Model ID [default: current]", false, { initial: "current" }), "current");
  await assert.rejects(ask(), /Cancelled/);
});

test("an ask_user answer is a numbered choice, the typed text, or the empty value", () => {
  const options = ["Red", "Blue"];
  assert.equal(optionAnswer("2", options), "Blue");
  assert.equal(optionAnswer(" 3 ", options), "3");
  assert.equal(optionAnswer("green", options), "green");
  assert.equal(optionAnswer("  ", options), null);
  assert.equal(optionAnswer("", options, "Red"), "Red");
  assert.equal(optionAnswer(null, options), null);
});

test("run details count actions and tool errors in the singular and plural", () => {
  assert.equal(runDetails({ steps: 1, errors: 0 }, 4_000), "4s · 1 action");
  assert.equal(runDetails({ steps: 3, errors: 1 }, 4_000, "1.2k tokens"), "4s · 3 actions · 1 tool error · 1.2k tokens");
  assert.equal(runDetails({ steps: 0, errors: 2 }, 0), "0s · 0 actions · 2 tool errors");
});

test("approval wording marks risky and elevated requests and says what always saves", () => {
  const plain = approvalText({ name: "edit_file" }, { allowAlways: true, alwaysScope: "edits in /work" });
  assert.equal(plain.heading, "Approve local operation?");
  assert.equal(plain.always, true);
  assert.match(plain.alwaysText, /^skips this prompt from now on for edits in \/work\. Remove it in .*approvals\.json\.$/);
  const elevated = approvalText({ elevated: true, risk: { findings: ["x"] } }, { allowAlways: true, alwaysUnavailable: "elevated commands always ask" });
  assert.equal(elevated.heading, "[ADMIN] Approve RISKY command as Administrator?");
  assert.equal(elevated.always, false);
  assert.match(elevated.privileges, /Administrator/);
  assert.equal(elevated.unavailableText, "Always allow is not offered: elevated commands always ask");
});

test("a finished tool reports its failure, a subagent's report and its warnings", () => {
  const failed = toolFinishedOutput({ name: "run_shell", args: {} }, { error: "boom" });
  assert.equal(failed.failed, true);
  assert.match(failed.error, /boom$/);
  for (const [receipt, reason] of [[{ ok: false }, /failed/], [{ outcome_unknown: true }, /outcome unknown/],
    [{ not_executed: true }, /not executed/], [{ action: "agent_report", status: "stopped" }, /stopped/],
    [{ exit_code: 0, outcome_unknown: true }, /Exit 0 · outcome unknown/],
    [{ action: "agent_report", status: "stopped", full_output_path: "/fixture/report.txt" }, /stopped/]]) {
    const display = toolFinishedOutput({ name: "fixture", args: {} }, receipt);
    assert.equal(display.failed, true);
    assert.match(display.error, reason);
    assert.doesNotMatch(display.error, /undefined/);
  }
  const report = toolFinishedOutput({ name: "delegate_task", args: {} }, { action: "agent_report", status: "complete", warnings: ["slow"] }, { agent: "researcher" });
  assert.equal(report.error, null);
  assert.deepEqual(report.lines.map((line) => line.tone), ["dim", "yellow"]);
  assert.match(report.lines[0].text, /^ {6}✓ researcher › /);
  assert.deepEqual(toolFinishedOutput({ name: "read_file", args: {} }, { content: "a" }).lines, [], "routine steps stay quiet");
});

test("a terminal prompt never shows a saved secret or returns credentials after cancellation", async () => {
  const controller = new AbortController();
  const shown = [];
  const prompts = terminalPrompts({
    announce: ({ title }) => shown.push(title),
    read: (label, options) => {
      shown.push(label);
      if (options.signal && options.secret) controller.abort();
      return options.signal ? "fixture" : "";
    },
  });
  assert.equal(await prompts.ask("Key", true, { initial: "unused-fixture" }), "unused-fixture");
  assert.deepEqual(shown, ["Key"]);
  assert.equal(await prompts.requestCredential({ host: "demo", signal: controller.signal }), null);
  assert.equal(shown.at(-1), "Password");
  const count = shown.length;
  assert.equal(await prompts.requestCredential({ signal: controller.signal }), null);
  assert.equal(shown.length, count);
});

test("continuation, credential and warning texts", () => {
  assert.equal(continuationText(null), null);
  assert.match(continuationText({ objective: "Sort the inbox", outcome: "Partial" }), /continues "Sort the inbox" \(Partial\)/);
  const prompt = credentialPrompt({ host: "srv1", address: "10.0.0.1" });
  assert.equal(prompt.title, "Credential for srv1 (10.0.0.1)");
  assert.match(prompt.note, /An empty user name cancels\.$/);
  assert.equal(isWarningActivity("Retry 2 of 3"), true);
  assert.equal(isWarningActivity("read_file a.txt"), false);
});
