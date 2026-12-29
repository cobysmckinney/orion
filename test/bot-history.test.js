// The desktop's local history, with real worker threads and only fixture data.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureHome, removeTree } from './helpers/fixture-home.js';

fixtureHome('bot-history', { workspace: true });
const { CONFIG_DIR } = await import('../src/constants.js');
const { saveSession } = await import('../src/sessions.js');
const { createBot } = await import('../src/bots.js');
const { addJob } = await import('../src/schedule.js');
const { writeRunRecord } = await import('../src/run-records.js');
const { registerArtifact, createArtifactState } = await import('../src/artifacts/store.js');
const { installHistoryHandlers } = await import('../src/desktop/history.js');
const { methodForChannel } = await import('../src/desktop/ipc/index.js');
const { checkArguments } = await import('../src/desktop/ipc/contract.js');
const { HOST_RESULT_PREFIX } = await import('../src/context.js');
const { reviewDetail } = await import('../src/desktop/run-review.js');
beforeEach(() => removeTree(CONFIG_DIR));

const profile = name => createBot({ name, mission: 'Sort receipts.' });
const message = content => ({ role: 'user', content });
const task = (name, bot) => addJob({ name, schedule: 'every 2h', prompt: 'Sort receipts.', botId: bot?.id });
const main = 'chat-000000000001';
const other = 'chat-000000000002';
const stamp = new Date(2026, 1, 3, 12).toISOString(); // February 3 in the user's local calendar.

function host(bot, open = []) {
  const handlers = new Map(), revealed = [];
  const chats = {
    activeChatId: main,
    get: id => ({ id, botId: id === main ? bot?.id ?? null : '00000000' }),
    historyChats: owner => open.filter(chat => chat.botId === owner),
  };
  installHistoryHandlers({ handle: (name, run) => handlers.set(name, run), chats, reveal: path => revealed.push(path) });
  function call(channel, ...args) {
    const name = 'history:' + channel;
    return handlers.get(name)(...checkArguments(methodForChannel(name), args));
  }
  const search = (query = '', filter = 'all', offset) => call('search', main, query, filter, offset);
  return { chats, revealed, call, search };
}

test('the bridge accepts only a bounded query with a known filter and a valid chat', async () => {
  const { call, search } = host();
  assert.throws(() => call('search', 'wrong', '', 'all'), /Invalid chat/);
  assert.throws(() => call('search', other, '', 'all'), /Open this bot/);
  assert.throws(() => search('x'.repeat(201)), /Invalid history search/);
  assert.throws(() => search('', 'unknown'), /Invalid history search/);
  assert.throws(() => search('', 'chats', -1), /Invalid history search/);
  assert.throws(() => call('detail', main, '../outside'), /Invalid conversation/);
  assert.throws(() => call('detail', main, 'session', -1), /Invalid conversation/);
  assert.throws(() => call('reveal', main, 'session', '../outside'), /Invalid file/);
  assert.deepEqual(await search(), { items: [], next: null, incomplete: false });
});

test('readable prose, timestamps, titles and pin state are scoped before grouping saves and opening a transcript', async () => {
  const a = profile('Books'), b = profile('Trips');
  const shared = { conversationId: 'same-conversation', toolMode: 'native' };
  saveSession({ ...shared, botChat: a.id, kept: true, messages: [message('Earlier version')] });
  const latest = saveSession({ ...shared, botChat: a.id, kept: false, title: 'Estimates',
    messages: [message('Compare estimates'), message(HOST_RESULT_PREFIX + ' hidden text'), { role: 'assistant', content: 'Café price including VAT.' }] });
  const theirs = saveSession({ ...shared, botChat: b.id, messages: [message('Unrelated travel plans')] });
  saveSession({ ...shared, messages: [message('Main notes')] });
  const { search, call } = host(a);
  const result = await search('CAFE\u0301 vat', 'pinned');
  assert.equal(result.items.length, 1);
  const [item] = result.items;
  assert.equal(item.sessionId, latest.id);
  assert.equal(item.pinned, true);
  assert.match(item.snippet, /Café price/);
  assert.doesNotMatch(JSON.stringify(result), /hidden text|Unrelated|Main notes|Earlier version/);
  assert.equal((await search('hidden text')).items.length, 0);
  assert.equal((await search('Estimates ' + new Date(item.at).getFullYear(), 'chats')).items.length, 1);
  const detail = await call('detail', main, latest.id);
  assert.match(detail.report, /Books\nCafé/);
  assert.deepEqual(detail.entries.map(entry => entry.speaker), ['You', 'Books']);
  await assert.rejects(call('detail', main, theirs.id), /no longer available/);
  await assert.rejects(host().call('detail', main, latest.id), /no longer available/);
  assert.deepEqual((await host().search()).items.map(row => row.title), ['Main notes']);
});

test('a report is searchable even without a chat, by the owning bot alone', async () => {
  const a = profile('Books'), b = profile('Trips');
  for (const [name, owner] of [['Estimates', a], ['Tickets', b], ['Main', null]]) {
    writeRunRecord(task(name, owner), { started: stamp, finished: stamp, outcome: 'Finished', reply: 'x'.repeat(12003) + ' Prices ✓' });
  }
  const { search } = host(a);
  const { items } = await search('prices 2026-02-03', 'reports');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Estimates');
  assert.equal(items[0].page, 1);
  assert.match((await reviewDetail(items[0].reportId, items[0].page)).report, /Prices ✓/);
  assert.deepEqual((await search('sort', 'tasks')).items.map(row => row.title), ['Estimates']);
  assert.deepEqual((await host().search('prices')).items.map(row => row.title), ['Main']);
});

test('a saved file is addressed by checked ids, stays with its owner and reports when missing', async () => {
  const a = profile('Books');
  const path = join(process.cwd(), 'estimates.html');
  writeFileSync(path, 'private file contents');
  const state = createArtifactState();
  registerArtifact(state, { path, title: 'Revised quotes', kind: 'html' });
  const session = saveSession({ botChat: a.id, messages: [message('Vendor comparison')], artifacts: state.items });
  const { search, call, revealed } = host(a);
  const { items } = await search('revised estimates.html', 'files');
  assert.equal(items.length, 1);
  assert.equal(items[0].sessionId, session.id);
  assert.equal(items[0].artifactId, 'a1');
  assert.equal(JSON.stringify(items).includes(path), false);
  assert.equal((await search('private file contents')).items.length, 0);
  assert.equal((await host().search('estimates', 'files')).items.length, 0);
  await assert.rejects(host().call('reveal', main, session.id, 'a1'), /no longer available/);
  assert.equal(await call('reveal', main, session.id, 'a1'), true);
  assert.deepEqual(revealed, [path]);
  unlinkSync(path);
  await assert.rejects(call('reveal', main, session.id, 'a1'), /moved or deleted/);
  assert.deepEqual(revealed, [path]);
});

test('scheduled files follow their recorded owner or the matching legacy job, including across pages', async () => {
  const bot = profile('Books');
  const job = task('Estimates', bot);
  const state = createArtifactState();
  for (let index = 0; index < 40; index++) {
    registerArtifact(state, { path: join(process.cwd(), 'estimate-' + index + '.pdf'), kind: 'pdf' });
  }
  const legacy = saveSession({ messages: [message('Earlier run')], artifacts: state.items }, { scheduledJob: job.id });
  const recorded = saveSession({ messages: [message('Saved run')], artifacts: state.items.slice(0, 1) },
    { scheduledJob: job.id, scheduledBot: bot.id });
  const { search } = host(bot);
  const first = await search('', 'files');
  assert.equal(first.items.length, 32);
  const second = await search('', 'files', first.next);
  assert.equal(second.items.length, 9);
  assert.equal(second.next, null);
  const items = [...first.items, ...second.items];
  assert.equal(new Set(items.filter(row => row.sessionId === legacy.id).map(row => row.artifactId)).size, 40);
  assert.equal(items.filter(row => row.sessionId === recorded.id).length, 1);
  assert.deepEqual((await host().search('', 'files')).items, []);
  await assert.rejects(host().call('reveal', main, legacy.id, 'a1'), /no longer available/);
  await assert.rejects(host().call('detail', main, recorded.id), /no longer available/);
});

test('completed work stays discoverable with recovery off and a stale request cannot follow a bot change', async () => {
  const chat = {
    id: main, botId: null, settled: true, lastActivity: Date.now(), title: 'Proposal',
    agent: { conversation: [message('Proposal'), { role: 'tool', content: 'internal detail' }], featureAction: () => [], conversationId: 'proposal' },
    replay: { view: () => ({ events: [{ type: 'turn-files', files: [5, 6, 7].map(id => ({ name: 'proposal.txt', id })) }] }) },
    ui: { recordedFile: id => id === 6 ? '/private/other/proposal.txt' : '/private/folder/proposal.txt' },
  };
  const { search, chats } = host(null, [chat]);
  const all = await search('Proposal');
  assert.deepEqual(all.items.map(item => item.type), ['chat', 'file', 'file']);
  assert.equal(all.items[0].done, true);
  assert.deepEqual(all.items.slice(1).map(item => item.fileId), [5, 6]);
  assert.doesNotMatch(JSON.stringify(all), /private|internal/);
  const previous = search();
  const current = search('completed');
  assert.deepEqual(await previous, { items: [], next: null, incomplete: true });
  chats.activeChatId = other;
  await assert.rejects(current, /Open this bot/);
});

test('attached files are found by name without exposing inline contents or accepting a forged copy location', async () => {
  const { storeAttachmentFromBytes, describeAttachments } = await import('../src/attachments.js');
  const file = storeAttachmentFromBytes('travel-costs.txt', Buffer.from('private fixture information'));
  const attached = [file, { ...file, name: 'forged.txt', path: join(process.cwd(), 'forged.txt') }];
  writeFileSync(attached[1].path, 'not in the attachment store');
  const session = saveSession({ messages: [{ ...message('Read this' + describeAttachments([file])), attachments: attached }] });
  const { search, call, revealed } = host();
  const { items } = await search('travel-costs', 'files');
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'Attachment');
  assert.equal(JSON.stringify(items).includes(file.path), false);
  const detail = await call('detail', main, session.id);
  assert.match(detail.report, /📎 travel-costs.txt/);
  assert.doesNotMatch(detail.report, /private fixture|ATTACHED FILES/);
  assert.equal((await search('private fixture information')).items.length, 0);
  assert.equal(await call('reveal', main, session.id, items[0].attachmentId), true);
  const { items: [forged] } = await search('forged', 'files');
  await assert.rejects(call('reveal', main, session.id, forged.attachmentId), /no longer available/);
  assert.deepEqual(revealed, [file.path]);
});

test('paging does not repeat conversations, and a later match opens at the right part of the saved transcript', async () => {
  for (let index = 0; index < 35; index++) saveSession({ messages: [message('Budget ' + index)] });
  saveSession({ messages: [message('Compare estimates'), { role: 'assistant', content: 'a'.repeat(13000) + ' Look here.' }] });
  const { search, call } = host();
  const first = await search('', 'chats');
  assert.ok(first.next > 0);
  const last = await search('', 'chats', first.next);
  assert.equal(last.next, null);
  assert.equal(new Set([...first.items, ...last.items].map(item => item.sessionId)).size, 36);
  const { items: [match] } = await search('look here', 'chats');
  assert.equal(match.page, 1);
  const detail = await call('detail', main, match.sessionId, match.page);
  assert.match(detail.report, /Look here/);
  assert.equal(detail.entries, undefined, 'partial Markdown stays plain text');
});

test('older records remain reachable past the cold listing limit even when no owner can be cached', async () => {
  const { saveRecovery, sessionPath, deleteSession } = await import('../src/sessions.js');
  const { LISTING_PATH } = await import('../src/session-listing-store.js');
  const { existsSync, readFileSync } = await import('node:fs');
  const record = index => 'recovery-continuation-' + index;
  let written = 0;
  for (const count of [159, 160, 161, 200]) {
    while (written < count) {
      saveRecovery({ messages: [message(written ? 'Other report ' + written : 'Oldest bluebell')] }, record(written), 'active-owner');
      written++;
    }
    const { search } = host();
    const first = await search('bluebell', 'chats');
    assert.deepEqual(first.items, []);
    assert.ok(first.next > 0);
    const last = await search('bluebell', 'chats', first.next);
    assert.deepEqual(last.items.map(row => row.sessionId), [record(0)]);
    assert.equal(last.next, null);
    assert.equal(last.incomplete, false);
  }
  const { search } = host();
  const rewrite = (index, owner) => {
    const path = sessionPath(record(index));
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...saved, owner }));
  };
  rewrite(0, { token: 'unknown-owner' });
  rewrite(1, { pid: process.pid, startedAt: 1, token: 'expired-owner' });
  const first = await search('bluebell', 'chats');
  const firstListing = existsSync(LISTING_PATH) ? readFileSync(LISTING_PATH, 'utf8') : '';
  assert.match(firstListing, /recovery-continuation-1\.json/);
  assert.doesNotMatch(firstListing, /active-owner|unknown-owner|expired-owner|recovery-continuation-0\.json/);
  const last = await search('bluebell', 'chats', first.next);
  assert.equal(last.items[0].sessionId, record(0));
  assert.throws(() => deleteSession(record(0)), /unknown ownership/);
  assert.throws(() => deleteSession(record(2)), /running Gizmo/);
  deleteSession(record(1));
  assert.doesNotMatch(readFileSync(LISTING_PATH, 'utf8'), /recovery-continuation-1\.json/);
});
