// A run that waits for a sign-in, in the processes the desktop app starts for
// it (#1609): one ends as it stops, another one goes on. The model is a local
// server and the desktop's browser a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { agentFixture } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("waiting-runs-process");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { startScheduler, spawnJobProcess } = await import("../src/scheduler.js");
const { addJob, findJob, updateJobs } = await import("../src/schedule.js");
const { listRuns } = await import("../src/run-records.js");
const { browserRunServer } = await import("../src/browser/run-channel.js");
const { waitingEntry } = await import("../src/waiting-store.js");
const { queueContinue } = await import("../src/waiting-runs.js");

const PORTAL = "https://portal.example/orders";
// Opens the portal once in each part of the run, then reports.
function model(request, response, body) {
  if (request.url.endsWith("/models")) return response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "fixture" }] }));
  let messages = [];
  try { messages = JSON.parse(body).messages ?? []; } catch { /* no conversation */ }
  const turn = messages.slice(messages.findLastIndex(message => message.role === "user" && JSON.stringify(message.content).includes("SCHEDULED TASK")));
  const last = turn.findLast(message => message.role === "tool");
  const delta = last ? { content: /Order 1042/.test(JSON.stringify(last.content)) ? "Order 1042 is open." : "Signed out." }
    : { tool_calls: [{ index: 0, id: `open-${messages.length}`, type: "function", function: { name: "browser", arguments: JSON.stringify({ operation: "open", url: PORTAL }) } }] };
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const choice of [{ delta }, { delta: {}, finish_reason: last ? "stop" : "tool_calls" }]) response.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

test("the desktop's scheduler starts a run, releases it as it waits, and starts it again on Continue", { timeout: 120_000 }, async t => {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; }).on("end", () => model(request, response, body));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  // The runs' processes inherit this process's settings.
  process.env.API_URL = `http://127.0.0.1:${server.address().port}/v1`;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, `API_URL=http://127.0.0.1:${server.address().port}/v1\nAPI_KEY=fixture\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\nLEARNING_SCHEDULED=0\n`);
  const { id } = addJob({ name: "Portal check", schedule: "every 1h", prompt: "Check the portal website for open orders.", workspace, waitForSignIn: true });
  updateJobs(jobs => jobs.map(job => ({ ...job, next_run_at: new Date(Date.now() - 1_000).toISOString() })));

  let signedIn = false;
  const ended = [], notices = [], pids = [];
  const browser = { endRun: run => ended.push(run),
    run: async (_operation, args) => signedIn ? { ok: true, tab: "t1", url: args.url, title: "Orders", page: { content: "Order 1042 is open. ".repeat(30) } }
      : { ok: true, tab: "t1", url: "https://login.portal.example/signin", title: "Sign in" } };
  const scheduler = startScheduler({ intervalMs: 60_000, role: "desktop", ownerNotifies: true, notify: async ({ message }) => { notices.push(message); },
    runJob: (job, options) => spawnJobProcess(job, { ...options, timeoutMs: 100_000, serve: browserRunServer(() => browser),
      onSpawn: (pid, child) => { pids.push(pid); options.onSpawn?.(pid, child); } }) });
  t.after(async () => { scheduler.stop(); await scheduler.idle(); });
  await scheduler.tick();
  const [paused] = listRuns(id);
  assert.equal(paused.outcome, "Paused", paused.report);
  assert.equal(findJob(id).last_status, "Paused");
  assert.equal(scheduler.runInFlight, false, "the scheduler is free");
  assert.equal(ended.length, 1, "so are the browser's tabs");
  assert.throws(() => process.kill(pids[0], 0), "its process has ended");
  assert.equal(notices.length, 1);

  signedIn = true;
  assert.ok(await queueContinue(id, waitingEntry(id).ticket));
  await scheduler.tick();
  const [run] = listRuns(id);
  assert.equal(run.outcome, "Finished", run.report);
  assert.match(run.report, /^This run waited for a sign-in to portal\.example\..*\n\nOrder 1042 is open\.$/);
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  assert.equal(waitingEntry(id), null);
});
