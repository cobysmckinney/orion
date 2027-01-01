// The agent's UI contract with nobody watching, for scheduled runs. It keeps
// the transcript, answers nothing interactively, and denies anything that
// would need a person: approvals, setup questions, pickers.
import { isReplyRole } from "./ui-roles.js";
import { plainLine } from "./approval-wording.js";
import { isReadOnlyTool } from "./tool-definitions.js";
import { captureProposal, priorDenials, saveProposal } from "./review-proposals.js";
import { captureStep, saveSteps } from "./skipped-steps.js";
import { countReviewStep, reviewInfo, reviewKind } from "./run-review-facts.js";

export function createHeadlessUI({ onActivity = () => {}, onToolFinished, job, started } = {}) {
  const transcript = [];
  let closed = false;
  let viewMode = "splash";
  let outcome = null;
  let provider = "";
  const review = { steps: [] };
  // Parallel helpers can finish out of order. Associate the host decision
  // with its own call without adding it to any model-visible tool result.
  const skipped = new WeakMap();
  let dispatched = 0, latest = 0;
  let proposal;
  const steps = [];
  const ui = {
    transcript,
    // No person is watching: risky shell commands are refused, not prompted.
    headless: true,
    previousDenials: priorDenials(job),
    get closed() { return closed; },
    get viewMode() { return viewMode; },
    get outcome() { return outcome; },
    get provider() { return provider; },
    processingProvider(label) { provider = plainLine(label, 80); },
    get prompting() { return false; },
    get refusedSteps() { return review.skipped ?? 0; },
    get review() { return reviewInfo(review).review; },
    // context: the change may become a proposal (review-proposals.js). step:
    // the call may be kept for the user to approve (skipped-steps.js).
    // Returns whether it is kept.
    skippedApproval(tool, reason, context, step) {
      skipped.set(tool, { order: ++dispatched, kind: reviewKind(tool.name), reason });
      if (context) proposal = captureProposal(job, started, tool, context);
      const key = step && captureStep(job, tool, step);
      if (key) steps.push(key);
      return Boolean(key);
    },
    async saveReview(sessionId) {
      await saveSteps(job, started, sessionId, steps);
      if (review.skipped === 1 && !review.uncertain && !review.denied && !review.blocked) {
        await saveProposal(job, started, sessionId, proposal);
      }
    },
    // The last reply from Gizmo in the most recent run.
    get finalReply() {
      const last = transcript.findLast((entry) => isReplyRole(entry.role) && entry.text.trim());
      return last?.text.trim() ?? "";
    },
    get errors() { return transcript.filter((entry) => /ERROR/.test(entry.role)).map((entry) => entry.text); },
    message(role, text) {
      const entry = { role: String(role), text: String(text) };
      transcript.push(entry);
      return entry;
    },
    append(entry, text) { entry.text += text; },
    activity(text, level) { onActivity(String(text), level); },
    notice(title, text) { ui.message(title, text); return Promise.resolve(false); },
    async ask() { throw new Error("A scheduled run cannot ask questions."); },
    async requestCredential() { return null; },
    async confirmTool() { return false; },
    async pickModel() { return null; },
    async pickSetting() { return null; },
    beginRun() { outcome = null; provider = ""; },
    endRun(result) { outcome = result; },
    enterConversation() { viewMode = "conversation"; },
    showSplash() { viewMode = "splash"; },
    reset() { viewMode = "splash"; },
    close() { closed = true; },
  };
  for (const name of ["setMeta", "setState", "setPlan", "setUsage", "toolStarted", "toolProgress", "follow", "focusInput",
    "restoreInput", "cancelModal", "toggleActivity", "toggleCollapsed", "showStatus"]) {
    ui[name] = () => {};
  }
  ui.toolFinished = (tool, result) => {
    const status = countReviewStep(review, tool, result, !isReadOnlyTool(tool?.name, undefined, tool?.args));
    const decision = skipped.get(tool);
    skipped.delete(tool);
    if (status === "skipped" && (!decision || decision.order > latest)) {
      latest = decision?.order ?? dispatched;
      review.lastSkipped = decision;
    }
    // Both root and child frames report the actual bounded result here,
    // before it can be condensed into a summary or dropped by compaction.
    onToolFinished?.(tool, result);
  };
  return ui;
}
