// Local evidence a bot can consider without a user-created trigger. The
// host chooses its scope. No model-supplied paths, searches or accounts.
import { describeArrival, documentNames } from "../automatic-work.js";
import { botComputer, checkBotFolder } from "../bot-computer.js";
import { DEFAULT_MISSION, hasTaskThread, isBotJob, ownerOf } from "../bot-tasks.js";
import { notebookAuthor, notebookUpdatedAt, readNotebook } from "../bots.js";
import { checkEventRead, checkFolder, eventFolder, folderSnapshot } from "../event-files.js";
import { isEventTask } from "../event-task.js";
import { isReplyWatch } from "../outlook-watch.js";
import { messageStamp } from "../reply-watch.js";
import { reviewed, reviewId } from "../run-issues.js";
import { needsReview, reviewFacts } from "../run-outcome.js";
import { reviewLine } from "../run-review-facts.js";
import { listRunStems, readRunAsync, runStartedOf, runStem } from "../run-records.js";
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
  if (!observed || now - observed < IDLE_MS || now - observed > REVIEW_HORIZON) return null;
  const notebook = readNotebook(bot.id);
  const exchange = chat && recentExchange(chat.agent.conversation);
  if (exchange) {
    const author = notebookAuthor(bot.id, notebook);
    // A slow turn or delayed review can save its notes long after the
    // request. Only unlinked chat records need the old timing heuristic.
    if (author?.replyId) {
      if (chat.agent.hasReply(author.replyId)) return null;
    } else if ((!author || author.by === "chat" || author.by === "review") && exchange.at >= observed - IDLE_MS) return null;
  }
  const evidence = excerpt(notebook, 1200);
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
  const scan = await folderSnapshot({ binding, filter: "" }, policy, { limit: 200, describe: describeArrival });
  if (!scan) return null;
  const { rows, version } = scan;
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

const groupVersion = group => fingerprint(group.map(row => row.details.revision).sort());

function matchingFiles(batch, rows) {
  const group = rows.filter(row => batch.pending.includes(row.stamp));
  if (!batch.revision || group.length !== batch.pending.length || group.some(row => !row.details.revision)) return null;
  return groupVersion(group) === batch.revision ? group : null;
}

// Recheck only the proposed batch. This never counts as an observation
// of a different file that arrived while the model was deciding.
export async function confirmFiles(bot, jobs, selection, policy) {
  const binding = botFolder(bot, policy);
  if (!binding || binding.key !== selection.directory) return false;
  const files = await folderFiles(bot, jobs, binding, policy);
  return Boolean(files && matchingFiles(selection, files.uncovered));
}

// The version stamp includes the name and file identity. Only unchanged
// nonempty files advance. Other copies stay outside the seen set so
// the next tick can check them independently of this batch's decision.
function newBatches(rows, prior, snapshot, add) {
  const documents = rows.filter(row => row.details.document);
  // Keep a sidecar out of a document batch. A large set of unrelated
  // filenames alone is too little evidence for a useful interruption.
  if (!documents.length && rows.length > 20) return;
  const previous = new Set(prior?.copies);
  const copying = new Set();
  const ready = [];
  for (const row of documents.length ? documents : rows) {
    const { revision } = row.details;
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
    add({ pending: group.map(row => row.stamp).sort(), observed: snapshot.at, revision: groupVersion(group) }, group);
  }
}

export async function inspectFiles(bot, jobs, state, now, policy, { createdHere, room, access }) {
  const binding = botFolder(bot, policy);
  if (!binding) return {};
  const owner = ownerKey(bot);
  const previous = state.folders[owner];
  const sameFolder = previous?.directory === binding.key && previous.access === access && now >= previous.at;
  const prior = sameFolder && now - previous.at < DAY ? previous : null;
  const open = sameFolder ? openBatches(owner, previous, state.checks, now) : [];
  if (prior && !prior.copies && (!room || open.every(item => item.waiting)) && now - prior.at < 10 * MINUTE &&
      checkFolder(binding, policy) === prior.version) return { snapshot: prior };
  const files = await folderFiles(bot, jobs, binding, policy);
  // The bounded scan could not account for the whole folder. Preserve
  // promises, but neither spend a check nor act on a partial listing.
  if (!files) return sameFolder ? { snapshot: previous } : {};
  const snapshot = { directory: binding.key, version: files.version, seen: files.seen, at: now };
  if (access) snapshot.access = access;
  // A new folder starts empty only for a bot created since the last
  // scan. Resuming after a pause starts with the files already present.
  const newBot = !previous && createdHere && now - Date.parse(bot.created_at) < 10 * MINUTE;
  const baseline = !prior && !newBot;
  const seen = new Set(baseline ? files.seen : prior?.seen);
  const choices = [];
  function add(batch, group, revision = batch.revision) {
    const names = group.map(row => row.item.name);
    const documents = group.every(row => row.details.document);
    const labels = documents ? [...documentNames(names).values()] : names;
    const evidence = labels.map(name => excerpt(name, 160)).filter(Boolean).sort().join("\n");
    if (!evidence) return;
    (snapshot.batches ??= []).push(batch);
    choices.push({ selection: { directory: binding.key, ...batch, revision }, documents: documents && batch.revision ? names : [],
      reason: { source: "new filenames", owner, evidence: documents ? evidence : evidence.slice(0, 1000),
        observed: batch.observed, key: fileKey(owner, binding.key, batch) } });
  }
  for (const { batch } of open) {
    if (!batch.revision) {
      // An older promise was about names alone. Verify stability without
      // changing its original key, chat context, deadline or retry count.
      // It may still prompt a message, never a new grant to read the files.
      const group = files.uncovered.filter(row => batch.pending.includes(row.stamp));
      if (group.length !== batch.pending.length) continue;
      const observing = group.every(row => row.details.revision) ? groupVersion(group) : undefined;
      if (observing && observing === batch.observing) add(batch, group, observing);
      else (snapshot.batches ??= []).push({ ...batch, observing });
      continue;
    }
    const group = matchingFiles(batch, files.uncovered);
    if (group) add(batch, group);
    else if (!baseline) {
      for (const stamp of batch.pending) seen.delete(stamp);
    }
  }
  const fresh = files.uncovered.filter(row => !seen.has(row.stamp));
  newBatches(fresh, prior, snapshot, add);
  const settling = snapshot.copies && (!prior?.copies || snapshot.copies.length > prior.copies.length);
  return { snapshot, choices, settling };
}

// The scheduler claims the slot before the worker starts its report.
// Older jobs without a saved reference still require an exact time match.
export function taskReport(bot, job) {
  const claimed = Date.parse(job.last_run_at);
  if (!Number.isFinite(claimed)) return null;
  const stem = job.last_run_stem ?? runStem(new Date(claimed).toISOString());
  const started = typeof stem === "string" && runStartedOf(stem);
  if (!started || Date.parse(started) < claimed) return null;
  return { stem, observed: Date.parse(started), key: fingerprint(ownerKey(bot), job.id, job.created_at, started) };
}

// Give the ordinary task alert time to be seen. Its report and any error
// text stay in Activity. Reading or reviewing it retires this opportunity.
export async function unresolvedReason(bot, job, jobs, now, policy) {
  if (!job || !hasTaskThread(job) || isEventTask(job) || isReplyWatch(job) ||
      ownerOf(job) !== (isBotJob(bot) ? bot.id : null) || job.last_status === "running" ||
      (!job.enabled && job.disabled_reason !== "completed") || job.notification_mode === "digest" ||
      jobs.some(other => isEventTask(other) && other.event?.source === "task" && other.event.binding?.id === job.id)) return null;
  const report = taskReport(bot, job);
  if (!report || now - report.observed < 60 * MINUTE || now - report.observed > REVIEW_HORIZON) return null;
  checkEventRead({ name: "read_scheduled_result", args: { id: job.id } }, policy);
  const names = listRunStems(job.id);
  const { stem, observed, key } = report;
  if (names[0] !== stem || !newResultCount(job.id, names) || reviewed.read().ids.includes(reviewId(job, stem))) return null;
  const run = await readRunAsync(job.id, stem);
  if (!run || !needsReview(run)) return null;
  const facts = reviewFacts(run);
  const evidence = [excerpt(job.name, 80), knownOutcome(run.outcome), reviewLine(facts.review),
    (facts.refused || facts.review?.skipped) && "Some steps were skipped.",
    (facts.gaps || facts.partial) && "Incomplete coverage.", facts.errorCount && "An error was reported."].filter(Boolean).join(" · ");
  return { source: "unresolved task in Activity", owner: ownerKey(bot), observed, evidence, taskId: job.id, key };
}
