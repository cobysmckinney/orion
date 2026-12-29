// Local evidence a bot can consider without a user-created trigger. The
// host chooses its scope. No model-supplied paths, searches or accounts.
import { automaticDocuments, canRunAssignment, documentNames } from "../automatic-work.js";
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

// The version stamp includes the name and file identity. Only unchanged
// nonempty documents advance. Other copies stay outside the seen set so
// the next tick can check them independently of this batch's decision.
function stableDocuments(rows, folder, prior, snapshot) {
  const documents = automaticDocuments(folder, rows.map(row => row.item.name));
  if (!documents.size) return null;
  const previous = new Set(prior?.copies);
  const copying = new Set();
  const ready = [];
  for (const row of rows) {
    const revision = documents.get(row.item.name);
    if (revision === undefined) continue;
    if (revision && previous.has(revision) && ready.length < 20) ready.push(row);
    else copying.add(row.stamp);
  }
  snapshot.copies = [...documents.values()].filter(Boolean).sort();
  snapshot.seen = snapshot.seen.filter(stamp => !copying.has(stamp));
  if (ready.length) snapshot.revision = fingerprint(ready.map(row => documents.get(row.item.name)).sort());
  return ready;
}

export async function inspectFiles(bot, jobs, previous, now, policy, { force = false, launched, waiting = false, work = false } = {}) {
  const { folder } = botComputer(bot);
  if (!folder) return {};
  const binding = eventFolder(checkBotFolder(folder), policy);
  const prior = previous?.directory === binding.key && now >= previous.at && now - previous.at < DAY ? previous : null;
  if (!force && prior && !prior.copies && (!prior.pending || waiting) && now - prior.at < 10 * MINUTE &&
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
  // Rechecking one decision must not count as a second observation
  // of a different file that arrived during the same tick.
  const fresh = force ? [] : uncovered.filter(row => !seen.has(row.stamp));
  if (prior?.pending && (!fresh.length || prior.revision)) {
    fresh.push(...uncovered.filter(row => prior.pending.includes(row.stamp)));
    if (!prior.revision && fresh.length !== prior.pending.length) return { snapshot };
  }
  if (!fresh.length) return { snapshot };
  const ready = work && canRunAssignment(bot, policy) ? stableDocuments(fresh, binding.path, prior, snapshot) : null;
  const batch = ready ?? fresh;
  if (!batch.length) return { snapshot, settling: !prior?.copies || snapshot.copies.length > prior.copies.length };
  if (batch.length > 20) return { snapshot };
  const names = batch.map(row => row.item.name);
  const labels = ready ? [...documentNames(names).values()] : names;
  const evidence = labels.map(name => excerpt(name, 160)).filter(Boolean).sort().join("\n");
  if (!evidence) return { snapshot };
  snapshot.pending = batch.map(row => row.stamp).sort();
  const same = prior?.pending?.length === batch.length && snapshot.pending.every((stamp, i) => stamp === prior.pending[i]);
  snapshot.observed = same ? prior.observed : now;
  return { snapshot, documents: ready ? names : [], reason: { source: "new filenames", owner: ownerKey(bot),
    evidence: ready ? evidence : evidence.slice(0, 1000), observed: snapshot.observed,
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
