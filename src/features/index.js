// Feature modules add tools without editing the shared registries. Each one
// lives in its own file and is listed in FEATURES. A feature module exports:
//
//   name:        unique id, e.g. "ps-session"
//   platforms:   process.platform values the feature supports, e.g. ["win32"],
//                optional (default: every platform). On other platforms the
//                feature is left out entirely: no tools, group, catalog line,
//                handlers, state or context block.
//   available(): optional. false leaves the feature out entirely, like an
//                unsupported platform (the embedded browser exists only in the
//                desktop app). Checked once, when the process starts.
//   lab:         optional. The id of a Lab in src/labs/list.js: an experiment
//                people turn on in Settings, Labs. While it is off the feature
//                has no tools, group, guidance, context, notes, actions,
//                request hooks or background work, and a call that was already
//                on its way is refused. It is read again for every request, so
//                nothing needs a restart. State and session hooks still run,
//                so saved data survives. Scheduled jobs of its kinds are
//                skipped without a report until it is on again, so give them a
//                repeating schedule. A Lab cannot declare parameters or
//                webRoute, and its tool group is its own.
//   definitions: tool definitions ({ type: "function", function: {...} }), optional.
//                Host-only fields beside `function` (never sent to the model):
//                optionalSkills: offer only for bots with one of the named
//                                bundled workflows enabled.
//                alwaysConfirm: true  every call asks, even with an allow rule.
//                                     Refused when unattended.
//                elevated: true       the approval prompt says it runs as Administrator.
//                                     A subagent's call is refused (an assessment that
//                                     returns elevated: true marks one call the same way).
//                approval: "always"   every call asks (no Always allow); only a deny
//                                     rule wins. "never": allowed unless a rule or a
//                                     risk finding says otherwise. "granted": the user
//                                     allowed it in the tool's own settings, so it runs
//                                     unattended too, unless a rule asks or denies, or
//                                     the administrator requires approval. Or (args) => one
//                                     of those or nothing, for a tool whose operations
//                                     differ (the browser's bookmark never asks).
//                approvalDetail(args, context) → { approval_text, risk? } | null: the
//                                     text an approval shows for this call. Return null
//                                     to keep the usual text.
//                formatApproval(request, color) → text: the approval text, built from
//                                     the request the dispatcher asks with ({ name, args,
//                                     risk, targets, details }: preflight details and
//                                     assessment targets included). color is the
//                                     terminal's colorizer (src/ui-helpers.js exports
//                                     the shared risk and target lines).
//                shellCommand: "local" the `command` argument is a shell command run on
//                                     this computer: classified, parsed and approved like
//                                     run_shell's (rules may name its folder and scripts),
//                                     and shown like one.
//                shellCommand: "remote" the `command` argument runs on other hosts:
//                                     Always allow saves that exact command, on any host.
//                pathArguments: [name] arguments that are file paths in this tool and
//                                     may be something else in another, for path rules.
//                                     path, source, output_path and the like always are
//                                     (PATH_FIELDS in src/approvals.js).
//                subagents: false     subagents never get the tool (it changes Gizmo
//                                     itself: its configuration, hosts, bots).
//                effect: (args) => "read-only" | "mutating" computes one call's effect
//                from its arguments (a tool with looking and acting operations);
//                such a tool is not listed in readOnly.
//                readOnlyView(definition) narrows a mixed tool's schema
//                and optionally its effect in a host-enforced read-only run.
//                approvalTargets(args) → object[]: the distinct operations in a
//                request. A denied operation stays denied when repackaged in
//                a batch or submitted separately. Only digests survive.
//                inspectionKey(args) → string: optional resource identity for
//                retrying an interrupted write. A read must return the same
//                key to count as an inspection. Only a digest survives.
//                evidence: false keeps a tool's calls out of the task record: they are
//                Gizmo's own validated bookkeeping, not an effect of the task (a bot's
//                notebook), so they never leave a task with an unverified action.
//   readOnly:   names of its tools that never change anything (may run in parallel)
//   handlers:    { toolName: (args, context) => result } where context has
//                { signal, state, featureStates, agentId, ui, headless, allows, access, prompt, holdDeadline, subagent, chatId, replyId, model };
//                state is this chat's feature state, featureStates every
//                feature's state, ui the chat's UI (for secure prompts),
//                headless() is true in scheduled runs, subagent is true when
//                a subagent's frame makes the call (it runs nothing
//                elevated: the dispatcher refuses a call that is marked
//                elevated, and a handler must not elevate one either), and
//                prompt(show, { signal }) shows a ui prompt through the chat's
//                prompt queue with the request's deadline held (never call a
//                ui prompt method directly); holdDeadline() holds the
//                deadline while a call waits on the user outside a ui
//                prompt (a browser hand-off) and returns its release;
//                access is what requiredGroups gets below;
//                chatId is the desktop chat the call is for (assigned by
//                the host; null outside the desktop), for state kept per
//                chat such as the browser's tabs. replyId is the host's
//                receipt id for this turn, when it has one. model() is
//                { model, providerId } this chat uses (providerId is null
//                for the saved default).
//                workFacts() (also in approvalDetail's context) says what
//                failed lately in this conversation: tool names, failure
//                kinds, tools that asked, the tool mode and the model
//                profile's id. It never holds arguments, results or
//                conversation text.
//   preflight:   { toolName: async (args, { signal }) => null | { findings, details? }
//                  | { blocked: true, message, errors } }, optional. Runs before
//                the approval decision, like the run_shell parse preflight:
//                findings make the call ask (shown as risks), details are shown
//                in the approval text, blocked refuses the call unrun.
//   assess:      { toolName: async (args, { headless, signal, chatId }) => assessment },
//                optional approval-time checks (see assessFeatureTool);
//                chatId is the asking desktop chat, null elsewhere
//   location:    { toolName: (args, { state }) => path | null | undefined },
//                optional. For a tool that keeps a current directory of its
//                own (the persistent session of run_shell): where this call's
//                relative paths start. The approval checks of a shell command
//                resolve its paths there instead of in the workspace.
//                undefined: the workspace, as for every other tool. null: the
//                tool has a current directory but it is not known; relative
//                paths then count as outside the workspace.
//   context({ headless, allows }): optional { title, text } block for the
//                model, read once per turn. For discovery, headless()
//                identifies unattended runs and allows(name, args) checks
//                host exclusions. Dispatch independently checks each call.
//   guidance:    one line for the model's WORKFLOW FOCUS list, optional
//   group:       { id, title, summary, about }, optional. Puts the feature's tools in an
//                on-demand tool group (src/toolsets.js): requests leave them
//                out and list one catalog line (title, summary, tool names)
//                until the model calls load_tools or one of the tools; the
//                guidance line is sent only while the group is loaded.
//                id: lowercase letters, digits and -, e.g. "health".
//                summary: one line saying when to load the group.
//                about: what the tools are for, in plain words for the
//                user (Starting tools in a bot's settings). Never sent to
//                a model.
//                Several features may share an id; one of them gives the
//                title, summary and about. Without a group the tools are core
//                (always sent): to make a new feature on-demand, add a group.
//   createState({ agentId, ui }): per-chat (per-agent) state, optional; ui is
//                the agent's UI (read-only use: ui.headless, optional notifications)
//   disposeState(state):       cleanup when that agent quits, optional (may be async)
//   resetState(state):         cleanup on /new (conversation reset), optional (may be async)
//   workspaceChanged(state):   the chat's working folder changed (src/workspace.js), optional
//                (may be async). End anything that started in the old folder, such as a
//                shell session; the next call then starts in the new one.
//   onRequestFinished(event, { state, agentId }): after each request ends, optional;
//                must return quickly (start background work, do not await it)
//                event.kind is "turn", or "command" for a turn that is no
//                message to learn from (/learn, /author-skill, a comparison).
//                event.withModel(signal, run) admits one background request.
//                In run, check permission before using event.callModel.
//   settle(state):             resolves when the background work this state started has
//                ended, optional (may be async). An unattended run awaits it, for a
//                bounded time, before its agent quits (settleFeatureStates); a chat
//                that closes does not wait, and disposeState cancels the work.
//   turnNotes(state, turn):    { title: text } added to GIZMO TURN CONTEXT, optional;
//                turn is { userText, skills, access } (the current message, the
//                chat's skills, and access as for requiredGroups).
//                Turn notes go at the end of the request, never in its cached prefix.
//   memoryNotes(state, turn):  recall notes for { userText, skills, memories, onRecall }.
//                Runs again after a task update or a change to saved memories.
//   parameters:  { toolName: { property: schema } }, optional. Extra optional
//                parameters for another tool's definition (the batch
//                ledger's batch_link on edit_file, browser, graph_request);
//                the feature's dispatch hooks give them meaning. The tool's
//                own preflight, assess, approval detail and handler get the
//                arguments without them (ownToolArgs).
//   dispatch:    optional hooks that bind any tool call (including built-in
//                ones) to the feature's state around dispatch. Each `ctx` is
//                { state, featureStates, taskId, signal }; a hook that returns
//                { refuse: result } stops the call unrun with that result
//                (which should say not_executed). A prepare or bind refusal
//                leaves the call out of task evidence, like any call refused
//                before dispatch.
//     prepare(tool, ctx) → null | { claim } | { refuse }: before the batch is
//                checkpointed and before the call's task-evidence action
//                begins. The claim is kept for the hooks below.
//     bind(tool, claim, action, ctx) → null | { refuse }: right after the
//                call's task-evidence action began (mutating calls only;
//                nothing in the batch has been dispatched yet).
//     beforeRun(tool, claim, { ...ctx, actionId }) → null | { refuse }: after
//                approval, immediately before the handler runs. Called for
//                every call; claim is undefined when prepare made none. This
//                refusal is the call's result and is recorded in task
//                evidence like any other not-executed result.
//     afterEvidence(evidence, ctx): after any frame records a call's outcome.
//                Receives the root task's evidence, whose records() includes
//                the subagents' records.
//   session:     per-task state saved with sessions and recovery checkpoints,
//                optional: { field, validate, save, restore }.
//                Declare field, validate and keepNewest in session-fields.js
//                so session readers can use them without loading the tools.
//     field:     top-level session field name, e.g. "taskBatch"
//     validate(value, { taskId }) → normalized value; throws when invalid.
//                Only called for a present (non-null) value; taskId is the
//                saved task evidence's id (undefined without evidence).
//     save(state) → value or null
//     restore(state, value, { taskId, taskEvidence }): on resume, recovery
//                and a new task (value is then undefined). Keep the value
//                only when it belongs to taskId. taskEvidence is the saved
//                record for that task, if present.
//     userMessage(state, { taskId, userText }): optional. Apply task restrictions
//                on new messages, including continuations and in-turn updates.
//     keepNewest(value) → boolean, optional: true keeps the newest recovery
//                record carrying this value out of recovery pruning (a bot's
//                chat reopens its last conversation, however old).
//   requiredGroups(state, turn): ids of on-demand tool groups this chat's turns
//                need loaded (a bot's chat needs the bots tools), optional.
//                turn is { userText, request, access }: the initial message or
//                a follow-up, so a feature can load its group on cues in it (the
//                browser's tools for a website task). request is the same, or a
//                scheduled task's instruction without the text around it. A group for an account
//                loads only when it is connected and this bot may use it:
//                access is { headless(), allows(name, args), offers(name), run }.
//                run is { task, started } in a scheduled run, set by the host:
//                the task's (or bot's) id and the run's start. Otherwise null.
//                Loading a group grants nothing. Every call is still checked.
//   groupReady(state, access): optional. false when the feature's group cannot
//                be used now (no connected account), so it is not loaded
//                because the user chose it as a starting tool of the bot or
//                a scheduled task's earlier runs used it.
//   conversationRestored(state): a saved conversation was restored into the
//                chat (/resume) and its history is on screen, optional. For
//                what a feature shows beside the conversation: the session
//                hook above restored its state before the view was cleared.
//   webRoute:    { tool, label, group }, optional. Declares the feature's tool
//                as where websites that need a sign-in or interaction go in
//                this process (Gizmo's browser in the desktop app). The
//                always-sent prompt and web_fetch then name it; without
//                one they say such pages cannot be read (src/web-routing.js).
// Handler and hook contexts carry taskId: the active task's id, or null.
//   resultImage: { toolName: (args, result) => path | null }, optional. A PNG or
//                JPEG file the call produced for the model to look at (a page
//                screenshot). It is sent with the next model request only and
//                never stored in the conversation.
//   wait:        { toolName: (args, result) => "unmet" | "waiting" | null }.
//                For a successful read with a boolean satisfied field,
//                "unmet" means a prerequisite is missing. "waiting" also
//                allows polling ongoing work again. Both stop later changes.
//   observation: { toolName: (args, result) => key | null }, optional. A call
//                that looks at something that changes (a browser tab's
//                outline or text) names what it looked at; a later
//                successful call with the same key supersedes it, and
//                requests then carry the older result as a one-line stub
//                (src/stale-observations.js, #795). The key is plain text
//                the stub names, e.g. "browser tab t1 outline".
//   actions:     { actionName: (state, ...args) => result }, optional. Named
//                operations the host calls on a chat's feature state without
//                importing the feature (runFeatureAction), e.g. the desktop's
//                "close admin session" button.
//   jobKinds:    { kind: { run, keep, evidence, label, listed?, view? } }, optional.
//                Scheduled jobs of this kind run directly in the scheduler, with
//                no agent or model: run(job, { writeOutput }) resolves to
//                { outcome, reply, notify, summary, result } (result: extra
//                fields for the run's result), keep(result) returns the
//                bounded fields stored on the job entry, evidence is the run
//                record's evidence line and label names the job in errors.
//                A successful check with quiet: true updates the job
//                without creating a report or notification.
//                A job's options (validated by the feature before it calls
//                addJob) are stored under the kind's own name: job[kind].
//                Only its name and schedule can be edited.
//                listed(job): extra fields list_scheduled_tasks shows for it;
//                view(job): extra fields of the desktop Schedule page's view.
//                Both return plain, bounded data.
//   present:     { toolName: { label, target?, summary?, detail? } }, optional.
//                How the feature's tool calls read in the step rows, the
//                terminal and the activity line (src/tool-presentation.js):
//                label is text or (args) => text, target(args) the text after
//                it, summary(result, args) one line, detail(result, args) the
//                expanded plain text. Plain text only, never HTML.
//   background(): optional. Periodic work that belongs to no chat (Microsoft
//                365 keeps its sign-in fresh). The long-lived Gizmo processes
//                (desktop, terminal, scheduler daemon) call it once after
//                startup through startFeatureBackground; a job's child
//                process never does. Returns a function that stops the work.
//                It must return at once and must not keep the process alive
//                (unref its timers).
//
// Feature modules must not import tool-definitions.js or tools.js (cycle).
// A feature handler with a built-in tool's name (shell-session's run_shell)
// replaces the built-in handler for that agent; the definition stays built-in.
//
// The Windows admin pack (./windows-admin.js) is imported here only on the
// platforms it supports.
import batchLedger from "./batch-ledger.js";
import shellSession from "./shell-session.js";
import learning from "./learning.js";
import bots from "./bots.js";
import browser from "./browser.js";
import msgraph from "./msgraph.js";
import skillEdit from "./skill-edit.js";
import documents from "./documents.js";
import artifacts from "./artifacts.js";
import apps from "./apps.js";
import optionalSkills from "./optional-skills.js";
import feedback from "./feedback.js";
import trackers from "./trackers.js";
import gizmo from "./gizmo.js";
import gizmoOpen from "./gizmo-open.js";
import gizmoChange from "./gizmo-change.js";
import conversations from "./conversations.js";
import stigChecklists from "./stig-checklists.js";
import sharedResults from "./shared-results.js";
import scans from "./scans.js";
import { loadWindowsAdminPack } from "./windows-admin.js";
import { declareInteractiveWebRoute } from "../web-routing.js";
import { declareToolPresentations } from "../tool-presentation.js";
import { declareToolWaits } from "../tool-results.js";
import { declareApprovalFormats } from "../ui-helpers.js";
import { declareCommandTools, declarePathArguments } from "../approvals.js";
import { declareJobKinds } from "../schedule.js";
import { findLab } from "../labs/rules.js";
import { isLabOn, onLabsChanged } from "../labs/store.js";

const admin = await loadWindowsAdminPack();

// Order is the tool definition order in requests; keep it stable. batchLedger
// is first: its "batch" group keeps its place at the top of the catalog.
// New features go last, so the tools before them keep their place.
const ALL_FEATURES = [batchLedger, shellSession, admin.scriptCheck, admin.health, admin.windowsEvents, learning,
  admin.elevation, admin.remoteHosts, bots, browser, msgraph, skillEdit, documents, artifacts, apps, optionalSkills, feedback, trackers, gizmo, gizmoOpen, gizmoChange, conversations, stigChecklists, sharedResults, scans].filter(Boolean);

// Whether a feature declaration supports a platform (see `platforms` above).
export function supportsPlatform(feature, platform = process.platform) {
  return !Array.isArray(feature?.platforms) || feature.platforms.includes(platform);
}

export function featuresForPlatform(features, platform = process.platform) {
  return features.filter((feature) => supportsPlatform(feature, platform));
}

// Features that can work in this process (see `available` above).
export function availableFeatures(features) {
  return features.filter((feature) => typeof feature.available !== "function" || feature.available() === true);
}

const FEATURES = availableFeatures(featuresForPlatform(ALL_FEATURES));

// --- Labs (see `lab` above) -------------------------------------------------

export function checkLabFeatures(features) {
  for (const feature of features) {
    if (feature.lab === undefined) continue;
    if (!findLab(feature.lab)) throw new Error(`Feature ${feature.name} names a Lab that is not in src/labs/list.js.`);
    if (feature.parameters || feature.webRoute) throw new Error(`Feature ${feature.name} is a Lab, so it cannot change other tools or the web route.`);
    if (feature.group && features.some((other) => other.group?.id === feature.group.id && other.lab !== feature.lab)) {
      throw new Error(`Feature ${feature.name} is a Lab, so its tool group cannot be shared.`);
    }
  }
}
checkLabFeatures(ALL_FEATURES);

const featureOn = (feature) => feature.lab === undefined || isLabOn(feature.lab);
const activeFeatures = () => FEATURES.filter(featureOn);
const FEATURE_OF_LAB_TOOL = new Map(FEATURES.filter((feature) => feature.lab !== undefined)
  .flatMap((feature) => (feature.definitions ?? []).map((definition) => [definition.function.name, feature])));

// A refusal for a tool whose Lab is off, or null.
function labRefusal(name) {
  const feature = FEATURE_OF_LAB_TOOL.get(name);
  if (!feature || featureOn(feature)) return null;
  return { error: `${findLab(feature.lab).name} is an experimental feature and it is off. The user can turn it on in Settings, Labs. Nothing ran.`,
    not_executed: true, approval_status: "blocked" };
}

// For tests only: production code reaches features through the hooks below.
export function featureList() { return FEATURES; }

// Core wording about interactive web pages follows the feature that owns them.
declareInteractiveWebRoute(FEATURES.find((feature) => feature.webRoute)?.webRoute ?? null);

// How each feature's tool calls read (see `present` above). Declared for every
// feature imported here, even one unavailable in this process: a label is
// plain metadata, and a saved conversation may show that feature's steps.
for (const feature of ALL_FEATURES) {
  declareToolPresentations(feature.present);
  declareToolWaits(feature.wait);
}

// How the approvals of feature tools read and are decided (formatApproval,
// shellCommand and pathArguments on their definitions), and what list_scheduled_tasks shows of
// a direct job kind: core modules never name a feature tool or kind.
for (const feature of ALL_FEATURES) {
  declareApprovalFormats(feature.definitions ?? []);
  declareCommandTools(feature.definitions ?? []);
  declarePathArguments(feature.definitions ?? []);
}
for (const feature of FEATURES) declareJobKinds(feature.jobKinds);

// Runs a feature action (see `actions` above) on this chat's state of the
// feature that declares it; undefined when no loaded feature does.
export function runFeatureAction(states = {}, action, ...args) {
  for (const feature of activeFeatures()) {
    const run = feature.actions?.[action];
    if (typeof run === "function") return run(states[feature.name], ...args);
  }
  return undefined;
}

// The direct (model-free) job kind a feature declares, or null.
export function featureJobKind(kind) {
  if (typeof kind !== "string") return null;
  for (const feature of FEATURES) {
    const definition = feature.jobKinds?.[kind];
    if (definition && typeof definition.run === "function") {
      return featureOn(feature) ? definition : { ...definition, run: async () => ({ outcome: "Finished", quiet: true }) };
    }
  }
  return null;
}

// Another process may have changed a Lab: how soon this one notices.
const LAB_CHECK_MS = 15_000;

// Starts every feature's background work (see `background` above). Returns a
// function that stops it all. One feature failing to start or stop never
// affects another, or the process that called this. A Lab's work starts and
// stops with its switch.
export function startFeatureBackground(features = FEATURES, { checkMs = LAB_CHECK_MS } = {}) {
  const working = features.filter((feature) => typeof feature.background === "function");
  const stops = new Map();
  const end = (feature) => {
    const stop = stops.get(feature);
    stops.delete(feature);
    try { stop?.(); } catch { /* best effort */ }
  };
  const follow = (list) => {
    for (const feature of list) {
      const on = featureOn(feature);
      if (!on) end(feature);
      if (!on || stops.has(feature)) continue;
      stops.set(feature, null);
      try {
        const stop = feature.background();
        if (typeof stop === "function") stops.set(feature, stop);
      } catch { /* best effort */ }
    }
  };
  follow(working);
  const labs = working.filter((feature) => feature.lab !== undefined);
  let unsubscribe, timer;
  if (labs.length) {
    unsubscribe = onLabsChanged(() => follow(labs));
    timer = setInterval(() => follow(labs), checkMs);
    timer.unref?.();
  }
  return () => {
    unsubscribe?.();
    clearInterval(timer);
    for (const feature of [...stops.keys()]) end(feature);
  };
}

// Each definition of a Lab carries its id, so the standard list leaves it out.
export const FEATURE_TOOL_DEFINITIONS = FEATURES.flatMap((feature) =>
  (feature.definitions ?? []).map((definition) => feature.lab === undefined ? definition : { ...definition, lab: feature.lab }));
export const FEATURE_READ_ONLY_TOOLS = FEATURES.flatMap((feature) => feature.readOnly ?? []);
// Names of feature tools declared with `evidence: false` (see `definitions` above).
export const unrecordedTools = (features) => new Set(features.flatMap((feature) => feature.definitions ?? [])
  .filter((definition) => definition.evidence === false).map((definition) => definition.function.name));
export const FEATURE_UNRECORDED_TOOLS = unrecordedTools(FEATURES);
// Guidance of features whose tools are always sent.
export const featureCoreGuidance = () => activeFeatures().filter((feature) => !feature.group).map((feature) => feature.guidance).filter(Boolean);

const GROUP_ID = /^[a-z][a-z0-9-]{0,31}$/;
const text = (value) => typeof value === "string" && value.trim() ? value.trim() : "";

function addFeatureToGroup(groups, feature) {
  const { id, title, summary, about } = feature.group;
  if (typeof id !== "string" || !GROUP_ID.test(id)) throw new Error(`Feature ${feature.name} has an invalid tool group id.`);
  const group = groups.get(id) ?? { id, title: "", summary: "", about: "", tools: [], guidance: [], ...(feature.lab === undefined ? {} : { lab: feature.lab }) };
  group.title ||= text(title);
  group.summary ||= text(summary);
  group.about ||= text(about);
  group.tools.push(...(feature.definitions ?? []).map((definition) => definition.function.name));
  if (feature.guidance) group.guidance.push(feature.guidance);
  groups.set(id, group);
}

// On-demand tool groups declared by features: { id, title, summary, about, tools, guidance, lab? }.
export function collectFeatureGroups(features = FEATURES) {
  const groups = new Map();
  for (const feature of features) if (feature.group) addFeatureToGroup(groups, feature);
  for (const group of groups.values()) {
    if (!group.title || !group.summary) throw new Error(`Tool group ${group.id} needs a title and summary.`);
  }
  return [...groups.values()];
}

export const FEATURE_TOOL_GROUPS = collectFeatureGroups();

export function createFeatureStates(agentId, { ui } = {}) {
  const states = {};
  for (const feature of FEATURES) states[feature.name] = feature.createState?.({ agentId, ui }) ?? {};
  return states;
}

// Start each hook independently. A synchronous failure in one feature must
// not prevent the others from releasing their resources.
function runStateHooks(hook, states = {}) {
  return Promise.allSettled(FEATURES.map(feature =>
    Promise.resolve().then(() => feature[hook]?.(states[feature.name]))));
}

export async function disposeFeatureStates(states) { await runStateHooks("disposeState", states); }
export async function settleFeatureStates(states) { await runStateHooks("settle", states); }
export async function resetFeatureStates(states) { await runStateHooks("resetState", states); }

// Changing a bot's folder need not wait for the previous workspace's cleanup.
export function notifyWorkspaceChanged(states) { return runStateHooks("workspaceChanged", states); }

// Tells every feature that a saved conversation is back on screen. A
// feature's failure never affects the resume.
export function notifyConversationRestored(states = {}) {
  for (const feature of FEATURES) {
    try { feature.conversationRestored?.(states[feature.name]); } catch { /* best effort */ }
  }
}

// A feature's failure never affects the request that just finished.
export function notifyRequestFinished(states = {}, agentId, event) {
  for (const feature of activeFeatures()) {
    if (typeof feature.onRequestFinished !== "function") continue;
    try { feature.onRequestFinished(event, { state: states[feature.name], agentId }); } catch { /* best effort */ }
  }
}

function collectNotes(hook, states, turn) {
  const notes = {};
  for (const feature of activeFeatures()) {
    try { Object.assign(notes, feature[hook]?.(states[feature.name], turn) ?? {}); } catch { /* best effort */ }
  }
  return notes;
}

export const featureTurnNotes = (states = {}, turn = {}) => collectNotes("turnNotes", states, turn);
export const featureMemoryNotes = (states, turn) => collectNotes("memoryNotes", states, turn);

// On-demand tool group ids the features need loaded for this chat's turns.
export function featureRequiredGroups(states = {}, turn = {}, features = activeFeatures()) {
  const ids = [];
  for (const feature of features) {
    try { ids.push(...(feature.requiredGroups?.(states[feature.name], turn) ?? [])); } catch { /* best effort */ }
  }
  const expected = [...(turn.startingGroups ?? []), ...(turn.usedGroups ?? [])];
  return [...new Set([...ids, ...expected.filter((id) => groupUsable(id, turn.access, { states, features }))])];
}

// Whether a group can be used with this access: one of its tools is offered
// and its account is connected and open to this bot. The groups the user
// chose for a bot (src/starting-tools.js) and those a scheduled task's
// earlier runs used (src/used-tool-groups.js) load only then.
export function groupUsable(id, access, { states = {}, features = activeFeatures() } = {}) {
  const owners = features.filter((feature) => feature.group?.id === id);
  if (!owners.some((feature) => (feature.definitions ?? []).some((definition) => access?.offers(definition.function.name)))) return false;
  try { return owners.every((feature) => feature.groupReady?.(states[feature.name], access) !== false); } catch { return false; }
}

// Handlers bound to one agent's feature state. extras: { ui, headless, taskId,
// callModel, prompt, holdDeadline } where taskId() returns the active task's id (or null) at call time
// and prompt is the agent's promptSerially (src/agent/agent-state.js).
export function bindFeatureHandlers(states, agentId, { ui = null, headless = () => false, allows, access, callModel, model, taskId = () => null, prompt = (show) => show(), holdDeadline = () => () => {} } = {}) {
  const bound = {};
  for (const feature of FEATURES) {
    for (const [name, handler] of Object.entries(feature.handlers ?? {})) {
      bound[name] = (args, context = {}) => handler(args, { ...context, state: states[feature.name], featureStates: states, agentId, ui, headless, allows, access, callModel, model, prompt, holdDeadline, taskId: taskId() });
    }
  }
  return bound;
}

// Built-in definitions with the parameters features add to them.
export function withFeatureParameters(definitions) {
  return definitions.map((definition) => {
    const added = FEATURES.reduce((properties, feature) =>
      ({ ...properties, ...(feature.parameters?.[definition.function?.name] ?? {}) }), {});
    if (!Object.keys(added).length) return definition;
    const parameters = definition.function.parameters;
    return { ...definition, function: { ...definition.function,
      parameters: { ...parameters, properties: { ...parameters.properties, ...added } } } };
  });
}

// A call's arguments as the tool's own code sees them: without the
// parameters features added to its definition (see `parameters` above), which
// belong to those features' dispatch hooks. The same object when it has none,
// and the same copy every time for one call's args: preflight, assess and
// handler must see one object, because what a call was approved against
// (such as a remote host's identity) is keyed by it.
const ownArgsCopies = new WeakMap();
export function ownToolArgs(name, args) {
  if (!args || typeof args !== "object") return args;
  const added = FEATURES.flatMap((feature) => Object.keys(feature.parameters?.[name] ?? {})).filter((key) => Object.hasOwn(args, key));
  if (!added.length) return args;
  const cached = ownArgsCopies.get(args);
  if (cached?.name === name) return cached.own;
  const own = { ...args };
  for (const key of added) delete own[key];
  ownArgsCopies.set(args, { name, own });
  return own;
}

// --- Dispatch hooks (see `dispatch` above) ---------------------------------
// context: { signal, taskId }. Each helper calls every feature's hook in
// FEATURES order and stops at the first refusal.

const hookContext = (states, feature, context) => ({ ...context, state: states[feature.name], featureStates: states });

// { claims } with each feature's claim by feature name, or { refused: result }.
export function prepareFeatureCall(states = {}, tool, context = {}) {
  const off = labRefusal(tool.name);
  if (off) return { refused: off };
  const claims = {};
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.prepare?.(tool, hookContext(states, feature, context));
    if (outcome?.refuse) return { refused: outcome.refuse };
    if (outcome && "claim" in outcome) claims[feature.name] = outcome.claim;
  }
  return { claims };
}

// A refusal result, or null, once the call's task-evidence action began.
export function bindFeatureCall(states = {}, tool, claims = {}, action, context = {}) {
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.bind?.(tool, claims[feature.name], action, hookContext(states, feature, context));
    if (outcome?.refuse) return outcome.refuse;
  }
  return null;
}

// A refusal result, or null, immediately before the handler runs.
export function checkFeatureCall(states = {}, tool, claims = {}, context = {}) {
  // Its Lab may have been turned off while the approval waited.
  const off = labRefusal(tool.name);
  if (off) return off;
  for (const feature of FEATURES) {
    const outcome = feature.dispatch?.beforeRun?.(tool, claims[feature.name], hookContext(states, feature, context));
    if (outcome?.refuse) return outcome.refuse;
  }
  return null;
}

export function notifyFeatureEvidence(states = {}, evidence, context = {}) {
  for (const feature of FEATURES) feature.dispatch?.afterEvidence?.(evidence, hookContext(states, feature, context));
}

// --- Per-task session state (see `session` above) --------------------------

const sessionFeatures = () => FEATURES.filter((feature) => feature.session);

export { validateFeatureSessionFields, pickFeatureSessionFields, featureSessionKeepFields, featureSessionKeepKey } from "./session-fields.js";

// The features' session fields of one agent ({ field: value | null }).
export function featureSessionFields(states = {}) {
  const fields = {};
  for (const feature of sessionFeatures()) fields[feature.session.field] = feature.session.save(states[feature.name]) ?? null;
  return fields;
}

// Restores (or, with no saved fields, clears) each feature's per-task state.
export function restoreFeatureSessionFields(states = {}, saved = {}, taskId) {
  const taskEvidence = saved.taskEvidence?.taskId === taskId ? saved.taskEvidence : null;
  for (const feature of sessionFeatures()) feature.session.restore(states[feature.name], saved[feature.session.field], { taskId, taskEvidence });
}

export function applyFeatureMessage(states, taskId, userText) {
  for (const feature of sessionFeatures()) feature.session.userMessage?.(states[feature.name], { taskId, userText });
}

// The feature preflight for a tool call, or null when no feature has one.
export function featurePreflight(tool, context = {}) {
  for (const feature of FEATURES) {
    const preflight = feature.preflight?.[tool?.name];
    if (typeof preflight === "function") return preflight(ownToolArgs(tool.name, tool.args ?? {}), context);
  }
  return null;
}
// Where a tool call's relative paths start (see `location` above): a path,
// null when the tool's current directory is not known, or undefined when no
// feature says (the workspace).
export function featureToolLocation(states = {}, tool) {
  for (const feature of FEATURES) {
    const locate = feature.location?.[tool?.name];
    if (typeof locate !== "function") continue;
    try { return locate(tool.args ?? {}, { state: states[feature.name] }); } catch { return null; }
  }
  return undefined;
}

// Approval-time assessment of a feature tool call, or null. An assessment is
//   { blocked: result }            refuse with this result; nothing runs
//                                  invalid: true for input errors, to keep
//                                  them out of the policy-block counts
//   { findings, policy, targets }  findings ask like a risky shell command,
//                                  policy ({ reasons }) always asks, targets
//                                  is shown on the approval card
export async function assessFeatureTool(tool, options = {}) {
  for (const feature of FEATURES) {
    const assess = feature.assess?.[tool?.name];
    if (assess) return assess(ownToolArgs(tool.name, tool.args ?? {}), options);
  }
  return null;
}

// The image file a feature tool's result carries for the model (see
// `resultImage` above), or null.
export function featureResultImage(tool, result) {
  for (const feature of FEATURES) {
    const pick = feature.resultImage?.[tool?.name];
    if (typeof pick !== "function") continue;
    try {
      const path = pick(tool.args ?? {}, result);
      return typeof path === "string" && path ? path : null;
    } catch { return null; }
  }
  return null;
}

// What a feature tool's call looked at (see `observation` above), or null.
export function featureObservationKey(name, args, result) {
  for (const feature of FEATURES) {
    const pick = feature.observation?.[name];
    if (typeof pick !== "function") continue;
    try {
      const key = pick(args ?? {}, result);
      return typeof key === "string" && key ? key.slice(0, 200) : null;
    } catch { return null; }
  }
  return null;
}

// Context blocks from features ({ TITLE: text }), skipping empty ones.
export function featureContextCategories(access = {}) {
  const categories = {};
  for (const feature of activeFeatures()) {
    if (typeof feature.context !== "function") continue;
    try {
      const block = feature.context(access);
      if (block?.title && String(block.text ?? "").trim()) categories[block.title] = block.text;
    } catch { /* context blocks are optional */ }
  }
  return categories;
}
