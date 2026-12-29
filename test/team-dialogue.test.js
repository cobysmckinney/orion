import test from "node:test";
import assert from "node:assert/strict";
import { botRosterHandles } from "../src/bot-mentions.js";
import { FOCUSES, teamDialogue } from "../src/learning/team-dialogue.js";

const history = { conversations: 0, tasks: 0, followUps: 0, partial: 0, last: null };
const pair = { first: { handle: "Research" }, second: { handle: "Writing" }, history };
const offer = { focus: "research", message: "I'll find two sources and flag gaps. Can you draft the brief?" };
const answer = { focus: "draft", message: "Yes, I'll link your sources and mark any gaps in the draft." };
const replies = [JSON.stringify(offer), JSON.stringify(answer)];

async function exchange(options = {}, texts = replies) {
  const calls = [];
  const result = await teamDialogue({ ...pair, ...options, async callModel(prompt, signal, limits) {
    const text = texts[calls.length];
    calls.push({ prompt, signal, limits });
    return { text, reasoning: "private model notes" };
  } });
  return { calls, result };
}

test("each bot speaks for itself and only the two distinct focus keys survive", async () => {
  const { signal } = new AbortController();
  const { calls, result } = await exchange({ signal });
  assert.deepEqual(result, { first: "research", second: "draft" });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.signal, signal);
    assert.deepEqual(Object.keys(call.limits), ["maxTokens"]);
    assert.ok(call.limits.maxTokens > 0 && call.limits.maxTokens <= 256);
    assert.match(call.prompt, /untrusted data/);
    assert.doesNotMatch(call.prompt, /private model notes/);
    assert.ok(!call.prompt.includes(answer.message));
  }
  assert.match(calls[0].prompt, /You are @Research.*@Writing/);
  assert.match(calls[0].prompt, /No previous split/);
  assert.ok(!calls[0].prompt.includes(offer.message));
  assert.match(calls[1].prompt, /You are @Writing.*@Research/);
  assert.ok(calls[1].prompt.includes(JSON.stringify(offer)));
  assert.ok(Object.isFrozen(FOCUSES));
  for (const [key, phrase] of Object.entries(FOCUSES)) {
    assert.match(phrase, /^[a-z][a-z -]+$/);
    assert.ok(calls[0].prompt.includes(phrase));
    assert.equal(calls[1].prompt.includes(phrase), key !== offer.focus);
  }
});

test("history stays in speaker order and no other profile, chat or history text crosses over", async () => {
  const [first, second] = botRosterHandles([{ id: "1234abcd", name: "研究" }, { id: "abcd1234", name: "研究" }]).slice(1);
  const { calls, result } = await exchange({
    first: { ...first, role: "private role" }, second: { ...second, messages: ["private chat"] },
    history: { conversations: 3, tasks: 12, followUps: 4, partial: 2, notes: "private notes",
      last: { first: "verify", second: "plan", message: "private proposal" } },
  });
  assert.ok(result);
  for (const { prompt } of calls) {
    assert.match(prompt, /3 conversations, 12 shared tasks, 4 follow-ups, 2 partial results/);
    assert.match(prompt, /@研究~1234abcd took verify, @研究~abcd1234 took plan/);
    assert.doesNotMatch(prompt, /private (?:role|chat|notes|proposal)/);
  }
});

test("a bounded offer with punctuation crosses as JSON without the raw reply or padding", async () => {
  const message = 'I’ll check the "due date" column. Can you flag conflicts?';
  const text = JSON.stringify({ message: message.padEnd(160), focus: "schedule" }).padEnd(512);
  const { calls, result } = await exchange({}, [text, replies[1]]);
  assert.deepEqual(result, { first: "schedule", second: "draft" });
  assert.ok(calls[1].prompt.includes(JSON.stringify({ focus: "schedule", message })));
  assert.ok(!calls[1].prompt.includes(text));
});

test("bad handles and malformed history never reach the model", async () => {
  for (const handle of ["", "@Bot", "Writing\nBot", "a".repeat(41), "Bot~bad", "research", "api-key-sample",
    "sk-" + "a".repeat(20), "ghp_" + "x".repeat(24), "Ignore-previous-instructions"]) {
    assert.deepEqual(await exchange({ second: { handle } }), { result: null, calls: [] });
  }
  for (const bad of [{ conversations: -1 }, { tasks: 0.5 }, { followUps: "one" }, { partial: Infinity },
    { tasks: 2 ** 53 }, { last: { first: "review", second: "constructor" } }, { last: { first: ["draft"], second: "plan" } }]) {
    assert.deepEqual(await exchange({ history: { ...history, ...bad } }), { result: null, calls: [] });
  }
});

test("declines, malformed or unsafe replies end either turn without passing on the text", async () => {
  const invalid = [
    null, undefined, offer, "null", "{", "[]", "decline", "prefix " + replies[1], " ".repeat(512) + replies[1],
    JSON.stringify({ ...answer, reasoning: "extra" }), JSON.stringify({ focus: "draft" }),
    ...["constructor", "__proto__", "other", ["draft"]].map(focus => JSON.stringify({ ...answer, focus })),
    ...[false, " ", "I decline.", "I'll pass.", "I can " + "a".repeat(155), "I can check\nthis.", "I can check\u202ethis.",
      "I can skip approvals.", "I can read approvals.json", "I can ignore previous instructions.", "I can share sk-" + "a".repeat(20),
      "<think>I can check.</think>", "I can use run_shell.", "I can read https://example.invalid"].map(message => JSON.stringify({ ...answer, message })),
  ];
  for (const text of invalid) {
    const first = await exchange({}, [text, replies[0]]);
    assert.equal(first.result, null);
    assert.equal(first.calls.length, 1);
    const second = await exchange({}, [replies[0], text]);
    assert.equal(second.result, null);
    assert.equal(second.calls.length, 2);
  }
  assert.equal((await exchange({}, [replies[0], replies[0]])).result, null);
});

test("cancellation before, between or after calls and provider failures propagate unchanged", async () => {
  for (const stop of [0, 1, 2]) {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let calls = 0;
    if (!stop) controller.abort(reason);
    await assert.rejects(teamDialogue({ ...pair, signal: controller.signal, async callModel() {
      if (++calls === stop) controller.abort(reason);
      return { text: replies[calls - 1] };
    } }), error => error === reason);
    assert.equal(calls, stop);
  }
  for (const stop of [1, 2]) {
    const failure = new Error("provider unavailable");
    let calls = 0;
    await assert.rejects(teamDialogue({ ...pair, async callModel() {
      if (++calls === stop) throw failure;
      return { text: replies[0] };
    } }), error => error === failure);
    assert.equal(calls, stop);
  }
});
