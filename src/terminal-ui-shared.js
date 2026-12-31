// What the two terminal interfaces (the Ink TUI in src/tui/controller.js and
// the readline REPL in src/repl.js) say and decide the same way: the
// approval wait and wording, the lines a finished tool or run leaves, the
// commands that act while a task runs and answers to ask_user.
import { APPROVALS_PATH } from "./constants.js";
import { recordDiagnostic } from "./diagnostics.js";
import { terminalText } from "./ui-helpers.js";
import { compactLine, describeTool, elapsedLabel } from "./repl-style.js";
import { toolStepSummary } from "./tool-presentation.js";
import { commandFailureDetail, isToolFailure } from "./tool-results.js";
import { effectLines, effectView } from "./approval-wording.js";
// The status both terminals show while an approval or a question waits: the
// desktop's words (src/approval-wording.js), set by the agent through setState.
export { WAITING_FOR_ANSWER } from "./approval-wording.js";

// How long a new approval refuses y, a and Enter, so a key already on its way
// down cannot approve what has not been read. The desktop app waits as long
// (ARM_DELAY_MS in src/desktop/renderer/focus-policy.js).
export const APPROVAL_ARM_DELAY_MS = 600;

export const TOO_SOON_TEXT = "That came too soon after the request appeared to count. Answer again.";

// Activity lines that show even with the activity log off.
const WARNING_ACTIVITY = /^(?:Configuration warning|Context window unknown|Recovery .*failed|Retry |Bridge protocol error|MAX_TOOL_ROUNDS ignored)/i;

export function isWarningActivity(text) {
  return WARNING_ACTIVITY.test(String(text ?? ""));
}

// What a line typed while a task runs does at once instead of waiting for
// the next prompt: "stop", "steer" (/update, /task, /btw, passed to the
// agent), "activity", "thinking" or "status"; null for anything else.
export function busyCommand(line) {
  const input = String(line ?? "").trim();
  if (!input.startsWith("/")) return null;
  const command = input.toLowerCase();
  if (command === "/stop") return "stop";
  if (/^\/(?:update|task|btw)(?:\s|$)/.test(command)) return "steer";
  if (command === "/activity") return "activity";
  if (command === "/thinking") return "thinking";
  if (command === "/status") return "status";
  return null;
}

// Runs a view command ("activity", "thinking" or "status") on the UI.
export function runViewCommand(ui, kind) {
  if (kind === "activity") ui.toggleActivity();
  else if (kind === "thinking") ui.toggleCollapsed();
  else ui.showStatus();
}

const count = (value, word) => `${value} ${value === 1 ? word : `${word}s`}`;

// The details after a run's outcome word: time, actions, tool errors, usage.
export function runDetails(run, elapsedMs, usageText = "") {
  const details = [elapsedLabel(elapsedMs), count(run.steps, "action")];
  if (run.errors) details.push(count(run.errors, "tool error"));
  if (usageText) details.push(usageText);
  return details.join(" · ");
}

// The agent can publish just one field. A missing directory keeps the
// conversation's folder, while null explicitly returns to the default.
export function terminalMeta(onChange) {
  let directory = null;
  const meta = {
    toolMode: "bridge",
    skillCount: 0,
    get model() { return process.env.MODEL || ""; },
    get workspace() { return directory || process.cwd(); },
  };
  function setMeta(value = {}) {
    if (value.toolMode) meta.toolMode = value.toolMode;
    if (Number.isInteger(value.skillCount)) meta.skillCount = value.skillCount;
    if (value.directory === null || typeof value.directory === "string") directory = value.directory;
    onChange?.();
  }
  return { meta, setMeta };
}

// The two lines /status shows.
export function statusText({ phase, run, elapsedMs, toolMode }) {
  const progress = run ? ` · ${elapsedLabel(elapsedMs)} · ${run.steps} actions` : "";
  return `  ${phase}${progress}\n  ${process.env.MODEL || "No model"} · ${toolMode} tools`;
}

// What a finished tool leaves in the conversation. error: the text of an
// ERROR message when it failed; lines: { tone: "dim" | "yellow", text } to
// print. nested: { agent } for a subagent's call, indented under it.
export function toolFinishedOutput(tool, result, nested, { activityVisible = false } = {}) {
  const failed = isToolFailure(result, tool);
  const label = nested ? `${nested.agent} › ${describeTool(tool)}` : describeTool(tool);
  const indent = nested ? "      " : "  ";
  const lines = [];
  let error = null;
  if (failed) error = `${label}\n${commandFailureDetail(result) ?? (result.error || toolStepSummary(tool, result, true))}`;
  else if (result?.action === "agent_report") lines.push({ tone: "dim", text: `${indent}${result.status === "complete" ? "✓" : "•"} ${label} · ${result.status}` });
  else if (activityVisible) lines.push({ tone: "dim", text: `${indent}✓ ${label} · ${compactLine(toolStepSummary(tool, result), 80)}` });
  for (const warning of result?.warnings || []) lines.push({ tone: "yellow", text: `  ${compactLine(warning, 200)}` });
  return { failed, error, lines };
}

export function showToolOutput({ error, lines }, { run, ui, out, color }) {
  if (run) run.steps++;
  if (error) {
    if (run) run.errors++;
    ui.message("ERROR", error);
  }
  for (const { text, tone } of lines) out(color[tone](text));
}

// The wording of a tool approval. always: whether "always" is offered;
// alwaysText: what it saves ("skips this prompt ..."); unavailableText: why
// it is not offered. With an effect (src/approval-wording.js) the heading is
// its title, and effect holds the What, Where, Undo and Why lines as the
// desktop card shows them; without one, the request's own text says it all.
export function approvalText(tool, { allowAlways = false, alwaysScope, alwaysUnavailable, allowTask, allowBot, approvalOwner, elevated: admin } = {}) {
  const risky = Boolean(tool?.risk?.findings?.length);
  const elevated = admin === true || tool?.elevated === true;
  const view = effectView(tool?.effect);
  const heading = view ? `${elevated ? "[ADMIN] " : ""}${view.title}${elevated ? " as Administrator" : ""}${risky ? " (RISKY)" : ""}`
    : elevated ? `[ADMIN] Approve ${risky ? "RISKY " : ""}command as Administrator?`
      : risky ? "Approve RISKY local operation?" : "Approve local operation?";
  const always = !elevated && tool?.reviewRequired !== true && allowAlways === true && typeof alwaysScope === "string" && Boolean(alwaysScope.trim());
  const bot = always && allowBot === true && typeof approvalOwner === "string" && Boolean(approvalOwner.trim());
  const task = bot && allowTask === true;
  return {
    risky, elevated, heading, always, bot, task, effect: effectText(tool?.effect, tool?.reason),
    privileges: elevated ? "Runs as Administrator (elevated, UAC); not a sandbox." : "Runs with your privileges; not a sandbox.",
    alwaysText: bot ? `skips future prompts for ${alwaysScope}. ${task ? "t = this live task only. " : ""}` +
      `b = only ${approvalOwner}, including scheduled work. a = all bots. Revoke in Settings, Permissions.` : always ? `skips this prompt from now on for ${alwaysScope}. Remove it in ${APPROVALS_PATH}.` : "",
    unavailableText: !always && typeof alwaysUnavailable === "string" && alwaysUnavailable ? `Always allow is not offered: ${alwaysUnavailable}` : "",
  };
}

// An approval's plain lines as text, the labels in one column:
//   What   Delete "old" and everything in it
//   Where  C:\Users\alex
//   Undo   Cannot be undone: deleted files skip the Recycle Bin
//   Why    "You asked to clear it out." (Gizmo's own explanation)
// "" without an effect.
export function effectText(effect, reason) {
  const lines = effectLines(effect, reason);
  const width = Math.max(0, ...lines.map((line) => line.label.length));
  return lines.map((line) => `${line.label.padEnd(width)}  ${line.text}${line.note ? ` (${line.note})` : ""}`).join("\n");
}

// ask_user's answer from what was typed: a number picks that choice, other
// text is the answer, and nothing typed gives `empty`.
export function optionAnswer(text, options = [], empty = null) {
  const value = String(text ?? "").trim();
  if (!value) return empty;
  const index = /^\d+$/.test(value) ? Number(value) - 1 : -1;
  return options[index] ?? value;
}

// The texts below clean what they show with `clean`: terminalText by
// default, or a stricter one that strips every escape (the TUI's).

// The line a background learning notice leaves.
export function learnedText(notice = {}, clean = terminalText) {
  const undo = notice.kind === "skill" && notice.status === "applied" && notice.name ? ` (undo: /skills undo ${notice.name})` : "";
  return `${compactLine(clean(notice.text ?? ""), 200)}${undo}`;
}

// What a failed chat turn adds in the terminal: the desktop's Try again and
// Troubleshooting are these two commands (src/agent/request.js sets retry).
export const RETRY_HINT = "/continue tries again. /docs troubleshooting says what to check.";
export function problemText(text, options) {
  return options?.retry === true ? `${text}
${RETRY_HINT}` : text;
}

const MAX_ENTRIES = 300;

// Both terminals append to a message by identity until it leaves the history.
export function addMessageEntry(entries, role, text, options) {
  const entry = { role: String(role), text: problemText(String(text), options) };
  if (/ERROR/i.test(entry.role)) recordDiagnostic("ui_error", { error: entry.text });
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.shift();
  return entry;
}

// The line that says the next message continues an unfinished task, or null.
export function continuationText(value, clean = terminalText) {
  if (!value?.objective) return null;
  return `Your next message continues "${compactLine(clean(value.objective), 60)}" (${clean(value.outcome)}). /task new starts a new task instead.`;
}

// The heading and note of a remote host's credential prompt.
export function credentialPrompt({ host, address } = {}, clean = terminalText) {
  return {
    title: `Credential for ${clean(host ?? "")}${address ? ` (${clean(address)})` : ""}`,
    note: "Stored encrypted for your Windows account (DPAPI); the model only sees the credential name. An empty user name cancels.",
  };
}

// Only the visible question owns the editor. A queued prompt that is
// cancelled never opens, discards a draft or changes how input is echoed.
// Keyboard input typed ahead stays queued during fresh prompts. Piped
// input is always consumed in order, including after EOF.
export function terminalLines({ typed = true, closed, show, finish, suspend, replay, now = Date.now }) {
  const lines = [];
  const waiters = [];
  let current;
  let busy = false;

  function takeLine() {
    const line = lines.shift();
    replay?.(line);
    return line;
  }

  // An automatic continuation can start while the main loop already
  // awaits a line. Keep its place, but let only prompts read until Ready.
  function presentNext() {
    while (!current && !closed()) {
      const waiter = waiters.find(item => !busy || !item.idle);
      if (!waiter) return;
      if (lines.length && (!waiter.fresh || !typed)) {
        deliver(waiter, takeLine());
        continue;
      }
      current = waiter;
      show(waiter);
      // Time spent queued does not arm an approval.
      if (waiter.onElapsed) waiter.shownAt = now();
    }
  }

  function setBusy(value) {
    if (busy === value) return;
    busy = value;
    if (busy && current?.idle) {
      current = undefined;
      suspend?.();
    }
    presentNext();
  }

  function deliver(waiter, value) {
    const index = waiters.indexOf(waiter);
    if (index < 0) return;
    waiters.splice(index, 1);
    waiter.signal?.removeEventListener("abort", waiter.abort);
    if (current === waiter) {
      current = undefined;
      waiter.onElapsed?.(waiter.shownAt === undefined ? 0 : now() - waiter.shownAt);
      finish(waiter, value);
      presentNext();
    }
    waiter.resolve(value);
  }

  function readLine(prompt, { signal, secret = false, commands = prompt === undefined, fresh = false, onElapsed } = {}) {
    if (signal?.aborted) return Promise.resolve(null);
    fresh = fresh || secret;
    if (closed()) return Promise.resolve(lines.length && (!fresh || !typed) ? takeLine() : null);
    const idle = prompt === undefined && !fresh;
    return new Promise((resolve) => {
      const waiter = { prompt, secret, commands: commands && !secret, fresh, idle, signal, resolve, onElapsed };
      waiter.abort = () => deliver(waiter, null);
      signal?.addEventListener("abort", waiter.abort, { once: true });
      waiters.push(waiter);
      presentNext();
    });
  }

  return {
    lines, readLine, setBusy,
    get current() { return current; },
    answer(value) { if (current) deliver(current, value); },
    cancelAll() {
      // Stopping a run dismisses its prompts. Only closing the terminal
      // also cancels the main loop's suspended read.
      for (const waiter of [...waiters].reverse()) {
        if (!busy || !waiter.idle || closed()) waiter.abort();
      }
    },
  };
}

// A password never appears in a default label.
export function terminalPrompts({ read, announce, clean = terminalText }) {
  return {
    async ask(label, secret = false, { initial, cancelMessage } = {}) {
      const hint = !secret && typeof initial === "string" && initial ? ` [default: ${initial}]` : "";
      const prompt = String(label).endsWith(hint) ? clean(label) : clean(label) + clean(hint);
      const answer = await read(prompt, { secret, fresh: true });
      if (answer === null) throw new Error(cancelMessage || "Cancelled.");
      return answer || initial || "";
    },

    async requestCredential({ host, address, signal } = {}) {
      if (signal?.aborted) return null;
      announce(credentialPrompt({ host, address }, clean));
      const username = await read("User name (DOMAIN\\user)", { signal, fresh: true, commands: false });
      if (!username?.trim() || signal?.aborted) return null;
      const password = await read("Password", { signal, fresh: true, secret: true });
      return password && !signal?.aborted ? { username: username.trim(), password } : null;
    },
  };
}
