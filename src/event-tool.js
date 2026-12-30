// A chat can propose a trigger for its own bot. Bind the exact source,
// response and permissions shown for this call. No unreviewed fallback.
import { botKnowledge } from "./bot-knowledge.js";
import { resolveAbsPath } from "./paths.js";
import { jobModeFromChat } from "./schedule.js";
import { modeName, UNATTENDED_MODE_NOTES } from "./approval-wording.js";
import { readTunables } from "./config.js";
import { eventTarget } from "./event-sources.js";
import { eventLabel, eventTiming, fileRuleNote, EVENT_INTERVALS, EVENT_SOURCES } from "./event-task.js";
import { armEventTask, eventDefinition } from "./event-triggers.js";
import { toolDefinition, param } from "./features/tool-definition.js";

const proposals = new WeakMap();
const reviews = new WeakMap();

function proposedSource(args) {
  if (args.path !== undefined && (typeof args.path !== "string" || !args.path.trim())) throw new Error("Choose a folder.");
  return eventTarget({ source: args.source, botId: botKnowledge().id,
    folder: args.path === undefined ? undefined : resolveAbsPath(args.path), taskId: args.task_id });
}

// Return an actionable setup problem before the general approval layer
// has to report that it couldn't build the required review.
export function assessEvent(args) {
  reviews.delete(args);
  proposals.delete(args);
  try {
    const target = proposedSource(args);
    eventDefinition(target, args, "ask");
    proposals.set(args, target);
    return null;
  } catch (error) {
    return { invalid: true, blocked: { error: error.message, not_executed: true } };
  }
}

function reviewTrigger(args, context) {
  reviews.delete(args);
  const target = proposals.get(args) ?? proposedSource(args);
  proposals.delete(args);
  const mode = jobModeFromChat(context.approvalMode?.());
  const definition = eventDefinition(target, args, mode);
  const { event } = definition;
  const lines = [
    `Start watching for ${target.owner} · ${definition.name}`,
    `${eventLabel(event)} · ${event.label}`, eventTiming(event),
    event.source === "linear" && `${event.issue} enters “${event.status}”. The first check only records its status. Changes between checks can be missed.`,
    event.sender && "From " + event.sender,
    event.filter && (event.source === "file" ? "Filename ends with " : "Subject contains ") + event.filter,
    "Only new matches count. This stays on until you pause or delete it in Tasks.",
    event.source === "file" && fileRuleNote(event.action),
    ...(event.action === "run" ? [
      `Run a task in ${definition.workspace} and notify you. At most once every five minutes.`,
      target.browser ? "Website steps use this bot’s own browser profile." : "Website steps use Gizmo’s shared browser profile.",
      modeName(mode) + ". " + UNATTENDED_MODE_NOTES[mode],
      "\n" + definition.prompt,
    ] : ["Ping you and save a report. No model will run."]),
  ];
  reviews.set(args, definition);
  return { approval_text: lines.filter(Boolean).join("\n") };
}

export const watchEventDefinition = toolDefinition("watch_event",
  "With approval, have this bot notify or run a task on new matches until paused or canceled. No backfill. Only use run for requested work.", {
    name: param.string("Trigger name."),
    source: param.string("New file, inbox mail, Linear status change or task result.", { enum: Object.keys(EVENT_SOURCES) }),
    action: param.string("notify for a ping only, run for work and a report.", { enum: ["notify", "run"] }),
    prompt: param.string("Required for run only. Specify permitted actions and limits."),
    path: param.string("File source folder. Defaults to the bot’s workspace."),
    filter: param.string("Filename suffix or subject substring, case-insensitive."),
    sender: param.string("Exact From address for mail."),
    minutes: param.integer("Mail or Linear check interval. Default 5.", { enum: EVENT_INTERVALS }),
    issue: param.string("Linear only. Issue key, e.g. ENG-42."),
    status: param.string("Linear only. Exact status to enter, e.g. Done. Initial match ignored."),
    task_id: param.string("Task source id from list_scheduled_tasks. No triggers."),
    condition: param.string("Required for task only.", { enum: ["success", "review"] }),
  }, ["name", "source", "action"], { approval: "always", alwaysConfirm: true, approvalDetail: reviewTrigger });

export async function watchEvent(args, context) {
  const reviewed = reviews.get(args);
  reviews.delete(args);
  if (!reviewed || reviewed.botId !== (context.state?.botId ?? null) || context.subagent || context.scheduled) {
    return { error: "Review this event trigger in its bot’s chat first.", not_executed: true };
  }
  try {
    const job = await armEventTask(reviewed, { signal: context.signal });
    return { action: "trigger_created", id: job.id, name: job.name, event: eventLabel(job.event), response: job.event.action,
      ...(job.ownerBotId && { bot_id: job.ownerBotId }), enabled: job.enabled, next_check: job.next_run_at,
      note: readTunables().tunables.schedulerEnabled
        ? "Watches while Gizmo or its background scheduler is running. Results appear in Activity."
        : "Saved. Scheduling is off. Enable Run scheduled tasks in Settings first." };
  } catch (error) { return { error: error.message }; }
}
