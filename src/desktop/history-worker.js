// All walks, session validation and text matching run off the window thread.
// Only display data goes back to the renderer. No model, browser, document
// bodies or second index are needed to search this bot's own history.
import { parentPort, workerData } from 'node:worker_threads';
import { serveJobs } from '../worker-queue.js';
import { isAbsolute, relative } from 'node:path';
import { isBotJob, ownerOf } from '../bot-tasks.js';
import { MAIN_BOT_IDENTITY } from '../bot-mentions.js';
import { ATTACHMENTS_DIR } from '../constants.js';
import { canonicalPath } from '../paths.js';
import { fileRevision } from '../file-writes.js';
import { intactJobs, oneOffRan } from '../schedule.js';
import { groupSessionsByConversation, loadSession, recallCandidates, sessionFileBytes, sessionTitle } from '../sessions.js';
import { historyEntries } from '../agent/history-view.js';
import { listArtifacts } from '../artifacts/store.js';
import { listRunStems, readRunAsync, runStartedOf, RUNS_KEPT_PER_JOB } from '../run-records.js';
import { reportPage, REPORT_PAGE_CHARS } from '../run-report-text.js';

const MAX_RECORDS = 120;
const MAX_SESSION_BYTES_PER_BATCH = 32_000_000;
const PAGE_SIZE = 32;
// A record produces at most one chat, 100 files and 100 attachments
// each from the open chat and its save. Keep the within-record position
// in the cursor so even a single file-heavy chat can span pages.
const CURSOR_STRIDE = 1000;
const SNIPPET = 180;
const plain = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
const folded = text => text.normalize('NFKC').toLowerCase();
const dateOf = value => new Date(value ?? '').getTime() || 0;
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const localDate = new Intl.DateTimeFormat();

function dateWords(at) {
  if (!at) return '';
  const date = new Date(at);
  const iso = new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  return [iso, shortDate.format(date), longDate.format(date), localDate.format(date)].join(' ');
}

function directory(owner) {
  // A fresh install has no schedule. In that case the main bot can still
  // search its chats, but no legacy scheduled record can be attributed.
  const jobs = intactJobs() ?? [];
  if (owner && !jobs.some(job => isBotJob(job) && job.id === owner)) throw new Error('History unavailable.');
  return new Map(jobs.filter(job => ownerOf(job) === owner).map(job => [job.id, job]));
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

const attachmentName = file => plain(file.name).split(/[\\/]/).at(-1).slice(0, 200);
const attachmentId = (session, file) => 'h' + fileRevision(session.id + '\n' + file.path);

// Stored messages include an appendix for the model with paths and inline
// file contents. Keep the filenames people originally saw in the chat.
function visibleMessage(message) {
  if (message.role !== 'user' || !message.attachments?.length) return message;
  const text = (message.content ?? '').split(/\r?\n\r?\nATTACHED FILES \(copies saved by /, 1)[0];
  return { role: 'user', content: [text, ...message.attachments.map(file => '📎 ' + attachmentName(file))].join('\n') };
}

function* attachments(session) {
  let left = 100;
  for (let index = session.messages.length - 1; index >= 0 && left > 0; index--) {
    const message = session.messages[index];
    if (message.role !== 'user') continue;
    for (const file of message.attachments ?? []) {
      if (--left < 0) return;
      yield { ...file, at: dateOf(message.sent_at) };
    }
  }
}

function savedFile(session, id) {
  const document = session.artifacts?.find(item => item.id === id);
  if (document) return document.path;
  for (const file of attachments(session)) {
    if (attachmentId(session, file) !== id) continue;
    // A conversation can be imported. Never reveal an arbitrary path from
    // its attachment metadata, including one through a linked day folder.
    const copy = /^\d{4}-\d\d-\d\d[\\/][a-f0-9]{8}-[^\\/]+$/;
    if (isAbsolute(file.path) && copy.test(relative(ATTACHMENTS_DIR, file.path)) &&
        copy.test(relative(canonicalPath(ATTACHMENTS_DIR), canonicalPath(file.path)))) return file.path;
  }
  throw new Error('File unavailable.');
}

// Use the same prose as a restored chat. Never index a tool result,
// reasoning, a hidden host note or a bridge command as conversation text.
function conversationEntries(session, name) {
  return historyEntries(session.messages.map(visibleMessage), { bridge: session.toolMode === 'bridge' })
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
  const fields = folded([item.title, item.name, dateWords(item.at), item.status, item.pinned && 'pinned', item.done && 'done'].filter(Boolean).join('\n'));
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
function chatCandidates(owner, jobs, live, filter, check) {
  if (['reports', 'tasks'].includes(filter)) return { rows: [], incomplete: false };
  // Collect metadata once before assigning offsets. A fresh worker cannot
  // advance by counting on earlier pages to have cached open checkpoints.
  // The deadline and changes of query interrupt the walk between records.
  const { sessions, incomplete } = recallCandidates(Infinity, check);
  const visible = sessions.filter(item => belongs(item, owner, jobs));
  const ordinary = groupSessionsByConversation(visible.filter(item => !item.scheduled));
  const runs = ['files', 'all'].includes(filter) ? groupSessionsByConversation(visible.filter(item => item.scheduled)) : [];
  const rows = [...ordinary, ...runs].map(saved => ({ saved, at: dateOf(saved.savedAt) }));
  for (const chat of live) {
    const row = rows.find(({ saved }) => saved && !saved.scheduled &&
      (saved.ids.includes(chat.sessionId) || (chat.conversationId && saved.conversationId === chat.conversationId)));
    if (row) { row.chat = chat; row.at = Math.max(row.at, chat.at); }
    else if (chat.messages.length) rows.push({ chat, at: chat.at });
  }
  return { rows: rows.filter(({ chat, saved }) => filter !== 'pinned' || chat?.pinned || saved?.kept), incomplete };
}

function chatMatches({ saved, chat, at }, owner, jobs, filter, words) {
  const session = saved && savedSession(saved.id, owner, jobs);
  const source = chat?.messages.length ? chat : session;
  const name = jobs.get(owner)?.name || MAIN_BOT_IDENTITY.name;
  const label = plain(chat?.title || session?.title || sessionTitle(source.messages));
  const title = label && label !== '(no user message yet)' ? label.slice(0, 100) : 'Conversation with ' + name;
  const ref = { ...(session && { sessionId: session.id }), ...(chat && { chatId: chat.chatId }), conversationId: session?.conversationId || chat?.conversationId };
  const items = [];
  if (filter !== 'files' && !session?.scheduled) {
    const row = { ...ref, type: 'chat', title, at, pinned: Boolean(chat?.pinned || saved?.kept), done: Boolean(chat?.done) };
    const found = conversationMatch(row, words, source, name);
    items.push(found || (source !== session && session && conversationMatch(row, words, session, name)));
  }
  if (filter === 'all' || filter === 'files') {
    const files = chat?.messages.length ? chat.files : listArtifacts({ items: session?.artifacts ?? [] });
    for (const file of files) {
      const name = plain(file.name).slice(0, 255);
      const updated = dateOf(file.updatedAt) || at;
      items.push(match({ ...ref, type: 'file', title: plain(file.title) || name, name, at: updated,
        ...(file.fileId ? { fileId: file.fileId } : { artifactId: file.id }) }, words, title));
    }
    // A retained copy has a checked file reference. For a message still
    // waiting for its first save, open the live conversation instead.
    const seen = new Set();
    for (const messageSource of [session, chat]) {
      if (!messageSource) continue;
      for (const file of attachments(messageSource)) {
        const name = attachmentName(file);
        const key = file.at + '/' + name;
        if (!name || seen.has(key)) continue;
        seen.add(key);
        items.push(match({ ...ref, type: 'file', status: 'Attachment', title: name, name, at: file.at || at,
          ...(file.path ? { attachmentId: attachmentId(session, file) } : { inChat: true }) }, words, title));
      }
    }
  }
  return items.filter(Boolean);
}

async function jobMatch({ job, type, stem, at }, owner, words) {
  const row = { type, jobId: job.id, title: plain(job.name).slice(0, 200), at };
  if (type === 'task') {
    return match({ ...row, status: job.last_status === 'running' ? 'Running' : oneOffRan(job) ? 'Done' : job.enabled ? 'Scheduled' : 'Paused' }, words,
      [job.outlook?.title, job.prompt, job.schedule].filter(Boolean).join(' · '));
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

async function search({ owner, query, filter, offset, live }, jobs, check) {
  const words = [...new Set(folded(query).split(/\s+/).filter(Boolean))];
  const { rows, incomplete } = chatCandidates(owner, jobs, live, filter, check);
  rows.push(...taskCandidates(jobs, filter));
  rows.sort((a, b) => b.at - a.at);
  const start = Math.floor(offset / CURSOR_STRIDE);
  let bytes = 0, index = start, skip = offset % CURSOR_STRIDE, unavailable = false;
  const items = [];
  for (; index < rows.length && index - start < MAX_RECORDS && items.length < PAGE_SIZE; index++, skip = 0) {
    check?.();
    const row = rows[index];
    bytes += row.saved ? sessionFileBytes(row.saved.id) : 0;
    if (bytes > MAX_SESSION_BYTES_PER_BATCH && index > start) break;
    try {
      if (row.job) {
        const found = await jobMatch(row, owner, words);
        if (found) items.push(found);
      } else {
        const hits = chatMatches(row, owner, jobs, filter, words).sort((a, b) => b.at - a.at);
        const end = skip + PAGE_SIZE - items.length;
        items.push(...hits.slice(skip, end));
        if (hits.length > end) { skip = end; break; }
      }
    } catch { unavailable = true; }
  }
  // A task can be converted to a bot, or removed, during the reads.
  const current = directory(owner);
  for (const id of jobs.keys()) if (!current.has(id)) throw new Error('History changed.');
  const next = index < rows.length ? index * CURSOR_STRIDE + skip : null;
  return { items: items.sort((a, b) => b.at - a.at), next, incomplete: incomplete || unavailable };
}

async function history(request, check) {
  const { owner, sessionId, id, page } = request;
  const jobs = directory(owner);
  if (request.kind === 'search') return search(request, jobs, check);
  const session = savedSession(sessionId, owner, jobs);
  if (request.kind === 'detail') {
    const name = jobs.get(owner)?.name || MAIN_BOT_IDENTITY.name;
    const entries = conversationEntries(session, name);
    const detail = reportPage(transcript(entries), page);
    if (!detail.truncated && entries.length <= MAX_RECORDS) detail.entries = entries;
    return detail;
  }
  // Only main receives the path. It checks the file and shows it in its
  // folder without launching it or navigating to it.
  return { path: savedFile(session, id) };
}

if (parentPort && workerData === undefined) serveJobs(history);
else if (parentPort) {
  try { parentPort.postMessage({ value: await history(workerData) }); }
  catch { parentPort.postMessage({ unavailable: true }); }
}
