// The GitHub account belongs to the website. The only outbound request
// from Gizmo is the report the user just reviewed, sent once.
import { PACKAGE_ROOT } from "../constants.js";
import { currentRelease } from "../update/release.js";
import { failedBeforeSend, networkReason, readLimited } from "../http-body.js";
import { requestSignal } from "../request-signal.js";
import { FEEDBACK_URL, ISSUES_URL, REPORT_SCHEMA, prepareReport, publicVersion } from "../feedback/report.js";
import { toolDefinition } from "./tool-definition.js";

const TOOL = "submit_gizmo_issue";
const reviewed = new WeakMap();
const refused = error => ({ error, not_executed: true });
const uncertain = () => ({
  error: `Gizmo could not confirm whether the issue was filed. Check ${ISSUES_URL} before trying again. Do not resubmit automatically.`,
  outcome_unknown: true,
});

// The dispatcher checks the schema first. Check the kind-specific fields
// before asking the user, too.
function assess(args) {
  try { prepareReport(args, null); return null; }
  catch (error) { return { blocked: refused(error.message) }; }
}

function approvalDetail(args, { signal } = {}) {
  const version = publicVersion(currentRelease(PACKAGE_ROOT).version);
  const report = prepareReport(args, version);
  reviewed.set(args, { report, version, signal });
  return {
    effect: {
      kind: "publish_issue",
      what: "Post the report below through Gizmo’s GitHub App. Anyone can read it.",
      where: `${ISSUES_URL} via ${new URL(FEEDBACK_URL).host}`,
      undo: "Gizmo can’t take back a public post.", undoable: "no",
    },
    approval_text: `Only the fixed choices and Gizmo release shown here go into the issue. No chat text, files, logs or account details.\n\n${report.title}\n\n${report.body}`,
  };
}

async function submit(args, { signal, headless, scheduled, subagent } = {}) {
  const review = reviewed.get(args);
  reviewed.delete(args);
  if (!review || signal !== review.signal || scheduled || subagent || headless?.() !== false) {
    return refused("Submitting a Gizmo issue requires a fresh approval in an interactive chat.");
  }
  const { report, version } = review;
  try {
    if (prepareReport(args, version).payload !== report.payload) return refused("The issue changed. Review it again.");
  } catch { return refused("The issue is no longer valid. Review it again."); }
  signal?.throwIfAborted();
  let response;
  try {
    response = await fetch(FEEDBACK_URL, {
      method: "POST", redirect: "error", credentials: "omit", signal: requestSignal(signal, 20_000),
      headers: { "Content-Type": "application/json", "User-Agent": "Gizmo" }, body: report.payload,
    });
  } catch (error) {
    if (failedBeforeSend(networkReason(error))) return refused("Gizmo could not connect to the reporting service. Nothing was sent.");
    return uncertain();
  }
  return readReceipt(response, report.digest);
}

function limitReached(response) {
  const message = "The shared Gizmo issue limit was reached. No issue was filed.";
  // Only the relay's whole seconds, bounded by the longest rolling window.
  // Older relays can omit the header. Never echo unexpected header text.
  const header = response.headers.get("Retry-After");
  if (!/^[1-9]\d{0,4}$/.test(header) || Number(header) > 86_400) return refused(message);
  const seconds = Number(header);
  const wait = new Intl.DurationFormat("en", { style: "long" }).format({
    hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds / 60) % 60, seconds: seconds % 60,
  });
  return {
    ...refused(`${message} Wait at least ${wait}. Trying again requires a new request and a new approval.`),
    retry_after_seconds: seconds,
  };
}

async function readReceipt(response, digest) {
  try {
    const { bytes, truncated } = await readLimited(response, 512);
    if (truncated) return uncertain();
    const receipt = JSON.parse(bytes.toString("utf8"));
    if (response.status === 429 && receipt.error === "limited") return limitReached(response);
    if (response.status === 400 && receipt.error === "invalid") return refused("The reporting service rejected this report. No issue was filed.");
    if (response.status === 409 && receipt.error === "changed") return refused("The reporting service uses different wording. No issue was filed. Check for a Gizmo update.");
    if (response.status === 503 && receipt.error === "unavailable") return refused("The Gizmo reporting service is unavailable. No issue was filed.");
    const number = receipt.number;
    if (![200, 201].includes(response.status) || !Number.isSafeInteger(number) || number <= 0 || receipt.digest !== digest) return uncertain();
    return { action: response.status === 201 ? "issue_created" : "issue_already_filed", number, url: `${ISSUES_URL}/${number}` };
  } catch { return uncertain(); }
}

export default {
  name: "feedback",
  group: {
    id: "feedback", title: "Gizmo feedback",
    summary: "File Gizmo bugs and feature requests on GitHub with approval. Use only this tool for Gizmo feedback.",
    about: "Send a bug report or an idea about Gizmo to its developers.",
  },
  definitions: [toolDefinition(TOOL,
    "Propose one public issue about Gizmo itself when the user asks to file it. Use every relevant known choice. " +
    "Ask about missing facts if needed. Never guess or encode private details. If the choices cannot describe the issue accurately, explain the limitation and stop. " +
    "The user reviews the full issue before anything is sent. Return the confirmed link, distinguishing an existing issue from a new one.",
    REPORT_SCHEMA.properties, REPORT_SCHEMA.required, { approval: "always", approvalDetail, subagents: false })],
  guidance: "For Gizmo feedback never use the user's GitHub account, shell, browser or another submission route, even after a refusal or an error. Never retry without a fresh request.",
  assess: { [TOOL]: assess },
  handlers: { [TOOL]: submit },
  present: {
    [TOOL]: {
      label: "Submitting Gizmo feedback", target: args => args.kind === "bug" ? "Bug report" : "Feature request",
      summary: result => result.number ? `${result.action === "issue_created" ? "Filed" : "Already filed"} #${result.number}` : "",
      detail: result => result.url ?? "",
    },
  },
};
