// The desktop renderer's approval card, message box and sidebar, rendered
// with the data the website demo replays from the real app (#744). Clicks
// and keys are the desktop smoke test's (npm run test:desktop); this checks
// what each component shows for a given state, and that model text stays text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { markup, play } from "./fixtures/renderer-components.js";
import { SCENARIOS } from "../site/demo/scenarios.js";

const { PromptCard } = await import("../src/desktop/renderer/ApprovalCard.jsx");
const { Composer } = await import("../src/desktop/renderer/Composer.jsx");
const { DictationSetup } = await import("../src/desktop/renderer/Dictation.jsx");
const { Turn } = await import("../src/desktop/renderer/Turn.jsx");
const { ProvidersSettings, CheckResult, ServiceChoice } = await import("../src/desktop/renderer/ProvidersSettings.jsx");
const { ANSWER_PLACEHOLDER } = await import("../src/approval-wording.js");
const { Sidebar } = await import("../src/desktop/renderer/Sidebar.jsx");
const { ConversationActions } = await import("../src/desktop/renderer/ChatMenu.jsx");
const { DEFAULT_MISSION } = await import("../src/desktop/renderer/bot-editor.js");
const { PreferencesContext } = await import("../src/desktop/renderer/ui.jsx");
const { botForShortcut, botForSummary, botRoster, groupedRoster } = await import("../src/desktop/renderer/bots-view.js");
const { BotPanel } = await import("../src/desktop/renderer/BotPanel.jsx");
const { ChatActionsContext } = await import("../src/desktop/renderer/chat-actions.js");
const { RunControls, ScheduleFooter } = await import("../src/desktop/renderer/ScheduleParts.jsx");
const { ReviewPage } = await import("../src/desktop/renderer/ReviewPage.jsx");
const { waitingNow } = await import("../src/desktop/renderer/waiting-now.js");

const NOOP = () => {};

test("open conversations stay scoped and find drafts and pending files before a first message", async () => {
  const { OpenConversations, openConversations } = await import("../src/desktop/renderer/OpenConversations.jsx");
  const list = [
    { id: "blank", directory: "/Work & reports" },
    { id: "file", hasDraft: true },
    { id: "tab", settled: true, hasTabs: true },
    { id: "done", settled: true },
    { id: "input", status: "awaiting_approval" },
    { id: "return", settled: true },
    { id: "bot", botId: "aabbccdd" },
  ];
  const profiles = [{ id: "main", name: "Gizmo" }, { id: "aabbccdd", name: "Inbox" }];
  const drafts = { file: { text: "", staging: {} }, return: { failedCount: 1 }, bot: { text: "<b>Private note</b>" } };
  function rowsFor(scope, query = "") {
    return openConversations(list, profiles, id => drafts[id], scope, query);
  }
  const rows = rowsFor("main");
  assert.deepEqual(rows.map(row => row.chat.id), ["input", "file", "return", "blank", "tab"]);
  assert.deepEqual(rowsFor("main", "private"), []);
  assert.deepEqual(rowsFor("all", "private note").map(row => row.chat.id), ["bot"]);
  const show = rows => markup(OpenConversations, { rows, list, handlers: {}, onClosed: NOOP });
  const main = show(rows);
  assert.match(main, /Needs approval/);
  assert.match(main, /Adding files/);
  assert.match(main, /Unsent message/);
  assert.match(main, /Tabs open/);
  assert.match(main, /Work &amp; reports/);
  assert.equal(main.match(/aria-label="Close conversation/g).length, 2);
  assert.doesNotMatch(main, /Private note/);
  assert.match(show(rowsFor("aabbccdd")), /&lt;b&gt;Private note&lt;\/b&gt;/);
});
const cleanup = SCENARIOS.find((item) => item.id === "cleanup").request;
// The recorded run that stops at a risky command, played up to its approval.
const waiting = await play(cleanup);
const prompt = waiting.store.chats[waiting.chatId].prompt;

test("the app, crash page and first-run welcome all identify Gizmo", async () => {
  for (const page of ["index", "crashed"]) {
    const html = readFileSync(new URL(`../src/desktop/${page}.html`, import.meta.url), "utf8");
    assert.match(html, /<title>Gizmo<\/title>/);
    assert.doesNotMatch(html, /\bOrion\b/);
  }
  const { FirstRun } = await import("../src/desktop/renderer/FirstRun.jsx");
  assert.match(markup(FirstRun), /<h1 id="first-run-title"[^>]*>Welcome to Gizmo<\/h1>/);
});

test("the idle preview explains global pauses, per-bot choices and separate document access", async () => {
  const { botChoice, AutomaticWorkSettings } = await import("../src/desktop/renderer/AutomaticWork.jsx");
  const both = { automaticChoiceMade: true, automaticFollowUps: true, automaticActions: true };
  const planner = { id: "bb1aa234", enabled: true, drafts: true, assignment: true, folder: { scope: "documents" } };
  const view = (options, bot = {}, pause = "") => botChoice({ ...planner, ...bot }, { ...both, ...options }, pause);
  assert.equal(botChoice(planner, {}, "").mode, "Quiet");
  for (const stopped of [view({ automaticFollowUps: false }), view({ mutedFollowUps: [planner.id] }),
    view({}, { enabled: false }), view({}, {}, "Paused by your administrator.")]) {
    assert.equal(stopped.mode, "Quiet");
    assert.match(stopped.why, /folder watch is paused/);
    assert.ok(!stopped.names && !stopped.documents);
  }
  for (const suggestions of [view({ automaticActions: false }), view({ mutedActions: [planner.id] }),
    view({}, { restricted: true }), view({}, { drafts: false, assignment: false })]) {
    assert.equal(suggestions.mode, "Suggestions");
    assert.ok(suggestions.names && !suggestions.documents);
    assert.match(suggestions.why, /Only new filenames/);
  }
  for (const bot of [{ quiet: true }, { quiet: true, enabled: false }]) {
    assert.equal(view({}, bot).mode, "Quiet");
    assert.match(view({}, bot).why, /^Follow-ups are off\. Allow them in Activity\./);
  }
  assert.match(view({}, { starter: true, enabled: false }).why, /^Follow-ups are off\. The briefing has its own schedule\./);
  assert.equal(view({}).mode, "Suggestions and private work");
  assert.match(view({}).why, /drafts.*assignment.*document contents/);
  assert.equal(view({}).documents, true);
  assert.match(view({}, { assignment: false, assignmentBlock: "scheduled" }).why, /Activity.*Only new filenames/);
  const admin = markup(AutomaticWorkSettings, { values: { runsDisabled: true }, preferences: both, onPreferences: NOOP });
  assert.match(admin, /Paused by your administrator/);
  assert.match(admin, /id="idle-private"[^>]*disabled=""/);
});

test("Needs review explains only available actions and shows expired groups without a dead report link", () => {
  const page = (items, extra) => markup(ReviewPage, { handlers: {}, review: { data: { items }, ...extra } });
  const empty = page([]);
  assert.match(empty, /You’re caught up/);
  assert.doesNotMatch(empty, /0 runs|Review in chat|Mark reviewed|latest 50|Scheduled runs|review-list/);
  const pending = waitingNow([{ id: "a", status: "awaiting_approval", promptKind: "confirm", promptSince: Date.now() }]);
  const live = page([], { waiting: pending });
  assert.match(live, /Waiting now[^]*<strong>Gizmo<\/strong>[^]*Needs approval[^]*Open chat/);
  assert.doesNotMatch(live, /caught up|Review in chat|Mark reviewed|latest 50/);
  const item = { id: "main/task/run", owner: "main", bot: pending[0].bot, task: "Digest", started: "2026-12-07T08:00:00.000Z", outcome: "Blocked" };
  const saved = page([item]);
  assert.match(saved, /Review in chat drafts a follow-up[^]*View report[^]*Mark reviewed/);
  const expired = page([{ ...item, expired: true, count: 4 }]);
  assert.match(expired, /4 runs[^]*4 earlier issues[^]*reports have expired[^]*Mark 4 reviewed/);
  assert.match(expired, /latest 50 reports[^]*latest 25 issues/);
  assert.doesNotMatch(expired, /Review in chat|View report|No written report/);
});

test("the live and finished reply names the processing provider as text", () => {
  const chat = waiting.store.chats[waiting.chatId];
  const entries = chat.entries.filter(entry => entry.turnId === chat.currentTurn);
  const show = (fields) => markup(Turn, { entries, turn: { ...chat.turns[chat.currentTurn], ...fields }, phase: "Working" });
  assert.match(show({ provider: "Primary" }), /class="turn-provider">via Primary</);
  assert.match(show({ provider: "Backup <team>", finishedAt: Date.now() }), /class="turn-provider">via Backup &lt;team&gt;</);
  assert.doesNotMatch(show({ provider: "" }), /turn-provider/);
});

test("the service picker keeps a saved Azure provider editable without offering it in setup", async () => {
  const { FIRST_RUN_SERVICES } = await import("../src/desktop/renderer/first-run-view.js");
  const { presetForProvider, serviceMenu } = await import("../src/provider-presets.js");
  const service = presetForProvider({ apiUrl: "https://team.openai.azure.com/openai/v1" });
  const edit = markup(ServiceChoice, { id: "provider-service", formatId: "provider-service-format", label: "Service",
    options: serviceMenu(service), service, onChoose: NOOP });
  assert.match(edit, /value="azure" selected="">Azure OpenAI/);
  assert.doesNotMatch(edit, /value="codex"|API format/);
  const setup = markup(ServiceChoice, { id: "first-run-service", formatId: "first-run-format", label: "AI service",
    options: FIRST_RUN_SERVICES, service: "google-other", onChoose: NOOP });
  assert.doesNotMatch(setup, /value="azure"/);
  assert.match(setup, /value="other" selected="">Other[^]*value="codex"/);
  assert.match(setup, /id="first-run-format"[^]*value="google" selected="">Google-compatible/);
});

test("reply actions offer one task review and an original-only preview keeps user text inactive", async () => {
  const { MessageActions } = await import("../src/desktop/renderer/Message.jsx");
  const { WorkflowEditor } = await import("../src/desktop/renderer/WorkflowEditor.jsx");
  const request = { text: "Summarize <b>orders</b>\n\n📎 orders.csv\nPrivate attachment body" };
  const actions = markup(MessageActions, { request, text: "The report is ready." });
  assert.equal(actions.match(/Reuse this task/g)?.length, 1);
  assert.match(actions, /aria-haspopup="dialog"[^>]*>[^]*Reuse this task/);
  assert.doesNotMatch(actions, /Save workflow|Repeat on a schedule|Draft a skill|role="menu"/);
  assert.doesNotMatch(markup(MessageActions, { text: "Notice" }), /Reuse this task/);
  const fallback = markup(WorkflowEditor, { request });
  assert.match(fallback, /aria-label="Reuse this task"/);
  assert.match(fallback, /Original request only[^]*Summarize &lt;b&gt;orders&lt;\/b&gt;/);
  assert.match(fallback, /Draft skill[^]*Schedule[^]*Create a specialist/);
  assert.match(fallback, /Cancel[^]*Choose schedule/);
  assert.doesNotMatch(fallback, /<b>|orders\.csv|Private attachment|<textarea|Edit details|Save skill/);
});

test("provider checks show discovery as neutral and offer a recovery action for the failed step", () => {
  const listed = { reachable: true, auth: "ok", models: ["missing"], message: "Models listed" };
  const show = (check) => markup(CheckResult, { check: { ...listed, ...check } });
  assert.doesNotMatch(show({}), /form-ok|form-error/);
  const missing = show({ kind: "model_not_found", model: "missing", message: "Unavailable" });
  assert.match(missing, /form-error.*role="alert".*Unavailable.*Change model/);
  assert.doesNotMatch(missing, /form-ok/);
  const setup = markup(CheckResult, { setup: true, check: { ...listed, kind: "model_not_found", model: "missing" } });
  assert.match(setup, /This model is unavailable\. Choose another\./);
  assert.doesNotMatch(setup, /Models listed/);
  assert.match(show({ kind: "authentication", auth: "rejected" }), /Edit key/);
  assert.match(show({ reachable: false }), /Check service/);
  assert.match(show({ generation: "pass", nativeTools: "fail", model: "m1", toolMode: "bridge" }), /form-ok/);
});

test("settings separate a named backup at quota from broad load balancing", () => {
  const provider = (id, toolMode = "bridge") => ({ id, name: id.toUpperCase(), kind: "api", apiUrl: `https://${id}.invalid/v1`, toolMode, keyConfigured: true, models: ["m"] });
  const providers = [provider("one"), provider("two"), provider("other", "native")];
  const show = (enabled = false) => markup(ProvidersSettings, { view: { active: "one", model: "m", balance: { enabled, providers: [] }, providers } });
  const settings = show();
  const choices = settings.split('id="provider-fallback-one"')[1].split("</select>")[0];
  assert.match(choices, /selected="">Only use this provider/);
  assert.match(choices, /Use TWO/);
  assert.doesNotMatch(choices, /Use ONE|Use OTHER/);
  assert.match(settings, /Load balance across API providers/);
  providers[0].quotaFallbackId = "two";
  assert.match(show(), /value="two" selected="">Use TWO/);
  providers[0].quotaFallbackReady = false;
  assert.match(show(), /No backup available for m/);
  providers.push({ ...provider("second"), name: "TWO" });
  assert.match(show(), /Use TWO · https:\/\/two.invalid/);
  assert.doesNotMatch(show(true), /id="provider-fallback-one"/);
  assert.match(show(true), /overrides each API provider/);
});

test("task rows distinguish scheduled bot instructions, named tasks and health checks", async () => {
  const { ScheduleRow } = await import("../src/desktop/renderer/ScheduleRow.jsx");
  const row = (type, item) => markup(ScheduleRow, { entry: { type, item: { id: "job", enabled: true, schedule: "every 2h", ...item } } });
  assert.match(row("bot", { name: "Scout" }), /Run bot instructions[^]*Every 2 hours/);
  const task = row("task", { name: "Digest" });
  assert.match(task, /Digest[^]*Every 2 hours/);
  assert.doesNotMatch(task, /Health check|Run bot instructions/);
  assert.match(row("task", { name: "Disk", kind: "health" }), /Disk[^]*Health check/);
});

test("the shared schedule controls keep mission timing, run reports and administrator limits distinct", () => {
  const bot = { id: "bot", name: "Scout", enabled: true, schedule: "every 10m", lastStatus: "running", workspace: "team", recentRuns: [] };
  const job = { id: "task", name: "Digest", enabled: false, runs: 2, lastSession: "previous", lastReport: "Some **results**" };
  const controls = props => markup(RunControls, { item: props.bot ?? props.job, onEdit: NOOP }) + markup(ScheduleFooter, props);
  const running = controls({ bot });
  assert.match(running, /No reports yet/);
  assert.doesNotMatch(running, /Delete bot|Delete task/, "removing a mission schedule must keep the bot");
  assert.match(running, /<button [^>]*disabled=""[^>]*><svg[^]*? Run once in background<\/button>/);
  assert.match(running, /title="Pause schedule"><input type="checkbox" aria-label="Schedule for Scout" aria-description="Resume sets the next run\. Missed runs don’t queue up\." checked=""/);
  assert.match(running, /aria-label="Edit Scout"[^]*>Remove schedule<\/button>/);
  const task = controls({ job });
  assert.match(task, /<div class="report"><div class="message-content /, "a task with no run list still offers its saved report");
  assert.match(task, /title="Resume schedule"><input type="checkbox" aria-label="Schedule for Digest"\/>/);
  assert.match(task, /aria-label="Edit Digest"[^]*>Open last run<\/button>/);
  assert.doesNotMatch(task, /Teach bot| Message<\/button>/);
  assert.match(task, /Delete task/);
  for (const type of ["bot", "job"]) {
    const limited = controls({ [type]: { ...job, runsDisabled: true, recentRuns: [{ outcome: "Finished" }] } });
    assert.match(limited, /Recent reports[^]*>Finished</);
    assert.doesNotMatch(limited, /Run once in background|class="report"/);
    assert.match(limited, /title="Resume schedule"><input type="checkbox" disabled="" aria-label="Schedule for Digest"/);
  }
});

test("a required approval shows sharing recipients without expanding Details and defaults to Deny", () => {
  const html = markup(PromptCard, { prompt: { id: 4, kind: "confirm", tool: "graph_request", reviewRequired: true,
    label: "Microsoft 365\nRecipients: reviewer@example.invalid\nName: <quarterly>.xlsx", allowAlways: true,
    effect: { kind: "share", what: "Share a file with other people", where: "OneDrive", undo: "Partly", undoable: "unknown" } },
    onAnswer: NOOP });
  const beforeDetails = html.split('<details class="approval-more">')[0];
  assert.match(beforeDetails, /aria-details="prompt-label"/);
  assert.match(beforeDetails, /Recipients: reviewer@example.invalid/);
  assert.match(beforeDetails, /&lt;quarterly&gt;\.xlsx/);
  assert.match(html, /id="cancel" type="button" class="primary-button"/);
  assert.doesNotMatch(html, /id="always"/);
});

test("a risky command's approval shows why, the exact command, and puts Deny first", () => {
  assert.equal(prompt?.kind, "confirm", "the recorded run asks before deleting");
  const html = markup(PromptCard, { prompt, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<section id="prompt"[^>]* class="prompt-card approval approval-risky"[^>]* data-kind="confirm" role="alertdialog"/);
  assert.equal(prompt.effect.includesContents, true);
  assert.match(html, /and everything in them \(3 found\)/);
  assert.match(html, /Cannot be undone: deleted files skip the Recycle Bin/);
  assert.doesNotMatch(html, /Deletes files recursively|a recursive delete can remove whole folder trees/);
  assert.match(html, /<pre id="prompt-label" class="prompt-details" tabindex="0" role="group" aria-label="Exact command">[^<]*Remove-Item -Recurse -Force/);
  // "Don't allow" is the primary button; "Allow once" is the danger one and waits before it takes a click.
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Don&#x27;t allow<\/button>/);
  assert.match(html, /<button id="confirm" type="button" class="danger-button" aria-disabled="true">Allow once<\/button>/);
  // Broader scopes are never granted in the first step.
  assert.equal(prompt.allowBot, true);
  assert.match(html, /<button id="always"[^>]* aria-haspopup="dialog"[^>]*>Allow for longer…<\/button>/);
  assert.doesNotMatch(html, /Always allow for all bots/);
  assert.doesNotMatch(html, /skips this prompt from now on/, "the long sentence moved into the step");
});

test("a prompt without a structured effect still explains the recursive deletion risk", () => {
  const html = markup(PromptCard, { prompt: { ...prompt, effect: undefined }, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<strong>Deletes files recursively<\/strong>/);
  assert.match(html, /a recursive delete can remove whole folder trees/);
  assert.match(html, /Remove-Item -Recurse -Force/);
});

const described = { ...prompt, id: 95, reason: "You asked to clear out last year's builds." };

test("a described approval leads with What, Where, Undo and Why, and keeps the exact command in view when risky", () => {
  const html = markup(PromptCard, { prompt: described, onAnswer: NOOP, onCredential: NOOP });
  assert.match(html, /<h2 id="prompt-title">Gizmo wants to delete files<\/h2>/, "the headline is Gizmo's, not the model's");
  assert.match(html, /<dl id="approval-effect" class="approval-effect" aria-label="What will happen"><dt>What<\/dt><dd>Delete every item matching &quot;2024-\*&quot; and everything in them \(3 found\)<\/dd><dt>Where<\/dt><dd>C:\\Users\\alex\\builds<\/dd><dt>Undo<\/dt><dd class="undo-no">Cannot be undone: deleted files skip the Recycle Bin<\/dd><dt>Why<\/dt><dd class="approval-why">&quot;You asked to clear out last year&#x27;s builds.&quot;<small>Gizmo&#x27;s own explanation<\/small><\/dd><\/dl>/);
  assert.match(html, /<div class="approval-exact"><div class="approval-exact-label">Exact command<\/div><pre id="prompt-label" class="prompt-details" tabindex="0" role="group" aria-label="Exact command">[^<]*Remove-Item -Recurse -Force/);
  assert.match(html, /<button id="cancel" type="button" class="primary-button">Don&#x27;t allow<\/button>/, "Deny still has the focus on risky prompts");
  assert.match(html, /aria-disabled="true">Allow once<\/button>/, "and Allow once still waits out the arming delay");
  assert.doesNotMatch(html, /<code class="prompt-tool">/, "the tool's name is under Details");
  assert.match(html, /<details class="approval-more"><summary>Details<\/summary><p>Tool: <code>run_shell<\/code><\/p><\/details>/);

  // A routine change: the request goes under Details.
  const routine = markup(PromptCard, { prompt: { id: 96, kind: "confirm", tool: "edit_file", label: "edit_file: notes.txt\n+ hello", allowAlways: true, alwaysScope: "edits in C:\\work",
    effect: { kind: "create_file", what: 'Create the file "notes.txt"', where: "C:\\work", undo: "Can be undone: delete the file", undoable: "yes" } }, onAnswer: NOOP });
  assert.match(routine, /<h2 id="prompt-title">Gizmo wants to create a file<\/h2>/);
  assert.doesNotMatch(routine, /class="approval-exact"/);
  assert.match(routine, /<details class="approval-more"><summary>Details<\/summary><div class="approval-exact-label">Exact request<\/div><pre id="prompt-label" class="prompt-details" tabindex="0" role="group" aria-label="Exact request">edit_file: notes.txt/);
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Don&#x27;t allow<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Allow once<\/button>/);

  // Model text in a described card is still text.
  const hostile = '<img src=x onerror="alert(1)">';
  const tricked = markup(PromptCard, { prompt: { ...described, id: 97, reason: hostile, effect: { ...described.effect, what: hostile, where: hostile } }, onAnswer: NOOP });
  assert.doesNotMatch(tricked, /<img/);
});

test("only a free-form question pairs suggestions with a typed answer", () => {
  const card = (kind, fields) => markup(PromptCard, { prompt: { id: 1, kind, items: [{ key: 2, label: "Tomorrow" }], ...fields }, onAnswer: NOOP });
  const question = card("question");
  const choice = card("choice");
  assert.match(question, /<h2 id="prompt-title">Gizmo asks<\/h2>/);
  assert.match(choice, /<h2 id="prompt-title">Gizmo needs an answer<\/h2>/);
  for (const html of [question, choice]) assert.match(html, /class="choice" aria-disabled="true">Tomorrow/);
  assert.match(question, /maxLength="10000".*Or type your own answer/);
  assert.match(question, />Skip<.*disabled="">Answer</);
  assert.doesNotMatch(question, /aria-describedby=|id="prompt-label"/, "no reference to an absent question");
  for (const items of [[], [{ key: 2, label: "Tomorrow" }]]) {
    const labeled = card("question", { label: "Which day?", items });
    assert.match(labeled, /<p id="prompt-label"[^>]*>Which day\?<\/p>/);
    assert.match(labeled, /<input id="prompt-input"[^>]*aria-label="Your answer"/);
    assert.match(labeled, /<input id="prompt-input"[^>]*aria-describedby="prompt-label"/);
  }
  for (const kind of ["input", "editor"]) {
    const setup = card(kind, { label: "File name" });
    assert.match(setup, /id="prompt-input"[^>]*aria-label="File name"/);
    assert.doesNotMatch(setup, /aria-describedby=/, "the setup field's name already says what to enter");
  }
  assert.doesNotMatch(choice, /prompt-input|type="submit"/);
  const input = card("input", { secret: true });
  assert.match(input, /type="password"/);
  assert.doesNotMatch(input, /Tomorrow/);
  assert.match(card("editor", { initial: "Draft" }), /<textarea[^>]*maxLength="100000"[^>]*>Draft<\/textarea>.*>Save</);
});

test("only the original ordinary question gets a partial answer on remount", () => {
  const draft = { id: 4, text: "Half an answer" };
  const card = fields => markup(PromptCard, { prompt: { id: 4, kind: "question", ...fields }, draft, onDraft: NOOP, onAnswer: NOOP });
  assert.match(card({}), /id="prompt-input"[^>]+value="Half an answer"/);
  for (const fields of [{ id: 5 }, { secret: true }, { sensitive: true }, { kind: "credential" },
    { kind: "input", secret: true }, { kind: "editor" }, { kind: "choice" }, { kind: "confirm" }]) {
    assert.doesNotMatch(card(fields), /Half an answer/);
  }
});

test("an approval, a question and a credential request show the model's words as text, never as markup", () => {
  const hostile = '<img src=x onerror="alert(1)"><b>bold</b>';
  const approval = { ...prompt, id: 91, title: hostile, label: `$ echo ${hostile}`, description: hostile, risk: null, allowAlways: false };
  const question = { id: 92, kind: "choice", title: hostile, label: hostile, items: [{ key: "a", label: hostile }] };
  const credential = { id: 93, kind: "credential", title: hostile, label: hostile, host: "srv01" };
  for (const card of [approval, question, credential]) {
    const html = markup(PromptCard, { prompt: card, onAnswer: NOOP, onCredential: NOOP });
    assert.doesNotMatch(html, /<img|<b>/, card.kind);
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, card.kind);
  }
  // A routine approval Gizmo cannot describe keeps its description: Allow once is the primary button.
  const routine = markup(PromptCard, { prompt: { id: 94, kind: "confirm", title: "Allow this action?", label: "Write notes.txt", tool: "write_file" }, onAnswer: NOOP });
  assert.match(routine, /<h2 id="prompt-title">Allow this action\?<\/h2>/);
  assert.match(routine, /<code class="prompt-tool">write_file<\/code>/);
  assert.match(routine, /<button id="cancel" type="button" class="outline-button">Don&#x27;t allow<\/button>/);
  assert.match(routine, /class="primary-button" aria-disabled="true">Allow once<\/button>/);
  // The password field never starts filled.
  const login = markup(PromptCard, { prompt: credential, onAnswer: NOOP, onCredential: NOOP });
  assert.match(login, /<input id="credential-password" type="password" maxLength="1024" autoComplete="new-password" value=""\/>/);
});

test("a specialist keeps its chat's model picker while its profile loads or is unavailable", () => {
  const providers = { active: "p", model: "default", providers: [{ id: "p", modelCount: 2 }] };
  const selection = { providerId: "p", model: "this-chat" };
  for (const error of [null, new Error("offline")]) {
    const bot = botForSummary({ botId: "assistant" }, null, error);
    const html = markup(ChatActionsContext.Provider, { value: {}, children: createElement(BotPanel, { bot, providers, selection }) });
    assert.match(html, /class="model-name">this-chat</);
    assert.ok(html.includes(bot.profileStatus));
    assert.doesNotMatch(html, /bot-panel-tabs|Set up a schedule/);
  }
});

test("Dictation shows saved files and offers partial removal only in Settings when the download has stopped", () => {
  const model = { name: "Test model", size: 663_000_000, license: "Test license" };
  const setup = (overrides, onRemove = NOOP) => markup(DictationSetup, {
    view: { model, phase: "idle", installed: false, retainedBytes: 0, ...overrides }, onRemove,
  });
  assert.match(setup({}), /Download \(663 MB\)/);
  assert.doesNotMatch(setup({}), /Resume|Remove|Ready/);
  for (const retainedBytes of [654_000_000, model.size]) {
    const partial = setup({ retainedBytes });
    assert.match(partial, new RegExp(`${retainedBytes / 1_000_000} MB saved`));
    assert.match(partial, /Resume download.*Remove partial download/);
    assert.doesNotMatch(partial, /Ready|Remove the model/);
  }
  const failed = setup({ phase: "error", error: "Interrupted", retainedBytes: 1_000_000 });
  assert.match(failed, /Interrupted/);
  assert.match(failed, /Resume download.*Remove partial download/);
  const offer = setup({ retainedBytes: model.size }, null);
  assert.match(offer, /Resume download/);
  assert.doesNotMatch(offer, /Remove|Ready/);
  const downloading = setup({ retainedBytes: model.size, phase: "downloading" });
  assert.match(downloading, /Cancel/);
  assert.doesNotMatch(downloading, /Resume|Remove|Ready/);
  const installed = setup({ installed: true, retainedBytes: model.size });
  assert.match(installed, /Ready.*Remove the model/);
  assert.doesNotMatch(installed, /Resume|Remove partial download/);
});

test("the message box: Send when idle, Follow up while a task runs, closed while a question waits (#749)", () => {
  const base = { chatId: waiting.chatId, commands: [], onDraft: NOOP, onSubmit: NOOP, onUpdate: NOOP, onSide: NOOP, onStop: NOOP, onError: NOOP,
    mode: "ask", onMode: NOOP };
  const idle = markup(Composer, { ...base, busy: false, waiting: false });
  assert.match(idle, /<message-input id="input" role="textbox" aria-multiline="true" contentEditable="plaintext-only"[^>]* aria-label="Message Gizmo"[^>]* aria-placeholder="Message Gizmo…"/);
  assert.match(idle, /<button id="send" class="send-button" type="submit" aria-label="Send message" disabled="">/, "nothing typed: Send waits");
  assert.match(idle, /<button id="update-task"[^>]* hidden=""/);
  // Attach and Rules have names that don't rely on tooltips. The model
  // picker belongs to bot details, even when there is room beside Send.
  assert.match(idle, /<div class="composer-tools">/);
  assert.match(idle, /<button id="attach" type="button" class="icon-button" aria-haspopup="menu" aria-expanded="false" aria-label="Attach files or work in a folder"/);
  assert.match(idle, /<button id="mode-chip" type="button"[^>]*>.*Review rules/);
  assert.doesNotMatch(idle, /Asks first|Plans first/);
  assert.doesNotMatch(idle, /folder-chip/, "no folder chip until a folder is chosen");
  const inFolder = markup(Composer, { ...base, busy: false, waiting: false, folder: { ready: true, onPick: NOOP, onClear: NOOP, directory: "C:\\Users\\Ana\\Reports" } });
  assert.match(inFolder, /<span class="folder-chip"[^>]*>[^]*?<span class="folder-name">Reports<\/span><button id="folder-clear"[^>]* aria-label="Stop working in C:\\Users\\Ana\\Reports"/);
  assert.match(idle, /<div class="composer-actions hstack"><button id="send"/, "only Send without dictation");
  assert.doesNotMatch(idle, /model-trigger|model-picker/);
  const done = markup(Composer, { ...base, busy: false, waiting: false, done: true });
  assert.match(done, /placeholder="Message Gizmo to continue…"/);

  const busy = markup(Composer, { ...base, busy: true, waiting: false, conversationId: "live", mode: "auto" });
  assert.match(busy, /class="composer-actions hstack has-follow-up"/);
  assert.match(busy, /<button id="update-task"[^>]*>Follow up<\/button>/);
  assert.match(busy, /aria-label="Follow up on the running task"/);
  assert.match(busy, /placeholder="Add instructions to the current task…"/);
  assert.match(busy, /aria-pressed="true">Update current task<\/button>/);
  assert.match(busy, /aria-pressed="false">Queue next task<\/button>/);
  assert.match(busy, /aria-pressed="false">Ask a side question<\/button>/);
  assert.match(busy, /<button id="send"[^>]* hidden=""/);
  // Queued files are allowed. The running task's folder is still locked.
  assert.doesNotMatch(busy, /<button id="attach"[^>]* disabled=""/);
  const composerSource = readFileSync(new URL("../src/desktop/renderer/Composer.jsx", import.meta.url), "utf8");
  assert.match(composerSource, /<MenuItem id="attach-files"[^>]* disabled={filesLocked}/);
  assert.match(composerSource, /const filesLocked = blocked \|\| busy && !conversationId/);
  assert.match(composerSource, /<MenuItem id="folder-pick"[^>]* disabled={locked}/);
  assert.ok(composerSource.includes("<AttachMenu folder={folder} locked={waiting || busy || hasQueue}"));

  // A card waits (#742, board M3): no Send and no Follow up, and the box says where to answer.
  const asking = markup(Composer, { ...base, busy: true, waiting: true, answering: true });
  assert.match(asking, new RegExp(`<message-input id="input"[^>]* contentEditable="false" tabIndex="-1" aria-disabled="true"[^>]* aria-placeholder="${ANSWER_PLACEHOLDER}"`));
  assert.equal(ANSWER_PLACEHOLDER, "Answer the request above");
  assert.match(asking, /<button id="send"[^>]* hidden=""/);
  assert.match(asking, /<button id="update-task"[^>]* hidden=""/);
  const waitingForReply = { ...base, busy: true, waiting: true, answering: true, conversationId: "live" };
  const beforeChoice = markup(Composer, waitingForReply);
  assert.match(beforeChoice, /aria-pressed="false">Queue next task<\/button>/);
  assert.match(beforeChoice, /aria-disabled="true"[^>]* aria-placeholder="Answer the request above"/);
  const queued = markup(Composer, { ...waitingForReply, saved: { mode: "queue", text: "A different task" } });
  assert.match(queued, /aria-pressed="true">Queue next task<\/button>/);
  assert.match(queued, /aria-label="Add to task queue"/);
  assert.doesNotMatch(queued, /<message-input id="input"[^>]* aria-disabled|<button id="update-task"[^>]* (hidden|disabled)=/);
  const changed = markup(Composer, { ...base, busy: true, turn: "turn-23", conversationId: "live",
    saved: { mode: "update", text: "A follow-up for the first task", addressed: "turn-8" } });
  assert.match(changed, /Choose where to send this draft/);
  assert.match(changed, /<button id="update-task"[^>]* disabled=""/);
  // A chat another Gizmo process is finishing waits too, without a card to answer.
  const background = markup(Composer, { ...base, busy: true, waiting: true });
  assert.match(background, /aria-disabled="true"[^>]* aria-placeholder="Gizmo is finishing this task in the background…"/);
  const closing = markup(Composer, { ...waitingForReply, answering: false, saved: { mode: "queue", text: "Still here" } });
  assert.match(closing, /aria-disabled="true"[^>]* aria-placeholder="Gizmo is finishing this task in the background…"/);
  assert.doesNotMatch(closing, /Queue next task/);
  // A bot's chat names the bot; the same autonomous behavior applies.
  const bot = markup(Composer, { ...base, busy: false, waiting: false, mode: undefined, recipient: "Inbox bot" });
  assert.match(bot, /aria-label="Message Inbox bot"/);
  assert.match(bot, /Review rules/);
});

test("a restart keeps the side or queue choice and holds both send buttons for file review (#1166)", () => {
  const show = saved => markup(Composer, { chatId: waiting.chatId, commands: [], conversationId: "live", saved });
  const side = show({ text: "Who?", mode: "side" });
  assert.match(side, /aria-pressed="true">Ask a side question/);
  assert.match(side, /id="update-task"[^>]*aria-label="Ask the side question"/);
  for (const text of ["", "Review these notes"]) {
    const queued = show({ text, mode: "queue", review: "files" });
    assert.match(queued, /aria-pressed="true">Queue next task/);
    assert.match(queued, /aria-describedby="restart-review"/);
    assert.match(queued, /id="restart-review">Files couldn’t be restored/);
    assert.match(queued, /type="button"[^>]*>Continue without files/);
    for (const id of ["send", "update-task"]) assert.match(queued, new RegExp(`id="${id}"[^>]*disabled=""`));
  }
});

test("file copies and restored chips never choose a destination for a correction or a side question", () => {
  const file = { id: "revision", name: "revised.csv" };
  const text = "Use the revised totals";
  const original = { text, addressed: "turn-4", attachments: [file] };
  const show = (saved, turn = "turn-4") => markup(Composer, {
    chatId: "chat-a", commands: [], busy: !!turn, turn, conversationId: "live", saved,
  });
  const active = show(original);
  assert.match(active, /aria-pressed="true">Update current task</);
  assert.match(active, /aria-pressed="false">Move text and file to queue</);
  assert.match(active, /aria-label="Send correction now" aria-describedby="attachment-note"/);
  assert.match(active, /Only your text will update this task/);
  assert.match(show({ ...original, attachments: [file, { id: "b", name: "notes.txt" }] }), /Move text and files to queue/);
  const waiting = markup(Composer, { chatId: "chat-a", commands: [], busy: true, turn: "turn-4",
    waiting: true, answering: true, conversationId: "live", saved: original });
  assert.match(waiting, /aria-pressed="false">Move text and file to queue/);
  assert.doesNotMatch(waiting, /Send correction now/);
  assert.match(waiting, /<button id="update-task"[^>]* hidden=""[^>]* disabled=""/);
  for (const turn of [null, "turn-5"]) {
    for (const extra of [{}, { attachments: [] }, { staging: { addressed: "turn-4" }, attachments: [] }]) {
      const changed = show({ ...original, ...extra }, turn);
      assert.match(changed, /Choose where to send this draft/);
      assert.match(changed, /aria-describedby="changed-task"/);
      assert.doesNotMatch(changed, /aria-pressed="true">(?:Update current task|Send now|Queue next task|Move text)/);
      assert.match(changed, /<button id="update-task"[^>]* disabled=""/);
      assert.match(changed, /<button id="send"[^>]* disabled=""/);
    }
  }
  for (const saved of [{ ...original, mode: "side" }, { ...original, text: "/btw What changed?" }]) {
    const copying = show({ ...saved, attachments: [], staging: { addressed: "turn-4" } });
    assert.match(copying, /aria-pressed="true" disabled="">Ask a side question</);
    assert.match(copying, /<button id="update-task"[^>]* disabled=""[^>]*aria-label="Ask the side question"/);
    const aside = show(saved, "turn-5");
    assert.match(aside, /aria-pressed="true">Ask a side question</);
    assert.match(aside, /aria-label="Ask the side question"/);
    assert.doesNotMatch(aside, /Send correction now|Move text|Choose where to send/);
  }
  const queued = show({ ...original, mode: "queue", addressed: null }, "turn-5");
  assert.match(queued, /aria-pressed="true">Queue next task</);
  assert.match(queued, /aria-label="Add to task queue"/);
  assert.match(queued, /These files go only with this queued task/);
  assert.doesNotMatch(queued, /Send correction now|Choose where to send/);
});

test("a follow-up shows the lead separately from the two writers, with a single recipient menu", () => {
  const { profiles } = botRoster({ bots: ["Writer", "Editor", "Calendar"].map((name, i) => ({
    id: String(i + 1).padStart(8, "0"), name,
  })) }, []);
  const members = profiles.filter(bot => bot.id !== "main");
  const authorIds = members.filter(bot => bot.name !== "Calendar").map(bot => bot.id);
  const handoff = { replyId: "r", members, authorIds };
  const show = roster => markup(Composer, { chatId: "chat-a", commands: [], profiles: roster,
    chats: [{ id: "chat-a", handoff }], saved: { text: "Make it shorter." } });
  // An unclear reference offers the choice without claiming the lead works alone.
  const unclear = markup(Composer, { chatId: "chat-a", commands: [], profiles, chats: [{ id: "chat-a", handoff }], saved: { text: "Use the previous one." } });
  assert.match(unclear, /aria-label="Choose a contributor" aria-haspopup="menu"/);
  assert.match(unclear, /Choose a previous contribution to use it here/);
  assert.doesNotMatch(unclear, /Gizmo only|No other bots will be invited/);
  const ready = show(profiles);
  assert.match(ready, /aria-label="With Writer, Editor" aria-haspopup="menu"/);
  assert.match(ready, /Lead · Gizmo\..*Sharing with Writer, Editor\./);
  assert.match(ready, /aria-describedby="follow-up-scope"/);
  assert.doesNotMatch(ready, /Calendar|id="invite-bot"|id="send"[^>]* disabled=""/);
  const missing = show(profiles.filter(bot => bot.name !== "Editor"));
  assert.match(missing, /Choose again/);
  assert.match(missing, /id="send"[^>]* disabled=""/);
  assert.doesNotMatch(missing, /Sharing with Writer/);
});

test("All previews every recipient before sending and keeps the finished board compact", () => {
  const { profiles } = botRoster({ bots: Array.from({ length: 7 }, (_, index) => ({
    id: String(index).padStart(8, "0"), name: "Bot" + index,
  })) }, []);
  const draft = (text, busy = false) => markup(Composer, { chatId: "chat-a", commands: [], profiles, busy,
    saved: { text, attachments: [{ id: "f", name: "invoice.txt" }] } });
  const ready = draft("Check with @All");
  assert.match(ready, /aria-label="Remove @All"/);
  assert.match(ready, /Sharing with Bot0, Bot1, Bot2, Bot3, Bot4, Bot5, Bot6\./);
  assert.match(ready, /7 bots see this message and board posts\. They won’t receive attachments\./);
  assert.match(ready, /id="invite-bot"[^>]* aria-label="Choose recipients" aria-haspopup="menu"/);
  assert.doesNotMatch(ready, /id="send"[^>]* disabled=""/);
  assert.doesNotMatch(draft("@Bot0 @Bot1 @Bot2 @Bot3"), /id="invite-bot"[^>]* disabled=""/);
  assert.doesNotMatch(draft("Check with @All", true), /class="invitation-bar"/);
  const entries = profiles.slice(1).map(({ id }) => ({ role: "STEP", status: "done", speaker: id }));
  const reply = markup(Turn, { entries: [...entries, entries[0]], turn: { startedAt: 1, finishedAt: 2, outcome: "Finished" } });
  assert.match(reply, /Bot board with 7 bots[^]*>\+3<\/span>/);
  assert.match(reply, /8 steps/);
});

test("an unsent message stays separate from the active text, files and invitees", () => {
  const failed = { id: 1, kind: "submit", text: "Check @Scout <sample>", attachments: [{ id: "f", name: "invoice.txt" }], invitees: ["scout"] };
  const show = saved => markup(Composer, { chatId: "chat-a", commands: [], saved, failedSends: [failed] });
  const newer = show({ text: "Another message" });
  assert.match(newer, /Unsent message.*Check @Scout &lt;sample&gt;.*invoice.txt.*Invited bots: 1/);
  assert.doesNotMatch(newer, /attachment-chip|class="invited-bots"/);
  assert.doesNotMatch(newer, /<message-input[^>]* data-empty|<button id="send"[^>]* disabled/);
  assert.match(newer, />Retry<.*disabled="">Restore<.*>Discard</);
  assert.match(show({ attachments: [{ id: "g", name: "notes.txt" }] }), /disabled="">Restore</);
  assert.match(show({ staging: { mode: "update" } }), /disabled="">Restore</, "a pending file already occupies the draft");
  assert.match(show(), />Restore</);
  assert.doesNotMatch(show(), /disabled="">Restore</);
});

const { ScheduleRow } = await import("../src/desktop/renderer/ScheduleRow.jsx");

test("the deletion review identifies the selected specialist even when two bots share a name", async () => {
  const { BotRemoval } = await import("../src/desktop/renderer/BotsPage.jsx");
  const directory = botRoster({ bots: [{ id: "aaaaaaaa", name: "Inbox" }, { id: "bbbbbbbb", name: "Inbox" }] }, []);
  const review = (id) => markup(BotRemoval, { id, directory });
  assert.match(review("bbbbbbbb"), /aria-label="Delete Inbox \(@Inbox~bbbbbbbb\)\?"/);
  assert.equal(review("main"), "");
  assert.equal(review("cccccccc"), "");
});

test("the sidebar offers only bots, with live status, task results and access to earlier requests", () => {
  const props = { selectedChatId: waiting.chatId, page: "chat", bots: [], featurePacks: { windowsAdmin: false }, collapsed: false,
    onToggle: NOOP, onSearch: NOOP, onNavigate: NOOP, onOpenBot: NOOP, onRunBot: NOOP, onManageBot: NOOP, onNewBot: NOOP };
  const list = waiting.store.list;
  const pending = list.find(item => item.id === waiting.chatId);
  assert.equal(pending.status, "awaiting_approval");
  const html = markup(Sidebar, { ...props, list });
  assert.match(html, /<aside id="sidebar" class="sidebar" aria-label="Bots and places">/);
  assert.match(html, /aria-label="Compact bot list"/);
  assert.doesNotMatch(html, /(?:Hide|Close) sidebar/);
  assert.match(html, /<input id="sidebar-search"[^>]+type="search"[^>]+aria-label="Find a bot"/);
  assert.match(html, /<button id="new-bot"[^>]*aria-label="New bot"/);
  assert.doesNotMatch(html, /new-chat|chats-list|Other conversations|New conversation/);
  assert.match(html, /<li class="bot-item bot-attention selected" data-bot-id="main"/);
  assert.match(html, /title="Gizmo, Main bot, [^"]*Needs approval[^"]*"><svg class="bot-avatar face-waiting"/);
  assert.equal(html.split('data-chat-id="' + waiting.chatId + '"').length, 2, "one entry point per bot");
  const main = { id: "active", title: "A different request", status: "idle" };
  const other = markup(Sidebar, { ...props, list: [main, ...list], selectedChatId: main.id });
  assert.doesNotMatch(other, /nav-history|nav-bots|sidebar-tools/);
  assert.equal(other.match(/data-bot-id=/g).length, 1);
  assert.ok(!other.includes(waiting.chatId), "a second request adds no bot");
  assert.match(html, /aria-label="Options for Gizmo"/);

  const task = { id: "t1", name: "Clean <b>Downloads</b>", enabled: false, schedule: "0 15 * * 5", lastStatus: "ok", newResults: 2 };
  const bot = { id: "b1", name: "Inbox bot", enabled: true, schedule: null, runs: 0, recentRuns: [] };
  const roster = markup(Sidebar, { ...props, list: [{ id: "reply", botId: "b1", status: "working", phase: "Reading messages" }],
    ...botRoster({ bots: [bot] }, [task]) });
  assert.deepEqual([...roster.matchAll(/data-(bot|task)-id="(\w+)"/g)].map(match => match[2]), ["main", "b1"]);
  assert.match(roster, /<nav class="bots-group" aria-label="Bots">/);
  assert.match(roster, /data-bot-id="b1"[^]*?face-working[^]*?Reading messages/);
  assert.match(roster, /title="Inbox bot, Reading messages, Working"/);
  assert.match(roster, /Inbox bot<\/span>[^]*?<span class="chat-sub">Reading messages<\/span><span class="sr-only"> Working<\/span>/);
  assert.match(roster, /aria-label="Options for Inbox bot"/);
  const row = markup(ScheduleRow, { entry: { type: "task", item: task }, onAction: NOOP, onEdit: NOOP });
  assert.match(row, /data-task-id="t1"/);
  assert.match(row, /Clean &lt;b&gt;Downloads&lt;\/b&gt;[^]*?Paused[^]*?2 new results/);
  assert.match(row, /aria-label="Run once in background · Clean &lt;b&gt;Downloads&lt;\/b&gt;"/);
  assert.match(row, /aria-description="Steps that need your approval are skipped and reported\. The schedule stays paused\."/);
  // Frequent destinations stay visible. The Tools menu is checked open in the desktop smoke test.
  const places = [...html.matchAll(/<button type="button" id="([\w-]+)" class="place-row"[^>]*><svg[^]*?<\/svg><span>([^<]+)<\/span><\/button>/g)];
  assert.deepEqual(places.map(([, id, label]) => [id, label]), [["nav-review", "Needs review"], ["nav-apps", "Skills"], ["nav-usage", "Usage"], ["nav-help", "Help"], ["settings", "Settings"]]);
  assert.doesNotMatch(html, /nav-more|nav-menu|role="menu"|nav-icon|nav-browser/);
  // The place shown is marked; a chat row is not then.
  const onUsage = markup(Sidebar, { ...props, list, page: "usage" });
  assert.match(onUsage, /<button type="button" id="nav-usage" class="place-row" aria-current="page"/);
  assert.doesNotMatch(onUsage, /class="chat-open" aria-current="page"/);
});

function conversationMenu({ groups = [], sessionUsage, showUsage = false, ...props } = {}) {
  return markup(PreferencesContext.Provider, { value: { showUsage }, children: createElement(ConversationActions,
    { act: fn => fn, chat: { groups, sessionUsage }, ...props }) });
}

test("a windowed conversation offers earlier pages beside the live messages and keeps a pending prompt", async () => {
  const { ChatView } = await import("../src/desktop/renderer/ChatView.jsx");
  const { createChat, hydrateChat } = await import("../src/desktop/renderer/chat-store.js");
  const entries = Array.from({ length: 100 }, (_, id) => ({ id, role: "HISTORY", text: "a".repeat(40_000) }));
  const chat = hydrateChat(createChat(waiting.chatId), { events: [{ type: "history", entries }, prompt] });
  const summary = { id: chat.id, sessionId: "saved", status: "awaiting_approval" };
  const show = summary => markup(ChatActionsContext.Provider, { value: {}, children: createElement(ChatView,
    { chat, summary, chats: [summary], profiles: [], botGroups: [] }) });
  const html = show(summary);
  assert.match(html, /aria-expanded="false"[^>]*>Read earlier messages/);
  assert.match(html, /Search history/);
  assert.doesNotMatch(html, /class="history-body"|Earlier messages are hidden/);
  assert.match(html, /data-prompt="open"/);
  assert.deepEqual([...html.matchAll(/data-message-count="(\d+)"/g)].map(match => Number(match[1])), [6, 32, 32, 4]);
  assert.match(conversationMenu({ chat, summary }), /Copy recent messages/);
  const unsaved = show({ ...summary, sessionId: null });
  assert.match(unsaved, /Earlier messages are hidden/);
  assert.match(unsaved, /Search history/);
  assert.doesNotMatch(unsaved, /Read earlier messages/);
});

test("the header offers only useful conversation actions and keeps optional totals with diagnostics", () => {
  assert.equal(waiting.store.chats[waiting.chatId].commands.find(item => item.command === "/save").description,
    "Keep this conversation in History", "the demo's command picker uses the same wording");
  const empty = conversationMenu({ summary: {}, groups: [{ entry: { role: "SYSTEM", text: "Welcome" } }] });
  assert.match(empty, /Run details/);
  assert.match(empty, /aria-label="Conversation actions"/);
  assert.match(empty, /id="new-chat-task"[^]*Start a new task in this conversation…<small>Keep messages, draft and tabs/);
  assert.doesNotMatch(empty, /New conversation|clear-chat/);
  assert.equal(empty.match(/<button /g).length, 2);
  assert.doesNotMatch(empty, /separator/);
  const groups = [{ entry: { role: "YOU", text: "Summarize this" } }];
  const unsaved = conversationMenu({ groups });
  assert.match(unsaved, /Copy messages/);
  assert.doesNotMatch(unsaved, /Finish…|keep-conversation/);
  const summary = { sessionId: "saved" };
  const sessionUsage = "1,200 tokens";
  const saved = conversationMenu({ summary, groups, sessionUsage });
  assert.deepEqual([...saved.matchAll(/<button [^>]*id="([^"]+)"/g)].map(match => match[1]),
    ["new-chat-task", "copy-conversation", "settle-chat", "keep-conversation", "rename-chat", "activity-toggle", "delete-chat"]);
  assert.doesNotMatch(saved, /Bot settings|Scheduled tasks|Skills|Memory|Notebook|New bot|Action history|Usage|tokens|End session/);
  assert.match(saved, /Delete conversation…/);
  assert.match(saved, /Finish…<small>Save in History and close tabs/);
  for (const hold of [{ hasDraft: true }, { pending: { count: 1 } }, { kept: true }, { browserWait: "dialog" }, { browserPaused: true }]) {
    assert.doesNotMatch(conversationMenu({ summary: { ...summary, ...hold }, groups }), /settle-chat/);
  }
  const pinned = conversationMenu({ summary: { ...summary, kept: true, settled: true }, groups, sessionUsage, showUsage: true });
  assert.match(saved, /aria-checked="false" aria-label="Keep in History" aria-describedby="keep-conversation-hint"/);
  assert.match(saved, /Keep in History<small id="keep-conversation-hint">Protect this conversation from automatic cleanup\./);
  const kept = conversationMenu({ summary: { ...summary, kept: true, settled: true }, groups, sessionUsage, showUsage: true });
  assert.match(kept, /aria-checked="true" aria-label="Stop keeping in History" aria-describedby="keep-conversation-hint"/);
  assert.match(kept, /Stop keeping in History<small id="keep-conversation-hint">Automatic cleanup can remove this conversation when History reaches either limit\./);
  assert.doesNotMatch(saved + kept, /\b(?:Unpin|Pin)\b/);
  assert.doesNotMatch(kept, /Finish…/);
  assert.match(kept, /Run details<small>1,200 tokens in this session/);
  const preview = conversationMenu({ summary: { ...summary, workspaceMismatch: true }, groups });
  assert.match(preview, /id="keep-conversation"[^>]*disabled/);
  assert.match(preview, /Copy messages/);
  const busy = conversationMenu({ summary, groups, busy: true });
  assert.doesNotMatch(busy, /Finish…/);
  for (const id of ["new-chat-task", "keep-conversation", "delete-chat"]) assert.match(busy, new RegExp(`id="${id}"[^>]*disabled`));
});

test("specialists keep their messages and only offer a background run for actual instructions", () => {
  const specialist = (bot, busy = false) => conversationMenu({ bot, busy, summary: { sessionId: "saved" },
    groups: [{ entry: { role: "RUN REPORT", text: "Done" } }] });
  const bot = { id: "scout", mission: "Check the portal." };
  const menu = specialist(bot);
  assert.match(menu, /Copy messages[^]*Run details[^]*Run once in background[^]*End session/);
  assert.match(menu, /Steps that need your approval are skipped and reported/);
  assert.match(specialist({ ...bot, schedule: "every 1h", enabled: false }), /The schedule stays paused/);
  assert.doesNotMatch(menu, /Bot settings|Scheduled tasks|Skills|Memory|Notebook|New bot|Action history|Usage|Finish…|Pin|keep-conversation|Rename|Delete/);
  for (const mission of [undefined, "", "  ", DEFAULT_MISSION]) assert.doesNotMatch(specialist({ mission }), /Run once in background/);
  assert.match(specialist({ ...bot, runNow: true }), /disabled="" title="Already queued\."/);
  assert.match(specialist({ ...bot, lastStatus: "running" }), /disabled="" title="Already running\."/);
  assert.match(specialist(bot, true), /id="new-chat-task"[^>]*disabled/);
  assert.match(specialist(bot, true), /bot-bar-close"[^>]*disabled/);
});

test("pinned group members have one shortcut and one row without leaving the team", () => {
  const bots = ["Scout", "Reader", "Ledger"].map((name, i) => ({ id: "1234567" + i, name }));
  const directory = botRoster({ bots }, []);
  const team = { id: "group-12345678", name: "Admin", botIds: ["main", bots[2].id] };
  const roster = groupedRoster(directory.profiles, [team]);
  const pinnedBots = [bots[2].id, bots[0].id, "main"];
  const props = { ...directory, roster, list: [], pinnedBots };
  const ids = html => [...html.matchAll(/data-bot-id="(\w+)"/g)].map(match => match[1]);
  const expanded = markup(Sidebar, props);
  const expected = [...pinnedBots, bots[1].id];
  assert.deepEqual(ids(expanded), expected);
  assert.deepEqual(ids(markup(Sidebar, { ...props, compact: true })), expected);
  assert.deepEqual(expected.map((_, index) => botForShortcut(roster.ordered, null, "chat-number", index, pinnedBots)), expected);
  assert.equal(botForShortcut(roster.ordered, bots[1].id, "next-chat", 0, pinnedBots), bots[2].id);
  assert.match(expanded, /Pinned above/);
  assert.doesNotMatch(expanded, /Drag bots here/);
  assert.deepEqual(roster.groups[0].members.map(bot => bot.id), team.botIds);
  const restored = markup(Sidebar, { ...props, pinnedBots: [] });
  assert.doesNotMatch(restored, /Pinned above|data-tile/);
  assert.deepEqual(ids(restored), ["main", bots[2].id, bots[0].id, bots[1].id]);
});

test("only pinned bots get tiles, and compact mode keeps their order and labels", () => {
  const bots = ["Scout", "Reader", "Ledger"].map((name, i) => ({ id: "1234567" + i, name }));
  const props = { ...botRoster({ bots }, []), list: [{ id: "kept", botId: bots[0].id, kept: true }] };
  const plain = markup(Sidebar, props);
  assert.doesNotMatch(plain, /data-tile|data-pinned|More bots|pinned-heading/);
  assert.match(plain, /Conversation kept in History/);
  assert.doesNotMatch(plain, /Pinned conversation/);
  const pinnedBots = [bots[2].id, "main"];
  const rowIds = html => [...html.matchAll(/data-bot-id="(\w+)"/g)].map(match => match[1]);
  const pinned = markup(Sidebar, { ...props, pinnedBots });
  assert.deepEqual(rowIds(pinned), [...pinnedBots, bots[0].id, bots[1].id]);
  assert.equal((pinned.match(/data-tile=/g) ?? []).length, 2);
  assert.match(pinned, /Pinned<[^]*Ledger, Pinned bot[^]*Gizmo, Main bot, Pinned bot[^]*More bots[^]*Scout/);
  const compact = markup(Sidebar, { ...props, pinnedBots, compact: true });
  assert.deepEqual(rowIds(compact), rowIds(pinned));
  assert.doesNotMatch(compact, /data-tile|More bots/);
  assert.equal((compact.match(/data-pinned=/g) ?? []).length, 2);
  assert.match(compact, /Ledger, Pinned bot/);
});

test("the welcome screen and roster use the same current task results even when overview is older", async () => {
  const { Welcome } = await import("../src/desktop/renderer/Welcome.jsx");
  const home = newResults => {
    const { mainBot } = botRoster({ bots: [] }, [{ id: "digest", newResults }]);
    return markup(Welcome, { mainBot, overview: { newResults: 9 }, onTasks: NOOP });
  };
  assert.match(home(2), /New results<[^]*2 new reports · Gizmo tasks/);
  assert.doesNotMatch(home(0), /New results/);
});

// #752: a failed request says what to do next.
const { Message } = await import("../src/desktop/renderer/Message.jsx");
const { storeReducer, toastTimesOut } = await import("../src/desktop/renderer/window-store.js");
const { createStore: newStore, receiveEvent: storeEvent, hydrate: hydrateChat } = await import("../src/desktop/renderer/chat-store.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { problemText, RETRY_HINT } = await import("../src/terminal-ui-shared.js");

test("saved replies use Gizmo in the chat and Markdown while preserving a specialist's name and the original text", async () => {
  const { REPLY_ROLES } = await import("../src/ui-roles.js");
  const { conversationMarkdown } = await import("../src/desktop/renderer/copy-markdown.js");
  for (const role of REPLY_ROLES) {
    const entry = { role, text: "The Orion constellation" };
    assert.match(markup(Message, { entry }), /class="author-name">Gizmo<\/span>[^]*title="Copy as Markdown"/);
    assert.equal(conversationMarkdown([{ entry }]), "### Gizmo\n\nThe Orion constellation");
    assert.match(markup(Message, { entry, author: "Orion" }), /class="author-name">Orion<\/span>/);
    assert.equal(conversationMarkdown([{ entry }], { author: "Orion" }), "### Orion\n\nThe Orion constellation");
  }
});

test("finishing setup does not dismiss a new setup request from the starting chat", () => {
  const first = storeEvent(newStore(), { type: "setup-required" });
  const again = storeEvent(first, { type: "setup-required" });
  assert.equal(storeReducer(again, { type: "setup-done", request: first.setupRequest }), again);
  assert.equal(again.setupRequired, true);
  assert.equal(storeReducer(again, { type: "setup-done", request: again.setupRequest }).setupRequired, false);
});

test("a failed task offers Try again and the troubleshooting topic; other problems only the topic", () => {
  const failed = { id: 7, role: "ERROR", text: "The model did not answer in time.", retry: true };
  const html = markup(Message, { entry: failed, onRetry: NOOP, onHelp: NOOP });
  assert.match(html, /^<div [^>]*role="alert"/, "an alert cannot be an article");
  assert.match(html, /<button type="button" class="outline-button small-button problem-retry">Try again<\/button>/);
  assert.match(html, /<button type="button" class="text-button small-button problem-help">Troubleshooting<\/button>/);
  // Not the last message, or the chat is busy: no Try again (onRetry null).
  assert.doesNotMatch(markup(Message, { entry: failed, onRetry: null, onHelp: NOOP }), /Try again/);
  // A problem that cannot be repeated (an attachment refused, say) only links the help.
  const plain = markup(Message, { entry: { id: 8, role: "ERROR", text: "That file is too large." }, onRetry: NOOP, onHelp: NOOP });
  assert.doesNotMatch(plain, /Try again/);
  assert.match(plain, /Troubleshooting/);
  // A notice is not a problem: no actions at all.
  assert.doesNotMatch(markup(Message, { entry: { id: 9, role: "SYSTEM", text: "Saved.", retry: true }, onRetry: NOOP, onHelp: NOOP }), /Try again|Troubleshooting/);
});

test("the retry flag travels from the main process to the message, only on a problem", () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  ui.message("ERROR", "Request failed.", { retry: true });
  ui.message("ERROR", "Another failure.");
  ui.message("SYSTEM", "A notice.", { retry: true });
  const entries = sent.filter((event) => event.type === "message").map((event) => event.entry);
  assert.deepEqual(entries.map((entry) => entry.retry), [true, undefined, true]);
  const chatId = "chat-retry0000000";
  let store = storeEvent(newStore(), { type: "chats:status", chats: [{ id: chatId, title: "New chat", status: "idle", lastActivity: 0 }], activeChatId: chatId, maxWorking: 4, working: 0, awaitingApproval: 0 });
  store = hydrateChat(store, chatId, { chatId, seq: 0, events: [], truncated: false });
  entries.forEach((entry, index) => { store = storeEvent(store, { type: "message", chatId, seq: index + 1, entry }); });
  assert.deepEqual(store.chats[chatId].entries.map((entry) => entry.retry === true), [true, false, false],
    "only an ERROR keeps the flag in the window's store");
});

test("the terminals say the same next steps; error toasts stay, notices time out", () => {
  assert.equal(problemText("Request failed.", { retry: true }), `Request failed.\n${RETRY_HINT}`);
  assert.equal(problemText("Request failed."), "Request failed.");
  assert.match(RETRY_HINT, /\/continue/);
  assert.equal(toastTimesOut("error"), false);
  assert.equal(toastTimesOut("info"), true);
});

test("home prioritizes decisions and unsent work, and offers only starters the account can use", async () => {
  const { Welcome, Greeting, everydayStarters } = await import("../src/desktop/renderer/Welcome.jsx");
  const { welcomeWork, botPresence, orion } = await import("../src/desktop/renderer/bots-view.js");
  const profiles = [orion, { id: "scout", name: "Scout" }];
  const waiting = [{ chatId: "review", owner: "scout", bot: "Scout", reason: "Needs approval" }];
  const rows = welcomeWork([{ id: "home" }, { id: "old", settled: true }, { id: "review", botId: "scout" },
    { id: "draft" }, { id: "busy", title: "Compare prices", status: "working" }],
  profiles, "home", waiting, id => ["draft", "review"].includes(id) ? { text: "Call supplier <later>" } : null);
  assert.deepEqual(rows.map(row => row.chatId), ["review", "draft", "busy"]);
  const main = markup(Welcome, { mainBot: orion, unfinished: rows, overview: { memories: 0, personalSkills: 0 } });
  assert.match(main, /Needs approval[^]*Scout[^]*Draft[^]*Call supplier &lt;later&gt;[^]*Working[^]*Compare prices/);
  assert.match(main, /Summarize a file[^]*Compare quotes[^]*Research a topic[^]*Plan a meeting[^]*Draft an email/);
  assert.doesNotMatch(main, /Set up a recurring task|Tell (?:Gizmo|Orion) what to keep|Browse skills|my calendar|my mailbox/);
  assert.doesNotMatch(markup(Greeting), /Good morning|Good afternoon|Working late|welcome-date/);
  assert.equal(botPresence(orion, null).sub, "");
  assert.equal(botPresence(orion, { outcome: "Finished", status: "idle" }).sub, "Finished");
  const account = { permissions: ["Mail.Read", "Calendars.ReadWrite"] };
  const starters = everydayStarters({ account, signedIn: true });
  assert.deepEqual(starters.slice(-2).map(item => item.label), ["Prepare for my next meeting", "Check my inbox"]);
  const google = { granted: ["calendar", "gmail"] };
  const mixed = { signedIn: true, account: { permissions: ["Calendars.Read"] } };
  for (const choices of [starters, everydayStarters(null, google), everydayStarters(mixed, { granted: ["gmail"] })]) {
    assert.equal(choices.filter(item => item.inbox).length, 1);
    assert.equal(choices.at(-1).text, undefined, "opens a task instead of an ordinary prompt");
    assert.doesNotMatch(JSON.stringify(choices), /Gmail and Outlook|both accounts|What needs attention/);
  }
  assert.deepEqual(everydayStarters(null, { ...google, removing: true }), everydayStarters(null));
  assert.equal(starters.filter(item => item.attach).length, 1);
  assert.deepEqual(everydayStarters({ account, signedIn: false }), everydayStarters(null));
  assert.deepEqual(everydayStarters({ account: { permissions: ["Mail.Send"] }, signedIn: true }), everydayStarters(null));
});
