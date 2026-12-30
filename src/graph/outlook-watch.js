import { decideApproval, loadApprovalRules } from '../approvals.js';
import { schedulingGuard } from '../config.js';
import { machinePolicy, SCHEDULE_BLOCKED, toolDisabled } from '../machine-policy.js';
import { addJobAsync, findJob, updateJobsAsync } from '../schedule.js';
import { WATCH_MODES } from '../outlook-watch.js';
import { CLOCK_TOLERANCE_MS, finishWatch, headerText as clean, InboxUnavailable, messageStamp as stamp, sameWatch, watchAlerts, watchChoices, watchMode } from '../reply-watch.js';
import { MAX_INBOX_MESSAGES } from '../event-task.js';
import { sameGraphAccount } from './session.js';
import { sendGraphRequest } from './request.js';
import { sharedGraphConnection } from './connection.js';

const fields = 'id,conversationId,isDraft,receivedDateTime,from,sender,parentFolderId,webLink';
const address = contact => {
  const value = contact?.emailAddress?.address;
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
};
const literal = text => "'" + text.replaceAll("'", "''") + "'";
const incomplete = 'Could not check the whole Outlook thread. Check the mailbox before trying again.';
const accountGap = 'The Microsoft 365 sign-in changed or expired. Check Accounts and create a new watch for this mailbox.';
const permissionGap = 'Microsoft 365 reads need permission. Check your rules before watching a thread.';
const watchProblem = error => [accountGap, permissionGap, SCHEDULE_BLOCKED].includes(error?.message) ? error.message : incomplete;

function outlookLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        /^outlook\.(office365\.com|office\.com|live\.com|office365\.us|office\.us|apps\.mil|cloud\.microsoft)$/.test(url.hostname)) {
      return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
    }
  } catch { /* a missing link does not make the check fail */ }
  return '';
}

// Internal reads use the same Graph session, account binding, immutable
// IDs, permission checks and cloud URL validation as a reviewed item.
function reader(connection, expected, send, job, guard) {
  const { session } = connection;
  const status = session.status();
  if (!status.signedIn || !status.account?.username || !status.account.signed_in_at || !status.persistent) {
    throw new Error(expected ? accountGap : 'Sign in to Microsoft 365 with persistent storage in Settings → Accounts first.');
  }
  const { username, cloud, tenant, signed_in_at } = status.account;
  const account = { username, cloud, tenant, signed_in_at };
  if (expected && !sameGraphAccount(expected, account)) throw new Error(accountGap);
  const signal = AbortSignal.timeout(45000);
  function verifyAccess(args) {
    const current = session.status();
    if (!current.persistent || !current.signedIn || !sameGraphAccount(account, current.account)) throw new Error(accountGap);
    const policy = machinePolicy();
    if (policy.disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
    const { rules } = loadApprovalRules();
    if (toolDisabled('graph_request', policy) || decideApproval({ name: 'graph_request', args }, {
      readOnly: true, rules, alwaysConfirm: policy.requireApproval.includes('graph_request'),
    }).decision !== 'allow') throw new Error(permissionGap);
  }
  function check(args) {
    guard?.();
    if (job && !sameWatch(findJob(job.id), job)) throw new Error(incomplete);
    verifyAccess(args);
  }
  async function get(path, query) {
    const args = { method: 'GET', path, query };
    const beforeRequest = () => check(args);
    beforeRequest();
    let offline = false;
    const result = await send(args, { session, expectedAccount: account, forReview: true, forWatch: !!job, signal, beforeRequest,
      onRequest: ({ status }) => { offline = status === 0; } });
    if (result.sign_in_required || result.sign_in_expired || result.status === 401 ||
        !sameGraphAccount(account, session.status().account)) throw new Error(accountGap);
    if (result.renewal_unavailable || offline || result.status === 0 || result.status === 408 ||
        result.status === 429 || result.status >= 500) throw new InboxUnavailable();
    if (result.error || result.status !== 200 || result.truncated) throw new Error(incomplete);
    return result;
  }
  return { account, get, check, verifyAccess };
}

async function selfAddresses(get, account) {
  const { data: me } = await get('/me', { $select: 'mail,userPrincipalName' });
  const profile = [me?.mail, me?.userPrincipalName].filter(value => value != null);
  if (profile.some(value => typeof value !== 'string') || !profile.some(value => value.trim())) throw new Error(incomplete);
  return [...new Set([account.username, ...profile].map(value => value.trim().toLowerCase()).filter(Boolean))];
}

// A fixed Inbox read with immutable IDs. An incomplete window cannot
// authorize a response or advance the event cursor.
export function outlookInbox(expected, { connection = sharedGraphConnection(), send = sendGraphRequest, guard } = {}) {
  const { account, get, check } = reader(connection, expected, send, null, guard);
  const path = '/me/mailFolders/inbox/messages';
  async function read(since) {
    const self = await selfAddresses(get, account);
    const result = await get(path, { $select: 'id,receivedDateTime,isDraft,from,sender,subject',
      $filter: 'receivedDateTime ge ' + new Date(since).toISOString(), $top: MAX_INBOX_MESSAGES });
    if (!Array.isArray(result.items) || result.next_link || result.items.length > MAX_INBOX_MESSAGES) throw new Error(incomplete);
    return result.items.flatMap(row => {
      if (typeof row?.isDraft !== 'boolean') throw new Error(incomplete);
      // A delegate can send on another mailbox's behalf. Either address
      // can identify our own mail, but only From can satisfy a From rule.
      const from = address(row.from);
      if (row.isDraft || !from || self.includes(from) || self.includes(address(row.sender))) return [];
      return [{ id: row.id, at: Date.parse(row.receivedDateTime), from, subject: row.subject ?? '' }];
    });
  }
  return { account, read, check: () => check({ method: 'GET', path }) };
}

// Graph may return fewer rows than requested. The picker can stop early,
// but a watch must finish the thread before reporting that nobody replied.
async function* messagePages(get, query) {
  const seen = new Set();
  let page = await get('/me/messages', query);
  for (let count = 1; ; count++) {
    if (!Array.isArray(page.items) || page.items.length > query.$top) throw new Error(incomplete);
    yield page.items;
    if (!page.next_link) return;
    const next = URL.parse(page.next_link);
    if (count >= 5 || next?.pathname.toLowerCase() !== '/v1.0/me/messages' || seen.has(next.href)) throw new Error(incomplete);
    seen.add(next.href);
    page = await get(page.next_link);
  }
}

async function readThread(get, id, now) {
  const messages = [];
  const seen = new Set();
  const query = { $filter: 'conversationId eq ' + literal(id), $select: fields, $top: 100 };
  for await (const items of messagePages(get, query)) {
    for (const row of items) {
      if (row?.conversationId !== id || !row.id || typeof row.id !== 'string' || seen.has(row.id) ||
          typeof row.isDraft !== 'boolean') throw new Error(incomplete);
      seen.add(row.id);
      if (row.isDraft) continue;
      const at = typeof row.receivedDateTime === 'string' ? Date.parse(row.receivedDateTime) : NaN;
      if (!row.parentFolderId || !Number.isFinite(at) || !(address(row.from) || address(row.sender))) throw new Error(incomplete);
      messages.push({ ...row, at, stamp: stamp(row.id) });
    }
  }
  const checked = now();
  if (!messages.length || messages.some(row => row.at > checked + CLOCK_TOLERANCE_MS)) throw new Error(incomplete);
  return messages;
}

// Only choices issued here may become watches. Neither a mailbox id, a
// Graph path nor a page-supplied URL is accepted through IPC.
export function outlookPicker({ connection = sharedGraphConnection(), send = sendGraphRequest,
  save = addJobAsync, now = Date.now } = {}) {
  const choices = watchChoices(now);
  async function threads(subject = '', hint = '') {
    if (typeof subject !== 'string' || subject.length > 120) throw new Error('Check the search text.');
    const status = connection.session.status();
    if (!status.signedIn || !status.persistent) return { needsSignIn: true, rows: [] };
    const { get, account } = reader(connection, null, send);
    const filter = subject.trim() ? { $filter: 'contains(subject,' + literal(subject.trim()) + ')' } : { $orderby: 'receivedDateTime desc' };
    const query = { ...filter, $select: 'id,conversationId,subject,from,receivedDateTime,isDraft,webLink', $top: 50 };
    const items = [];
    for await (const page of messagePages(get, query)) {
      items.push(...page.slice(0, query.$top - items.length));
      if (items.length === query.$top) break;
    }
    const seen = new Map();
    const rows = [];
    const matches = new Set();
    const link = hint && outlookLink(hint);
    for (const message of items) {
      const id = message?.conversationId;
      if (!id || typeof id !== 'string' || id.length > 1024 || message.isDraft !== false ||
          typeof message.id !== 'string' || !message.id || !Number.isFinite(Date.parse(message.receivedDateTime))) continue;
      if (link && outlookLink(message.webLink) === link) matches.add(id);
      if (seen.has(id)) continue;
      const title = clean(message.subject) || 'Untitled conversation';
      const choice = choices.offer({ id, anchor: message.id, title, account });
      seen.set(id, choice);
      rows.push({ choice, title, from: clean(address(message.from)), received: message.receivedDateTime });
    }
    const suggested = matches.size === 1 && seen.get([...matches][0]);
    return { account: account.username, rows, ...(suggested && { suggested }) };
  }
  async function watch(choice, botId, mode, minutes, deadline) {
    const selected = choices.select(choice, botId, mode, minutes, deadline);
    const { id, title, account, anchor } = selected;
    const { get } = reader(connection, account, send);
    const { data: sent } = await get('/me/mailFolders/sentitems', { $select: 'id' });
    if (!sent?.id) throw new Error(incomplete);
    const self = await selfAddresses(get, account);
    // DateTimeReceived can have only second precision. Cover the whole
    // snapshot request, using immutable IDs to exclude mail already seen.
    const started = now();
    const baseline = await readThread(get, id, now);
    const picked = baseline.find(message => message.id === anchor);
    if (!picked) throw new Error(incomplete);
    const checked = now();
    choices.consume(choice, minutes, deadline);
    // The schedule tools and bot context get a neutral name. Show the
    // selected subject only in the desktop view of the watch.
    return save({ name: 'Outlook reply watch', botId, kind: 'outlook',
      schedule: 'every ' + minutes + 'm', prompt: 'Check this Outlook thread for incoming replies.',
      outlook: { id, title, account, self, sent: sent.id, ...watchAlerts(mode), minutes, deadline, started, checked,
        baseline: baseline.map(row => row.stamp), link: outlookLink(picked.webLink) } });
  }
  return { threads, watch };
}

export function watchView(job) {
  const { account, title, deadline, checked, closed, link, gap } = job.outlook;
  return { name: 'Outlook · ' + clean(title), watch: { account: account.username, deadline, checked, closed, mode: watchMode(job.outlook), link: outlookLink(link), gap } };
}

function incoming(row, watch) {
  return row.at >= Math.floor(watch.started / 1000) * 1000 && row.at <= watch.deadline && row.parentFolderId !== watch.sent &&
    !watch.self.includes(address(row.from)) && !watch.self.includes(address(row.sender)) &&
    !watch.baseline.includes(row.stamp);
}

// Persist the terminal state under the schedule lock before announcing a
// match. A restart cannot announce the same incoming message twice.
export async function checkOutlook(job, { connection = sharedGraphConnection(), send = sendGraphRequest,
  update = updateJobsAsync, now = Date.now } = {}) {
  const watch = job.outlook;
  const quiet = { outcome: 'Finished', quiet: true };
  const stillScheduled = schedulingGuard();
  if (!job.enabled || watch.closed || !stillScheduled() || !sameWatch(findJob(job.id), job)) return quiet;
  const start = now();
  let match, gap, unavailable, accessProblem;
  try {
    if (!watch.account?.username || !watch.account.signed_in_at) throw new Error(accountGap);
    if (!watch.id || !watch.sent || !watch.self?.length || !Array.isArray(watch.baseline) || !watch.baseline.length ||
        new Set(watch.baseline).size !== watch.baseline.length ||
        !Number.isSafeInteger(watch.started) || !Number.isSafeInteger(watch.deadline) || !WATCH_MODES.includes(watch.mode)) throw new Error(incomplete);
    const { get, verifyAccess } = reader(connection, watch.account, send, job, () => {
      if (!stillScheduled()) throw new Error(incomplete);
    });
    accessProblem = () => {
      try { verifyAccess({ method: 'GET', path: '/me/messages' }); }
      catch (error) { return watchProblem(error); }
    };
    const rows = await readThread(get, watch.id, now);
    const current = new Set(rows.map(row => row.stamp));
    if (watch.baseline.some(id => !current.has(id))) throw new Error(incomplete);
    match = rows.find(row => incoming(row, watch));
  } catch (error) {
    unavailable = error instanceof InboxUnavailable || error?.name === 'TimeoutError';
    if (!unavailable) gap = watchProblem(error);
  }
  const link = outlookLink(match?.webLink) || outlookLink(watch.link);
  return finishWatch(job, { start, checked: now(), match, gap, unavailable, link, label: 'Outlook', update, accessProblem, stillScheduled });
}
