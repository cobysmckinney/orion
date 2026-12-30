import test from 'node:test';
import assert from 'node:assert/strict';
import { waitingNow } from '../src/desktop/renderer/waiting-now.js';
import { browserViewOf } from '../src/desktop/renderer/browser-panel-view.js';
import { createChat, applyChatEvent } from '../src/desktop/renderer/chat-store.js';
import { restoredRequest } from '../src/desktop/renderer/turns.js';
import { BOT_STARTERS, briefingAccount, briefingTask, googleBriefingAccount, inboxDraft, includeCalendar, onceTime, repeatDraft,
  skillDraft, suggestedBriefAccount } from '../src/desktop/renderer/bot-editor.js';
import { INBOX_REQUEST, MAIL_AND_CALENDAR, MAIL_ONLY } from '../src/daily-brief.js';
import { BRIEF_REQUEST, briefActions, briefMailbox, briefParts, briefDraft } from '../src/desktop/renderer/briefing.js';

test('Waiting now tracks live prompt and tab identities independently of saved run outcomes', () => {
  const a = 'chat-aaaaaaaaaaaa', b = 'chat-bbbbbbbbbbbb', c = 'chat-cccccccccccc';
  const chats = [
    { id: a, title: 'Invoice', status: 'awaiting_approval', promptKind: 'confirm', promptSince: 20 },
    { id: b, botId: '12345678', status: 'awaiting_approval', promptKind: 'ask_user', promptSince: 10 },
    { id: c, status: 'working', browserWait: 'handoff' },
    { id: 'done', status: 'done' }, { id: 'failed', status: 'error' },
  ];
  const bots = [{ id: '12345678', name: 'Research' }];
  const tab = { chat: c, tab: 't1', kind: 'handoff', since: 15 };
  const { waitingTabs } = browserViewOf({ tabs: [], waitingTabs: [
    { ...tab, reason: 'private', url: 'https://private.invalid/' },
    { ...tab, kind: 'unknown' }, { ...tab, tab: '' }, { ...tab, chat: 'invalid' },
  ] });
  assert.deepEqual(waitingTabs, [tab]);
  const live = waitingNow(chats, bots, waitingTabs);
  assert.deepEqual(live.map(row => [row.bot, row.reason, row.since]), [
    ['Research', 'Needs your answer', 10], ['Gizmo', 'Needs you in its browser', 15], ['Gizmo', 'Needs approval', 20],
  ]);
  assert.equal(live[1].chatId, c);
  assert.equal(live[1].tab, 't1');
  chats[1].status = 'working';
  assert.deepEqual(waitingNow(chats, bots, waitingTabs), live.slice(1));
  assert.deepEqual(waitingNow(chats, bots, []), live.slice(2));
  const more = waitingNow(chats, bots, [tab, { ...tab, tab: 't2', kind: 'dialog' }]);
  assert.equal(new Set(more.map(row => row.key)).size, 3);
  chats[0].promptSince = 30;
  assert.notEqual(waitingNow(chats, bots, [])[0].key, live[2].key);
});

test('repeat takes the original user request only, leaving prior messages, answers, approvals and follow-ups behind', () => {
  const say = (role, text) => ({ type: 'message', entry: { role, text } });
  const events = [say('HISTORY', 'Old conversation'), { type: 'run-start', seq: 4 },
    say('YOU', 'Summarize my inbox'), say('YOU', 'An unrelated correction'), say('ORION', 'Here is private mail'),
    { type: 'finished', outcome: 'Finished' }];
  const chat = events.reduce((current, event) => applyChatEvent(current, event), createChat('a'));
  assert.deepEqual(repeatDraft(chat.turns['turn-4'].request), {
    instructions: 'Summarize my inbox', name: 'Summarize my inbox', needsContext: false, attached: false,
  });
  assert.equal(repeatDraft({ text: 'Do the same as before with this file.' }).needsContext, true);
  for (const text of ['Report\n\n📎 expense.csv', 'Report\r\n\r\nATTACHED FILES (copies saved by Gizmo)\r\nPrivate spreadsheet']) {
    const draft = repeatDraft({ text });
    assert.deepEqual(draft, { instructions: 'Report', name: 'Report', needsContext: true, attached: true });
  }
  const text = 'Report\n\n📎 expense.csv';
  assert.deepEqual(repeatDraft({ text, attachmentNames: [] }), { instructions: text, name: 'Report', needsContext: false, attached: false });
  assert.deepEqual(repeatDraft({ text, prompt: 'Report', attachmentNames: ['expense.csv'] }),
    { instructions: 'Report', name: 'Report', needsContext: true, attached: true });
  assert.equal(repeatDraft({ text: 'Report\n\nATTACHED FILES (copies saved by Gizmo)\nPrivate spreadsheet', attachmentNames: [] }).instructions, 'Report');
});

test('a skill starts with editable instructions, without attached contents or live mentions', () => {
  const draft = skillDraft({ text: 'Make a report\n@Jo check the dates\n\n📎 costs.csv\nHidden details' });
  assert.match(draft, /^\/author-skill make-a-report-jo-check-the-dates /);
  assert.match(draft, /files to use each time/);
  assert.match(draft, /\n> Make a report\n> @Jo check/);
  assert.doesNotMatch(draft, /csv|Hidden/);
  assert.match(skillDraft({ text: '添付\nATTACHED FILES (copies saved by Gizmo)\nsecret' }), /^\/author-skill my-workflow /);
});

test('a restored multi-step answer can repeat the right request without crossing host notices', () => {
  const roles = ['HISTORY', 'ORION', 'TOOL HISTORY', 'ORION', 'HISTORY', 'ORION', 'RUN REPORT', 'ORION'];
  const chat = roles.reduce((current, role, id) => applyChatEvent(current, {
    type: 'message', entry: { id, role, text: String(id) },
  }), createChat('a'));
  const repeat = chat.groups.map((_, index) => restoredRequest(chat.groups, index)?.text ?? null);
  assert.deepEqual(repeat, [null, null, '0', null, '4', null, null]);
});

test('daily briefs keep source links, check times, updated meeting times and gaps with the right items', () => {
  const starter = BOT_STARTERS.find(item => item.label === 'Briefing');
  assert.equal(inboxDraft(starter.starter.daily).instructions, BRIEF_REQUEST);
  assert.equal(briefingTask({ ...starter, time: '08:00' }), null);
  assert.equal(briefingTask({ ...starter, time: '08:00', daily: true }).prompt, BRIEF_REQUEST);
  assert.match(BRIEF_REQUEST, /sent replies.*latest time.*omit cancellations and resolved commitments/);
  const text = [
    'Run report · 08:09', '## Decide today', '- None', '## Meeting prep',
    '- Rescheduled to 14:30. [Agenda](https://example.org/meeting) · Checked 2026-12-01 08:02',
    '## Waiting on others', '- Overdue [quote](https://example.org/quote) · Checked 2026-12-01 08:04',
    '  Draft: Could you send the revised quote?', '## Could not check', '- Shared calendar unavailable.',
  ].join('\n');
  const parts = briefParts(text);
  const items = parts.filter(part => part.item);
  assert.equal(items.length, 2);
  assert.ok(items.every(part => part.source && part.checked));
  assert.match(items[0].item, /14:30/);
  assert.match(items[1].item, /Overdue.*example.org\/quote/);
  assert.match(items[1].draft, /revised quote/);
  assert.deepEqual(briefActions(items[0]), { reply: false, watch: false });
  assert.deepEqual(briefActions(items[1]), { reply: true, watch: false });
  assert.match(parts[0].text, /Run report/);
  assert.match(parts.at(-1).text, /calendar unavailable/);
  const draft = briefDraft(items[1].item, items[1].draft);
  assert.match(draft, /Do not create a mailbox draft, send anything/);
  assert.doesNotMatch(draft, /14:30|Agenda/);
});

test('the shared inbox draft changes coverage without losing custom instructions, timing or the chosen mailbox', () => {
  const now = new Date(2027, 0, 20, 23, 58).getTime();
  const inbox = inboxDraft(false, now);
  assert.equal(inbox.kind, 'once');
  assert.equal(inbox.at, '2027-01-21T00:03');
  assert.equal(inbox.instructions, INBOX_REQUEST);
  assert.doesNotMatch(inbox.instructions, /calendar|meeting prep/i);
  assert.deepEqual(inbox.requiredSources, MAIL_ONLY);
  const both = includeCalendar({ ...inbox, briefSource: 'google', kind: 'daily' }, true);
  assert.deepEqual([both.requiredSources, both.name, both.instructions], [MAIL_AND_CALENDAR, 'Daily brief', BRIEF_REQUEST]);
  const custom = { ...both, name: 'Vendor replies', instructions: 'Prioritize replies from suppliers.' };
  assert.deepEqual(includeCalendar(custom, false), { ...custom, requiredSources: MAIL_ONLY });
  assert.equal(includeCalendar(both, false).instructions, INBOX_REQUEST);
});

test('a suggested time that has passed moves on, and a chosen one is refused (#1573)', () => {
  const opened = new Date(2027, 0, 20, 9, 0).getTime();
  const suggested = inboxDraft(false, opened).at;
  const minutes = count => opened + count * 60_000;
  assert.equal(suggested, '2027-01-20T09:05');
  assert.equal(onceTime(suggested, suggested, minutes(2)), suggested, 'a time still ahead stays');
  assert.equal(onceTime(suggested, suggested, minutes(6)), '2027-01-20T09:11');
  assert.equal(onceTime(suggested, suggested, minutes(5) - 1000), '2027-01-20T09:09', 'never so close that the save arrives too late');
  assert.throws(() => onceTime('2027-01-20T09:03', suggested, minutes(6)), /That time has passed/);
  assert.equal(onceTime('2027-01-20T09:30', suggested, minutes(6)), '2027-01-20T09:30');
  assert.throws(() => onceTime(suggested, null, minutes(6)), /That time has passed/, 'nothing was suggested for this task');
  assert.equal(onceTime('', '', minutes(6)), '', 'an empty field is the form’s to refuse');
});

test('a time suggested in the repeated hour when daylight saving ends is still ahead (#1573)', t => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'America/New_York';
  // 1:20 for the second time. A local 1:25 means the first one, an hour ago.
  const repeated = Date.parse('2027-11-07T06:20:00Z');
  assert.equal(inboxDraft(false, repeated).at, '2027-11-07T02:00');
  assert.equal(onceTime('2027-11-07T01:15', '2027-11-07T01:15', repeated), '2027-11-07T02:00');
  assert.equal(inboxDraft(false, repeated - 3_600_000).at, '2027-11-07T01:25', 'the first 1:20 needs no other time');
});

test('the inbox preview never combines Gmail and a separately connected Microsoft calendar', () => {
  const google = { account: 'gmail@example.invalid', granted: ['gmail'], scheduled: true };
  const microsoft = { signedIn: true, account: { username: 'work@example.invalid', permissions: ['Calendars.Read'] } };
  assert.equal(suggestedBriefAccount(null, google), 'google');
  assert.equal(suggestedBriefAccount(microsoft, google), 'google');
  const restricted = { ...google, botIds: ['abc12345'] };
  assert.equal(suggestedBriefAccount(microsoft, restricted, 'abc12345'), 'google');
  assert.equal(suggestedBriefAccount(microsoft, restricted, 'def67890'), 'microsoft');
  assert.deepEqual(googleBriefingAccount(google, ['gmail']), { name: google.account });
  assert.match(googleBriefingAccount(google).warning, /Calendar/);
  assert.match(googleBriefingAccount({ ...google, scheduled: false }, ['gmail']).warning, /scheduled reads/);
  microsoft.account.permissions.push('Mail.Read');
  assert.equal(suggestedBriefAccount(microsoft, google), 'microsoft');
  assert.deepEqual(briefingAccount(microsoft), { name: microsoft.account.username });
  microsoft.account.permissions.shift();
  assert.deepEqual(briefingAccount(microsoft, [['messages', 'mail']]), { name: microsoft.account.username });
  assert.match(briefingAccount(microsoft).warning, /calendar/);
});

test('brief follow-ups offer watches for Outlook and Gmail, keeping unrelated sources out', () => {
  const actions = (item, section = 'Decide today') => briefActions({ item, section });
  assert.deepEqual(actions('Update the forecast'), { reply: false, watch: false });
  assert.deepEqual(actions('No reply needed on this email.'), { reply: false, watch: false });
  assert.deepEqual(actions('Read the email before the meeting.', 'Meeting prep'), { reply: false, watch: false });
  assert.deepEqual(actions('Read [the notes](https://example.org/thread)'), { reply: false, watch: false });
  assert.deepEqual(actions('Reply to the quote.'), { reply: true, watch: true });
  assert.deepEqual(actions('Check [quote](https://mail.google.com/mail/u/0/#inbox/1)'), { reply: true, watch: true });
});

test('an Outlook link alone offers both brief actions, but only one distinct link can suggest a conversation', () => {
  const actions = (item, section = 'Decide today') => briefActions({ item, section });
  const quote = link => 'Overdue [quote](' + link + ')';
  for (const host of ['office.com', 'office365.com', 'live.com', 'office.us', 'office365.us', 'apps.mil', 'cloud.microsoft']) {
    for (const path of ['mail/inbox/id/1', 'owa/a']) {
      const link = 'https://outlook.' + host + '/' + path;
      assert.deepEqual(briefMailbox(quote(link)), { provider: 'outlook', hint: link }, link);
      assert.deepEqual(actions(quote(link)), { reply: true, watch: true }, link);
    }
  }
  const link = 'https://outlook.office.us/mail/a';
  const two = quote(link) + ' and [estimate](https://outlook.apps.mil/owa/b)';
  assert.equal(briefMailbox(two).hint, '');
  assert.deepEqual(actions(two), { reply: true, watch: true });
  assert.equal(briefMailbox(quote(link) + ' ' + quote(link)).hint, link);
  const tooLong = quote(link + 'x'.repeat(2048));
  assert.equal(briefMailbox(tooLong).hint, '');
  assert.equal(briefMailbox(quote(link) + ' ' + tooLong).hint, '');
  assert.deepEqual(actions(quote(link) + ' · Already answered.'), { reply: false, watch: false });
  assert.deepEqual(actions(quote(link), 'Meeting prep'), { reply: false, watch: false });
  for (const other of ['https://outlook.office.us/calendar/a', 'https://outlook.apps.mil.example.org/mail/a',
    'https://outlook.cloud.microsoft/mailbox/a', 'http://outlook.office365.us/owa/a',
    'https://example.org/?next=https://outlook.office.com/mail/a']) {
    assert.equal(briefMailbox(quote(other)).hint, '', other);
    assert.deepEqual(actions(quote(other)), { reply: false, watch: false }, other);
  }
});

test('brief creation distinguishes unreadable, signed-out, temporary and under-permissioned accounts', () => {
  assert.match(briefingAccount(undefined).name, /Checking/);
  assert.match(briefingAccount(null).warning, /connection/);
  assert.match(briefingAccount({ signedIn: false }).warning, /Sign in/);
  assert.match(briefingAccount({ signedIn: true, saved: false }).warning, /temporary/);
  const account = permissions => briefingAccount({ signedIn: true, saved: true,
    account: { username: 'fixture@example.invalid', permissions } });
  assert.deepEqual(account(['Mail.ReadWrite', 'Calendars.Read']), { name: 'fixture@example.invalid' });
  assert.match(account(['Mail.Read']).warning, /calendar/);
  assert.match(account(['Calendars.Read']).warning, /mail/);
  assert.match(account(['User.Read']).warning, /mail and calendar/);
});

test('briefs distinguish a dated check from a negative statement, ambiguous time or invalid date', () => {
  const checked = field => briefParts(`## Decide today\n- The inbox · ${field}\n## Meeting prep\nNone\n## Waiting on others\nNone`)[1].checked;
  assert.equal(checked('**Checked** 2028-02-29 23:59.'), true);
  for (const field of ['Not checked since 09:30', 'Not checked 2026-12-01 09:30', 'Checked 09:30',
    'Checked 2027-02-29 09:30', 'Checked 2027-01-01 24:01', 'Checked 2027-01-01 14:60',
    'Checked 2027-01-01 04:30 PM', 'Unverified meeting time 2027-01-01 14:30']) assert.equal(checked(field), false, field);
});

test('ordinary replies stay intact and missing coverage is visible', () => {
  const text = '## Decide today\n- An item\n## Meeting prep\nNone\n## Waiting on others\nNone';
  const parts = briefParts(text);
  assert.equal(parts[1].source, false);
  assert.equal(parts[1].checked, false);
  assert.match(parts.at(-1).text, /not reported/);
  for (const normal of ['Decide today', '## Waiting on others\n## Decide today', '```\n' + text + '\n```',
    'a'.repeat(50000) + text, text + '\n## Meeting prep']) assert.equal(briefParts(normal), null);
});
