// Shared by Gizmo and the feedback Worker. The report language is closed:
// every word comes from this file or Gizmo's calendar release number. Never
// add a free text field, even one described as anonymous or redacted.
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
];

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
    frequency: choice("Bugs only. Omit unless known.", ["Once", "Intermittently", "Every time"]),
    regression: choice("Bugs only. When did it start?", ["After an update", "Since first use", "After a setting changed"]),
    impact: choice("Bugs only. Omit unless known.", [
      "Blocks the task", "Requires repeating work", "Requires a restart", "Causes data loss", "Affects appearance only",
    ]),
    workaround: choice("Bugs only. What helped, if tested?", [
      "Retry the action", "Start a new chat", "Reopen the window", "Restart Gizmo", "Switch models",
      "Reconnect the app", "Complete the task manually", "No workaround found",
    ]),
    benefit: choice("Feature requests only. Intended benefit.", [
      "Reduce repetitive work", "Find information faster", "Keep related work together", "Continue work across sessions",
      "Avoid accidental changes", "Protect private information", "Make work easier to review", "Improve accessibility",
      "Work without a connection", "Reduce interruptions", "Reduce waiting time", "Use fewer model requests",
      "Use results in other apps", "Make failures easier to diagnose",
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
  if (bug && input.benefit) throw new Error("Only a feature request takes a benefit.");
  if (!bug && (input.observed || input.frequency || input.regression || input.impact || input.workaround)) {
    throw new Error("Only a bug takes a symptom, frequency, regression, impact or workaround.");
  }
  // Canonical order, no inherited fields or extra properties.
  const values = {};
  for (const key of Object.keys(REPORT_SCHEMA.properties)) {
    if (Object.hasOwn(input, key)) values[key] = key === "steps" ? [...input.steps] : input[key];
  }
  return values;
}

export function prepareReport(input, version) {
  const choices = checkedChoices(input);
  if (version !== null && publicVersion(version) === null) throw new Error("Invalid Gizmo release.");
  const { kind, surface, action, subject, option, steps = [], observed, expected, frequency, regression, impact, workaround, benefit } = choices;
  const task = [action, subject, option].filter(Boolean).join(" ");
  const bug = kind === "bug";
  const title = bug ? `[Bug] ${task} — ${observed}` : `[Feature] ${task}`;
  const lines = [bug ? "## Steps to reproduce" : "## Requested workflow",
    ...[...steps, task].map((step, index) => `${index + 1}. ${step}.`)];
  if (bug) lines.push("", "## Observed", `${observed}.`);
  if (expected || bug) lines.push("", "## Expected", expected ? `${expected}.` : `Gizmo should complete the action “${task}” successfully.`);
  if (benefit) lines.push("", "## Benefit", `${benefit}.`);
  if (surface || frequency || regression || impact || workaround) {
    lines.push("", "## Details");
    if (surface) lines.push(`- **Where** — ${surface}`);
    if (frequency) lines.push(`- **Frequency** — ${frequency}`);
    if (regression) lines.push(`- **First seen** — ${regression}`);
    if (impact) lines.push(`- **Impact** — ${impact}`);
    if (workaround) lines.push(`- **Workaround** — ${workaround}`);
  }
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
  return { title, body, digest, payload: JSON.stringify({ choices, version, digest }) };
}
