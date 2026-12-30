// The desktop chooses a conversation from fresh mailbox data. A hint from
// a brief may highlight one of those choices. It never supplies a request.
import { ownerOf } from '../bot-tasks.js';
import { decideApproval, loadApprovalRules } from '../approvals.js';
import { schedulingGuard } from '../config.js';
import { machinePolicy, SCHEDULE_BLOCKED, toolDisabled } from '../machine-policy.js';
import { addJobAsync, findJob, updateJobsAsync } from '../schedule.js';
import { WATCH_MINUTES, WATCH_MODES, watchTiming } from '../outlook-watch.js';
import { CLOCK_TOLERANCE_MS, finishWatch, headerText, InboxUnavailable, messageStamp, sameWatch, watchAlerts, watchChoices, watchMode } from '../reply-watch.js';
import { appService } from './index.js';
import { gmailItemProblem, isGmailId } from './google.js';
import { googleRetryReason } from './google-oauth.js';
import { AppProblem } from './request.js';

const incomplete = 'Could not check the whole Gmail thread. Check the mailbox before trying again.';
const changed = 'The Google sign-in changed or expired. Check Settings → Accounts and create a new watch for this mailbox.';
const permission = 'Gmail reads need permission. Check your rules before watching a thread.';
const disabled = 'Save the Google connection on this computer and allow scheduled reads in Settings → Accounts.';
const grant = 'Reconnect Google Workspace with Gmail access in Settings → Accounts.';
const missing = 'Connect Google Workspace with Gmail access and allow scheduled reads in Settings → Accounts.';

// Renewal and Inbox reads have the same retry policy. A confirmed grant
// failure still wins if the outer check also reaches its timeout.
function retryReason(error, signal) {
  if (error instanceof AppProblem) return googleRetryReason(error.reason);
  return signal?.aborted || error?.name === 'TimeoutError' ? googleRetryReason('timeout') : '';
}

function problem(error) {
  const retry = retryReason(error);
  if (retry) return retry + ' Try again later.';
  if (error instanceof AppProblem) {
    switch (error.reason) {
      case 'changed': case 'expired': return changed;
      case 'invalid_client': return 'Check your Google Desktop app client, then reconnect Google Workspace in Settings → Accounts.';
      case 'disabled': return disabled;
      case 'permissions': return grant;
      case 'unconfigured': return missing;
      case 'storage': return 'Unlock secure storage and check the Google connection in Settings → Accounts.';
    }
  }
  if (error instanceof InboxUnavailable) return 'Gmail is temporarily unavailable. Try again later.';
  return [permission, SCHEDULE_BLOCKED].includes(error?.message) ? error.message : incomplete;
}

function checkRules(policy) {
  if (policy.disableScheduledRuns) throw new Error(SCHEDULE_BLOCKED);
  const { rules } = loadApprovalRules();
  for (const action of ['gmail_search', 'gmail_read']) {
    const tool = { name: 'app_read', args: { app: 'google', action } };
    if (toolDisabled(tool.name, policy) || decideApproval(tool, {
      readOnly: true, rules, alwaysConfirm: policy.requireApproval.includes(tool.name),
    }).decision !== 'allow') throw new Error(permission);
  }
}

const gmailLink = id => isGmailId(id) ? 'https://mail.google.com/mail/#all/' + id : '';
const hintPattern = /^https:\/\/mail\.google\.com\/mail\/(?:u\/\d+\/)?#(?:all|sent|inbox)\/([a-zA-Z0-9_-]{1,128})$/;

// Only one unambiguous address can determine whether a message was sent
// by the user. Do not mistake an address in a display name for the sender.
function address(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\r\n\0]/.test(value)) return '';
  const text = value.trim();
  const email = (/^(?:"(?:[^"\\]|\\.)*"|[^"<>;,]*)\s*<([^<>]+)>$/.exec(text)?.[1] ?? text).trim().toLowerCase();
  return /^[^<>\s@,;"]+@[a-z0-9.-]+$/.test(email) ? email : '';
}

function mailbox(email) {
  let [user, domain] = email.split('@');
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') user = user.replaceAll('.', '');
  return user.split('+')[0] + '@' + domain;
}

function field(row, name) {
  const headers = row.payload?.headers;
  if (!Array.isArray(headers)) throw new Error(incomplete);
  const values = headers.filter(h => typeof h?.name === 'string' && h.name.toLowerCase() === name);
  if (values.length > 1 || (values.length && typeof values[0].value !== 'string')) throw new Error(incomplete);
  return values[0]?.value;
}

function metadata(row, threadId) {
  if (!isGmailId(row?.id) || !isGmailId(threadId) || row.threadId !== threadId ||
      !Array.isArray(row.labelIds) || row.labelIds.some(label => typeof label !== 'string' || !label)) throw new Error(incomplete);
  if (row.labelIds.includes('DRAFT')) return null;
  const at = Number(row.internalDate);
  if (typeof row.internalDate !== 'string' || !/^\d{1,16}$/.test(row.internalDate) || !Number.isFinite(new Date(at).getTime())) throw new Error(incomplete);
  const from = address(field(row, 'from'));
  const sender = field(row, 'sender');
  const sent = row.labelIds.includes('SENT');
  if (!sent && (!from || (sender !== undefined && !address(sender)))) throw new Error(incomplete);
  return { stamp: messageStamp(row.id), from, sender: address(sender), at, sent };
}

// A failed header request can be retried. An expired grant or an
// incomplete set of messages still requires the user's attention.
async function readHeaders(service, account, selection, check, botId) {
  const signal = AbortSignal.timeout(45000);
  try {
    return await service.gmailHeaders(account, selection, { signal, check, botId });
  } catch (error) {
    if (retryReason(error, signal)) throw new InboxUnavailable();
    throw error;
  }
}

async function readThread(service, account, threadId, check, now, botId) {
  const messages = await readHeaders(service, account, { threadId }, check, botId);
  const rows = messages.map(message => metadata(message, threadId)).filter(Boolean);
  const checked = now();
  if (!rows.length || rows.some(row => row.at > checked + CLOCK_TOLERANCE_MS) ||
      new Set(rows.map(row => row.stamp)).size !== rows.length) throw new Error(incomplete);
  return rows;
}

// Reuse the reply watch's permission, sign-in and sender checks. The
// account reference stays in the host, including during trigger setup.
export function gmailInbox(expected, { service = appService, policy = machinePolicy(), guard, botId = null } = {}) {
  function checkAccess() {
    checkRules(policy);
    guard?.();
  }
  function check(account) {
    checkAccess();
    try {
      const current = service.gmailAccount(account, botId);
      if (!address(current.address)) throw new AppProblem(changed, 'changed');
      return current;
    } catch (error) { throw new Error(problem(error)); }
  }
  const account = check(expected);
  const self = mailbox(address(account.address));
  async function read(since) {
    // gmailHeaders already verifies the saved account and address at each check.
    const messages = await readHeaders(service, account, { inboxSince: since }, checkAccess, botId);
    return messages.flatMap(message => {
      const row = metadata(message, message.threadId);
      if (!row || row.sent || !message.labelIds.includes('INBOX') ||
          mailbox(row.from) === self || (row.sender && mailbox(row.sender) === self)) return [];
      return [{ id: message.id, at: row.at, from: row.from, subject: field(message, 'subject') ?? '' }];
    });
  }
  return { account, read, check: () => check(account) };
}

export function gmailPicker({ service = appService, save = addJobAsync, now = Date.now, policy = machinePolicy() } = {}) {
  const choices = watchChoices(now);
  const check = () => checkRules(policy);
  async function threads(subject = '', hint = '', botId = null) {
    if (typeof subject !== 'string' || subject.length > 120 || /[\x00-\x1f\x7f]/.test(subject)) throw new Error('Check the search text.');
    try {
      check();
      const account = service.gmailAccount(null, botId);
      if (!address(account.address)) throw new AppProblem(changed, 'changed');
      const view = { account: headerText(account.address), rows: [] };
      let messages;
      try {
        messages = await service.gmailHeaders(account, { subject }, { signal: AbortSignal.timeout(45000), check, botId });
      } catch (error) {
        // An unreadable list can be searched again. A lost grant cannot.
        const retry = retryReason(error);
        if (!retry && !gmailItemProblem(error)) throw error;
        check();
        service.gmailAccount(account, botId);
        return { ...view, warning: retry ? problem(error) : 'Could not load Gmail conversations. Try another subject or search again.' };
      }
      const suggestedId = typeof hint === 'string' && hintPattern.exec(hint)?.[1];
      const seen = new Set();
      for (const message of messages) {
        const id = message?.threadId;
        let item, title;
        try {
          item = metadata(message, id);
          if (!item || seen.has(id)) continue;
          title = headerText(field(message, 'subject')) || 'Untitled conversation';
        } catch {
          view.warning = 'Some Gmail messages could not be read. The conversation list may be incomplete.';
          continue;
        }
        seen.add(id);
        const choice = choices.offer({ id, anchor: item.stamp, title, account, owner: botId });
        view.rows.push({ choice, title, from: headerText(item.from), received: new Date(item.at).toISOString() });
        if (id === suggestedId) view.suggested = choice;
      }
      return view;
    } catch (error) {
      throw new Error(problem(error));
    }
  }

  async function watch(choice, botId, mode, minutes, deadline) {
    const { id, anchor, title, account, owner } = choices.select(choice, botId, mode, minutes, deadline);
    if (owner !== botId) throw new Error('Choose a conversation for this bot again.');
    const started = now();
    let rows;
    try { rows = await readThread(service, account, id, check, now, botId); }
    catch (error) { throw new Error(problem(error)); }
    if (!rows.some(row => row.stamp === anchor)) throw new Error(incomplete);
    const checked = now();
    if (checked < started) throw new Error(incomplete);
    choices.consume(choice, minutes, deadline);
    return save({ name: 'Gmail reply watch', botId, kind: 'gmail',
      schedule: 'every ' + minutes + 'm', prompt: 'Check this Gmail thread for incoming replies.',
      gmail: { id, title, account, ...watchAlerts(mode), minutes, deadline, started, checked, baseline: rows.map(row => row.stamp) } },
    undefined, () => {
      // The user may have switched accounts while waiting for the schedule lock.
      watchTiming(minutes, deadline, now());
      try { check(); service.gmailAccount(account, botId); }
      catch (error) { throw new Error(problem(error)); }
    });
  }
  return { threads, watch };
}

export function gmailWatchView(job) {
  const { id, account, title, deadline, checked, closed, gap } = job.gmail;
  return { name: 'Gmail · ' + headerText(title), watch: { provider: 'Gmail', account: headerText(account?.address),
    deadline, checked, closed, mode: watchMode(job.gmail), link: gmailLink(id), gap } };
}

function validWatch(watch, start) {
  return isGmailId(watch.id) && typeof watch.account?.ref === 'string' && watch.account.ref && address(watch.account.address) &&
    WATCH_MODES.includes(watch.mode) && WATCH_MINUTES.includes(watch.minutes) &&
    Number.isSafeInteger(watch.started) && Number.isSafeInteger(watch.checked) && Number.isSafeInteger(watch.deadline) &&
    watch.started <= watch.checked && watch.checked <= start && watch.deadline > watch.started &&
    watch.deadline - watch.started <= 90 * 86400000 && Array.isArray(watch.baseline) && watch.baseline.length &&
    watch.baseline.length <= 500 && watch.baseline.every(id => typeof id === 'string' && /^[\w-]{43}$/.test(id)) &&
    new Set(watch.baseline).size === watch.baseline.length;
}

export async function checkGmail(job, { service = appService, now = Date.now, update = updateJobsAsync, policy = machinePolicy() } = {}) {
  const watch = job.gmail;
  const stillScheduled = schedulingGuard();
  if (!job.enabled || watch.closed || !stillScheduled() || !sameWatch(findJob(job.id), job)) return { outcome: 'Finished', quiet: true };
  const start = now();
  const check = () => {
    checkRules(policy);
    if (!stillScheduled() || !sameWatch(findJob(job.id), job)) throw new Error(incomplete);
  };
  function accessProblem() {
    try { checkRules(policy); service.gmailAccount(watch.account, ownerOf(job)); }
    catch (error) { return problem(error); }
  }
  let match, gap, unavailable;
  try {
    if (!validWatch(watch, start) || job.schedule !== 'every ' + watch.minutes + 'm') throw new Error(incomplete);
    const rows = await readThread(service, watch.account, watch.id, check, now, ownerOf(job));
    if (now() < start) throw new Error(incomplete);
    const current = new Set(rows.map(row => row.stamp));
    if (watch.baseline.some(id => !current.has(id))) throw new Error(incomplete);
    const self = mailbox(address(watch.account.address));
    match = rows.some(row => !row.sent && !watch.baseline.includes(row.stamp) &&
      row.at >= watch.started && row.at <= watch.deadline && mailbox(row.from) !== self &&
      (!row.sender || mailbox(row.sender) !== self));
  } catch (error) {
    unavailable = error instanceof InboxUnavailable;
    if (!unavailable) gap = problem(error);
  }
  return finishWatch(job, { start, checked: now(), match, gap, unavailable, link: gmailLink(watch.id), label: 'Gmail', update, accessProblem, stillScheduled });
}
