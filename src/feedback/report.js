// Shared by Gizmo and the feedback Worker. The report language is closed:
// every word comes from this file or Gizmo's calendar release number. Never
// add a free text field, even one described as anonymous or redacted.
//
// The model chooses from REPORT_SCHEMA. Gizmo itself fills TECHNICAL_SCHEMA
// (src/feedback/technical.js), so a model can neither guess nor phrase a
// technical fact. The Worker checks both again. Only add to these lists:
// released copies send the wording they were built with, and their reports
// must keep the same text (test/feedback.test.js pins it).
import { createHash } from "node:crypto";
import { ISSUE_REPOSITORY } from "../legacy-names.js";
import { validateSchemaValue } from "../tool-schema.js";
import { displayVersion, parseVersion } from "../update/version-scheme.js";

export const FEEDBACK_URL = "https://feedback.ascii.computer/v1/issues";
export const ISSUES_URL = `https://github.com/${ISSUE_REPOSITORY}/issues`;

const choice = (description, values) => ({ type: "string", description, enum: values });
const BEFORE = [
  "Launch Gizmo", "Start a new chat", "Open a saved chat", "Switch chats", "Switch bots", "Invite another bot",
  "Send a message", "Edit a message", "Attach a sample file", "Paste text", "Start dictation", "Stop dictation",
  "Change the working folder", "Open Settings", "Change a setting", "Switch models", "Connect an app",
  "Open the Browser panel", "Open a new tab", "Open the Files panel", "Preview a document", "Run a skill",
  "Schedule a task", "Run a scheduled task", "Wait for approval", "Allow once", "Decline the request",
  "Stop a task", "Wait for the task to finish", "Retry the task", "Go offline", "Reconnect",
  "Resize the window", "Close the window", "Reopen the window", "Restart Gizmo", "Install an update",
  "Ask for a document", "Ask for a change to a file", "Ask for research", "Ask for work on a website",
  "Invite several bots", "Send a follow-up while the task runs", "Answer a question from Gizmo", "Always allow",
  "Open a scheduled result", "Undo a change", "Let the computer sleep", "Wake the computer",
];
const FIXES = [
  "Retry the action", "Start a new chat", "Reopen the window", "Restart Gizmo", "Switch models",
  "Reconnect the app", "Complete the task manually",
];
const several = (description, maxItems, values) =>
  ({ type: "array", description, minItems: 1, maxItems, items: { type: "string", enum: values } });

export const REPORT_SCHEMA = {
  type: "object", additionalProperties: false, required: ["kind", "action", "subject"],
  properties: {
    kind: choice("What the user wants to file.", ["bug", "feature"]),
    surface: choice("Where in Gizmo this happens, if known.", ["Desktop app", "Terminal", "Scheduled run", "Installer", "Updater"]),
    action: choice("Main action affected or requested.", [
      "Start", "Stop", "Pause", "Resume", "Retry", "Schedule", "Run", "Approve", "Decline", "Undo", "Repeat",
      "Create", "Open", "Close", "Reopen", "Restore", "Save", "Rename", "Edit", "Delete", "Clear", "Archive",
      "Search", "Filter", "Sort", "Group", "Pin", "Select", "Switch", "Move", "Copy", "Paste", "Attach", "Upload",
      "Download", "Export", "Import", "Print", "Preview", "Generate", "Read", "Send", "Share", "Submit", "Summarize",
      "Compare", "Translate", "Transcribe", "Connect", "Disconnect", "Sync", "Configure", "Enable", "Disable",
      "Install", "Update", "Show", "Hide", "Resize", "Navigate", "Customize", "Verify", "Remember", "Recall",
      "Continue", "Review", "Combine", "Convert", "Load", "Invite",
    ]),
    subject: choice("Gizmo feature or item the action applies to.", [
      "Gizmo", "the desktop window", "the terminal", "the sidebar", "the composer", "keyboard shortcuts",
      "the theme", "text size", "notifications", "settings", "updates", "help pages", "diagnostics",
      "chats", "chat history", "drafts", "messages", "replies", "citations", "attachments", "dictation",
      "bots", "bot instructions", "bot memory", "skills", "tasks", "scheduled tasks", "task reports",
      "task progress", "tool calls", "approval prompts", "approval rules", "the working folder", "file history",
      "files", "folders", "the Files panel", "documents", "PDFs", "spreadsheets", "presentations", "images",
      "clipboard content", "the Browser panel", "tabs", "bookmarks", "web pages", "web searches", "downloads",
      "AI models", "model providers", "model usage", "connected apps", "sign-in", "Microsoft 365", "email",
      "calendar events", "GitHub issues", "shell commands", "remote hosts", "Windows health checks",
      "guest bots", "work shared between bots", "subagents", "follow-up messages", "questions from Gizmo",
      "Activity", "scheduled results", "trackers", "artifacts", "saved workflows", "learned skills", "chat search",
      "run details", "usage limits", "the working status", "the installer", "the terminal interface",
    ]),
    option: choice("Optional scope, trigger or format of the action.", [
      "automatically", "manually", "on startup", "after a restart", "after an update", "after a connection drops",
      "while a task is running", "in the background", "on a schedule", "on completion", "when a task fails",
      "with approval", "with a keyboard shortcut", "with the mouse", "by voice", "by dragging and dropping",
      "in a new window", "in the sidebar", "from chat", "from Settings", "from the terminal", "offline",
      "across chats", "across bots", "per chat", "per bot", "per folder", "per account", "in bulk",
      "by date", "by name", "by status", "as PDF", "as Markdown", "as CSV", "as plain text",
    ]),
    steps: { type: "array", minItems: 1, maxItems: 6, items: choice("Step", BEFORE),
      description: "Known steps in order BEFORE the main action. Use sample data only." },
    observed: choice("Required for bugs only. What went wrong?", [
      "Gizmo crashes", "Gizmo stops responding", "The action times out", "The action is slow", "Nothing happens",
      "An error appears", "A permission error appears", "Sign-in fails", "The connection drops",
      "A file cannot be found", "A rate limit is reported", "A model request fails", "A tool is unavailable",
      "The action repeats unexpectedly", "The action runs without approval", "The action continues after cancellation",
      "The result is incorrect", "The result is incomplete", "The result is empty", "The wrong item changes",
      "Saved items are missing", "Changes are lost", "Old content reappears", "Duplicate items appear",
      "The status is incorrect", "A notification is missing", "The view is blank", "Text is cut off",
      "Controls overlap", "A control is missing", "Keyboard focus moves unexpectedly", "Formatting is lost",
    ]),
    expected: choice("More specific success criterion, when known.", [
      "The action completes exactly once", "The action stops immediately", "The window stays responsive",
      "The original content and formatting are preserved", "Saved changes survive a restart",
      "Only the selected items change", "Each bot keeps its own state", "All matching items appear",
      "Results stay in the selected order", "The latest content appears", "The status reflects the actual outcome",
      "A prompt appears before anything changes", "The action waits for approval", "The task resumes where it stopped",
      "The notification appears once", "All controls remain visible", "Keyboard focus stays in the same place",
      "The setting applies to future tasks", "The result is available without a network connection",
    ]),
    details: several("Bugs only. The specific facts that make this bug recognizable, most telling first. The first one goes in the title.", 6, [
      // Approvals and questions
      "The same approval appears again after it was allowed", "Approval is asked for something already allowed by a rule",
      "The approval does not show what will change", "The approval disappears before it is answered",
      "Gizmo keeps waiting after the approval is answered", "Gizmo asks a question that was already answered",
      // Bots and shared work
      "One bot never replies", "No guest bot replies", "The wrong bot replies", "Bots repeat each other's work",
      "The final answer leaves out a bot's work", "A bot loses the original request", "A bot ignores its instructions",
      // The work itself
      "Gizmo stops before the task is finished", "Gizmo says it finished but nothing changed",
      "Gizmo repeats the same step", "Gizmo skips a requested step", "Gizmo uses the wrong tool",
      "Gizmo says it cannot do something it can do", "Gizmo ignores a follow-up message", "Gizmo forgets earlier messages",
      "The reply stops partway", "The reply is empty", "The reply states something the source does not",
      // Files, pages and connected services
      "The file is saved in the wrong place", "The file does not open", "Part of the document is missing",
      "Numbers or formulas are wrong", "The page loads but Gizmo cannot read it", "A click or entry has no effect on the page",
      "The app shows as connected but does not work", "Sign-in has to be repeated",
      // Schedule
      "The scheduled task never starts", "The scheduled task runs at the wrong time", "The scheduled task runs twice",
      "The scheduled result is missing",
      // Window and messages
      "The error does not say what went wrong", "The error does not say what to do next",
      "The working status never ends", "The working status ends too early", "The view jumps while reading",
      "The window freezes and then recovers", "The window freezes until it is closed", "Text cannot be selected or copied",
      "A setting changes back by itself", "Undo does not restore everything",
    ]),
    conditions: several("Bugs only. When it happens, as far as the user knows.", 4, [
      "Only in one chat", "In every chat", "Only in a new chat", "Only in a restored chat", "In a long chat",
      "Only with one bot", "With every bot", "With several bots in the chat", "With several chats working at once",
      "Only with one model", "With every model tried", "After switching models", "With a large file", "With many files",
      "With a file in a synced or network folder", "With one website", "With every website", "After signing in again",
      "After the computer sleeps", "On a slow connection", "Through a proxy or VPN", "While the window is in the background",
      "On a second display", "With enlarged text or display scaling", "With a screen reader", "In the light theme", "In the dark theme",
    ]),
    tried: several("Bugs only. What the user tried that did not help.", 4, FIXES),
    frequency: choice("Bugs only. Omit unless known.", ["Once", "Intermittently", "Every time"]),
    regression: choice("Bugs only. When did it start?", ["After an update", "Since first use", "After a setting changed"]),
    impact: choice("Bugs only. Omit unless known.", [
      "Blocks the task", "Requires repeating work", "Requires a restart", "Causes data loss", "Affects appearance only",
    ]),
    workaround: choice("Bugs only. What helped, if tested?", [...FIXES, "No workaround found"]),
    benefit: choice("Feature requests only. Intended benefit.", [
      "Reduce repetitive work", "Find information faster", "Keep related work together", "Continue work across sessions",
      "Avoid accidental changes", "Protect private information", "Make work easier to review", "Improve accessibility",
      "Work without a connection", "Reduce interruptions", "Reduce waiting time", "Use fewer model requests",
      "Use results in other apps", "Make failures easier to diagnose",
    ]),
    today: choice("Feature requests only. How the user manages now.", [
      "There is no way to do this", "It takes many steps", "It has to be repeated every time", "It works only in part",
      "It needs another app", "It needs a carefully worded request", "The option is hard to find",
    ]),
    needs: several("Feature requests only. What the feature has to do to be useful, most important first.", 6, [
      "Work on several items at once", "Work across every bot", "Work across chats", "Work with a schedule",
      "Work from the keyboard", "Work with a screen reader", "Work in the terminal", "Work without a connection",
      "Show a preview first", "Ask before changing anything", "Run without asking each time", "Be possible to undo",
      "Be possible to turn off", "Be off until turned on", "Remember the choice", "Apply to one bot only",
      "Keep a history", "Show progress", "Show where each result came from", "Notify when done", "Notify only when something changes",
      "Keep the original file", "Export the result", "Keep everything on this computer", "Be easy to find in the window",
    ]),
    how_often: choice("Feature requests only. How often the user would use it.", ["Every day", "Every week", "Every month", "Occasionally"]),
  },
};
const BUG_ONLY = ["observed", "details", "conditions", "tried", "frequency", "regression", "impact", "workaround"];
const FEATURE_ONLY = ["benefit", "today", "needs", "how_often"];

// Built-in tools a report may name. A tool that is not listed, a custom one
// or a connected app's is OTHER_TOOL: its name can hold anything.
// The feedback Worker checks reports against this list too, so a removed
// tool (checklist_*, 27.3 betas) stays for the copies that still name it.
export const OTHER_TOOL = "another tool";
export const OTHER_PROBLEM = "another error";
const TOOLS = [
  "admin_session", "app_read", "apps_list", "ask_user", "batch_begin", "batch_export", "batch_interpret", "batch_read",
  "batch_report", "bot_create", "bot_delete", "bot_get", "bot_list", "bot_notebook", "bot_run", "bot_update", "browser",
  "cancel_scheduled_task", "check_script", "checklist_compare", "checklist_export", "checklist_findings", "checklist_read",
  "checklist_update", "copy_path", "create_artifact", "delegate_task", "delete_path", "design_contrast", "design_grid",
  "design_type", "edit_document", "edit_file", "event_log_list", "event_log_query", "extract_document", "file_info",
  "find_files", "gizmo_help", "gizmo_settings", "gizmo_status", "graph_request", "graph_sign_in", "graph_sign_out",
  "graph_status", "health_baseline", "health_check_define", "health_check_list", "health_check_run", "health_schedule",
  "host_add", "host_credential_set", "host_facts", "host_list", "host_note", "host_remove", "host_test", "host_update",
  "list_files", "list_scheduled_tasks", "load_tools", "make_directory", "mark_done", "memory_delete", "memory_save",
  "memory_search", "move_path", "network_subnet", "network_transfer", "notify", "read_clipboard", "read_document_excerpt",
  "read_file", "read_scanned_pages", "read_scheduled_result", "run_remote", "run_shell", "run_shell_elevated", "save_skill", "schedule_task",
  "search_files", "session_read", "session_search", "shared_result_publish", "shared_result_read", "shell_session",
  "show_artifact", "task_notes", "tracker_change",
  "tracker_create", "tracker_export", "tracker_read", "update_plan", "update_scheduled_task", "update_skill", "use_skill",
  "view_image", "watch_event", "web_fetch", "web_search", "windows_maintenance_review", "windows_restart_timeline",
  "windows_rollout_summary", "windows_update_code", "write_clipboard", "write_document", OTHER_TOOL,
];
const problem = choice("Kind of failure.", [
  "timed out", "stopped with an error code", "outcome not confirmed", "permission denied", "sign-in rejected",
  "connection refused", "connection lost", "address not found", "certificate problem", "disk full", "not found",
  "more than one match", "page changed during the step", "invalid tool request", "same step repeated without progress",
  "too many steps", "output limit reached", "blocked by the content filter", "rate limited", "usage limit reached",
  "payment required", "model not found", "conversation too long for the model", "request refused by the model service",
  "model service error", "server error", "package or module missing", OTHER_PROBLEM,
]);
const code = choice("System error code.", [
  "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "ENOTFOUND", "ENOENT", "EACCES", "EPERM", "ENOSPC", "EINTEGRITY", "E404", "ETARGET",
  "ERR_MODULE_NOT_FOUND", "CERT_HAS_EXPIRED", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
// Ranges, not counts: enough to tell a one-off from a loop.
const times = choice("How often.", ["once", "2 to 5 times", "more than 5 times"]);
const facts = (maxItems, required, properties) =>
  ({ type: "array", minItems: 1, maxItems, items: { type: "object", additionalProperties: false, required, properties } });

// Facts about Gizmo and the kind of system it runs on. No machine, account,
// organization, address, exact system build, time or measurement: nothing
// that names the person or singles out their computer.
export const TECHNICAL_SCHEMA = {
  type: "object", additionalProperties: false,
  properties: {
    system: choice("Operating system family.", [
      "Windows 11", "Windows 10", "Windows Server", "Windows", "macOS 14", "macOS 15", "macOS 26", "macOS 27", "macOS", "Linux",
    ]),
    processor: choice("Processor type.", ["x64", "arm64"]),
    shell: choice("Shell Gizmo uses.", ["PowerShell 7", "Windows PowerShell 5.1", "bash"]),
    model: choice("Kind of model connection.", ["Claude Code", "Codex", "Cloud API", "Local server", "Other service"]),
    tool_calls: choice("How the model calls tools.", ["native tool calls", "text-bridge tool calls"]),
    failed_steps: facts(5, ["tool", "problem", "times"], { tool: choice("Built-in tool.", TOOLS), problem, code, times }),
    failed_requests: facts(3, ["problem", "times"], { problem, code, times }),
    repeated_approvals: facts(3, ["tool", "times"], { tool: choice("Built-in tool.", TOOLS), times }),
    shortened: choice("Whether earlier messages were condensed.", ["once", "2 to 5 times", "more than 5 times"]),
    app_errors: several("Recent errors in Gizmo itself.", 4, [
      "Gizmo stopped responding for a while", "The window's process ended", "The window reported an error",
      "The window could not reload", "The window crashed repeatedly", "A helper process ended",
      "An unexpected error in Gizmo", "A tool crashed", "Gizmo did not close cleanly last time", "Gizmo failed to start",
      "An update was rolled back", "A recovery checkpoint could not be saved", "A saved file could not be read",
      "A scheduled task failed", "A scheduled task crashed",
    ]),
  },
};

// A release number is product information. Exclude local commit ids, custom
// build labels and arbitrary semver suffixes, even in a developer checkout.
export function publicVersion(version) {
  const parts = parseVersion(version);
  return parts && !parts.legacy && parts.fix < 1000 && (parts.beta?.build ?? 1) < 100 ? version : null;
}

function checkedChoices(input) {
  validateSchemaValue(input, REPORT_SCHEMA);
  const bug = input.kind === "bug";
  if (bug && !input.observed) throw new Error("A bug needs an observed symptom.");
  const misplaced = (bug ? FEATURE_ONLY : BUG_ONLY).filter(key => input[key]);
  if (misplaced.length) throw new Error(`Leave out ${misplaced.join(", ")}: only a ${bug ? "feature request" : "bug"} takes it.`);
  for (const key of ["details", "conditions", "tried", "needs"]) {
    if (new Set(input[key]).size !== (input[key]?.length ?? 0)) throw new Error(`List each choice in ${key} once.`);
  }
  return canonical(input, REPORT_SCHEMA);
}

// The schema's own order, no inherited fields or extra properties, so one
// report has one encoding. The value has already passed the schema.
function canonical(value, schema) {
  if (schema.type === "array") return value.map(item => canonical(item, schema.items));
  if (schema.type !== "object") return value;
  return Object.fromEntries(Object.keys(schema.properties).filter(key => Object.hasOwn(value, key))
    .map(key => [key, canonical(value[key], schema.properties[key])]));
}

const failure = ({ tool, problem, code, times }) =>
  `${tool ? `${toolName(tool)}: ` : ""}${problem}${code ? ` (${code})` : ""}, ${times}`;
const toolName = tool => tool === OTHER_TOOL ? tool : `\`${tool}\``;

function technicalLines(facts) {
  const { system, processor, shell, model, tool_calls, failed_steps = [], failed_requests = [], repeated_approvals = [], shortened, app_errors = [] } = facts;
  const row = (label, values) => values.length ? [`- **${label}** — ${values.join("; ")}`] : [];
  const lines = [
    ...row("System", [[system, processor].filter(Boolean).join(", ")].filter(Boolean)),
    ...row("Shell", [shell].filter(Boolean)),
    ...row("Model connection", [[model, tool_calls].filter(Boolean).join(", ")].filter(Boolean)),
    ...row("Failed steps", failed_steps.map(failure)),
    ...row("Requests that ended with an error", failed_requests.map(failure)),
    ...row("Asked for approval more than once", repeated_approvals.map(({ tool, times }) => `${toolName(tool)}, ${times}`)),
    ...row("Earlier messages condensed", [shortened].filter(Boolean)),
    ...row("Errors in Gizmo", app_errors),
  ];
  return lines.length ? ["", "## Technical facts", "Added by Gizmo from its recent activity. They may be unrelated to this bug.", "", ...lines] : [];
}

// technical: the facts Gizmo adds to a bug (TECHNICAL_SCHEMA, {} when the
// user leaves them out). Null is a feature request, or a bug from a release
// before Gizmo added them, whose approved wording must not change.
export function prepareReport(input, version, technical = null) {
  const choices = checkedChoices(input);
  if (version !== null && publicVersion(version) === null) throw new Error("Invalid Gizmo release.");
  const { kind, surface, action, subject, option, steps = [], observed, details = [], conditions = [], tried = [],
    expected, frequency, regression, impact, workaround, benefit, today, needs = [], how_often } = choices;
  const task = [action, subject, option].filter(Boolean).join(" ");
  const bug = kind === "bug";
  if (technical !== null) {
    if (!bug) throw new Error("Only a bug takes technical facts.");
    technical = canonical(validateSchemaValue(technical, TECHNICAL_SCHEMA), TECHNICAL_SCHEMA);
  }
  const title = bug ? `[Bug] ${task} — ${details[0] ?? observed}` : `[Feature] ${task}`;
  const lines = [bug ? "## Steps to reproduce" : "## Requested workflow",
    ...[...steps, task].map((step, index) => `${index + 1}. ${step}.`)];
  if (bug) lines.push("", "## Observed", `${observed}.`);
  if (details.length) lines.push("", ...details.map(detail => `- ${detail}.`));
  if (conditions.length) lines.push("", "## When it happens", ...conditions.map(condition => `- ${condition}.`));
  if (today) lines.push("", "## Today", `${today}.`);
  if (needs.length) lines.push("", "## It should", ...needs.map(item => `- ${item}.`));
  // Older releases stated a success criterion nobody chose. It says nothing.
  if (expected || (bug && !technical)) lines.push("", "## Expected", expected ? `${expected}.` : `Gizmo should complete the action “${task}” successfully.`);
  if (benefit) lines.push("", "## Benefit", `${benefit}.`);
  if (surface || frequency || regression || impact || tried.length || workaround || how_often) {
    lines.push("", "## Details");
    if (surface) lines.push(`- **Where** — ${surface}`);
    if (frequency) lines.push(`- **Frequency** — ${frequency}`);
    if (regression) lines.push(`- **First seen** — ${regression}`);
    if (impact) lines.push(`- **Impact** — ${impact}`);
    if (tried.length) lines.push(`- **Tried without success** — ${tried.join("; ")}`);
    if (workaround) lines.push(`- **Workaround** — ${workaround}`);
    if (how_often) lines.push(`- **Would be used** — ${how_often}`);
  }
  if (technical) lines.push(...technicalLines(technical));
  let build = "Gizmo";
  if (version) {
    build += ` ${displayVersion(version, { checkout: version.endsWith("-beta") })}`;
    // Two nightly builds can share a display name. Show the precise build, too.
    if (parseVersion(version).beta?.date) build += ` [${version}]`;
  }
  lines.push("", `_Submitted through ${build} using predefined choices._`);
  const body = lines.join("\n");
  // Binds the review to the exact public text across independent app and
  // Worker deployments. This is a consistency check, not authentication.
  const digest = createHash("sha256").update(JSON.stringify([ISSUES_URL, title, body])).digest("hex");
  return { title, body, digest, payload: JSON.stringify({ choices, version, ...(technical && { technical }), digest }) };
}
