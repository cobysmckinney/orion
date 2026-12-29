// Local evidence a bot can consider without a user-created trigger. The
// host chooses its scope. No model-supplied paths, searches or accounts.
import { automaticDocuments, documentNames } from "../automatic-work.js";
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
function botFolder(bot, policy) {
  const { folder } = botComputer(bot);
  return folder && eventFolder(checkBotFolder(folder), policy);
}

async function folderFiles(bot, jobs, binding, policy) {
  const { rows, version } = await folderSnapshot({ binding, filter: "" }, policy);
  if (rows.length > 200) return null;
  const manual = jobs.filter(job => isEventTask(job) && job.ownerBotId === bot.id &&
    job.event?.source === "file" && job.event.binding?.key === binding.key);
  const uncovered = rows.filter(row =>
    !manual.some(job => row.item.name.toLowerCase().endsWith(job.event.filter.toLowerCase())));
  return { version, seen: rows.map(row => row.stamp), uncovered };
}

const fileKey = (owner, directory, batch) => fingerprint(owner, directory, batch.pending, batch.observed,
  ...(batch.revision ? [batch.revision] : []));

// A decision or retry time belongs to one exact group of files. Never
// fill its slots with other arrivals, even after restarting the app.
function openBatches(owner, prior, checks, now) {
  if (!prior) return [];
  // The first format kept a single pending group on the folder itself.
  const { pending, observed, revision } = prior;
  const batches = prior.batches ?? (pending ? [{ pending, observed, revision }] : []);
  const open = [];
  for (const batch of batches) {
    const key = fileKey(owner, prior.directory, batch);
    const checked = checks.findLast(item => item.key === key);
    if ((checked && !checked.next) || now - batch.observed > (checked ? REVIEW_HORIZON : DAY)) continue;
    open.push({ batch, waiting: checked?.next > now && !checked.pending });
  }
  return open;
}

function matchingNames(batch, rows, folder) {
  const names = rows.filter(row => batch.pending.includes(row.stamp)).map(row => row.item.name);
  if (names.length !== batch.pending.length) return null;
  if (batch.revision) {
    const revisions = [...automaticDocuments(folder, names).values()].filter(Boolean).sort();
    if (revisions.length !== names.length || fingerprint(revisions) !== batch.revision) return null;
  }
  return names;
}

// Recheck only the proposed batch. This never counts as an observation
// of a different file that arrived while the model was deciding.
export async function confirmFiles(bot, jobs, selection, policy) {
  const binding = botFolder(bot, policy);
  if (!binding || binding.key !== selection.directory) return false;
  const files = await folderFiles(bot, jobs, binding, policy);
  return Boolean(files && matchingNames(selection, files.uncovered, binding.path));
}

// The version stamp includes the name and file identity. Only unchanged
// nonempty documents advance. Other copies stay outside the seen set so
// the next tick can check them independently of this batch's decision.
function newBatches(rows, folder, prior, snapshot, add) {
  const documents = automaticDocuments(folder, rows.map(row => row.item.name));
  if (!documents.size) {
    if (rows.length && rows.length <= 20) add({ pending: rows.map(row => row.stamp).sort(), observed: snapshot.at },
      rows.map(row => row.item.name));
    return;
  }
  const previous = new Set(prior?.copies);
  const copying = new Set();
  const ready = [];
  for (const row of rows) {
    const revision = documents.get(row.item.name);
    if (revision === undefined) continue;
    if (revision && previous.has(revision)) ready.push(row);
    else {
      copying.add(row.stamp);
      snapshot.copies ??= [];
      if (revision) snapshot.copies.push(revision);
    }
  }
  if (copying.size) {
    snapshot.copies.sort();
    snapshot.seen = snapshot.seen.filter(stamp => !copying.has(stamp));
  }
  ready.sort((a, b) => a.item.name.localeCompare(b.item.name));
  for (let i = 0; i < ready.length; i += 20) {
    const group = ready.slice(i, i + 20);
    const names = group.map(row => row.item.name);
    const revision = fingerprint(names.map(name => documents.get(name)).sort());
    add({ pending: group.map(row => row.stamp).sort(), observed: snapshot.at, revision }, names);
  }
}

export async function inspectFiles(bot, jobs, state, now, policy, { launched, room }) {
  const binding = botFolder(bot, policy);
  if (!binding) return {};
  const owner = ownerKey(bot);
  const previous = state.folders[owner];
  const sameFolder = previous?.directory === binding.key && now >= previous.at;
  const prior = sameFolder && now - previous.at < DAY ? previous : null;
  const open = sameFolder ? openBatches(owner, previous, state.checks, now) : [];
  if (prior && !prior.copies && (!room || open.every(item => item.waiting)) && now - prior.at < 10 * MINUTE &&
      checkFolder(binding, policy) === prior.version) return { snapshot: prior };
  const files = await folderFiles(bot, jobs, binding, policy);
  if (!files) return {};
  const snapshot = { directory: binding.key, version: files.version, seen: files.seen, at: now };
  // After a long shutdown only an agreed revisit survives. Everything
  // else already present is a baseline, unless we just created the bot.
  const created = Date.parse(bot.created_at);
  const baseline = !prior && !(created >= launched && now - created < 10 * MINUTE);
  const seen = new Set(baseline ? files.seen : prior?.seen);
  const choices = [];
  function add(batch, names) {
    const labels = batch.revision ? [...documentNames(names).values()] : names;
    const evidence = labels.map(name => excerpt(name, 160)).filter(Boolean).sort().join("\n");
    if (!evidence) return;
    (snapshot.batches ??= []).push(batch);
    choices.push({ selection: { directory: binding.key, ...batch }, documents: batch.revision ? names : [],
      reason: { source: "new filenames", owner, evidence: batch.revision ? evidence : evidence.slice(0, 1000),
        observed: batch.observed, key: fileKey(owner, binding.key, batch) } });
  }
  for (const { batch } of open) {
    const names = matchingNames(batch, files.uncovered, binding.path);
    if (names) add(batch, names);
    else if (!baseline) for (const stamp of batch.pending) seen.delete(stamp);
  }
  const fresh = files.uncovered.filter(row => !seen.has(row.stamp));
  newBatches(fresh, binding.path, prior, snapshot, add);
  const settling = snapshot.copies && (!prior?.copies || snapshot.copies.length > prior.copies.length);
  return { snapshot, choices, settling };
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
