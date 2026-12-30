// All walks, session validation and text matching run off the window thread.
// Only display data goes back to the renderer. No model, browser, document
// bodies or second index are needed for a desktop history search.
import { parentPort, workerData } from 'node:worker_threads';
import { serveJobs } from '../worker-queue.js';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { historyFileViews } from './turn-files.js';
import { isBotId, isBotJob, ownerOf } from '../bot-tasks.js';
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { SCHEDULE_RUNS_DIR } from '../constants.js';
import { savedAttachmentPath } from '../attachment-path.js';
import { fileRevision } from '../file-writes.js';
import { intactJobs, oneOffRan } from '../schedule.js';
import { isReplyWatch } from '../outlook-watch.js';
import { headerText } from '../reply-watch.js';
import { groupSessionsByConversation, loadSession, recallCandidates, sessionFileBytes, sessionTitle } from '../sessions.js';
import { attachmentName, historyEntries } from '../agent/history-view.js';
import { listArtifacts } from '../artifacts/store.js';
import { listRunStems, readRunAsync, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { reportPage, REPORT_PAGE_CHARS } from '../run-report-text.js';
import { libraryCandidates, libraryRecord } from './history-library.js';
import { artifactStamp } from './artifact-actions.js';

const MAX_RECORDS = 120;
const MAX_BYTES_PER_BATCH = 32_000_000;
const PAGE_SIZE = 32;
// A record produces at most one chat, 50 previews, 500 written files
// and 100 attachments each from the open chat and its save. Keep the within-record position
// in the cursor so even a single file-heavy chat can span pages.
const CURSOR_STRIDE = 1000;
const SNIPPET = 180;
const plain = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
const folded = text => text.normalize('NFKC').toLowerCase();
const dateOf = value => new Date(value ?? '').getTime() || 0;
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const localDate = new Intl.DateTimeFormat();
const CHAT_FILTERS = ['all', 'chats', 'pinned'];
const FILE_FILTERS = ['all', 'files', 'documents', 'attachments'];
const inRange = (at, { start, end }) => (start == null || at >= start) && (end == null || (at && at < end));

function dateWords(at) {
  if (!at) return '';
  const date = new Date(at);
  const iso = new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  return [iso, shortDate.format(date), longDate.format(date), localDate.format(date)].join(' ');
}

function directory(owner, scope = 'current') {
  // A fresh install has no schedule. In that case the main bot can still
  // search its chats, but no legacy scheduled record can be attributed.
  const jobs = intactJobs() ?? [];
  const known = new Set([null, ...jobs.filter(isBotJob).map(job => job.id).filter(isBotId)]);
  const target = scope === 'current' ? owner : scope === MAIN_BOT_IDENTITY.id ? null : scope;
  if (!known.has(owner) || (scope !== 'all' && !known.has(target))) throw new Error('History unavailable.');
  const selected = new Map();
  for (const id of scope === 'all' ? known : [target]) selected.set(id, new Map());
  for (const job of jobs) selected.get(ownerOf(job))?.set(job.id, job);
  return selected;
}

// Filter before grouping, ranking, limiting or exposing a single title. A
// legacy run without a recorded owner must still have a matching task.
function belongs(session, owner, jobs) {
  if (!session.scheduled) return (session.botChat ?? null) === owner;
  if (session.botChat && session.botChat !== owner) return false;
  return session.scheduledBot === undefined ? jobs.has(session.scheduled) : session.scheduledBot === owner;
}

function savedSession(id, owner, jobs) {
  const session = loadSession(id);
  if (!belongs(session, owner, jobs)) throw new Error('Conversation unavailable.');
  return session;
}

const attachmentId = (session, file) => 'h' + fileRevision(session.id + '\n' + file.path);
const outputId = (session, file) => 'o' + fileRevision(session.id + '\n' + file.path);

function savedFiles(session) {
  const items = session?.artifacts ?? [];
  return historyFileViews(
    listArtifacts({ items }).map((view, index) => ({ path: items[index].path, view })),
    (session?.outputFiles ?? []).toReversed().map(file => ({ path: file.path,
      view: { name: basename(file.path), updatedAt: file.updatedAt, outputId: outputId(session, file) } })),
  );
}

function* attachments(session) {
  let left = 100;
  for (let index = session.messages.length - 1; index >= 0 && left > 0; index--) {
    const message = session.messages[index];
    if (message.role !== 'user') continue;
    for (const [slot, file] of (message.attachments ?? []).entries()) {
      if (--left < 0) return;
      yield { ...file, at: dateOf(message.sent_at), position: message.attachments.length > 1 ? slot + 1 : null };
    }
  }
}

function savedAttachment(session, id) {
  for (const file of attachments(session)) {
    if (attachmentId(session, file) !== id) continue;
    if (savedAttachmentPath(file)) return { path: file.path, name: file.name, size: file.size };
  }
  throw new Error('File unavailable.');
}

// Use the same prose as a restored chat. Never index a tool result,
// reasoning, a hidden host note or a bridge command as conversation text.
function conversationEntries(session, name) {
  return historyEntries(session.messages, { bridge: session.toolMode === 'bridge' })
    .filter(entry => !['TOOL HISTORY', 'SYSTEM'].includes(entry.role))
    .map(({ role, text }) => ({ speaker: role === 'HISTORY' ? 'You' : role === 'ORION' ? name : role, user: role === 'HISTORY', text }));
}

const transcript = entries => entries.map(entry => entry.speaker + '\n' + entry.text).join('\n\n');

// Cards use a short, plain excerpt. Formatting and links are available
// inside a complete reply, never as controls nested in a search button.
function excerpt(body, at) {
  const start = Math.max(0, at - 52);
  const text = body.slice(start, start + SNIPPET).toWellFormed().replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]\n]+)\]\(\S+\)/g, '$1').replace(/\*\*|`{1,3}/g, '');
  return text.trim() ? (start ? '…' : '') + plain(text) + (body.length > start + SNIPPET ? '…' : '') : '';
}

function match(item, words, body = '', preview = body) {
  // Keep the former label searchable for people used to typing it.
  const fields = folded([item.title, item.name, item.location, dateWords(item.at), item.status, item.pinned && 'kept pinned', item.done && 'done'].filter(Boolean).join('\n'));
  const missing = words.filter(word => !fields.includes(word));
  const text = missing.length ? folded(body) : '';
  if (!missing.every(word => text.includes(word))) return null;
  const at = missing.length ? text.indexOf(missing[0]) : 0;
  const snippet = excerpt(missing.length ? body : preview, at);
  return { ...item, ...(snippet && { snippet }),
    ...(at >= REPORT_PAGE_CHARS && { page: Math.floor(at / REPORT_PAGE_CHARS) }) };
}

function conversationMatch(row, words, source, name) {
  const entries = conversationEntries(source, name);
  const latest = entries.at(-1)?.text ?? '';
  return match(row, words, words.length ? transcript(entries) : '', latest);
}

function taskCandidates(jobs, filter) {
  const rows = [];
  for (const job of jobs.values()) {
    if (['all', 'tasks'].includes(filter) && (!isBotJob(job) || job.schedule)) {
      rows.push({ type: 'task', job, at: dateOf(job.next_run_at || job.last_run_at || job.created_at) });
    }
    if (['all', 'reports'].includes(filter)) {
      for (const stem of listRunStems(job.id).filter(runStartedOf).slice(0, RUNS_KEPT_PER_JOB)) {
        const at = dateOf(runStartedOf(stem));
        if (at) rows.push({ type: 'report', job, stem, at });
      }
    }
  }
  return rows;
}

// An open chat may have no record yet with recovery off. Join it to its
// saves by conversation, including an unopened chat's restore id.
function chatCandidates(owner, jobs, sessions, live, filter) {
  const visible = sessions.filter(item => belongs(item, owner, jobs));
  const ordinary = groupSessionsByConversation(visible.filter(item => !item.scheduled));
  const runs = FILE_FILTERS.includes(filter) ? groupSessionsByConversation(visible.filter(item => item.scheduled)) : [];
  const rows = [...ordinary, ...runs].map(saved => ({ saved, at: dateOf(saved.savedAt) }));
  for (const chat of live) {
    if (chat.owner !== owner) continue;
    const row = rows.find(({ saved }) => saved && !saved.scheduled &&
      (saved.ids.includes(chat.sessionId) || (chat.conversationId && saved.conversationId === chat.conversationId)));
    if (row) { row.chat = chat; row.at = Math.max(row.at, chat.at); }
    else if (chat.messages.length) rows.push({ chat, at: chat.at });
  }
  return rows.filter(({ chat, saved }) => filter !== 'pinned' || chat?.pinned || saved?.kept);
}

function chatMatches({ saved, chat, at }, owner, jobs, request, words) {
  const { filter } = request;
  const session = saved && savedSession(saved.id, owner, jobs);
  const source = chat?.messages.length ? chat : session;
  const name = jobs.get(owner)?.name || MAIN_BOT_IDENTITY.name;
  const label = plain(chat?.title || session?.title || sessionTitle(source.messages));
  const title = label && label !== '(no user message yet)' ? label.slice(0, 100) : 'Conversation with ' + name;
  const ref = { ...(session && { sessionId: session.id }), ...(chat && { chatId: chat.chatId }), conversationId: session?.conversationId || chat?.conversationId };
  const items = [];
  if (CHAT_FILTERS.includes(filter) && !session?.scheduled && inRange(at, request)) {
    const row = { ...ref, type: 'chat', title, at, pinned: Boolean(chat?.pinned || saved?.kept), done: Boolean(chat?.done) };
    // A search outside the live excerpt should open at the matching page.
    const preview = chat?.unsaved ? { ...row, sessionId: chat.sessionId, previewMatch: true } : row;
    const found = conversationMatch(preview, words, source, name);
    items.push(found || (source !== session && session && conversationMatch({ ...row, previewMatch: true }, words, session, name)));
  }
  if (['all', 'files', 'documents'].includes(filter)) {
    const files = chat?.messages.length ? chat.files : savedFiles(session);
    for (const file of files) {
      const name = plain(file.name).slice(0, 255);
      const updated = dateOf(file.updatedAt) || at;
      if (!inRange(updated, request)) continue;
      const target = file.fileId ? { fileId: file.fileId } : file.outputId ? { outputId: file.outputId }
        : { artifactId: file.id, version: file.version, ...(file.shown && { status: 'Previewed' }) };
      items.push(match({ ...ref, type: 'file', title: plain(file.title) || name, name, at: updated,
        ...(file.location && { location: plain(file.location) }), ...target }, words, title));
    }
  }
  if (['all', 'files', 'attachments'].includes(filter)) {
    // A retained copy has a checked file reference. For a message still
    // waiting for its first save, open the live conversation instead.
    const copies = new Set(), seen = new Set();
    for (const messageSource of [session, chat]) {
      if (!messageSource) continue;
      for (const file of attachments(messageSource)) {
        const name = attachmentName(file);
        const key = file.at + '/' + name;
        const id = file.path ? attachmentId(session, file) : null;
        if (!name || (id ? copies.has(id) : seen.has(key)) || !inRange(file.at || at, request)) continue;
        if (id) copies.add(id);
        seen.add(key);
        const hit = match({ ...ref, type: 'file', status: 'Attachment', title: name, name, at: file.at || at,
          ...(id ? { attachmentId: id, position: file.position, size: file.size } : { inChat: true }) }, words, title);
        if (hit && id && owner === request.owner) hit.copy = file;
        items.push(hit);
      }
    }
  }
  return items.filter(Boolean);
}

async function jobMatch({ job, type, stem, at }, owner, words) {
  // Subjects help the user identify a watch, but never enter the task
  // names the model sees. Keep the mailbox and thread identifiers private.
  const subject = isReplyWatch(job) && headerText(job[job.kind]?.title);
  const title = [plain(job.name), subject].filter(Boolean).join(' · ').slice(0, 200);
  const row = { type, jobId: job.id, title, at };
  if (type === 'task') {
    const status = job.last_status === 'running' ? 'Running' : oneOffRan(job) ? 'Done'
      : job.enabled ? 'Scheduled' : job.disabled_reason === 'ended' ? 'Ended' : 'Paused';
    return match({ ...row, status }, words, [job.prompt, job.schedule, job.last_day].filter(Boolean).join(' · '));
  }
  const run = await readRunAsync(job.id, stem);
  if (!run) throw new Error('Report unavailable.');
  const reportId = [owner ?? MAIN_BOT_IDENTITY.id, job.id, stem].join('/');
  const body = [run.report, ...run.errors].filter(Boolean).join('\n');
  const found = match({ ...row, reportId, status: run.outcome }, words, body);
  // Errors are shown above the report on every page, outside its text.
  if (found?.page && found.page * REPORT_PAGE_CHARS >= run.report.length) delete found.page;
  return found;
}

function candidates(request, selected, check) {
  const { filter, live } = request;
  const chats = CHAT_FILTERS.includes(filter) || FILE_FILTERS.includes(filter);
  // Scan once across owners before assigning page offsets. Group only
  // after checking ownership, even when conversation ids coincide.
  let { sessions, incomplete } = chats ? recallCandidates(Infinity, check) : { sessions: [], incomplete: false };
  const rows = [];
  for (const [owner, jobs] of selected) {
    check?.();
    const library = libraryCandidates(owner, filter);
    incomplete ||= library.incomplete;
    const owned = [...taskCandidates(jobs, filter), ...library.rows];
    if (chats) owned.push(...chatCandidates(owner, jobs, sessions, live, filter));
    for (const row of owned) {
      // A document or attachment can be older than the chat containing it.
      if (row.library || (!row.job && FILE_FILTERS.includes(filter)) || inRange(row.at, request)) rows.push({ ...row, owner });
    }
  }
  rows.sort((a, b) => b.at - a.at);
  return { rows, incomplete };
}

// Charge the report reader's possible legacy fallback too. The job and
// stem came from listRunStems. A link or special file is never a report.
function scanBytes(row) {
  if (row.saved) return sessionFileBytes(row.saved.id);
  if (!row.stem) return row.library?.remainingBytes ?? 0;
  const folder = join(SCHEDULE_RUNS_DIR, row.job.id);
  if (!lstatSync(folder).isDirectory()) throw new Error('Report unavailable.');
  let bytes = 0;
  for (const extension of ['json', 'md']) {
    const file = lstatSync(join(folder, row.stem + '.' + extension), { throwIfNoEntry: false });
    if (!file) continue;
    if (!file.isFile() || file.nlink !== 1) throw new Error('Report unavailable.');
    bytes += file.size;
  }
  return bytes;
}

async function search(request, selected, check) {
  const { query, offset } = request;
  const words = [...new Set(folded(query).split(/\s+/).filter(Boolean))];
  const { rows, incomplete } = candidates(request, selected, check);
  const start = Math.floor(offset / CURSOR_STRIDE);
  let bytes = 0, index = start, skip = offset % CURSOR_STRIDE, unavailable = false;
  const items = [];
  for (; index < rows.length && index - start < MAX_RECORDS && items.length < PAGE_SIZE; index++, skip = 0) {
    check?.();
    const row = rows[index], { owner } = row;
    const jobs = selected.get(owner);
    try {
      const size = scanBytes(row);
      if (size > MAX_BYTES_PER_BATCH) { unavailable = true; continue; }
      if (bytes + size > MAX_BYTES_PER_BATCH) break;
      bytes += size;
      let hits;
      if (row.library) {
        const entry = libraryRecord(row);
        if (!entry || !inRange(entry.item.at, request)) continue;
        hits = [match(entry.item, words, entry.body, entry.preview)];
      } else if (row.job) {
        hits = [await jobMatch(row, owner, words)];
      } else {
        hits = chatMatches(row, owner, jobs, request, words).sort((a, b) => b.at - a.at);
      }
      const end = skip + PAGE_SIZE - items.length;
      const bot = jobs.get(owner)?.name || MAIN_BOT_IDENTITY.name;
      for (const hit of hits.slice(skip, end)) {
        if (!hit) continue;
        // Inspect only the displayed copies of the active bot. The stamp
        // stays in main and the path never leaves this search worker.
        const { copy, ...item } = hit;
        if (copy) item.identity = savedAttachmentPath(copy) ? await artifactStamp(copy.path) : null;
        items.push({ ...item, owner: owner ?? MAIN_BOT_IDENTITY.id, bot });
      }
      if (hits.length > end) { skip = end; break; }
    } catch { unavailable = true; }
  }
  // A task can be converted to a bot, or removed, during the reads.
  const current = directory(request.owner, request.scope);
  for (const [owner, jobs] of selected) {
    for (const id of jobs.keys()) if (!current.get(owner)?.has(id)) throw new Error('History changed.');
  }
  const next = index < rows.length ? index * CURSOR_STRIDE + skip : null;
  return { items: items.sort((a, b) => b.at - a.at), next, incomplete: incomplete || unavailable };
}

async function history(request, check) {
  const { owner, sessionId, id, page } = request;
  const selected = directory(owner, request.scope);
  if (request.kind === 'owners') return [...selected.keys()];
  if (request.kind === 'search') return search(request, selected, check);
  const jobs = selected.get(owner);
  const session = request.unsaved ?? savedSession(sessionId, owner, jobs);
  if (request.kind === 'detail') {
    const name = jobs.get(owner)?.name || MAIN_BOT_IDENTITY.name;
    const entries = conversationEntries(session, name);
    const detail = reportPage(transcript(entries), page);
    if (!detail.truncated && entries.length <= MAX_RECORDS) detail.entries = entries;
    return detail;
  }
  // Only main receives a path. Reuse never resolves a document id.
  if (request.kind === 'attachment') return savedAttachment(session, id);
  const document = session.artifacts?.find(item => item.id === id);
  const written = !document && session.outputFiles?.find(file => outputId(session, file) === id);
  return { path: (document || written || savedAttachment(session, id)).path };
}

if (parentPort && workerData === undefined) serveJobs(history);
else if (parentPort) {
  try { parentPort.postMessage({ value: await history(workerData) }); }
  catch { parentPort.postMessage({ unavailable: true }); }
}
