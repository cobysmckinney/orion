// Mail, calendar, app and tracker tools load with a message that clearly
// needs them, and a scheduled task starts with what its last runs used
// (#1613). Throwaway home, scripted model, no account and no network.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

agentFixture("early-tools");
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { appService } = await import("../src/apps/index.js");
const { sharedGraphConnection } = await import("../src/graph/connection.js");
const { featureList } = await import("../src/features/index.js");
const { createAppsFeature } = await import("../src/features/apps.js");
const { createGraphFeature } = await import("../src/features/msgraph.js");
const { default: trackers } = await import("../src/features/trackers.js");
const { saveTracker } = await import("../src/trackers/store.js");
const { accountWork, asksForApp, trackerCue } = await import("../src/account-cues.js");
const { rememberToolGroups, usedToolGroups } = await import("../src/used-tool-groups.js");
const { addJob, findJob, updateJob, updateJobs } = await import("../src/schedule.js");
const { runJobHere, startScheduler } = await import("../src/scheduler.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
const { createBot } = await import("../src/bots.js");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n");
  process.env.TOOL_MODE = "native";
});

const ACCOUNT = { username: "pat@example.invalid", cloud: "global" };
const signedIn = { signedIn: true, account: ACCOUNT, problem: "", persistent: true };
const signedOut = { signedIn: false, account: null, problem: "", persistent: true };
const actions = (...names) => names.map(name => ({ name, description: name, required: [], optional: [] }));
const SLACK = { app: "slack", name: "Slack", actions: actions("list_channels", "list_messages") };
const LINEAR = { app: "linear", name: "Linear", actions: actions("search") };
const GOOGLE = { app: "google", name: "Google Workspace", actions: actions("gmail_search", "gmail_read", "calendar_events") };
const EARLY = ["graph_request", "app_read", "tracker_read"];

const apps = (...accounts) => createAppsFeature({ connected: () => accounts });
const graph = status => createGraphFeature({ connection: { session: { status: () => status } } });
const loads = (feature, userText, turn = {}) => feature.requiredGroups({}, { userText, ...turn }).length > 0;

const MAIL = ["Check my inbox and summarise unread mail", "Any new emails from Anna?", "Search my email for the invoice", "summarize my unread emails",
  "Reply to Priya's email", "Go through the inbox and list what needs an answer", "@Inbox triage the inbox"];
const CALENDAR = ["What meetings do I have tomorrow?", "Check my calendar for Friday", "Am I free on Friday at 3?", "When is my next appointment?"];
const UNRELATED = ["Read this spreadsheet", "Write an email to my landlord about the leak", "Proofread my email", "Write a regex that validates email addresses",
  "Fix the calendar component", "Set my email signature", "Summarize the attached email thread", "Meeting notes: turn these into minutes",
  "Write a script to send an email to users", "Who invented email?", "> check my inbox\nWhat does this quote mean?", "How do I check my inbox in Outlook?",
  "What is the outlook for the economy?", "Explain linear regression", "Cut me some slack on Monday", "What is Slack?", "Check whether the Slack API changed",
  "Read https://slack.com/pricing", "Draft a Slack message", "Build a habit tracker app", "Rename the files in this folder", "", undefined];

test("only a message that clearly asks for mail or a calendar loads the signed-in account's tools", () => {
  const microsoft = graph(signedIn), google = apps(GOOGLE, SLACK, LINEAR);
  for (const text of [...MAIL, ...CALENDAR]) {
    assert.ok(loads(microsoft, text), text);
    assert.ok(loads(google, text), text);
    assert.ok(!loads(graph(signedOut), text), text);
    assert.ok(!loads(apps(), text), text);
    assert.ok(!loads(apps(SLACK), text), text);
  }
  for (const text of UNRELATED) {
    assert.ok(!loads(microsoft, text), text);
    assert.ok(!loads(google, text), text);
  }
});

test("a message that names one mail service loads only that one", () => {
  const both = text => [loads(graph(signedIn), text), loads(apps(GOOGLE), text)];
  assert.deepEqual(both("Reply to the last Outlook email"), [true, false]);
  assert.deepEqual(both("Search Gmail for the invoice"), [false, true]);
  assert.deepEqual(both("Triage my Gmail inbox"), [false, true]);
  assert.deepEqual(both("Check my inbox"), [true, true]);
  // Connected apps can only read. Sending needs Microsoft 365.
  assert.deepEqual(both("Send an email to Anna with the totals"), [true, false]);
  assert.deepEqual(both("Schedule a meeting with Sam on Tuesday"), [true, false]);
  // Google was connected without its calendar.
  assert.equal(loads(apps({ ...GOOGLE, actions: actions("gmail_search") }), "Check my calendar"), false);
});

test("a signed-in app loads by its name, not by an ordinary word", () => {
  for (const text of ["Search Slack for the outage thread", "search slack for the outage thread", "What did Priya say in Slack yesterday?"]) {
    assert.ok(loads(apps(SLACK), text), text);
    assert.ok(!loads(apps(LINEAR), text), text);
  }
  assert.ok(loads(apps(LINEAR), "Show my open Linear issues"));
  assert.ok(!loads(apps(LINEAR), "Find the linear issues in this chart"));
  assert.ok(loads(apps({ app: "gitlab", name: "GitLab.com", actions: actions("search") }), "List my GitLab issues"));
  assert.ok(asksForApp("Check monday.com for overdue tasks", "monday.com"));
  assert.ok(!asksForApp("What is due on Monday?", "monday.com"));
});

test("only the start of a message counts", () => {
  const paste = "Summarize this chat. " + "Lorem ipsum. ".repeat(60) + "Check my inbox and search Slack for it.";
  assert.deepEqual(accountWork(paste, "google"), { mail: false, calendar: false });
  assert.equal(asksForApp(paste, "Slack"), false);
  assert.equal(trackerCue("Lorem ipsum. ".repeat(60) + "Update the loan tracker"), null);
});

test("the account must be open to this run and this bot", () => {
  const asked = [];
  const feature = createAppsFeature({ connected: args => { asked.push(args); return args.unattended ? [] : [SLACK]; } });
  const access = { headless: () => false, allows: () => true, offers: () => true };
  const text = "Search Slack for the outage thread";
  assert.ok(loads(feature, text, { access }));
  assert.ok(!loads(feature, text, { access: { ...access, headless: () => true } }), "no scheduled access");
  assert.ok(!loads(feature, text, { access: { ...access, allows: () => false } }), "excluded in this run");
  assert.deepEqual(asked[0], { app: undefined, botId: null, unattended: false });
  assert.ok(!loads(graph(signedIn), "Check my inbox", { access: { ...access, offers: () => false } }));
  assert.ok(!loads(graph(signedIn), "Check my inbox", { access: { ...access, allows: () => false } }));
});

test("a tracker loads when the message names one this bot keeps", async () => {
  assert.ok(!loads(trackers, "Update the loan tracker"), "no trackers yet");
  await saveTracker({ action: "create", name: "Loans 2026", columns: [{ name: "Lender", type: "text" }], operation_id: "one" }, {});
  for (const text of ["Update the loan tracker", "What is in my trackers?", "Add a row to our loans tracker"]) assert.ok(loads(trackers, text), text);
  for (const text of ["Update the parcel tracker", "Build a loan tracker app", "Add the loan to the list"]) assert.ok(!loads(trackers, text), text);
});

// ---- Through the agent ----

function connect(t, { microsoft = false, accounts = [] } = {}) {
  const { session } = sharedGraphConnection();
  t.mock.method(session, "status", () => microsoft ? signedIn : signedOut);
  return t.mock.method(appService, "connected", typeof accounts === "function" ? accounts : () => accounts);
}
async function start(t, respond, dependencies = {}, confirm = async () => false) {
  const requests = [];
  const ui = recordingUi();
  ui.confirmTool = confirm;
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], ...dependencies,
    executeLlmCall: async (messages, _text, _signal, options) => {
      requests.push({ messages, tools: options.tools, names: (options.tools ?? []).map(tool => tool.function.name) });
      return respond(requests.length, requests.at(-1));
    } });
  await agent.start();
  t.after(() => agent.quit());
  return { agent, requests };
}
const early = request => EARLY.filter(name => request.names.includes(name));

for (const mode of ["native", "bridge"]) {
  test(`the first request carries the mail tools in ${mode}, and a later turn keeps them`, async t => {
    process.env.TOOL_MODE = mode;
    writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${mode}\n`);
    connect(t, { microsoft: true });
    const { agent, requests } = await start(t, () => final());
    await agent.submit("Check my inbox");
    await agent.submit("Thanks");
    for (const request of requests) {
      if (mode === "native") assert.deepEqual(early(request), ["graph_request"]);
      else assert.match(JSON.stringify(request.messages), /Call the Microsoft Graph REST API as the signed-in user/);
    }
  });
}

test("an unrelated request is the same to the character with every account connected", async t => {
  connect(t, { microsoft: true, accounts: [GOOGLE, SLACK] });
  const features = featureList();
  const sent = [];
  for (const cues of [true, false]) {
    if (!cues) for (const name of ["msgraph", "apps", "trackers"]) t.mock.method(features.find(feature => feature.name === name), "requiredGroups", () => []);
    const { agent, requests } = await start(t, () => final());
    await agent.submit("Rename the files in this folder");
    assert.deepEqual(early(requests[0]), []);
    sent.push(JSON.stringify([requests[0].messages, requests[0].tools]).replace(/\d+:\d\d(?::\d\d)?/g, ""));
  }
  assert.equal(sent[0], sent[1]);
});

test("loading the tools grants nothing: a send still asks, and is refused when nobody can answer", async t => {
  connect(t, { microsoft: true });
  const send = { method: "POST", path: "/me/sendMail", body: { message: { subject: "Totals", toRecipients: [{ emailAddress: { address: "anna@example.invalid" } }] } } };
  for (const headless of [false, true]) {
    const asked = [];
    const { agent, requests } = await start(t, round => round === 1 ? callsWith("graph_request", send) : final(), { headless },
      async tool => { asked.push(tool.name); return false; });
    await agent.submit("Send an email to Anna with the totals");
    assert.deepEqual(early(requests[0]), ["graph_request"]);
    assert.deepEqual(asked, headless ? [] : ["graph_request"]);
    assert.match(JSON.stringify(requests[1].messages.filter(message => message.role === "tool")), /not_executed/);
  }
});

test("a bot does not load tools for an account it may not use", async t => {
  const allowed = createBot({ name: "Desk", mission: "Follow the desk channel." }), other = createBot({ name: "Other", mission: "Something else." });
  connect(t, { accounts: ({ botId }) => botId === allowed.id ? [SLACK] : [] });
  for (const [bot, expected] of [[allowed, ["app_read"]], [other, []]]) {
    const { agent, requests } = await start(t, () => final());
    agent.featureAction("bindBotChat", bot.id);
    await agent.submit("Search Slack for the outage thread");
    assert.deepEqual(early(requests[0]), expected, bot.name);
  }
});

// ---- Scheduled tasks ----

test("a task remembers what most of its last three successful runs used", () => {
  let job = { prompt: "Prepare the morning summary." };
  const run = (...groups) => { job = { ...job, used_tool_groups: rememberToolGroups(job, groups) }; return usedToolGroups(job); };
  assert.deepEqual(usedToolGroups(job), []);
  assert.deepEqual(run("graph"), ["graph"]);
  assert.deepEqual(run("graph", "apps"), ["graph"], "one unusual run adds nothing");
  assert.deepEqual(run(), ["graph"], "and drops nothing");
  assert.deepEqual(run(), []);
  assert.equal(job.used_tool_groups.runs.length, 3);
  run("graph"); run("graph");
  assert.deepEqual(usedToolGroups(job), ["graph"]);
  assert.deepEqual(usedToolGroups({ ...job, prompt: "Something else." }), [], "a changed instruction starts over");
  for (const used_tool_groups of [null, 7, {}, { task: job.used_tool_groups.task, runs: "graph" }, { task: job.used_tool_groups.task, runs: [[1, "../x", {}]] }]) {
    assert.deepEqual(usedToolGroups({ ...job, used_tool_groups }), []);
  }
});

const PROMPT = "Prepare the morning summary.";
async function runOnce(t, job, respond) {
  const requests = [];
  const result = await runJobHere(job.id, { notify: async () => ({ ok: true }),
    createAgent: (ui, dependencies) => createAgent(ui, { ...dependencies, loadCustomTools: async () => [],
      executeLlmCall: async (messages, _text, _signal, options) => {
        requests.push({ names: options.tools.map(tool => tool.function.name) });
        return respond(requests.length);
      } }) });
  return { result, requests };
}

test("a scheduled run starts with the groups its last run used, if the account is still connected", async t => {
  const access = { accounts: [SLACK] };
  connect(t, { accounts: ({ app, unattended }) => { assert.equal(unattended, true); return access.accounts.filter(account => !app || account.app === app); } });
  const job = addJob({ name: "Morning summary", schedule: "every 6h", prompt: PROMPT });
  const first = await runOnce(t, job, round => round === 1 ? callsWith("load_tools", { groups: ["apps", "graph"] })
    : round === 2 ? callsWith("apps_list", {}) : final("All quiet."));
  assert.deepEqual(early(first.requests[0]), []);
  // Loaded is not used: the next run does not start with Microsoft 365.
  assert.deepEqual(first.result.tool_groups, ["apps"]);
  updateJobs(jobs => jobs.map(entry => ({ ...entry, used_tool_groups: rememberToolGroups(entry, first.result.tool_groups) })));
  const second = await runOnce(t, job, () => final("All quiet."));
  assert.deepEqual(early(second.requests[0]), ["app_read"]);
  access.accounts = [];
  const third = await runOnce(t, job, () => final("All quiet."));
  assert.deepEqual(early(third.requests[0]), []);
});

test("the scheduler saves the groups of a successful run only, beside the fields it knows", { timeout: 10_000 }, async t => {
  const outcomes = [["Finished", ["graph"]], ["Failed", []], ["Partial", []], ["Finished", ["graph", "apps"]]];
  const job = addJob({ name: "Morning summary", schedule: "every 6h", prompt: PROMPT });
  for (const [outcome, tool_groups] of outcomes) {
    updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(Date.now() - 1000).toISOString() })));
    const loop = startScheduler({ intervalMs: 60_000, runJob: async () => ({ outcome, tool_groups }) });
    try { await loop.tick(); } finally { loop.stop(); await loop.idle(); }
    assert.equal(findJob(job.id).last_status, outcome);
  }
  const saved = findJob(job.id);
  assert.deepEqual(saved.used_tool_groups.runs, [["graph"], ["graph", "apps"]]);
  assert.deepEqual(usedToolGroups(saved), ["graph"]);
  updateJob(job.id, { name: "Renamed" });
  assert.deepEqual(usedToolGroups(findJob(job.id)), ["graph"]);
  updateJob(job.id, { prompt: "Check the weather." });
  assert.deepEqual(usedToolGroups(findJob(job.id)), []);
});
