// The desktop's local history, with real worker threads and only fixture data.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureHome, removeTree } from './helpers/fixture-home.js';

fixtureHome('bot-history', { workspace: true });
const { CONFIG_DIR } = await import('../src/constants.js');
const { saveSession } = await import('../src/sessions.js');
const { createBot } = await import('../src/bots.js');
const { withBotKnowledge, knowledgeFolders } = await import('../src/bot-knowledge.js');
const { saveMemory } = await import('../src/memory.js');
const { saveSkillText } = await import('../src/learning/skill-store.js');
const { historyArtifact, historyChat, historyKey } = await import('../src/desktop/renderer/search-view.js');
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
  const search = (query = '', filter = 'all', offset, ...options) => call('search', main, query, filter, offset, ...options);
  return { chats, revealed, call, search };
}

test('the bridge accepts only a bounded query with a known filter and a valid chat', async () => {
  const { call, search } = host();
  assert.throws(() => call('search', 'wrong', '', 'all'), /Invalid chat/);
  assert.throws(() => call('search', other, '', 'all'), /Open this bot/);
  assert.throws(() => search('x'.repeat(201)), /Invalid history search/);
  assert.throws(() => search('', 'unknown'), /Invalid history search/);
  assert.throws(() => search('', 'chats', -1), /Invalid history search/);
  assert.throws(() => search('', 'all', 0, '../bots'), /Invalid history scope/);
  assert.throws(() => search('', 'all', 0, 'all', '2026-02-29'), /valid history date/);
  assert.throws(() => search('', 'all', 0, 'all', '2026-03-01', '2026-02-28'), /end date/);
  await assert.rejects(search('', 'all', 0, 'ff00ee11'), /could not be read/);
  assert.throws(() => call('detail', main, '../outside'), /Invalid conversation/);
  assert.throws(() => call('detail', main, 'session', -1), /Invalid conversation/);
  assert.throws(() => call('reveal', main, 'session', '../outside'), /Invalid file/);
  assert.deepEqual(await search(), { items: [], next: null, incomplete: false });
});

test('an older search hit in an open chat points to the page in the save, beyond the live excerpt', async () => {
  const messages = Array.from({ length: 100 }, (_, i) => message((i === 4 ? 'buried-needle' : 'row ' + i).padEnd(40_000, '.')));
  const conversationId = 'long-chat';
  const saved = saveSession({ messages, conversationId, toolMode: 'native' });
  const live = { id: main, botId: null, lastActivity: Date.now(),
    agent: { conversationId, conversation: messages, recoveryId: saved.id, toolMode: 'native' } };
  const { search, call } = host(null, [live]);
  const [match] = (await search('buried-needle', 'chats')).items;
  assert.equal(match.chatId, main);
  assert.equal(match.previewMatch, true);
  assert.ok(match.page > 0);
  const page = await call('detail', main, match.sessionId, match.page);
  assert.match(page.report, /buried-needle/);
  assert.ok(page.truncated && page.report.length < 40_000);
});

test('paging without a recovery file reads only the active conversation and only visible prose', async () => {
  const agent = { recoveryId: 'unsaved-chat', toolMode: 'native', conversation: [
    message('Earlier question'), { role: 'tool', content: 'hidden tool result' },
    { role: 'assistant', content: 'Earlier reply' }, message('x'.repeat(150_000)),
  ] };
  const { call, chats, search } = host(null, [{ id: main, botId: null, lastActivity: Date.now(), agent }]);
  chats.get = id => ({ id, agent });
  const [match] = (await search('Earlier reply', 'chats')).items;
  assert.equal(match.previewMatch, true);
  assert.equal(match.sessionId, agent.recoveryId);
  const page = await call('detail', main, match.sessionId, 0);
  assert.match(page.report, /Earlier question[^]*Earlier reply/);
  assert.doesNotMatch(page.report, /hidden tool result/);
  assert.ok(page.pageCount > 2);
  assert.throws(() => call('detail', other, agent.recoveryId, 0), /Open this bot/);
  await assert.rejects(call('detail', main, 'different-chat', 0), /no longer available/);
  const pending = call('detail', main, agent.recoveryId, 1);
  agent.recoveryId = 'new-chat';
  await assert.rejects(pending, /no longer available/);
});

test('All bots groups and joins within each owner and grants only the visible saved conversations', async () => {
  const a = profile('Books'), b = profile('Trips');
  const conversationId = 'same-conversation';
  const shared = { conversationId, toolMode: 'native' };
  const first = saveSession({ ...shared, botChat: a.id, messages: [message('Bookkeeping')] });
  const second = saveSession({ ...shared, botChat: b.id, messages: [message('Travel')] });
  saveSession({ ...shared, messages: [message('Planning')] });
  const live = { id: other, botId: b.id, lastActivity: Date.now(), agent: { conversationId, conversation: [message('Travel with receipts')] } };
  const { search, call, chats } = host(a, [live]);
  chats.openSession = (id, options) => ({ id, ...options });
  assert.deepEqual((await search('', 'chats')).items.map(row => row.owner), [a.id]);
  const { items } = await search('', 'chats', 0, 'all');
  assert.equal(items.length, 3);
  assert.deepEqual(new Set(items.map(row => row.bot)), new Set(['Books', 'Trips', 'Gizmo']));
  const trip = items.find(row => row.owner === b.id);
  assert.equal(trip.sessionId, second.id);
  assert.equal(trip.chatId, other);
  assert.match(trip.snippet, /receipts/);
  const list = [{ id: other, botId: b.id, conversationId }];
  assert.equal(historyChat(trip, list, 'main'), list[0]);
  assert.ok(!historyChat({ ...trip, owner: a.id }, list, 'main'));
  assert.ok(!historyChat({ ...trip, conversationId: 'new' }, list, 'main'));
  assert.match((await call('detail', main, second.id, 0, trip.reference)).report, /Travel/);
  assert.deepEqual(call('open-chat', main, second.id, trip.reference), { id: second.id, expectedBot: b.id });
  assert.throws(() => call('open-chat', main, first.id, trip.reference), /no longer available/);
  await assert.rejects(call('detail', main, second.id), /no longer available/);
  assert.throws(() => call('detail', main, first.id, 0, trip.reference), /no longer available/);
  assert.throws(() => call('detail', main, second.id, 0, '0'.repeat(32)), /no longer available/);
  assert.deepEqual((await search('', 'chats', 0, 'main')).items.map(row => row.owner), ['main']);
  assert.throws(() => call('detail', main, second.id, 0, trip.reference), /no longer available/);
  assert.throws(() => call('open-chat', main, second.id, trip.reference), /no longer available/);
  const again = await search('', 'chats', 0, b.id);
  assert.deepEqual(again.items.map(row => row.sessionId), [second.id]);
  call('cancel', main);
  assert.throws(() => call('detail', main, second.id, 0, again.items[0].reference), /no longer available/);
});

test('an expanded History preview follows its saved conversation, even if the live chat closes or starts over (#1161)', () => {
  const row = { type: 'chat', owner: 'main', chatId: main, sessionId: 'archive' };
  assert.equal(historyKey(row), historyKey({ ...row, chatId: undefined, title: 'New title' }));
  assert.notEqual(historyKey(row), historyKey({ ...row, sessionId: 'replacement' }));
});

test('refreshing the same History page keeps an in-flight detail and only the references still listed (#1161)', async () => {
  const bot = profile('Trips');
  const { id } = saveSession({ botChat: bot.id, messages: [message('Travel quotes')] });
  const { search, call } = host();
  const refresh = () => search('quotes', 'chats', 0, 'all');
  const { items: [row] } = await refresh();
  const [detail, updated] = await Promise.all([call('detail', main, id, 0, row.reference), refresh()]);
  assert.match(detail.report, /Travel quotes/);
  assert.equal(updated.items[0].reference, row.reference);
  const stale = call('detail', main, id, 0, row.reference);
  const anotherPage = search('quotes', 'chats', 1000, 'all');
  await assert.rejects(stale, /no longer available/);
  await anotherPage;
  const { items: [back] } = await refresh();
  assert.notEqual(back.reference, row.reference, 'returning to the same page does not revive retired references');
  const { deleteSession } = await import('../src/sessions.js');
  deleteSession(id);
  assert.deepEqual((await refresh()).items, []);
  assert.throws(() => call('detail', main, id, 0, back.reference), /no longer available/);
});

test('matching memory details and skill procedures stay in the correct bot library', async () => {
  const a = profile('Books'), b = profile('Trips');
  for (const [owner, noun] of [[a.id, 'invoices'], [b.id, 'tickets'], [null, 'plans']]) {
    withBotKnowledge(owner, () => {
      saveMemory({ name: 'weekly', description: 'Weekly summary', type: 'fact', content: 'Reconcile ' + noun });
      saveSkillText({ name: 'weekly', description: 'Weekly totals', body: '# Receipts\n\nReconcile ' + noun, source: '/private/source' });
    });
  }
  const { search } = host(a);
  const hits = await search('reconcile', 'all', 0, 'all');
  assert.equal(hits.items.length, 6);
  assert.equal(new Set(hits.items.map(historyKey)).size, 6);
  assert.doesNotMatch(JSON.stringify(hits), /private|learned_from|\.md/);
  for (const row of hits.items) {
    assert.match(row.snippet, new RegExp(row.owner === a.id ? 'invoices' : row.owner === b.id ? 'tickets' : 'plans'));
    assert.equal(row.title, row.type === 'skill' ? 'Receipts' : 'Weekly summary');
  }
  assert.deepEqual((await search('tickets')).items, []);
  assert.deepEqual((await search('tickets', 'memories', 0, 'all')).items.map(item => item.owner), [b.id]);
  assert.deepEqual((await search('weekly', 'skills', 0, b.id)).items.map(item => item.owner), [b.id]);
  assert.deepEqual((await search('source', 'skills', 0, 'all')).items, []);
});

test('a substituted library cannot expose another bot’s records', { skip: process.platform === 'win32' }, async () => {
  const a = profile('Books'), b = profile('Trips');
  withBotKnowledge(b.id, () => saveMemory({ name: 'weekly', description: 'Weekly', type: 'fact', content: 'Tickets' }));
  const root = knowledgeFolders(a.id);
  mkdirSync(root.root, { recursive: true });
  symlinkSync(knowledgeFolders(b.id).memory, root.memory, 'dir');
  const result = await host().search('tickets', 'memories', 0, 'all');
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.items.map(row => row.owner), [b.id]);
  assert.deepEqual((await host(a).search('tickets')).items, []);
});

test('inclusive local dates filter each file, attachment and report by its own timestamp', async () => {
  const bot = profile('Books'), { call, search, revealed } = host();
  const job = task('Estimates', bot);
  const at = new Date(2026, 1, 3, 23, 59, 59, 999).getTime();
  const day = '2026-02-03';
  for (const time of [at, at + 1]) {
    const started = new Date(time).toISOString();
    writeRunRecord(job, { started, finished: started, outcome: 'Finished', reply: 'Invoice report' });
  }
  const state = createArtifactState();
  const path = join(process.cwd(), 'invoice.html');
  writeFileSync(path, 'No file body in History.');
  registerArtifact(state, { path, kind: 'html' }, at);
  registerArtifact(state, { path: join(process.cwd(), 'tomorrow.html'), kind: 'html' }, at + 1);
  const { storeAttachmentFromBytes } = await import('../src/attachments.js');
  const attachment = storeAttachmentFromBytes('receipt.txt', Buffer.from('fixture'));
  const session = saveSession({ botChat: bot.id, artifacts: state.items,
    messages: [{ ...message('Read this.'), sent_at: new Date(at).toISOString(), attachments: [attachment] }] });
  const onDay = filter => search('', filter, 0, 'all', day, day);
  assert.deepEqual((await onDay('reports')).items.map(item => [item.at, item.owner]), [[at, bot.id]]);
  assert.deepEqual((await onDay('documents')).items.map(item => item.name), ['invoice.html']);
  assert.deepEqual((await onDay('attachments')).items.map(item => item.name), ['receipt.txt']);
  const { items } = await onDay('files');
  const file = items.find(row => row.artifactId);
  const copy = items.find(row => row.attachmentId);
  const chat = { artifacts: state.items };
  assert.equal(historyArtifact(chat, file), state.items[0]);
  assert.equal(historyArtifact(chat, { ...file, version: 2 }), undefined);
  assert.equal(historyArtifact(chat, { ...file, at: at + 1 }), undefined);
  assert.equal(historyArtifact({ artifacts: state.items.slice(1) }, file), undefined, 'do not open a different document');
  assert.equal(items.length, 2);
  assert.ok(!JSON.stringify(items).includes(path));
  await assert.rejects(call('reveal', main, session.id, 'a2', file.reference), /no longer available/);
  assert.throws(() => call('detail', main, session.id, 0, copy.reference), /no longer available/);
  await call('reveal', main, session.id, 'a1', file.reference);
  await call('reveal', main, session.id, copy.attachmentId, copy.reference);
  assert.deepEqual(revealed, [path, attachment.path]);
  assert.deepEqual((await search('', 'tasks', 0, 'all')).items.map(item => [item.owner, item.jobId]), [[bot.id, job.id]]);
});

test('Gmail and Outlook watches are searchable by subject only in the selected bot libraries', async () => {
  const bot = profile('Supplier desk');
  const started = Date.now();
  const jobs = ['gmail', 'outlook'].map(kind => addJob({ name: kind + ' reply watch', kind, botId: bot.id,
    schedule: 'every 15m', prompt: 'Check this thread.',
    [kind]: { title: 'Updated quote', id: 'private-id', account: { address: 'hidden@example.org' },
      started, checked: started, deadline: started + 3_600_000, mode: 'reply', minutes: 15 } }));
  const { search } = host();
  assert.equal((await search('updated quote', 'tasks')).items.length, 0);
  const { items } = await search('updated quote', 'tasks', 0, 'all');
  assert.deepEqual(items.map(row => row.jobId).sort(), jobs.map(job => job.id).sort());
  assert.ok(items.every(row => row.owner === bot.id && row.title.includes('Updated quote')));
  assert.doesNotMatch(JSON.stringify(items), /hidden@example|private-id/);
});

test('a large report cannot exhaust the search or hide another bot’s ordinary report', async () => {
  const large = task('Large', profile('Books')), ordinary = task('Ordinary', profile('Trips'));
  const record = { started: stamp, finished: stamp, outcome: 'Finished', reply: 'Weekly summary' };
  const oversized = writeRunRecord(large, record);
  truncateSync(oversized, 32_000_001);
  writeRunRecord(ordinary, record);
  const result = await host().search('weekly', 'reports', 0, 'all');
  assert.equal(result.incomplete, true);
  assert.deepEqual(result.items.map(row => row.jobId), [ordinary.id]);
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

test('two copies with the same name in one message each open the right file and the live chat adds no duplicates', async () => {
  const { storeAttachmentFromBytes } = await import('../src/attachments.js');
  const attachments = ['apples', 'pears'].map(text => storeAttachmentFromBytes('list.txt', Buffer.from(text)));
  const messages = [{ ...message('Check these lists'), sent_at: stamp, attachments }];
  const session = saveSession({ messages, conversationId: 'lists' });
  const chat = { id: main, botId: null, lastActivity: Date.now(), agent: { conversationId: 'lists', conversation: messages } };
  const { search, call, revealed } = host(null, [chat]);
  const { items } = await search('list.txt', 'attachments');
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map(historyKey)).size, 2);
  for (const item of items) await call('reveal', main, session.id, item.attachmentId);
  assert.deepEqual(revealed, attachments.map(file => file.path));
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

test('a cold multi-bot search pages beyond a batch, yields to other work and can be superseded or closed', async () => {
  const first = profile('Books'), second = profile('Trips');
  const expected = new Set();
  for (let index = 0; index < 205; index++) {
    const botChat = index % 2 ? first.id : second.id;
    expected.add(saveSession({ botChat, messages: [message('History fixture ' + index)] }).id);
  }
  const { call, search } = host();
  const cold = search('absent', 'chats', 0, 'all');
  let tick = false;
  setImmediate(() => { tick = true; });
  const batch = await cold;
  assert.equal(tick, true);
  assert.deepEqual(batch.items, []);
  assert.ok(batch.next > 0, 'a sparse search is resumable');
  const previous = search('', 'chats', 0, 'all');
  const current = search('', 'chats', 0, 'all');
  assert.equal(call('cancel', main), true);
  for (const cancelled of [previous, current]) assert.deepEqual(await cancelled, { items: [], next: null, incomplete: true });
  let offset = 0;
  do {
    const { items, next } = await search('fixture', 'chats', offset, 'all');
    assert.ok(items.length <= 32 && (next === null || next > offset));
    for (const row of items) assert.ok(expected.delete(row.sessionId), 'each conversation appears only once');
    offset = next;
  } while (offset !== null);
  assert.equal(expected.size, 0);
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
