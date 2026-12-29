// Local evidence a bot can consider without a user-created trigger. The
// host chooses its scope. No model-supplied paths, searches or accounts.
import { automaticDocuments, canRunAssignment } from "../automatic-work.js";
import { botComputer, checkBotFolder } from "../bot-computer.js";
import { DEFAULT_MISSION, hasTaskThread, isBotJob, ownerOf } from "../bot-tasks.js";
import { notebookUpdatedAt, readNotebook } from "../bots.js";
import { checkEventRead, checkFolder, eventFolder, folderSnapshot } from "../event-files.js";
import { isEventTask } from "../event-task.js";
import { isReplyWatch } from "../outlook-watch.js";
import { messageStamp } from "../reply-watch.js";
import { reviewed, reviewId } from "../run-issues.js";
import { needsReview, reviewFacts } from "../run-outcome.js";
import { reviewLine } from "../run-review-facts.js";
import { listRunStems, readRunAsync, runStartedOf } from "../run-records.js";
import { knownOutcome } from "../outcomes.js";
import { newResultCount } from "./run-summaries.js";
import { DAY, MINUTE, REVIEW_HORIZON, excerpt, recentExchange } from "../agent/outreach.js";

export const fingerprint = (...values) => messageStamp(JSON.stringify(values));
export const ownerKey = bot => fingerprint(bot.id, bot.created_at);
const IDLE_MS = 5 * MINUTE;

export function conversationReason(bot, chat, now) {
  const exchange = recentExchange(chat.agent.conversation);
  if (!exchange || now - Math.max(chat.lastActivity, exchange.at) < IDLE_MS) return null;
  return { source: "conversation", owner: ownerKey(bot), chatId: chat.id, observed: exchange.at,
    key: fingerprint(ownerKey(bot), "chat", chat.agent.conversationId, exchange.at, exchange.user), evidence: exchange.user };
}

export function assignmentReason(bot, now, chat) {
  const observed = Date.parse(bot.mission_updated_at ?? bot.created_at);
  if (!isBotJob(bot) || !Number.isFinite(observed) || now - observed < IDLE_MS ||
      bot.prompt === DEFAULT_MISSION || bot.schedule || Date.parse(bot.last_run_at) >= observed ||
      (chat && recentExchange(chat.agent.conversation)?.at >= observed) || !excerpt(bot.prompt)) return null;
  return { source: "new assignment", owner: ownerKey(bot), observed, evidence: excerpt(bot.prompt, 1200),
    key: fingerprint(ownerKey(bot), "assignment", observed, bot.prompt) };
}

// Existing bots may pick up a commitment in their notebook without a
// conversation. A new exchange already considers its accompanying notes.
export function notebookReason(bot, now, chat) {
  if (!isBotJob(bot)) return null;
  const observed = notebookUpdatedAt(bot.id);
  if (!observed || now - observed < IDLE_MS || now - observed > REVIEW_HORIZON ||
      (chat && recentExchange(chat.agent.conversation)?.at >= observed - IDLE_MS)) return null;
  const evidence = excerpt(readNotebook(bot.id), 1200);
  if (!evidence) return null;
  return { source: "updated notebook", owner: ownerKey(bot), observed, evidence,
    key: fingerprint(ownerKey(bot), "notebook", observed, evidence) };
}

// A new specialist gets a dedicated folder. A shared workspace, a folder
// selected in a chat and the contents of a file are all outside this scope.
export const fileKey = (owner, snapshot) => fingerprint(owner, snapshot.directory, snapshot.pending, snapshot.observed,
  ...(snapshot.revision ? [snapshot.revision] : []));

// Labels can collapse whitespace. Never recover a path by looking it up
// in the rendered text, or pass a redacted name through to the worker.
function fileBatch(rows, folder, work) {
  const labels = new Map(rows.map(({ item: { name } }) => [name, excerpt(name, 160)]));
  if (work) {
    const names = [...labels.keys()].filter(name => labels.get(name) === name.replace(/\s+/g, " ").trim());
    const documents = automaticDocuments(folder, names);
    if (documents.size) {
      const selected = rows.filter(row => documents.has(row.item.name));
      return { rows: selected, documents: [...documents.keys()], revision: fingerprint([...documents.values()].sort()),
        evidence: [...documents.keys()].map(name => labels.get(name)).sort().join("\n") };
    }
  }
  return { rows, documents: [], evidence: [...labels.values()].filter(Boolean).sort().join("\n").slice(0, 1000) };
}

export async function inspectFiles(bot, jobs, previous, now, policy, { force = false, launched, waiting = false, work = false } = {}) {
  const { folder } = botComputer(bot);
  if (!folder) return {};
  const binding = eventFolder(checkBotFolder(folder), policy);
  const prior = previous?.directory === binding.key && now >= previous.at && now - previous.at < DAY ? previous : null;
  if (!force && prior && (!prior.pending || waiting) && now - prior.at < 10 * MINUTE &&
      checkFolder(binding, policy) === prior.version) return { snapshot: prior };
  const { rows, version } = await folderSnapshot({ binding, filter: "" }, policy);
  if (rows.length > 200) return {};
  const snapshot = { directory: binding.key, version, seen: rows.map(row => row.stamp), at: now };
  // A folder just created by Gizmo was empty at creation. Otherwise the
  // first look is a baseline, never a reason to announce old files.
  if (!prior && !(Date.parse(bot.created_at) >= launched && now - Date.parse(bot.created_at) < 10 * MINUTE)) return { snapshot };
  const seen = new Set(prior?.seen);
  const manual = jobs.filter(job => isEventTask(job) && job.ownerBotId === bot.id &&
    job.event?.source === "file" && job.event.binding?.key === binding.key);
  const uncovered = rows.filter(row =>
    !manual.some(job => row.item.name.toLowerCase().endsWith(job.event.filter.toLowerCase())));
  const fresh = uncovered.filter(row => !seen.has(row.stamp));
  // Keep the other arrivals while a copy finishes. A deferred message
  // still belongs only to the original batch.
  const resuming = !fresh.length && prior?.pending;
  if (resuming || prior?.revision) {
    fresh.push(...uncovered.filter(row => prior.pending.includes(row.stamp)));
    if (resuming && !prior.revision && fresh.length !== prior.pending.length) return { snapshot };
  }
  if (!fresh.length) return { snapshot };
  const batch = fileBatch(fresh, binding.path, work && canRunAssignment(bot, policy));
  if (!batch.evidence || batch.rows.length > 20) return { snapshot };
  snapshot.pending = batch.rows.map(row => row.stamp).sort();
  snapshot.observed = resuming ? prior.observed : now;
  if (batch.revision) {
    // Require the same identities, sizes and file times on two separate
    // idle checks. Rechecking during one decision cannot satisfy the wait.
    snapshot.revision = batch.revision;
    if (snapshot.revision !== prior?.revision) return { snapshot, settling: true };
  }
  return { snapshot, documents: batch.documents, reason: { source: "new filenames", owner: ownerKey(bot),
    evidence: batch.evidence, observed: snapshot.observed,
    key: fileKey(ownerKey(bot), snapshot) } };
}

export function taskKey(bot, job) {
  return fingerprint(ownerKey(bot), job.id, job.created_at, job.last_run_at);
}

// Give the ordinary task alert time to be seen. Its report and any error
// text stay in Activity. Reading or reviewing it retires this opportunity.
export async function unresolvedReason(bot, job, jobs, now, policy) {
  if (!job || !hasTaskThread(job) || isEventTask(job) || isReplyWatch(job) ||
      ownerOf(job) !== (isBotJob(bot) ? bot.id : null) || job.last_status === "running" ||
      (!job.enabled && job.disabled_reason !== "completed") || job.notification_mode === "digest" ||
      jobs.some(other => isEventTask(other) && other.event?.source === "task" && other.event.binding?.id === job.id)) return null;
  const last = Date.parse(job.last_run_at);
  if (!Number.isFinite(last) || now - last < 60 * MINUTE || now - last > REVIEW_HORIZON) return null;
  checkEventRead({ name: "read_scheduled_result", args: { id: job.id } }, policy);
  const names = listRunStems(job.id);
  const stem = names[0];
  const observed = Date.parse(runStartedOf(stem));
  if (observed !== last || !newResultCount(job.id, names) || reviewed.read().ids.includes(reviewId(job, stem))) return null;
  const run = await readRunAsync(job.id, stem);
  if (!run || !needsReview(run)) return null;
  const facts = reviewFacts(run);
  const evidence = [excerpt(job.name, 80), knownOutcome(run.outcome), reviewLine(facts.review),
    (facts.refused || facts.review?.skipped) && "Some steps were skipped.",
    (facts.gaps || facts.partial) && "Incomplete coverage.", facts.errorCount && "An error was reported."].filter(Boolean).join(" · ");
  return { source: "unresolved task in Activity", owner: ownerKey(bot), observed, evidence, taskId: job.id,
    key: taskKey(bot, job) };
}
