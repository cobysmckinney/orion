// Per-agent metadata for the event log and debug packs: what the agent is
// doing, which tools ran and how long they took. Metadata only; never
// arguments, results or conversation text.
import { recordDiagnostic } from "./diagnostics.js";
import { failedToolState, toolResultState } from "./tool-results.js";
import { cacheWriteTokens, normalizeUsage } from "./usage.js";
import { BROWSER_OPERATIONS } from "./browser/operations.js";

const TIMELINE_LIMIT = 40;
// What went wrong lately, for a bug report (recentTrouble).
const TROUBLE_LIMIT = 40;

// A tool's operation is recorded before the tool validates its arguments, and
// the model can put any text there (a URL, a path). Only an operation the tool
// is known to have is recorded; anything else is "other".
const KNOWN_OPERATIONS = new Map([["browser", new Set(BROWSER_OPERATIONS)]]);

function toolAction(tool) {
  const operation = tool?.args?.operation;
  if (operation === undefined) return undefined;
  return KNOWN_OPERATIONS.get(tool.name)?.has(operation) ? operation : "other";
}

// A request's token totals across all of its replies (its subagents'
// included): counts only. A reply without usage adds nothing.
const NO_TOKENS = Object.freeze({ prompt: 0, cached: 0, cacheWrite: 0, completion: 0 });

// Gizmo held the call back: the user, a rule, a follow-up message or another
// guard decided so. That is a decision, not a fault.
const HELD_BACK = new Set(["denied", "blocked", "skipped"]);
const heldBack = result => Boolean(result?.denied) || HELD_BACK.has(result?.approval_status)
  || Object.keys(result ?? {}).some(key => key.startsWith("blocked_by_"));

function addTokens(totals, usage) {
  const counts = normalizeUsage(usage);
  if (!counts) return;
  totals.prompt += counts.input;
  totals.cached += counts.cached;
  totals.cacheWrite += cacheWriteTokens(usage) ?? 0;
  totals.completion += counts.output;
}

export function createTelemetry() {
  const timeline = [];
  let request = null;
  let compactions = 0;
  const noTrouble = () => ({ steps: [], requests: [], approvals: [], compactions: 0 });
  let trouble = noTrouble();
  const remember = (list, item) => { if (list.push(item) > TROUBLE_LIMIT) list.shift(); };

  return {
    requestStarted(id, mode, kind = "turn") {
      request = { id, mode, kind, startedAt: Date.now(), rounds: 0, toolCalls: 0, failures: 0, tokens: { ...NO_TOKENS }, maxResultChars: 0 };
      recordDiagnostic("request_started", { request: id, mode, kind });
    },

    replyReceived({ round, durationMs, chars, toolCalls, usage, timing }) {
      if (request) {
        request.rounds = round + 1;
        addTokens(request.tokens, usage);
      }
      recordDiagnostic("model_reply", {
        request: request?.id, round, duration_ms: durationMs, chars, tool_calls: toolCalls,
        build_ms: timing?.buildMs, start_to_model_ms: timing?.startToModelMs, first_text_ms: timing?.firstTextMs,
        prompt_tokens: usage?.prompt_tokens, completion_tokens: usage?.completion_tokens,
        cached_tokens: usage?.prompt_tokens_details?.cached_tokens,
        cache_write_tokens: cacheWriteTokens(usage),
        reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens,
      });
    },

    toolStarted(tool) {
      recordDiagnostic("tool_started", { request: request?.id, tool: tool.name, action: toolAction(tool) });
    },

    toolFinished(tool, result, durationMs) {
      const state = toolResultState(result, tool);
      const ok = !failedToolState(state);
      const failure = ok ? undefined : result?.error || (result?.exit_code
        ? `Exit ${result.exit_code}: ${result.stderr || "command failed"}` : state);
      const entry = recordDiagnostic("tool_finished", {
        request: request?.id, tool: tool.name, action: toolAction(tool), source: result?.source, ok,
        error: failure, duration_ms: durationMs, exit_code: result?.exit_code,
        result_chars: JSON.stringify(result ?? null)?.length,
      });
      for (const warning of result?.warnings || []) recordDiagnostic("tool_warning", { tool: tool.name, error: warning });
      if (request) {
        request.toolCalls++;
        if (!ok) request.failures++;
        request.maxResultChars = Math.max(request.maxResultChars, entry.result_chars ?? 0);
      }
      timeline.push({ at: entry.at, request: request?.id, tool: entry.tool, action: entry.action, ok, duration_ms: durationMs, failure: entry.failure });
      if (timeline.length > TIMELINE_LIMIT) timeline.shift();
      // Some kinds are read from loose text: a command that prints "Aborting"
      // is "cancelled", one that prints "line 512" a "server_error". Only a
      // call the user stopped is left out, and an exit code says more.
      const stopped = result?.cancelled || result?.not_executed && entry.failure === "cancelled";
      if (!ok && !heldBack(result) && !stopped) {
        const unnamed = ["other", "cancelled"].includes(entry.failure) || entry.failure === "server_error" && result?.exit_code;
        remember(trouble.steps, { tool: entry.tool, code: entry.error_code,
          failure: unnamed && state === "outcome_unknown" ? state : unnamed && result?.exit_code ? "command_failed" : entry.failure });
      }
    },

    approvalAsked(tool) { remember(trouble.approvals, tool.name); },

    compacted(details) {
      compactions++;
      trouble.compactions++;
      recordDiagnostic("context_compacted", { request: request?.id, ...details });
    },

    requestFinished(outcome, error) {
      if (!request) return;
      const entry = recordDiagnostic("request_finished", {
        request: request.id, outcome: outcome.replace(/\s+/g, "_").toLowerCase(), duration_ms: Date.now() - request.startedAt,
        rounds: request.rounds, tool_calls: request.toolCalls, count: request.failures, error,
        prompt_tokens: request.tokens.prompt, cached_tokens: request.tokens.cached,
        cache_write_tokens: request.tokens.cacheWrite, completion_tokens: request.tokens.completion,
        max_result_chars: request.maxResultChars,
      });
      if (error && outcome !== "Stopped") remember(trouble.requests, { failure: entry.failure, code: entry.error_code });
      request = null;
    },

    // Tool names, failure kinds and system error codes, never their text.
    recentTrouble() {
      return { steps: trouble.steps.map(item => ({ ...item })), requests: trouble.requests.map(item => ({ ...item })),
        approvals: [...trouble.approvals], compactions: trouble.compactions };
    },

    // Another conversation starts or is resumed here: a report from it must
    // not carry what failed in the one before.
    forgetTrouble() { trouble = noTrouble(); },

    snapshot(extra = {}) {
      return {
        active_request: request ? { id: request.id, mode: request.mode, kind: request.kind, elapsed_ms: Date.now() - request.startedAt,
          rounds: request.rounds, tool_calls: request.toolCalls, failures: request.failures } : null,
        compactions,
        tool_timeline: timeline.map((item) => ({ ...item })),
        ...extra,
      };
    },
  };
}
