// Requests for a step go through the same steering revision and durable
// update as typed follow-ups. Step titles come from a model, so we address
// positions in one live plan and never copy a title into a user message.
import { randomUUID } from "node:crypto";
import { stepActivity } from "../plan-details.js";

export class PlanPaused extends Error {
  constructor(index) {
    super("Paused before step " + (index + 1) + ". Already started actions may have finished. Resume when you’re ready.");
  }
}

export const PLAN_PREFIX = "For the current plan, ";
export const isPlanRequest = text => text?.startsWith(PLAN_PREFIX) || text?.includes("\n\n" + PLAN_PREFIX);

export function publishPlan(ctx, current) {
  if (!ctx.plan.length || current.review) return;
  // Also bind a restored plan to the *new* live turn. Old renderers and
  // replayed events have no way to act on a later run of the same task.
  current.planRevision = randomUUID();
  ctx.ui.setPlan?.(ctx.plan, { revision: current.planRevision, requests: current.planRequests ?? [] });
}

export function recordPlan(ctx, next) {
  const current = ctx.operation;
  const previous = ctx.plan;
  const actions = current?.turn?.replyRecord?.actions ?? [];
  const last = current?.planThrough;
  const start = last ? actions.indexOf(last) + 1 : 0;
  const oneActive = previous.filter(item => item.status === "in_progress").length === 1;
  ctx.plan = next.map((item, index) => {
    const prior = previous[index];
    if (prior?.text !== item.text || item.status === "pending") return item;
    const continuing = prior.status === "in_progress" && oneActive;
    const observed = continuing ? actions.slice(start).map(action => action.label + " · " + action.state) : [];
    const activity = [...(prior.activity ?? []), ...observed];
    return { ...item, ...stepActivity({ activity }),
      ...(!item.note && prior.note && item.status === prior.status && { note: prior.note }) };
  });
  if (ctx.taskWorkspace && ctx.taskWorkspace.taskId === ctx.activeTaskEvidence?.taskId) ctx.taskWorkspace.plan = ctx.plan;
  if (current) {
    current.planThrough = actions.at(-1);
    current.planRequests = [];
  }
  if (ctx.plan.length && current) publishPlan(ctx, current);
  else ctx.ui.setPlan?.(ctx.plan);
}

export function planRequest(ctx, revision, index, action, text) {
  const current = ctx.operation;
  if (ctx.isHeadless() || ctx.closed || !current?.turn || current.review || current.controller.signal.aborted ||
      !current.planRevision || current.planRevision !== revision ||
      current.turn.taskEvidence !== ctx.activeTaskEvidence || !Number.isSafeInteger(index) || !ctx.plan[index]) {
    throw new Error("The plan changed or the task ended. Open the current step to try again.");
  }
  if (current.planPause != null) throw new Error("The task is pausing. Wait for it to stop before giving more instructions.");
  if (typeof text !== "string" || text.length > 2000 || (action === "instruct" ? !text.trim() : text !== "")) {
    throw new Error("Enter up to 2,000 characters for this step.");
  }
  const item = ctx.plan[index];
  if (item.status !== "pending") throw new Error(item.status === "in_progress"
    ? "This step has started. Send a follow-up to change the remaining work."
    : "This step is no longer pending. Review its details before continuing.");
  const pending = ctx.plan.map((item, i) => item.status === "pending" ? i : -1).filter(i => i >= 0);
  const number = index + 1;
  let message;
  if (action === "up" || action === "down") {
    const next = pending[pending.indexOf(index) + (action === "up" ? -1 : 1)];
    if (next === undefined) throw new Error("Only pending steps can change order.");
    message = "move step " + number + (action === "up" ? " before " : " after ") + "step " + (next + 1) + " if dependencies allow.";
  } else if (action === "skip") message = "skip step " + number + " if possible. Explain any dependency that prevents this.";
  else if (action === "pause") message = "pause before step " + number + ". When I resume, check progress before continuing.";
  else if (action === "instruct") message = "use this instruction for step " + number + ":\n" + text.trim();
  else throw new Error("Unknown plan change.");
  return PLAN_PREFIX + message + "\nKeep required checks and approvals. Update the plan and explain any blockers.";
}

export function acceptPlanRequest(ctx, index, action) {
  const current = ctx.operation;
  if (action === "pause") current.planPause = index;
  current.planRequests = [...(current.planRequests ?? []).filter(item => item.index !== index), { index, action }];
  publishPlan(ctx, current);
}
