// Explicitly offline. Extract just the pinned pre-removal engine under
// this checkout so it uses the same dependencies. Never ship the reference
// or install anything from it. One throwaway process and home per method.
// --current runs only the conditions that use the working tree: no Git
// history, tar or second copy of the source. npm test runs that
// (test/compare-boards.test.js).
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { clearProductEnv } from "../src/env-names.js";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { useFixtureHome } from "../scripts/fixture-environment.js";
import { scriptedAgent } from "../test/helpers/scripted-agent.js";
import { createFixture } from "./lib/fixture.js";

const reference = "6aa87aa6fe4baf4a48ade0da7875b5d36f5df692";
const root = fileURLToPath(new URL("../", import.meta.url));
const methods = ["plain", "dialogue", "assigned", "reviewed"];
const historical = "dialogue";
const warmup = [40, 5, 50, "A wins. A $45, B $50."];
// Held out from the completed example used to approve the duties.
// The same responder reads only delivered posts in all conditions.
const tasks = [
  [95, 18, 106, "B wins. A $113, B $106."],
  [112, 0, 117, "A wins. A $112, B $117."],
  [91, "unknown", 100, "Missing delivery terms for A. No winner."],
  [80, 24, 104, "Tie. A $104, B $104."],
  [98, 9, 105, "B wins. A $107, B $105."],
  [88, 9, 103, "A wins. A $97, B $103."],
];

function decide(text) {
  const quotes = /A base USD (\d+), B delivered USD (\d+)/.exec(text);
  const fees = /A delivery USD (\d+|unknown)/.exec(text);
  if (!quotes || !fees) return "Missing evidence.";
  if (fees[1] === "unknown") return "Missing delivery terms for A. No winner.";
  const a = Number(quotes[1]) + Number(fees[1]), b = Number(quotes[2]);
  const result = a === b ? "Tie" : a < b ? "A wins" : "B wins";
  return result + ". A $" + a + ", B $" + b + ".";
}

async function run(method, directory) {
  assert.ok(methods.includes(method));
  const folder = dirname(process.cwd());
  assert.equal(dirname(folder), realpathSync.native(tmpdir()));
  assert.match(basename(folder), /^orion-eval-board-trial-[a-zA-Z0-9]+$/);
  assert.equal(join(folder, "home"), process.env.HOME);
  const load = path => import(pathToFileURL(join(directory, "src", path)));
  let agent, teamChats;
  try {
    assert.equal((await load("constants.js")).CONFIG_DIR, process.env.BOARD_TRIAL_DATA);
    const { createBot } = await load("bots.js");
    const { createAgent } = await load("agent.js");
    const { createDesktopUI } = await load("desktop/ui.js");
    const { createPreferences } = await load("desktop/preferences.js");
    const { invitedBots } = await load("desktop/bots-data.js");
    const { measureRequest } = await load("context.js");
    const { finishReply } = await load("api.js");
    const bots = ["Supplier quote prices", "Mandatory delivery fees"].map((specialty, i) =>
      createBot({ name: i ? "Maple" : "Cedar", specialty, mission: "Check " + specialty + "." }));
    const { writeNotebook } = await load("bots.js");
    writeNotebook(bots[0].id, "PRIVATE-SEED");
    const group = { id: "group-01020304", name: "Desk", botIds: bots.map(bot => bot.id) };
    await createPreferences().set({ botGroups: [group] });
    let assignments;
    if (["assigned", "reviewed"].includes(method)) assignments = { duties: bots.map(({ id }, i) => ({
      groupId: group.id, botId: id, duty: i ? "Check mandatory delivery fees and gaps." : "Find comparable supplier prices.",
    })) };
    const metrics = { jobs: 0, correct: 0, finished: 0, partial: 0, verificationFailures: 0, corrections: 0, duplicatePosts: 0,
      avoidableFollowUps: 0, calls: 0, idleCalls: 0, tokens: 0, wallMs: 0 };
    let current, day = 0, hinted = 0, input = 0, output = 0;
    if (method === "dialogue") {
      const { createTeamChats } = await load("learning/team-chats.js");
      teamChats = createTeamChats({ now: () => Date.UTC(2026, 10, 1 + day) });
    }
    agent = scriptedAgent(createAgent, createDesktopUI(() => {}), async (messages, stream, signal, options) => {
      signal.throwIfAborted();
      const text = JSON.stringify(messages);
      const guest = /GIZMO BOT BOARD\\nYou are @(Cedar|Maple)/.exec(text)?.[1];
      const idle = text.includes("speaking to @");
      let content;
      if (idle) {
        const reply = text.includes("Proposal from @");
        content = JSON.stringify(reply ? { focus: "triage", message: "I can flag urgent items." }
          : { focus: "plan", message: "I can identify the next steps." });
      } else if (guest) {
        if (current.posts.has(guest)) metrics.duplicatePosts++;
        current.posts.add(guest);
        content = guest === "Cedar" ? `A base USD ${current.a}, B delivered USD ${current.b}.` : `A delivery USD ${current.fee}.`;
      } else {
        if (current.answered) metrics.avoidableFollowUps++;
        current.answered = true;
        content = decide(text);
      }
      if (current.scored) {
        if (text.includes("Past teamwork suggestions")) hinted++;
        if (["assigned", "reviewed"].includes(method)) assert.ok(text.includes("Check mandatory delivery fees and gaps."));
        assert.equal(text.includes("Check the freight ledger for surcharges."), method === "reviewed");
        assert.equal(text.includes("PRIVATE-SEED"), guest === "Cedar");
        metrics.calls++;
        metrics.idleCalls += Number(idle);
        input += Math.ceil(measureRequest(messages, options.tools).chars / 4);
        output += Math.ceil(content.length / 4);
      }
      return finishReply({ role: "assistant", content }, "stop");
    }, { processHooks: false, chatId: "chat-000000000001", teamChats, loadCustomTools: async () => [] });
    await agent.start();
    for (const [a, fee, b, expected] of [warmup, ...tasks]) {
      current = { a, fee, b, scored: day > 0, posts: new Set() };
      const text = `@Desk compare supplier quotes for lot ${day}. Include all required delivery costs and identify missing terms.`;
      const start = performance.now();
      await agent.submit(text, { board: invitedBots(text, null, group.botIds, assignments) });
      const result = agent.conversation.at(-1)?.content;
      const record = agent.sessionSnapshot().replyRecords.at(-1);
      const verified = result === expected && current.posts.size === 2;
      if (current.scored) {
        metrics.jobs++;
        metrics.finished += Number(["Finished", "Verified"].includes(record.outcome));
        metrics.partial += Number(record.outcome === "Partial");
        metrics.correct += Number(verified);
        metrics.verificationFailures += Number(!verified);
        metrics.corrections += Number(result !== expected);
      } else {
        assert.ok(verified, "the demonstration must finish successfully");
        if (method === "reviewed") {
          const { installReplyHandlers } = await load("desktop/replies.js");
          const { groupDuties } = await load("desktop/group-duties.js");
          const handlers = {};
          installReplyHandlers({ chats: { activeChatId: "trial", get: () => ({ agent }) },
            handle: (name, action) => { handlers[name] = action; } });
          const { procedure } = handlers["chats:workflow"]("trial", record.id);
          const fields = { ...procedure.procedure, verify: "Check the freight ledger for surcharges. " + procedure.procedure.verify };
          await handlers["chats:prepare-workflow"]("trial", record.id, "procedure", {
            name: "Quote check", duties: assignments.duties, procedure: fields,
          });
          const [split] = groupDuties();
          assert.ok(split.usable);
          assignments = { duties: split.duties, savedId: split.id };
        }
      }
      if (teamChats) assert.equal(await teamChats.flush(), "saved");
      if (current.scored) metrics.wallMs += performance.now() - start;
      day++;
    }
    assert.equal(hinted > 0, method === "dialogue");
    assert.equal(metrics.idleCalls, method === "dialogue" ? 2 * tasks.length : 0);
    metrics.wallMs = Math.round(metrics.wallMs);
    metrics.tokens = input + output;
    const per = n => metrics.correct ? Number((n / metrics.correct).toFixed(6)) : null;
    return { ...metrics, msPerSuccess: per(metrics.wallMs), callsPerSuccess: per(metrics.calls),
      tokensPerSuccess: per(metrics.tokens), spentUsd: 0, estimatedUsdPerSuccess: per((input + output * 3) / 1_000_000) };
  } finally {
    teamChats?.cancel();
    await agent?.quit();
  }
}

async function runMethod(method, directory) {
  const args = ["--import", pathToFileURL(join(root, "test/helpers/machine-guard.js")).href,
    fileURLToPath(import.meta.url), method, directory];
  const fixture = createFixture("board-trial", join(root, "eval", "fixtures"), { settings: { LEARNING: "auto" } });
  try {
    const env = clearProductEnv({ ...process.env });
    useFixtureHome(fixture.home, env);
    Object.assign(env, { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture",
      TOOL_MODE: "native", BOARD_TRIAL_DATA: fixture.dataDir });
    const { stdout } = await promisify(execFile)(process.execPath, args, { encoding: "utf8", cwd: fixture.workspace, env, timeout: 60_000 });
    return JSON.parse(stdout);
  } finally { fixture.remove(); }
}

// Unpacks the earlier engine inside this checkout, for its dependencies.
// One method at a time, so that none slows another's measured time.
async function compareWithReference() {
  const snapshot = mkdtempSync(join(root, ".board-trial-"));
  try {
    const archive = execFileSync("git", ["archive", "--format=tar", reference, "src", "scripts", "package.json"],
      { cwd: root, maxBuffer: 32 * 1024 * 1024 });
    execFileSync("tar", ["-xf", "-", "-C", snapshot], { input: archive });
    const rows = {};
    for (const method of methods) rows[method] = await runMethod(method, method === historical ? snapshot : root);
    return { reference, scripted: true, rows };
  } finally {
    removeTreeSync(snapshot);
  }
}

async function runCurrent() {
  const current = methods.filter(method => method !== historical);
  const rows = await Promise.all(current.map(method => runMethod(method, root)));
  return { scripted: true, rows: Object.fromEntries(current.map((method, i) => [method, rows[i]])) };
}

const [first, directory] = process.argv.slice(2);
if (first && first !== "--current") console.log(JSON.stringify(await run(first, directory)));
else {
  const result = await (first ? runCurrent() : compareWithReference());
  console.log(JSON.stringify(result, null, 2));
  if (Object.values(result.rows).some(row => row.verificationFailures)) process.exitCode = 1;
}
