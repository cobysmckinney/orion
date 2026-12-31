// Tool dispatch for one model reply: batching (read-only calls together,
// each mutating call alone, delegated subagents side by side), approval,
// recovery checkpoints around dispatch, and recording each outcome (task
// evidence, loop detection, screenshots).
//
// Everything here works on a frame (the `turn` object built by turn-loop.js):
// the conversation's own turn, or a subagent's run inside it. A frame brings
// its history, toolset, signal, UI sink and policy, so a subagent's calls go
// through exactly the same approval, evidence and recovery rules as Gizmo's.
import { MAX_PARALLEL_TOOLS, APPROVALS_PATH } from "../constants.js";
import { machinePolicy, toolDisabled } from "../machine-policy.js";
import { isReadOnlyTool, TOOL_DEFINITIONS } from "../tool-definitions.js";
import { toolOperationKey, awaitWithSignal,
  failedToolState, isToolFailure, toolResultState, notExecuted, outcomeUnknown } from "../tool-results.js";
import { toolResultMessage } from "../protocol.js";
import { prepareResultViews } from "../result-store.js";
import { toolStepSummary } from "../tool-presentation.js";
import { recordDiagnostic } from "../diagnostics.js";
import { WAITING_FOR_ANSWER, MAX_APPROVAL_LABEL } from "../approval-wording.js";
import { formatToolApproval } from "../ui-helpers.js";
import { loadApprovalRules, decideApproval, addApprovalRuleAsync, alwaysAllowOffer, offerStillMatches, describeRule,
  shellCommandRisk, waitForApprovalRules, approvalRulesUnchanged, preflightShell, deniedEverywhere, approvalEffect, modelReason, promptRuleId, addsRestriction } from "../approvals.js";
import { reportIncident } from "../incidents.js";
import { toolStarted } from "../watchdog-state.js";
import { captureUndo, observeCall } from "./reply-record.js";
import { scopedApproval } from "../approval-scopes.js";
import { authoredSkillName, settleSkillRequest } from "../learning/skill-request.js";
import { isKnowledgeWrite, refusalKeys, MAX_DENIALS } from "../task-evidence.js";
import { workspaceDirectory } from "../workspace.js";
import { featurePreflight, featureToolLocation, assessFeatureTool, prepareFeatureCall, bindFeatureCall, checkFeatureCall, notifyFeatureEvidence, featureResultImage,
  FEATURE_UNRECORDED_TOOLS, ownToolArgs } from "../features/index.js";
import { imageMessageForFile } from "../agent-tools.js";
import { leavesSession, onlyLooked } from "../read-only-commands.js";
import { noteEdit } from "./written-files.js";
import { isFailedLook, noteFailedLook } from "../failed-looks.js";

export const DELEGATE_TOOL_NAME = "delegate_task";
// Subagents started by one reply that run at the same time.
export const MAX_PARALLEL_AGENTS = 4;

// Whether a command whose exit code 1 means "no match" or "different" would
// still have printed an error: its error stream is not redirected or silenced.
const NO_MATCH_PROGRAM = /(?:^|[\s;|&(\/])(?:e|f)?(?:grep|rg|diff|cmp|test|findstr|select-string)(?:\.exe)?\s/i;
const SILENCED = /[\d*]\s*>|&>|>&|\|&|silentlycontinue|\s-(?:ea\b|erro\w*)|\s--no-messages\b|\s-[a-z]*s/i;
const saysWhatWentWrong = (command) => NO_MATCH_PROGRAM.test(command) && !SILENCED.test(command);

export function toolLocation(args = {}) {
  if (args.path || args.filename) return args.path || args.filename;
  if (typeof args.command === "string") {
    const firstLine = args.command.split(/\r?\n/, 1)[0].trim();
    return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
  }
  return "";
}

// Calls that may share a batch: read-only calls and delegated subagents. A subagent
// that can make changes still runs beside the others: the model asked for
// them in one reply as independent work, and every change a subagent makes
// is approved, ordered and recorded inside its own run.
function runsConcurrently(tool, definitions) {
  if (tool.name === DELEGATE_TOOL_NAME) return true;
  return isReadOnlyTool(tool.name, definitions, tool.args);
}

// Groups consecutive concurrent calls into runs of up to MAX_PARALLEL_TOOLS
// (at most MAX_PARALLEL_AGENTS of them subagents) so the dispatch loop can
// await them together; any other call stays in its own single-item batch and
// keeps strict turn order relative to its neighbors.
export function groupToolBatches(tools, definitions) {
  const batches = [];
  let i = 0;
  while (i < tools.length) {
    let j = i + 1;
    if (runsConcurrently(tools[i], definitions)) {
      let agents = tools[i].name === DELEGATE_TOOL_NAME ? 1 : 0;
      while (j < tools.length && j - i < MAX_PARALLEL_TOOLS && runsConcurrently(tools[j], definitions)) {
        if (tools[j].name === DELEGATE_TOOL_NAME && ++agents > MAX_PARALLEL_AGENTS) break;
        j++;
      }
    }
    batches.push(tools.slice(i, j).map((tool, offset) => ({ tool, index: i + offset })));
    i = j;
  }
  return batches;
}

// The activity line for a finished call: its error, or the same one-line
// summary its step row shows (src/tool-presentation.js).
export function summarizeToolResult(result = {}, tool = null) {
  result ??= {};
  if (result.error) return result.error;
  return toolStepSummary(tool, result);
}

export const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

const riskCategories = (risk) => [...new Set(risk.findings.map((finding) => finding.category))].join("/").slice(0, 80);

// src/skipped-steps.js decides at the end of the run whether it can.
const KEPT_STEP = " The user may be able to approve this step in Needs review after the run.";

// Scheduled runs have nobody to approve a risky command: refuse it with the
// reason and the ways forward, instead of a generic "user denied".
function headlessRiskDenial(risk, kept) {
  return {
    error: `Not executed: this shell command was flagged as risky (${risk.findings.map((finding) => finding.label).join("; ")}) `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + "in an interactive Gizmo session and choose Always allow there, which saves a rule for this exact command in this folder "
      + `to ${APPROVALS_PATH}.${kept ? KEPT_STEP : ""}`,
    denied: true, risk, not_executed: true, approval_status: "skipped",
  };
}

// A definition's approval ("always", "never" or none). A tool with several
// operations may compute it from the call's arguments; one that cannot be
// computed must ask, even when ordinary changes run automatically.
function approvalOf(definition, tool) {
  const approval = definition?.approval;
  if (typeof approval !== "function") return approval;
  try { return approval(ownToolArgs(tool.name, tool.args ?? {})); } catch { return "always"; }
}

// A definition may describe its own approval: approvalDetail(args, context)
// returns { approval_text, risk?, effect? } or nothing to keep the tool's
// usual approval text. The context belongs to the current dispatch.
async function approvalRequest(tool, definition, risk, context) {
  const request = risk ? { ...tool, risk } : tool;
  if (typeof definition?.approvalDetail !== "function") return { request, detail: null };
  try {
    const detail = await definition.approvalDetail(ownToolArgs(tool.name, tool.args ?? {}), context);
    // No detail for this call: the tool's usual approval text.
    if (!detail) return { request, detail: null };
    const findings = [...(risk?.findings ?? []), ...(detail?.risk?.findings ?? [])];
    return { request: { ...request, approval_text: String(detail?.approval_text ?? ""), ...(findings.length ? { risk: { findings } } : {}) }, detail };
  } catch (error) {
    return { request: { ...request, approval_text: `Details unavailable: ${error.message}` }, detail: null, unavailable: true };
  }
}

// What the approval says the call will do (approvalEffect, built by code from
// the arguments and findings) and, apart from it, the model's own reason:
// the prose of the reply that made the call. Neither when the tool cannot be
// described: the approval keeps its usual text.
function plainWords(tool, request, detail, { turn, location }) {
  const effect = approvalEffect(tool, { detail, risk: request.risk, location });
  if (!effect) return {};
  const reason = modelReason(turn.roundText);
  return { effect, ...(reason ? { reason } : {}) };
}

// Use the winning decision, before the call leaves dispatch. The same
// operation could ask for a different reason after a rule or mode changes.
function approvalReasonFor(source, { review, elevated, managed }) {
  if (review) return "review";
  if (elevated) return "administrator";
  if (source === "always" && managed) return "managed";
  if (source === "default") return "restricted";
  if (source === "rule" || source === "risk") return source;
  return "required";
}

// Tools that ask on every call (alwaysConfirm, e.g. run_shell_elevated)
// cannot run without a person to approve them.
function headlessAlwaysConfirmDenial(tool, elevated) {
  return {
    error: `Not executed: ${tool.name} needs the user's approval for every call${elevated ? " (it runs as Administrator)" : ""}, `
      + "and this unattended run has no one to approve it. Do not retry or work around it. Tell the user so they can run it "
      + "directly with a bot in Gizmo.",
    denied: true, not_executed: true, approval_status: "skipped",
  };
}

// Subagents never run elevated, including calls a feature marks at dispatch.
function subagentElevationDenial(tool, agent) {
  return {
    error: `Not executed: this ${tool.name} call would run as Administrator, and a subagent runs nothing elevated. Nothing was changed. `
      + `Do not retry or work around it. Finish with what you have and report this step as a gap: the ${agent.label} subagent cannot do it, `
      + "the main conversation can, with the user's approval.",
    denied: true, not_executed: true, needs_admin: true, approval_status: "blocked",
  };
}

// An unattended task has nobody to approve a restricted step. Distinguish
// the reason from an explicit denial by the user.
function headlessApprovalDenial(tool, source, kept) {
  const why = source === "default" ? "this task requires approval for changes"
    : source === "rule" ? `an approval rule in ${APPROVALS_PATH} says to ask first` : "it asks before every call";
  return {
    error: `Not executed: ${tool.name} needs the user's approval (${why}), and this unattended run has no one to approve it. ` +
      "Nobody was asked. Do not retry or work around it. Tell the user so they can run it directly with a bot in Gizmo." + (kept ? KEPT_STEP : ""),
    denied: true, not_executed: true, approval_status: "skipped",
  };
}

const updateRejection = () => ({ error: 'Not executed: task update received before dispatch; pending proposal rejected.', not_executed: true, blocked_by_update: true });
const DEADLINE_REJECTION = "Not executed: the request has used its time budget. Report what is done and what remains.";
const deadlineRejection = () => notExecuted(DEADLINE_REJECTION);
const userDenial = () => ({ error: "User denied this operation; nothing executed. Do not retry without new user direction.",
  denied: true, not_executed: true, approval_status: "denied" });

// Tools can opt out of the task record with evidence: false.
const UNRECORDED_TOOLS = new Set([...FEATURE_UNRECORDED_TOOLS, ...TOOL_DEFINITIONS
  .filter((definition) => definition.evidence === false).map((definition) => definition.function.name)]);
const recordsEvidence = (tool) => !UNRECORDED_TOOLS.has(tool.name);
// A thrown value as an error message: a string, an object or an empty Error
// is still a failure.
function thrownMessage(err) {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message || "The tool failed without an error message.";
}
// Non-consecutive loop detection (detectRepetition).
const CYCLE_WINDOW = 12;
const CYCLE_REPEATS = 5;

// A tool's onOutput(text) callback: forwards chunks to the frame's sink as
// step progress. A display failure never affects the tool.
export function liveOutput(sink, tool) {
  return (text) => {
    if (typeof text !== "string" || !text || typeof sink?.toolProgress !== "function") return;
    try { sink.toolProgress(tool, text); } catch { /* display only */ }
  };
}

export function installToolDispatch(ctx) {
  const managed = ctx.dependencies?.machinePolicy ?? machinePolicy();
  const { telemetry, toolStarts, actionIds, featureClaims, featureRefusals, checkCurrent, isCurrent } = ctx;
  // Feature dispatch hooks (src/features/index.js) see the agent's feature
  // states and the active task.
  const hookContext = (extra) => ({ taskId: ctx.activeTaskEvidence?.taskId ?? null, ...extra });
  const isHeadless = () => ctx.isHeadless();
  const readOnly = (turn, tool) => isReadOnlyTool(tool.name, turn.toolset.definitions, tool.args);
  // The host's ceiling covers every frame before feature claims, approvals
  // or Always allow rules. A refused proposal never opens a pending write.
  function readOnlyRefusal(turn, tool) {
    const root = turn.current?.turn;
    const refusal = ctx.dependencies?.admitTool?.(tool) ?? root?.policy?.admitProposal?.(root, tool);
    if (refusal) return { ...refusal, approval_status: refusal.approval_status === "denied" ? "denied" : "blocked" };
    if (!ctx.dependencies?.readOnly || readOnly(turn, tool)) return null;
    return { error: "Not executed. This run is read-only. Report the missing step without retrying it.",
      denied: true, not_executed: true, approval_status: "blocked" };
  }
  // A run that went on after waiting for the user (src/waiting-runs.js):
  // what it changed before is not done again, by any frame.
  function repeatRefusal(turn, tool) {
    const { doneSteps } = ctx.dependencies ?? {};
    return doneSteps && !readOnly(turn, tool) ? doneSteps.refuse(tool) : null;
  }
  function inspectionKey(turn, tool) {
    const definition = turn.toolset.definitions.find(item => item.function?.name === tool.name);
    try { return definition?.inspectionKey?.(ownToolArgs(tool.name, tool.args)); }
    catch { return null; } // Invalid arguments get their usual validation result.
  }
  // Approval-file warnings are shown once, not on every call.
  const shownApprovalWarnings = new Set();
  function warnOnce(sink, warning) {
    if (shownApprovalWarnings.has(warning)) return;
    shownApprovalWarnings.add(warning);
    sink.activity(warning, "warning");
  }

  // A frame is current while its request is, and until its own signal (the
  // request's, or a subagent's linked to it) aborts.
  function checkTurn(turn) {
    checkCurrent(turn.current);
    turn.signal.throwIfAborted();
  }

  // An approval may have another queued behind it. Restore the running
  // tools only after the last answer, never over a stop or a new chat.
  function showRunningTools(turn, fallback) {
    if (turn.pendingApprovals || turn.signal.aborted || !isCurrent(turn.current) || ctx.ui.prompting) return;
    const [tool] = turn.runningTools ?? [fallback]; // /tools test has no batch.
    if (!tool) return;
    const count = turn.runningTools?.size ?? 1;
    turn.sink.setState(count > 1 ? `Tools (${count})` : `Tool: ${tool.name}`, true);
  }

  async function confirmCall(turn, request, options, refused, recordDecision) {
    turn.pendingApprovals = (turn.pendingApprovals ?? 0) + 1;
    try {
      turn.sink.setState(WAITING_FOR_ANSWER, true);
      // Record before releasing the queue. A second frame may already
      // be waiting in it for exactly the decision the user just made.
      return await ctx.promptSerially(async () => {
        if (refused()) return false;
        telemetry.approvalAsked(request);
        turn.current.approvalOpen = true;
        let answer;
        try { answer = await ctx.ui.confirmTool(request, options); } finally { turn.current.approvalOpen = false; }
        if (!options.signal.aborted) recordDecision(answer);
        return answer;
      }, options);
    } finally {
      turn.pendingApprovals--;
      showRunningTools(turn, request);
    }
  }

  async function dispatchTool(tool, turn, onDispatch = () => {}) {
    const { current, sink, toolset } = turn;
    checkTurn(turn);
    // The batch's recovery checkpoint can itself use up the budget.
    if (current.deadline?.expired) return deadlineRejection();
    const proposalRevision = current.steeringRevision;
    // A follow-up or a correction can supersede the proposal at any
    // wait, including the wait for the approval rules file's lock.
    const proposalChanged = () => {
      checkTurn(turn);
      return current.steeringRevision !== proposalRevision || current.pendingUpdate;
    };
    const proposalRefusal = () => proposalChanged() ? updateRejection() : current.deadline?.expired ? deadlineRejection() : null;
    const context = { signal: turn.signal, requestId: current.id, generation: current.generation,
      actionId: actionIds.get(tool) ?? null, replyId: turn.replyRecord?.id,
      ...(current.review && !current.review.step && { singleDirectory: true }),
      scheduled: Boolean(ctx.dependencies?.scheduledJob),
      authorizedSkillName: authoredSkillName(ctx, tool.args), conversationId: ctx.conversationId,
      // What a running /learn task learns from ("" otherwise): save_skill
      // then takes the skills the model names.
      learningSource: ctx.learningSource() ?? "",
      // Where relative paths start: the chat's folder, else the directory
      // Gizmo was started from. Custom tools read it instead of process.cwd().
      workspace: workspaceDirectory(),
      // Live output of a long-running tool, for the user's view only: it
      // never reaches the result, history or diagnostics.
      onOutput: liveOutput(sink, tool),
      // The call comes from a subagent's frame, which runs nothing elevated.
      subagent: Boolean(turn.agent),
      // The desktop chat the call is for (src/agent/agent-state.js), or null.
      // A subagent's calls are its parent chat's.
      chatId: ctx.chatId,
      // A new task cannot grant itself more access than its creator.
      approvalMode: () => ctx.currentMode(),
      // What failed lately in this conversation and how it reaches its model: names
      // and kinds only (src/telemetry.js), never arguments, results or text.
      workFacts: () => ({ ...telemetry.recentTrouble(), toolMode: ctx.toolMode, profile: ctx.requestProfile(ctx.toolMode, {}).id }) };
    // A frame's own policy (a subagent's access, budget, desktop claim) is
    // checked before anything else, so a refused call never asks the user.
    const refused = readOnlyRefusal(turn, tool) ?? turn.admit?.(tool);
    if (refused) return refused;
    const evidence = ctx.activeTaskEvidence;
    const denials = evidence?.denials;
    const definition = toolset.definitions.find((candidate) => candidate.function?.name === tool.name);
    let keys, editTarget, selection, equivalent;
    function denialKeys() {
      if (keys) return keys;
      const args = ownToolArgs(tool.name, tool.args);
      const name = definition?.shellCommand === "local" ? "run_shell" : tool.name;
      let targets;
      try { targets = definition?.approvalTargets?.(args); } catch { /* Normal validation handles malformed input. */ }
      ({ keys, editTarget, selection, equivalent } = refusalKeys(name, args, targets));
      return keys;
    }
    // The user's latest message reopens what they refused before it
    // (src/agent/refusal-review.js). A retry is always a fresh decision
    // about this one call, even if another file was just granted access to
    // the entire workspace. A second refusal holds until their next message.
    const review = current.reconsider;
    const knowledge = isKnowledgeWrite(tool.name);
    const reopened = knowledge ? review?.knowledge?.keys : review?.keys;
    const refusalMarks = () => [...denialKeys(), selection, equivalent].filter(Boolean);
    const retry = Boolean(reopened?.size) && (knowledge
      ? denialKeys().every(key => reopened.has(key)) && review.knowledge.matches(tool)
      : refusalMarks().some(key => reopened.has(key)));
    let confirmedRetry = false;
    const refusedBy = (set, exception) => {
      if (!set?.size) return false;
      const refused = key => set.has(key) && !exception?.has(key);
      return set.size >= MAX_DENIALS || denialKeys().some(refused) || Boolean(equivalent && refused(equivalent));
    };
    const root = current.turn;
    // A parallel frame may have spent a one-time exception while this
    // proposal was waiting for the prompt or its final dispatch.
    const deniedBefore = () => !confirmedRetry && root?.policy?.admitProposal?.(root, tool) ||
      refusedBy(ctx.ui.previousDenials) ||
      refusedBy(denials, retry && (confirmedRetry || current.reconsider === review) ? reopened : null);
    // remembered: the answer also saves a rule, so it approves this call too.
    const recordDecision = (answer, remembered) => {
      // A parallel tool can use up the budget during a prompt. Still
      // remember the user's refusal unless the proposal itself changed.
      if (!denials || proposalChanged()) return;
      if (retry) {
        confirmedRetry = answer === true;
        if (knowledge) review.knowledge = null;
        else {
          for (const key of refusalMarks()) reopened.delete(key);
          if (confirmedRetry) evidence.withdrawRefusal(refusalMarks());
        }
      }
      if (answer === false) {
        const refused = denialKeys();
        evidence.recordRefusal([...refused, ...[selection, equivalent].filter(Boolean)], tool.name);
      }
      if (answer === false || answer === true || remembered) root?.policy?.onApprovalDecision?.(root, tool, answer !== false);
    };
    if (deniedBefore()) return userDenial();
    if (toolDisabled(tool.name, managed)) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "policy" });
      return { error: "Disabled by your administrator. Nothing ran.", denied: true, not_executed: true, approval_status: "blocked" };
    }
    let approvalRules = loadApprovalRules();
    for (const warning of approvalRules.warnings) warnOnce(sink, warning);
    // PowerShell commands are parsed first: a syntax error never runs, and
    // the parsed commands add precise findings to the text classifier's.
    // A deny rule still wins without a parse.
    const denied = deniedEverywhere(approvalRules.rules, tool);
    // Features and definitions can have their own preflight: validation,
    // risk findings and details for the approval text.
    // A tool with a current directory of its own (a shell session after
    // Set-Location) says where this call's relative paths start.
    const location = featureToolLocation(ctx.featureStates, tool);
    const preflight = denied ? null : await (featurePreflight(tool, { signal: context.signal }) ??
      definition?.preflight?.(ownToolArgs(tool.name, tool.args ?? {}), context) ?? preflightShell(tool, { signal: context.signal, location }));
    checkTurn(turn);
    if (preflight?.blocked) {
      const errors = preflight.errors ?? [];
      recordDiagnostic(preflight.diagnostic ?? "command_syntax", { tool: tool.name, count: errors.length });
      return { error: preflight.message, not_executed: true,
        ...(errors.length ? { syntax_errors: errors.slice(0, 10).map(({ line, column, message }) => ({ line, column, message })) } : {}) };
    }
    // Whether the user may approve this very call after the run. A subagent's
    // calls are not in the saved conversation it is read back from.
    const keepable = async () => turn.agent || tool.args?.batch_link || definition?.elevated ? null
      : { workspace: context.workspace, location, changed: tool.name === "run_shell" && location !== undefined && await sessionChanged(context.signal) };
    // Feature checks (run_remote: target hosts, read-only hosts, production,
    // fan-out, unattended runs). A refusal never runs anything.
    const assessment = denied ? null : await assessFeatureTool(tool, { headless: isHeadless(), signal: context.signal, featureStates: ctx.featureStates,
      chatId: context.chatId });
    checkTurn(turn);
    if (assessment?.blocked) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "policy" });
      const kept = isHeadless() && assessment.blocked.approval_status === "skipped" && ctx.ui.skippedApproval?.(tool, "required", null, await keepable());
      const blocked = kept ? { ...assessment.blocked, error: assessment.blocked.error + KEPT_STEP } : assessment.blocked;
      return assessment.invalid ? blocked : { approval_status: "blocked", ...blocked };
    }
    // Recheck for a follow-up without spending another subagent tool call.
    const superseded = proposalRefusal();
    if (superseded) return superseded;
    const elevated = definition?.elevated === true || assessment?.elevated === true;
    if (elevated && turn.agent) {
      recordDiagnostic("approval", { tool: tool.name, decision: "refused", source: "subagent" });
      return subagentElevationDenial(tool, turn.agent);
    }
    const approval = approvalOf(definition, tool);
    // Only a flagged command needs the closer look.
    const flagged = !denied && shellCommandRisk(tool, { location, parsedFindings: preflight?.findings }) !== null;
    const looked = flagged && await commandLooked(tool, context.signal);
    checkTurn(turn);
    // A step a scheduled run skipped asks as it would have in chat, with
    // Always allow where that is offered.
    const oneTimeReview = current.review && !current.review.step;
    const approvalOptions = {
      readOnly: readOnly(turn, tool), confirmTools: ctx.confirmTools(),
      approval, rules: approvalRules.rules,
      parsedFindings: preflight?.findings, toolFindings: assessment?.findings, policy: assessment?.policy,
      alwaysConfirm: Boolean(oneTimeReview || retry) || definition?.alwaysConfirm === true || managed.requireApproval.includes(tool.name) ||
        Boolean(current.turn?.policy?.confirmProposal?.(current.turn, tool)),
      location, learning: Boolean(context.learningSource),
      attended: !isHeadless(), looked,
    };
    // It still asks when a rule saved since would let it through.
    if (current.review?.step && decideApproval(tool, approvalOptions).decision === "allow") approvalOptions.alwaysConfirm = true;
    const { decision, source, risk, policy, folder, overrides } = decideApproval(tool, approvalOptions);
    // What the rules say when the call runs (rulesStillApply).
    let currentDecision = decision;
    if (decision !== "allow" || source === "rule") recordDiagnostic("approval", { tool: tool.name, decision, source });
    // Categories only: the command text is a tool argument and never logged.
    if (risk) recordDiagnostic("command_risk", { tool: tool.name, decision, kind: riskCategories(risk), count: risk.findings.length });
    if (decision === "deny") {
      // Said once: a rule earlier in the list would have let this through.
      if (overrides) warnOnce(sink, `A block rule in ${APPROVALS_PATH} stopped ${tool.name} although an earlier rule there matches it: block rules apply wherever they are in the list.`);
      return { error: `Blocked by an approval rule in ${APPROVALS_PATH}; nothing executed. Do not retry; ask the user if this is needed.`,
        denied: true, not_executed: true, approval_status: "blocked" };
    }
    let scoped, reviewedRule;
    if (decision === "ask") {
      const targets = assessment?.targets;
      const reviewRequired = source === "always" || Boolean(policy) || approval === "always";
      const allowAlways = tool.name !== "save_skill" && !reviewRequired && !(targets && risk) && !elevated;
      if (allowAlways && !turn.agent?.name?.startsWith("@") && (!risk || tool.name === "run_shell") &&
          !approvalRules.warnings.length) {
        scoped = scopedApproval(tool, { task: ctx.activeTaskEvidence, rules: approvalRules.rules, location, folder });
        // A step kept from a scheduled run always asks, whatever was allowed since.
        if (current.review?.step && scoped?.match) scoped = null;
        if (scoped?.warning) warnOnce(sink, scoped.warning);
        if (scoped?.match) {
          reviewedRule = scoped.offer.rule;
          return runAction();
        }
      }
      const approvalReason = approvalReasonFor(source, {
        review: oneTimeReview || retry, elevated, managed: managed.requireApproval.includes(tool.name),
      });
      // A scheduled run's own mode is its task's (src/scheduler.js sets it).
      if (isHeadless()) {
        const eligible = !turn.agent && !reviewRequired && !elevated && !risk &&
          !tool.args.batch_link && (source === "default" || source === "rule");
        const kept = ctx.ui.skippedApproval?.(tool, approvalReason, eligible ? { actionId: context.actionId, workspace: context.workspace } : null,
          elevated ? null : await keepable());
        checkTurn(turn);
        if (source === "always") return headlessAlwaysConfirmDenial(tool, elevated);
        if (risk) return headlessRiskDenial(risk, kept);
        return headlessApprovalDenial(tool, source, kept);
      }
      if (typeof ctx.ui.confirmTool !== "function") throw new Error("Tool approval UI is unavailable; nothing executed.");
      // The UI receives the risk twice: as tool.risk (folded into the
      // approval text by formatToolApproval) and as options.risk.
      // elevated marks a call that runs as Administrator (badge, [ADMIN]);
      // targets (run_remote) lists the hosts and why the prompt is forced.
      // agent names the subagent asking, so the user knows who wants it.
      // A forced, always-ask or risky remote prompt cannot become an "always allow" rule.
      // A detail that never settles (a page that stopped answering) must not
      // keep /stop from ending the request.
      const { request: base, detail, unavailable } = await awaitWithSignal(approvalRequest(tool, definition, risk, context), context.signal);
      const withdrawn = proposalRefusal();
      if (withdrawn) return withdrawn;
      if (reviewRequired && unavailable) {
        return { error: "Gizmo could not prepare the required approval details. Nothing ran.", not_executed: true };
      }
      const request = { ...base, ...plainWords(tool, base, detail, { turn, location }), ...(preflight?.details ? { details: preflight.details } : {}),
        ...(reviewRequired ? { reviewRequired: true } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}), ...(turn.agent ? { agent: turn.agent.label } : {}) };
      if (reviewRequired && formatToolApproval(request).length > MAX_APPROVAL_LABEL) {
        return { error: "The request is too large to show for approval. Split it into smaller requests. Nothing ran.", not_executed: true };
      }
      // What "Always allow" saves is worked out before asking, so the prompt
      // states its scope and the rule saved is the one described. When no
      // rule can be saved the prompt says why instead of offering it.
      const offer = allowAlways ? scoped?.offer ?? alwaysAllowOffer(tool, { folder, location }) : null;
      reviewedRule = offer?.rule;
      const always = offer?.rule ? { allowAlways: true, alwaysScope: offer.scope }
        : { allowAlways: false, ...(offer?.unavailable ? { alwaysUnavailable: offer.unavailable } : {}) };
      if (scoped?.offer) Object.assign(always, { allowTask: scoped.task, allowBot: true, approvalOwner: scoped.name });
      // Whether the answer is a choice to remember that the prompt offered.
      const remembers = answer => answer === "always" && Boolean(offer?.rule) ||
        answer === "task" && Boolean(always.allowTask) || answer === "bot" && Boolean(always.allowBot);
      const approved = await confirmCall(turn, request, { ...context, ...always, approvalReason,
        ...(current.review?.skippedReason && { skippedReason: current.review.skippedReason }), ...(request.risk ? { risk: request.risk } : {}),
        ...(elevated ? { elevated: true } : {}), ...(targets ? { targets } : {}), ...(turn.agent ? { agent: turn.agent.label } : {}) },
      () => deniedBefore() || proposalRefusal(), answer => recordDecision(answer, remembers(answer)));
      if (remembers(approved)) return rememberAfterSuccess(offer, approved);
      const superseded = proposalRefusal();
      if (superseded) return superseded;
      if (approved !== true) {
        return userDenial();
      }
    }
    return runAction();

    // An explicit Always allow choice needs a visible outcome even when a
    // final check refuses the action, the handler throws or the task changes.
    // Keep the notice out of the tool result and out of replacement chats.
    async function rememberAfterSuccess(offer, choice) {
      const active = () => isCurrent(current) && !turn.signal.aborted;
      let saved;
      let reason = "The task changed before the action ran.";
      try {
        const superseded = proposalRefusal();
        if (superseded) return superseded;
        try { await waitForApprovalRules(); }
        catch {
          const refusal = proposalRefusal();
          if (refusal) return refusal;
          reason = "Gizmo couldn't check the approval rules.";
          return { error: "The approval rules could not be checked. Nothing ran.", not_executed: true };
        }
        reason = "Gizmo couldn't confirm that the action succeeded.";
        const result = await runAction(choice);
        if (result?.not_executed || result?.denied) {
          reason = "The action didn't run.";
          return result;
        }
        if (!result || toolResultState(result, tool) !== "submitted") return result;
        reason = "The task or approval rules changed.";
        try {
          const stillValid = () => active() && !current.pendingUpdate && current.steeringRevision === proposalRevision && approvalRulesUnchanged(approvalRules);
          saved = choice === "always" ? await addApprovalRuleAsync(offer.rule, APPROVALS_PATH, stillValid) : await scoped.save(choice, stillValid);
        } catch (error) {
          reason = `Gizmo couldn't update the approval rules. ${error.message}`;
        }
        if (saved && active() && choice !== "always") {
          const who = choice === "task" ? "This task only" : `${scoped.name} only, including scheduled work`;
          ctx.ui.message("SYSTEM", `${who}. Gizmo can skip this prompt for ${offer.scope}. Revoke permission #${saved.id.slice(0, 8)} in Settings, Permissions.`);
        } else if (saved && active()) {
          sink.activity(`Approval rule added to ${APPROVALS_PATH}: ${describeRule(saved)}`);
          ctx.ui.message("SYSTEM", `Saved an approval rule: this prompt is skipped from now on for ${offer.scope}. `
            + `Change or remove it in Settings, Permissions (${APPROVALS_PATH}).`);
        }
        return result;
      } finally {
        if (!saved && active()) ctx.ui.message("SYSTEM", `Gizmo didn't save your “${choice === "task" ? "Allow for this task" : "Always allow"}” choice. ${reason}`);
      }
    }

    // Another card, chat or process can save a permission while this prompt
    // waits. The answer still holds if the rules now in force ask about this
    // call for the same reason, or already allow it. A choice to remember
    // must also still be the one that was offered.
    function rulesStillApply(saving) {
      const usingGrant = Boolean(scoped?.match || saving === "bot" || saving === "task");
      const grantHolds = !scoped?.offer || scoped.unchanged({ usingGrant });
      if (approvalRulesUnchanged(approvalRules) && grantHolds) return true;
      // An existing grant is pinned to the exact Ask rule it was given for.
      if (scoped?.match || scoped?.offer && !scoped.unchanged({ usingGrant: false })) return false;
      const fresh = loadApprovalRules();
      if (fresh.warnings.length || !approvalRulesUnchanged(fresh)) return false;
      const next = decideApproval(tool, { ...approvalOptions, rules: fresh.rules });
      const allowed = decision === "ask" && next.decision === "allow";
      if (!allowed && (next.decision !== decision || next.source !== source)) return false;
      // Another Ask rule for this call needs its own decision.
      if (next.decision === "ask" &&
          promptRuleId(fresh.rules, tool, location) !== promptRuleId(approvalRules.rules, tool, location)) return false;
      // The saved rule would go above an Ask or Block rule the user has
      // added since, and could switch it off for other calls.
      if (saving === "always" && addsRestriction(approvalRules.rules, fresh.rules)) return false;
      // A choice for this task or bot stays pinned to the Ask rule it was
      // offered for, so it answers no other rule, and stays so when a new
      // rule allows the call meanwhile.
      if (usingGrant && !allowed) {
        const again = scopedApproval(tool, { task: ctx.activeTaskEvidence, rules: fresh.rules, location, folder });
        if (!again?.offer || again.offer.scope !== scoped.offer.scope) return false;
        scoped = again;
      }
      approvalRules = fresh;
      approvalOptions.rules = fresh.rules;
      currentDecision = next.decision;
      return true;
    }

    async function runAction(saving) {
      const stale = proposalRefusal();
      if (stale) return stale;
      // A subagent runs inside the calling frame, so delegation is the engine's
      // own handler rather than a registry entry.
      const handler = tool.name === DELEGATE_TOOL_NAME
        ? (args, callContext) => ctx.runSubagent(args, callContext, turn, tool)
        : toolset.registry[tool.name];
      if (typeof handler !== "function") throw new Error(`Tool handler for ${tool.name} is not implemented.`);
      const result = await awaitWithSignal(Promise.resolve().then(() => {
        const refusal = proposalRefusal();
        if (refusal) return refusal;
        if (deniedBefore()) return userDenial();
        // Cover edits during asynchronous preflight too, including a
        // newly added block or a pinned script changed since an auto-allow.
        if (!rulesStillApply(saving) || reviewedRule && !offerStillMatches(tool, reviewedRule, location) ||
            source === "rule" && decideApproval(tool, approvalOptions).decision !== currentDecision) {
          return { error: "The approval rules, destination or script changed. Review the action again. Nothing ran.",
            not_executed: true, approval_status: "blocked" };
        }
        if (current.review && !current.review.stillValid(tool)) {
          return { error: "This review is no longer current. Nothing ran.", not_executed: true, approval_status: "blocked" };
        }
        // Features recheck what their claim bound before approval.
        const featureRefusal = checkFeatureCall(ctx.featureStates, tool, featureClaims.get(tool),
          hookContext({ signal: context.signal, actionId: actionIds.get(tool) ?? null }));
        if (featureRefusal) return featureRefusal;
        // Parameters a feature added (a batch_link) are its hooks', not the tool's.
        const args = ownToolArgs(tool.name, tool.args);
        if (current.deadline?.expired) return deadlineRejection();
        if (tool.name === "run_shell" && isHeadless() && tool.args?.fresh !== true) sessionCommands.push(tool.args?.command);
        // The watchdog names the tool running during a stall (src/watchdog.js).
        const finished = toolStarted(tool.name);
        try {
          const extras = root?.policy?.toolContext?.(root, tool);
          // A handler can take effect before it even returns a promise.
          onDispatch();
          const call = Promise.resolve(handler(args, extras ? { ...context, ...extras } : context)).finally(finished);
          // A stop or the deadline gives up on the call, not the tool: until
          // it returns, its change counts as running (src/task-evidence.js).
          const actionId = actionIds.get(tool);
          if (actionId && !/^(?:blocked|running):/.test(actionId)) turn.taskEvidence?.untilReturned?.(actionId, call);
          return call;
        } catch (error) { finished(); throw error; }
      }), context.signal);
      if (tool.name === "save_skill" && result?.action === "skill_saved") settleSkillRequest(ctx, result.name);
      return result;
    }
  }

  // Runs a reply's tool calls in batches (read-only calls together, each
  // mutating call alone). Steps close as they settle, but history, evidence,
  // policy and repeat detection all follow the model's call order.
  async function runToolCalls(turn, tools) {
    const { current, history, mode, signal, toolset } = turn;
    // Reserve a result for every accepted native call before awaiting any
    // work. Cancellation/reset can never leave an orphaned call group.
    const resultStart = history.length;
    for (const tool of tools) history.push(toolResultMessage(tool,
      { error: "Not executed: request stopped before this operation ran.", not_executed: true }, mode));
    turn.failureStop = "";
    // A direct call to a tool of an unloaded group loads the group.
    const loadedGroups = toolset.autoActivate(tools);
    let sequenceFailure = null;
    // Results recorded since the last checkpoint. The next batch's
    // pre-dispatch checkpoint saves them; otherwise one save after the loop.
    let unsaved = false;
    for (const group of groupToolBatches(tools, toolset.definitions)) {
      if (!isCurrent(current) || signal.aborted || turn.failureStop) break;
      // A task update or deadline stops the whole group before it claims
      // actions. A failed read still permits later independent reads, but
      // even a read can depend on a failed change.
      const stopped = current.pendingUpdate ? "Not executed: task update received; proposal rejected."
        : current.deadline?.expired ? DEADLINE_REJECTION : null;
      const batch = [];
      for (const item of group) {
        const { tool, index } = item;
        if (!stopped && (!sequenceFailure || (sequenceFailure.readOnly && readOnly(turn, tool)))) {
          batch.push(item);
          continue;
        }
        const error = stopped ?? `Not executed: an earlier operation in this reply ${sequenceFailure.reason}.`;
        const result = notExecuted(error);
        recordActivity(turn, tool, result, true);
        history[resultStart + index] = toolResultMessage(tool, result, mode);
        unsaved = true;
      }
      if (!batch.length) continue;
      const last = batch[batch.length - 1].index;
      const results = await dispatchBatch(turn, batch, tools, resultStart);
      // A replaced conversation owns no UI/history writes, even if an
      // extension ignores the signal and completes after /new or quit.
      if (!isCurrent(current)) break;
      for (const [i, { tool, index }] of batch.entries()) {
        if (results[i].status === "rejected") throw results[i].reason;
        const { result, preview, observed, durationMs } = results[i].value;
        const state = recordToolOutcome(turn, tool, result, observed);
        // Notes depend on call order. A preview already names its file, so
        // fitting an extra note cannot save a second, shortened copy.
        const noted = withGroupNote(withRepeatNote(turn, tool, preview), loadedGroups.get(tool));
        const sent = noted === preview ? preview : (await boundedOutcome(noted, tool, signal)).preview;
        if (!isCurrent(current)) return;
        telemetry.toolFinished(tool, sent, durationMs);
        const message = toolResultMessage(tool, sent, mode);
        history[resultStart + index] = message;
        // A frame can offer a shorter request-only copy of a result that
        // is also visible elsewhere. Keep the full receipt in history.
        const shorterMessage = turn.policy?.resultPreviewMessage?.(tool, sent);
        if (shorterMessage && JSON.stringify(shorterMessage).length < JSON.stringify(message).length) {
          (turn.resultPreviews ??= new WeakMap()).set(message, shorterMessage);
        }
        if (state !== "submitted" && !result.blocked_by_verification && (!sequenceFailure || sequenceFailure.readOnly)) {
          const reason = state === "outcome_unknown" ? "has an unknown outcome"
            : state === "not_executed" ? "did not run"
            : state === "failed" ? "failed" : "did not meet its condition";
          sequenceFailure = { reason: `(${tool.name}) ${reason}`, readOnly: onlyRead(turn, tool) };
        }
      }
      unsaved = true;
      if (last < tools.length - 1) await yieldToEventLoop();
    }
    if (unsaved && isCurrent(current)) await turn.checkpointTools(history, tools, resultStart, tools.length);
  }

  // Marks the batch in flight, checkpoints once, then runs every call in it.
  // Errors become results so one failing call cannot drop its neighbours'.
  async function dispatchBatch(turn, batch, tools, resultStart) {
    const { current, history, mode, signal, sink } = turn;
    turn.runningTools = new Set(batch.map(({ tool }) => tool));
    // Only these exact history slots are waiting for results. A restored
    // interruption can have identical text and even the same call ID.
    turn.pendingToolResults = new WeakMap();
    showRunningTools(turn);
    for (const { tool, index } of batch) {
      // Features may claim a call (a batch row for edit_file) or refuse it
      // before anything in this batch is dispatched or checkpointed.
      const refused = readOnlyRefusal(turn, tool) ?? await repeatRefusal(turn, tool);
      const prepared = refused ? { refused } : prepareFeatureCall(ctx.featureStates, tool, hookContext({ signal }));
      if (prepared.refused) featureRefusals.set(tool, prepared.refused);
      else featureClaims.set(tool, prepared.claims);
      if (!featureRefusals.has(tool) && !turn.verificationFollowUp && recordsEvidence(tool) && !readOnly(turn, tool)) {
        const unknown = turn.taskEvidence.unknownFor(tool.name, tool.args);
        const running = unknown ? null : turn.taskEvidence.runningFor(tool.name, tool.args);
        const action = unknown || running ? null : turn.taskEvidence.begin(tool.name, tool.args, inspectionKey(turn, tool));
        actionIds.set(tool, unknown ? `blocked:${unknown.id}` : running ? `running:${running.id}` : action.id);
        if (action) turn.ownActions?.add(action.id);
        const refusal = action ? bindFeatureCall(ctx.featureStates, tool, prepared.claims, action, hookContext({ signal })) : null;
        if (refusal) {
          featureRefusals.set(tool, refusal);
          turn.taskEvidence.discard(action.id);
        }
      }
      toolStarts.set(tool, Date.now());
      telemetry.toolStarted(tool);
      sink.toolStarted(tool);
      sink.activity(`${tool.name}\n${toolLocation(tool.args)}`, "detail");
      const placeholder = toolResultMessage(tool, { error: "Operation interrupted while awaiting completion; outcome unknown. Inspect state before retrying.", interrupted: true }, mode);
      history[resultStart + index] = placeholder;
      turn.pendingToolResults.set(placeholder, tool);
    }
    // One boundary checkpoint covers the whole batch: on a crash mid-batch
    // every call in flight is correctly reported as outcome-unknown, since
    // running them concurrently means none can be assumed to have finished.
    // Nothing is dispatched until it is on disk; a stop or /new that arrives
    // meanwhile is seen by each call's own check before it runs.
    const persisted = await turn.checkpointTools(history, tools, resultStart, batch[0].index);
    async function dispatchOne(tool) {
      let dispatched = false;
      try {
        if (featureRefusals.has(tool)) return featureRefusals.get(tool);
        if (turn.verificationFollowUp && !readOnly(turn, tool)) {
          return { error: 'Not executed: verification follow-up permits read-only calls only.', not_executed: true, blocked_by_verification: true };
        }
        if (current.pendingUpdate) return { error: 'Not executed: task update received; proposal rejected.', not_executed: true, blocked_by_update: true };
        if (actionIds.get(tool)?.startsWith('blocked:')) {
          return { error: 'Not executed: earlier matching action has an unknown effect. Inspect its target before retrying: '
            + 'the retry is allowed once a read of that target has succeeded.', not_executed: true, blocked_by_unknown: true };
        }
        if (actionIds.get(tool)?.startsWith('running:')) {
          if (turn.taskEvidence.stillReturning?.(actionIds.get(tool).slice('running:'.length))) {
            // A stopped call is also an unknown effect. A sibling that
            // claims success for this retry must still report the gap.
            return { error: 'Not executed: the same change was stopped earlier and has not returned yet, so it may still be taking effect. '
              + 'Look at its target once it has finished instead of repeating it.', not_executed: true, blocked_by_running: true, blocked_by_unknown: true };
          }
          return { error: 'Not executed: the same change is running now in another subagent. Check its result once it finishes instead of repeating it.',
            not_executed: true, blocked_by_running: true };
        }
        if (!persisted && !readOnly(turn, tool)) {
          return { error: "Not executed: pre-dispatch recovery checkpoint failed. Fix session storage before retrying.", not_executed: true };
        }
        // A call in flight is work for the request's deadline; a delegation
        // is not: its subagent's own rounds and calls are.
        const working = tool.name === DELEGATE_TOOL_NAME ? null : current.deadline?.work();
        try { return await dispatchTool(tool, turn, () => { dispatched = true; }); } finally { working?.(); }
      } catch (err) {
        if (signal.aborted) {
          return dispatched
            ? { error: "Cancelled while awaiting operation. It may have partially completed; inspect state before retrying.", cancelled: true }
            : { error: "Cancelled before operation dispatch; nothing executed.", not_executed: true };
        }
        reportIncident("tool_exception", { error: err, phase: tool.name });
        const error = thrownMessage(err);
        if (!dispatched) return notExecuted(error);
        return readOnly(turn, tool) ? { error } : outcomeUnknown(error);
      }
    }

    // Host-side failures (bounding a result or drawing a step) must not
    // end the request while another handler is still running.
    return Promise.allSettled(batch.map(async ({ tool }) => {
      const raw = await dispatchOne(tool);
      if (!isCurrent(current)) return;
      const undo = captureUndo(turn, tool, raw);
      if (undo) await undo;
      if (!isCurrent(current)) return;
      const durationMs = Date.now() - (toolStarts.get(tool) ?? Date.now());
      if (await failedWhileLooking(tool, raw, signal)) noteFailedLook(tool);
      const { result, preview, observed } = await boundedOutcome(raw, tool, signal);
      if (!isCurrent(current)) return;
      turn.runningTools.delete(tool);
      // Always close a stopped step too. The result says whether the call
      // ran, and the status line stays on "Stopping".
      sink.toolFinished(tool, result);
      if (!signal.aborted) sink.activity(summarizeToolResult(result, tool), "detail");
      showRunningTools(turn);
      return { result, preview, observed, durationMs };
    }));
  }

  // Display-only receipts must never interrupt the dispatch sequence.
  function recordActivity(turn, tool, result, failed) {
    try { observeCall(ctx, turn, tool, result, failed, onlyRead(turn, tool)); }
    catch { if (turn.current?.turn?.replyRecord) turn.current.turn.replyRecord.more = true; }
  }

  // Updates the frame's loop detection, pending screenshot and
  // outstanding-verification state in call order.
  function recordToolOutcome(turn, tool, result, observed) {
    const state = toolResultState(result, tool);
    const failed = failedToolState(state);
    ctx.recordToolCall(turn, tool, result, failed, failed ? summarizeToolResult(result, tool) : "");
    turn.onToolOutcome?.(tool, result, failed);
    // A wait on ongoing work may legitimately return the same progress
    // for several intervals. It is still bounded by the request budget.
    if (state === "waiting") turn.repeat = null;
    else detectRepetition(turn, tool, observed, failed);
    queueFeatureImage(turn, tool, result);
    if (!turn.agent && ctx.queuedImages.length) {
      turn.pendingImages.push(...ctx.queuedImages);
      ctx.queuedImages = [];
    }
    trackVerification(turn, tool, result);
    recordActivity(turn, tool, result, failed);
    return state;
  }

  // Stops the turn after three consecutive identical failing calls, or three
  // consecutive identical read-only calls that return the same result, or a
  // longer cycle (cycleRepeats). Repeating a successful mutating call is never
  // treated as "no progress".
  function detectRepetition(turn, tool, observed, failed) {
    const key = toolOperationKey(tool);
    const previous = turn.repeat?.key === key ? turn.repeat : null;
    const failures = failed ? (previous?.failures ?? 0) + 1 : 0;
    const sameResults = failed || !readOnly(turn, tool) ? 0
      : previous?.sameResults && previous.observed === observed ? previous.sameResults + 1 : 1;
    turn.repeat = { key, observed, failures, sameResults };
    if (failures >= 3) turn.failureStop = `Stopped after 3 identical failing ${tool.name} operations. Inspect the error and change the arguments or resolve the underlying problem before continuing.`;
    if (sameResults >= 3) turn.failureStop = `Stopped after 3 identical ${tool.name} operations returned the same result. Inspect progress before trying again.`;
    if (!turn.failureStop && cycleRepeats(turn, tool, `${key}\u0000${observed}`, failed) >= CYCLE_REPEATS) {
      turn.failureStop = `Stopped after the same ${tool.name} operation returned the same result ${CYCLE_REPEATS} times among the last ${CYCLE_WINDOW} calls ` +
        "with nothing changed in between. The request is going in circles; inspect progress before trying again.";
    }
  }

  // Non-consecutive loops (A, B, A, B, ...): occurrences of one exact call
  // and result among recent calls. A successful mutation clears the window,
  // since it can change what a later read returns.
  function cycleRepeats(turn, tool, entry, failed) {
    if (!failed && !readOnly(turn, tool)) {
      turn.recentCalls = [];
      return 0;
    }
    turn.recentCalls = [...(turn.recentCalls ?? []), entry].slice(-CYCLE_WINDOW);
    return turn.recentCalls.filter((recent) => recent === entry).length;
  }

  function boundedOutcome(raw, tool, signal) {
    return prepareResultViews(raw, { conversationId: ctx.conversationId, tool: tool.name, signal });
  }

  // A read-only call that returns the same result a second time usually
  // means the model lost track of what it already read. The note gives it a
  // chance to move on before the third repeat stops the turn.
  function withRepeatNote(turn, tool, result) {
    if (isToolFailure(result, tool) || !readOnly(turn, tool)) return result;
    if (turn.repeat?.key !== toolOperationKey(tool) || turn.repeat.sameResults < 2) return result;
    return { ...result, gizmo_note: "This exact call already returned this same result earlier in this request, and nothing has changed. " +
      "Use the earlier result instead of repeating the call; a third identical call stops the request." };
  }

  // Tells the model that its direct call loaded the tool's group.
  // First in the result, so it survives when the result is later sent
  // shortened: where the text bridge keeps the catalog cached, the request
  // builder adds the group's tools after this result (src/protocol.js).
  function withGroupNote(result, groupId) {
    if (!groupId || !result || typeof result !== "object" || Array.isArray(result)) return result;
    return { tool_group_loaded: `${groupId} (its tools stay available in this conversation)`, ...result };
  }

  // A feature tool's image (a page screenshot) is sent with the next model
  // request only, never stored.
  function queueFeatureImage(turn, tool, result) {
    const path = featureResultImage(tool, result);
    if (!path) return;
    try { turn.pendingImages.push(imageMessageForFile(path, `Image from the preceding ${tool.name} result. Inspect it for the current task.`, turn.modelProfile?.imageDetail ?? "auto")); }
    catch { turn.sink.activity(`The image from ${tool.name} could not be read; only its text result was sent to the model.`); }
  }

  // A search that found nothing or a file that is not there ends with a
  // failing exit code, but the command could not have changed anything: it
  // leaves no unfinished change behind. A command Gizmo does not know to be
  // a look (npm test, a script) that failed still does.
  // Nobody reads along in an unattended run, so there only a look that
  // simply found nothing counts: one that says what went wrong (no such file,
  // permission denied) is a source the report does not have.
  async function failedWhileLooking(tool, result, signal) {
    if (tool.name !== "run_shell" || result?.error || typeof result?.exit_code !== "number" || toolResultState(result, tool) !== "failed") return false;
    if (isHeadless() && (result.exit_code !== 1 || result.stderr?.trim() || !saysWhatWentWrong(tool.args?.command))) return false;
    return commandLooked(tool, signal);
  }

  // What an unattended run sent to its shell session, and whether any of it
  // may have left something there for the commands after it.
  const sessionCommands = [];
  async function sessionChanged(signal) {
    if (sessionCommands.length > 20) return true;
    try {
      for (const command of sessionCommands) if (!await leavesSession(command, { signal })) return true;
      return false;
    } catch { return true; }
  }

  // Whether a shell command can only search or read on this computer.
  async function commandLooked(tool, signal) {
    if (tool.name !== "run_shell") return false;
    try { return await onlyLooked(tool.args?.command, { signal }); } catch { return false; }
  }
  const onlyRead = (turn, tool) => isFailedLook(tool) || readOnly(turn, tool);

  // Host receipts and target-bound observations remain distinct from a
  // verified postcondition; graphical inspection alone proves no expected value.
  function trackVerification(turn, tool, result) {
    // A successful custom tool or shell exit only proves dispatch, never a
    // target postcondition. Exclusive skill installation checks itself, and
    // a delegation's effects are its subagent's own recorded calls.
    if (recordsEvidence(tool) && !result.blocked_by_unknown && !result.blocked_by_running && !result.blocked_by_verification && !featureRefusals.has(tool)) {
      if (isFailedLook(tool)) {
        turn.taskEvidence.discard(actionIds.get(tool));
        turn.ownActions?.delete(actionIds.get(tool));
        actionIds.delete(tool);
        return;
      }
      const reading = readOnly(turn, tool);
      if (!reading) turn.current.acted = true;
      if (!reading && !result.not_executed && !failedToolState(toolResultState(result, tool))) ctx.dependencies?.doneSteps?.note(tool);
      const action = turn.taskEvidence.record(tool.name, tool.args, result, reading ? "read-only" : "mutating", actionIds.get(tool), tool.id,
        reading ? inspectionKey(turn, tool) : null);
      if (tool.name === "edit_file" && action) noteEdit(ctx.activeTaskEvidence ?? turn.taskEvidence, action, tool.args);
      // A subagent's read can verify an action in the parent record. Notify
      // task-wide features from the root as soon as the observation lands.
      notifyFeatureEvidence(ctx.featureStates, ctx.activeTaskEvidence ?? turn.taskEvidence, hookContext({ signal: turn.signal }));
    }
  }

  return { checkTurn, dispatchTool, runToolCalls };
}
