// The desktop's local history, with real worker threads and only fixture data.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { fixtureHome, removeTree, spyOnFs } from './helpers/fixture-home.js';

fixtureHome('bot-history', { workspace: true });
const { CONFIG_DIR, ATTACHMENTS_DIR } = await import('../src/constants.js');
const { MAX_ATTACHMENTS, describeAttachments, stageAttachmentFromBytes, storeAttachmentFromBytes, unstageAttachment } = await import('../src/attachments.js');
const { addHistoryAttachment } = await import('../src/desktop/renderer/file-draft.js');
const { createDraftFiles } = await import('../src/desktop/chats/draft-files.js');
const { saveSession, saveRecovery } = await import('../src/sessions.js');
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

function host(bot, open = [], { choose, now } = {}) {
  const handlers = new Map(), revealed = [], events = [];
  const chat = { copying: 0, id: main, botId: bot?.id ?? null, agent: { ready: true, conversationId: 'new-chat' }, staged: new Map() };
  chat.draftFiles = createDraftFiles(chat, event => events.push(event));
  const chats = {
    activeChatId: main,
    get: id => id === main ? chat : { id, botId: '00000000' },
    busy: () => false,
    copyForDraft: (id, load) => chats.get(id).draftFiles.copy(load),
    historyChats: owner => open.filter(chat => chat.botId === owner),
  };
  installHistoryHandlers({ handle: (name, run) => handlers.set(name, run), chats, choose, now, reveal: path => revealed.push(path) });
  function call(channel, ...args) {
    const name = 'history:' + channel;
    return handlers.get(name)(...checkArguments(methodForChannel(name), args));
  }
  const search = (query = '', filter = 'all', offset, ...options) => call('search', main, query, filter, offset, ...options);
  const stage = (row, choose) => call('stage-attachment', main, row.sessionId, row.attachmentId, choose);
  return { chats, chat, revealed, events, call, search, stage };
}

function oneBatchAtATime() {
  let time = 0;
  return { now: () => time += 10_000 };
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
  for (const id of ['a1', '../outside', 'h', 'h' + '0'.repeat(65)]) {
    assert.throws(() => call('stage-attachment', main, 'session', id), /Invalid attachment/);
  }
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
  assert.equal(copy.retained, undefined);
  assert.throws(() => call('stage-attachment', main, session.id, copy.attachmentId, copy.reference), /Invalid attachment/);
  await assert.rejects(call('stage-attachment', main, session.id, copy.attachmentId), /no longer available/);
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

test('readable prose, timestamps, titles and kept state are scoped before grouping saves and opening a transcript', async () => {
  const a = profile('Books'), b = profile('Trips');
  const shared = { conversationId: 'same-conversation', toolMode: 'native' };
  saveSession({ ...shared, botChat: a.id, kept: true, messages: [message('Earlier version')] });
  const latest = saveSession({ ...shared, botChat: a.id, kept: false, title: 'Estimates',
    messages: [message('Compare estimates'), message(HOST_RESULT_PREFIX + ' hidden text'), { role: 'assistant', content: 'Café price including VAT.' }] });
  const theirs = saveSession({ ...shared, botChat: b.id, messages: [message('Unrelated travel plans')] });
  const ordinary = saveSession({ botChat: a.id, kept: false, messages: [message('Monthly receipts')] });
  saveSession({ ...shared, messages: [message('Main notes')] });
  const { search, call } = host(a);
  assert.deepEqual((await search('receipts', 'chats')).items.map(row => row.sessionId), [ordinary.id]);
  assert.deepEqual((await search('kept', 'chats')).items.map(row => row.sessionId), [latest.id]);
  assert.deepEqual((await search('pinned', 'chats')).items.map(row => row.sessionId), [latest.id], 'the old search term still works');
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

test('the Kept filter and label also find a live conversation before its first save', async () => {
  const chat = { id: main, botId: null, title: 'Renewal', lastActivity: Date.now(),
    agent: { conversation: [message('Compare the offers')], conversationId: 'renewal', kept: true } };
  const { search } = host(null, [chat]);
  assert.deepEqual((await search('kept', 'chats')).items.map(row => row.chatId), [main]);
  assert.deepEqual((await search('', 'pinned')).items.map(row => row.chatId), [main]);
  chat.agent.kept = false;
  assert.deepEqual((await search('kept', 'chats')).items, []);
  assert.deepEqual((await search('', 'pinned')).items, []);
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
  // The first automatic scan is empty. The next stops inside one
  // file-heavy record. Its within-record position must reach the caller.
  for (let i = 0; i < 120; i++) {
    saveRecovery({ botChat: bot.id, messages: [message('No files')] }, 'recovery-no-files-' + i, 'active-owner');
  }
  const { search } = host(bot, [], { now: () => 0 });
  const first = await search('', 'files');
  assert.equal(first.items.length, 32);
  assert.ok(first.next > 120_000 && first.next % 1_000 > 0);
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
  assert.equal(forged.retained, false);
  assert.equal(await call('stage-attachment', main, session.id, forged.attachmentId), null);
  assert.deepEqual(revealed, [file.path]);
});

test('two copies with the same name in one message each open the right file and the live chat adds no duplicates', async () => {
  const attachments = ['apples', 'pears'].map(text => storeAttachmentFromBytes('list.txt', Buffer.from(text)));
  const messages = [{ ...message('Check these lists'), sent_at: stamp, attachments }];
  const session = saveSession({ messages, conversationId: 'lists' });
  const chat = { id: main, botId: null, lastActivity: Date.now(), agent: { conversationId: 'lists', conversation: messages } };
  const { search, call, revealed, stage, chat: destination } = host(null, [chat]);
  const { items } = await search('list.txt', 'attachments');
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map(historyKey)).size, 2);
  for (const item of items) await call('reveal', main, session.id, item.attachmentId);
  assert.deepEqual(revealed, attachments.map(file => file.path));
  assert.deepEqual(items.map(item => [item.position, item.size, item.retained]), [[1, 6, true], [2, 5, true]]);
  assert.ok(items.every(item => item.snippet === 'Check these lists' && item.at === Date.parse(stamp) && item.owner === 'main'));
  assert.doesNotMatch(JSON.stringify(items), /identity|apples|pears|path/);
  const renewal = stageAttachmentFromBytes(destination.staged, 'renewal.pdf', Buffer.from('renewal'));
  const added = await stage(items[1]);
  assert.deepEqual(added, { id: added.id, name: 'list.txt', kind: 'text', size: 5 });
  const fresh = destination.staged.get(added.id).path;
  assert.equal(readFileSync(fresh, 'utf8'), 'pears');
  assert.ok(!attachments.some(file => file.path === fresh));
  assert.equal(unstageAttachment(destination.staged, added.id), true);
  assert.equal(existsSync(fresh), false);
  assert.deepEqual([...destination.staged.values()], [renewal]);
  assert.deepEqual(attachments.map(file => readFileSync(file.path, 'utf8')), ['apples', 'pears']);
});

const saveCopy = (file, botChat) => saveSession({ botChat, messages: [{ ...message('March lease'), sent_at: stamp, attachments: [file] }] });
const copies = () => readdirSync(ATTACHMENTS_DIR, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile()).map(item => item.name).sort();

test('a missing or just-pruned attachment offers the picker without refreshing retention or guessing by name', async () => {
  const bot = profile('Books');
  const march = storeAttachmentFromBytes('lease.pdf', Buffer.from('March'));
  const old = join(ATTACHMENTS_DIR, '2000-01-01');
  mkdirSync(old);
  const expired = { ...march, path: join(old, basename(march.path)) };
  renameSync(march.path, expired.path);
  const id = saveCopy(expired, bot.id).id;
  const chosen = join(process.cwd(), 'selected.pdf');
  writeFileSync(chosen, 'Chosen');
  let picks = 0;
  const { chat, search, stage, call } = host(bot, [], { choose: async () =>
    ++picks === 1 ? { canceled: true } : { canceled: false, filePaths: [chosen] } });
  const { items: [hit] } = await search('lease', 'attachments');
  assert.equal(hit.retained, true, 'search never prunes the store');
  assert.equal(await stage(hit), null, 'the regular attach prunes expired copies before it copies');
  assert.equal(existsSync(expired.path), false);
  const june = storeAttachmentFromBytes('lease.pdf', Buffer.from('June'));
  saveCopy(june, bot.id);
  const missing = (await search('lease', 'attachments')).items.find(row => row.sessionId === id);
  assert.equal(missing.retained, false);
  assert.equal(await stage(missing), null);
  assert.equal(picks, 0, 'only an explicit choice opens the picker');
  assert.equal(await stage(missing, true), false);
  assert.equal(chat.staged.size, 0);
  const added = await stage(missing, true);
  assert.equal(added.name, 'selected.pdf');
  assert.equal(readFileSync(chat.staged.get(added.id).path, 'utf8'), 'Chosen');
  assert.equal(readFileSync(june.path, 'utf8'), 'June');
  call('cancel', main);
  await assert.rejects(stage(missing, true), /no longer available/);
  assert.equal(picks, 2);
});

test('a saved copy replaced since search or swapped for same-sized bytes mid-copy cannot enter the draft', async t => {
  const file = storeAttachmentFromBytes('lease.pdf', Buffer.from('March'));
  saveCopy(file);
  const { chat, stage, search } = host();
  const renewal = stageAttachmentFromBytes(chat.staged, 'renewal.pdf', Buffer.from('renew'));
  const before = copies();
  const { items: [original] } = await search('lease', 'attachments');
  const replace = text => {
    const path = file.path + '.new';
    writeFileSync(path, text);
    renameSync(path, file.path);
  };
  replace('April');
  assert.equal(await stage(original), null);
  const { items: [hit] } = await search('lease', 'attachments');
  assert.equal(hit.attachmentId, original.attachmentId);
  const copy = copyFileSync;
  const { spy, restore } = spyOnFs(t, 'copyFileSync');
  t.after(restore);
  spy.mock.mockImplementation((...args) => {
    copy(...args);
    if (args[0] === file.path) replace('Other');
  });
  assert.equal(await stage(hit), null);
  assert.equal(spy.mock.callCount(), 1);
  assert.deepEqual([...chat.staged.values()], [renewal]);
  assert.deepEqual(copies(), before);
});

test('the search grant, owner, conversation and free slot must survive staging or only the fresh copy is removed', async t => {
  const bot = profile('Books');
  const source = storeAttachmentFromBytes('list.txt', Buffer.from('pears'));
  saveCopy(source, bot.id);
  const before = copies(), modified = statSync(source.path).mtimeMs;
  const h = host(bot);
  const copy = copyFileSync;
  const { spy, restore } = spyOnFs(t, 'copyFileSync');
  t.after(restore);
  for (const change of [
    ({ chats }) => { chats.activeChatId = other; },
    ({ chat }) => { chat.agent.conversationId = 'started-over'; },
    ({ chat }) => { chat.botId = '00000000'; },
    ({ chat }) => { chat.closing = true; },
    ({ chats }) => { chats.busy = () => true; },
    ({ call }) => { call('cancel', main); },
    ({ chat }) => { for (let i = 0; i < MAX_ATTACHMENTS; i++) chat.staged.set(i, { id: i }); },
  ]) {
    h.chats.activeChatId = main;
    h.chats.busy = () => false;
    h.chat.botId = bot.id;
    h.chat.closing = false;
    h.chat.agent.conversationId = 'new-chat';
    const { items: [hit] } = await h.search('list', 'attachments');
    spy.mock.mockImplementation((...args) => { copy(...args); change(h); });
    await assert.rejects(h.stage(hit), /changed|ready|no longer available|Remove an attachment/);
    assert.ok([...h.chat.staged.values()].every(entry => !entry.path));
    assert.deepEqual(copies(), before);
    assert.equal(statSync(source.path).mtimeMs, modified);
  }
});

test('a copy from History occupies the draft, survives a refresh of the results and reaches a reloaded window', async t => {
  const file = storeAttachmentFromBytes('lease.pdf', Buffer.from('March'));
  saveCopy(file);
  const { chat, events, stage, search } = host();
  const { items: [hit] } = await search('lease', 'attachments');
  const refreshed = Promise.withResolvers();
  const copy = copyFileSync;
  const { spy, restore } = spyOnFs(t, 'copyFileSync');
  t.after(restore);
  let during;
  spy.mock.mockImplementation((...args) => {
    during = { copying: chat.copying, ...chat.draftFiles.snapshot() };
    copy(...args);
  });
  // A background completion repeats the search while the file is read.
  const staging = stage(hit);
  search('lease', 'attachments').then(refreshed.resolve, refreshed.reject);
  assert.equal(chat.copying, 1);
  const added = await staging;
  await refreshed.promise;
  assert.deepEqual(during, { copying: 1, stagedAttachments: [], attachmentRequests: [1] });
  assert.equal(chat.copying, 0);
  assert.deepEqual(events, [{ type: 'attachment-result', request: 1, attachments: [added] }]);
  assert.deepEqual(chat.draftFiles.snapshot(), { stagedAttachments: [added], attachmentRequests: [] });

  // The same results again keep the reference. A replaced file does not.
  const repeated = Promise.withResolvers();
  spy.mock.mockImplementation((...args) => { copy(...args); });
  const picked = join(process.cwd(), 'chosen.pdf');
  writeFileSync(picked, 'Chosen');
  const picker = host(null, [], { choose: async () => {
    await repeated.promise;
    return { canceled: false, filePaths: [picked] };
  } });
  const { items: [row] } = await picker.search('lease', 'attachments');
  const choosing = picker.stage(row, true);
  await picker.search('lease', 'attachments');
  repeated.resolve();
  assert.equal((await choosing).name, 'chosen.pdf');
});

test('a result for a different session, replaced conversation or bot cannot be staged', async () => {
  const bot = profile('Books'), otherBot = profile('Trips');
  const file = storeAttachmentFromBytes('notes.txt', Buffer.from('First'));
  const saved = saveCopy(file, bot.id);
  const { search, stage, chat } = host(bot);
  const { items: [hit] } = await search('notes', 'attachments');
  await assert.rejects(stage({ ...hit, sessionId: 'different' }), /no longer available/);
  chat.agent.conversationId = 'another-conversation';
  await assert.rejects(stage(hit), /changed/);
  chat.agent.conversationId = 'new-chat';
  const { sessionPath } = await import('../src/sessions.js');
  const path = sessionPath(saved.id);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...record, botChat: otherBot.id }));
  assert.equal(await stage(hit), null, 'the worker rechecks ownership from the saved session');
  assert.equal(chat.staged.size, 0);
});

test('History merges only into the original unsent draft and cleans up a late IPC result in its own chat', async () => {
  const row = { owner: 'main', sessionId: 'march', attachmentId: 'h' + '0'.repeat(64) };
  const file = { id: 'lease', name: 'lease.pdf' };
  for (const change of [null, view => { view.selectedChatId = other; }, view => { view.chats[main].conversation++; },
    view => { view.list[0].conversationId = 'different'; }, view => { view.list[0].botId = '00000000'; },
    view => { view.visible = false; }]) {
    const view = { selectedChatId: main, visible: true, list: [{ id: main, ready: true, conversationId: null }],
      chats: { [main]: { hydrated: true, conversation: 0 } } };
    const original = { text: 'Compare with this lease  \n', attachments: [{ id: 'renewal' }], selection: [2, 5, 'forward'] };
    const saved = [], removed = [];
    const api = {
      stageHistoryAttachment: async (...args) => {
        assert.deepEqual(args, [main, row.sessionId, row.attachmentId, false]);
        change?.(view);
        return file;
      },
      chats: { removeAttachment: async (...args) => removed.push(args) },
    };
    const run = addHistoryAttachment({ chatId: main, row, choose: false, current: () => view.visible },
      { api, state: () => view, savedDraft: () => original, saveDraft: (...args) => saved.push(args) });
    if (change) {
      await assert.rejects(run, /changed/);
      assert.deepEqual(removed, [[main, file.id]]);
      assert.deepEqual(saved, []);
    } else {
      assert.equal(await run, true);
      assert.deepEqual(saved, [[main, { ...original, attachments: [...original.attachments, file] }]]);
      assert.deepEqual(removed, []);
    }
    assert.equal(original.attachments.length, 1);
  }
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

test('a cold multi-bot search pages beyond a batch, yields to other work and can be superseded or closed', async t => {
  const first = profile('Books'), second = profile('Trips');
  const expected = new Set();
  for (let index = 0; index < 205; index++) {
    const botChat = index % 2 ? first.id : second.id;
    expected.add(saveSession({ botChat, messages: [message('History fixture ' + index)] }).id);
  }
  const { call, search } = host(null, [], oneBatchAtATime());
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

  // Supersede the query while its second real worker batch is running.
  // A retry from the old search must not cancel the new one or its grants.
  const active = host(null, [], { now: () => 0 });
  const post = Worker.prototype.postMessage, scans = [];
  let replacement;
  t.mock.method(Worker.prototype, 'postMessage', function (packet, ...args) {
    const sent = post.call(this, packet, ...args);
    const { input } = packet;
    if (input?.query === 'absent') {
      scans.push(input.offset);
      if (input.offset) queueMicrotask(() => { replacement = active.search('fixture', 'chats', 0, 'all'); });
    }
    return sent;
  });
  assert.deepEqual(await active.search('absent', 'chats', 0, 'all'), { items: [], next: null, incomplete: true });
  assert.deepEqual(scans, [0, 120_000]);
  const { items } = await replacement;
  assert.equal(items.length, 32);
  const [hit] = items;
  assert.match((await active.call('detail', main, hit.sessionId, 0, hit.reference)).report, /History fixture/);
});

test('older records remain reachable past the cold listing limit even when no owner can be cached', async t => {
  const { sessionPath, deleteSession } = await import('../src/sessions.js');
  const { LISTING_PATH } = await import('../src/session-listing-store.js');
  const record = index => 'recovery-continuation-' + index;
  let written = 0;
  function addThrough(count) {
    while (written < count) {
      saveRecovery({ messages: [message(written ? 'Other report ' + written : 'Oldest bluebell')] }, record(written), 'active-owner');
      written++;
    }
  }
  const slow = host(null, [], oneBatchAtATime());
  for (const count of [159, 160, 161, 200]) {
    addThrough(count);
    const { search } = slow;
    const first = await search('bluebell', 'chats');
    assert.deepEqual(first.items, []);
    assert.ok(first.next > 0);
    const last = await search('bluebell', 'chats', first.next);
    assert.deepEqual(last.items.map(row => row.sessionId), [record(0)]);
    assert.equal(last.next, null);
    assert.equal(last.incomplete, false);
  }
  const { search } = host(null, [], oneBatchAtATime());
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

  // One deleted record leaves 245 newer conversations. A damaged save is
  // set aside on the first pass, so later batches alone see no warning.
  addThrough(247);
  const damage = () => writeFileSync(sessionPath(record(written++)), '{"version":');
  const fast = host(null, [], { now: () => 0 });
  const snapshot = t.mock.method(fast.chats, 'historyChats');
  damage();
  const rare = await fast.search('bluebell', 'chats');
  assert.deepEqual(rare.items.map(row => row.sessionId), [record(0)]);
  assert.equal(rare.incomplete, true);
  assert.equal(rare.next, null);
  assert.equal(snapshot.mock.callCount(), 1, 'all three scans share one snapshot');
  assert.deepEqual(await fast.search('absent', 'chats'), { items: [], next: null, incomplete: false });
  assert.equal((await fast.search('report', 'chats')).items.length, 32);

  damage();
  let offset = 0;
  for (const next of [120_000, 240_000]) {
    const batch = await slow.search('bluebell', 'chats', offset);
    assert.deepEqual(batch, { items: [], next, incomplete: true });
    slow.call('cancel', main); // leaving the page retires its grants
    offset = batch.next;
  }
  assert.deepEqual(await slow.search('bluebell', 'chats', offset), rare);
  assert.deepEqual(await slow.search('bluebell', 'chats', offset), rare, 'a background refresh of this page keeps its warning');
  assert.equal((await slow.search('bluebell', 'chats')).incomplete, false, 'a fresh search starts clean');
  damage();
  const paused = await slow.search('bluebell', 'chats');
  assert.equal(paused.incomplete, true);
  assert.equal((await slow.search('different', 'chats', paused.next)).incomplete, false, 'a cursor alone cannot transfer a warning');
});

test('one preview, a memo and two same-named CSVs survive replay loss, a saved-only search and reopening', async () => {
  const { createDesktopUI } = await import('../src/desktop/ui.js');
  const { loadSession } = await import('../src/sessions.js');
  const { storeAttachmentFromBytes } = await import('../src/attachments.js');
  const { listArtifacts } = await import('../src/artifacts/store.js');
  const { randomUUID } = await import('node:crypto');
  const path = (...parts) => join(process.cwd(), 'test-outputs', ...parts);
  for (const folder of ['A', 'B']) mkdirSync(path(folder), { recursive: true });
  const paths = [path('Budget.xlsx'), path('Memo.docx'), path('A', 'Report.csv'), path('B', 'Report.csv')];
  for (const file of paths) writeFileSync(file, 'fixture');
  const input = storeAttachmentFromBytes('Input.txt', Buffer.from('not an output'));
  const state = createArtifactState();
  registerArtifact(state, { kind: 'xlsx', path: paths[0] });
  const replyId = randomUUID();
  const outputFiles = paths.map(path => ({ path, replyId, updatedAt: Date.now(), kind: 'created' }));
  const messages = [{ ...message('Prepare report'), attachments: [input], sent_at: stamp }];
  const saved = saveSession({ messages, artifacts: state.items, outputFiles, conversationId: 'reports' });
  const session = loadSession(saved.id);
  const ui = createDesktopUI(() => {});
  const chat = { id: main, botId: null, lastActivity: Date.now(), ui, replay: { view: () => ({ events: [] }) },
    agent: { conversationId: session.conversationId, conversation: messages, recoveryId: saved.id,
      featureAction: (action, id) => action === 'artifacts' ? listArtifacts(state) : state.items.find(item => item.id === id) } };
  ui.beginRun();
  for (const [index, path] of paths.entries()) {
    const doc = index < 2;
    ui.toolFinished({ name: doc ? 'write_document' : 'edit_file', args: {} },
      { action: doc ? 'document_created' : 'file_created', path });
  }
  ui.endRun('Finished');
  const verify = async open => {
    const h = host(null, open);
    const { items } = await h.search('', 'files');
    assert.deepEqual(items.map(item => item.name).sort(), ['Budget.xlsx', 'Input.txt', 'Memo.docx', 'Report.csv', 'Report.csv']);
    assert.equal(items.find(item => item.name === 'Input.txt').status, 'Attachment');
    assert.equal(items.find(item => item.name === 'Budget.xlsx').artifactId, 'a1');
    assert.deepEqual(items.filter(item => item.name === 'Report.csv').map(item => item.location).sort(), ['A', 'B']);
    assert.equal(new Set(items.map(historyKey)).size, 5);
    assert.equal((await h.search('', 'documents')).items.length, 4);
    assert.ok(!JSON.stringify(items).includes(path()), 'the replies keep their paths in the host');
    return { h, items };
  };
  const live = await verify([chat]);
  const oldId = live.items.find(item => item.name === 'Memo.docx').fileId;
  assert.equal(ui.recordedFile(oldId), paths[1]);
  ui.reset();
  assert.equal(ui.recordedFile(oldId), null);
  const { h, items } = await verify([]);
  const savedOutputs = items.filter(item => item.outputId);
  assert.equal(savedOutputs.length, 3);
  for (const item of savedOutputs) await h.call('reveal', main, saved.id, item.outputId);
  assert.deepEqual(new Set(h.revealed), new Set(paths.slice(1)));
  const someone = host(profile('Someone else'));
  const memo = savedOutputs.find(item => item.name === 'Memo.docx');
  await assert.rejects(someone.call('reveal', main, saved.id, memo.outputId), /no longer available/);
  const cross = (await someone.search('Memo.docx', 'files', 0, 'all')).items[0];
  assert.ok(cross.reference);
  await someone.call('reveal', main, saved.id, cross.outputId, cross.reference);
  assert.deepEqual(someone.revealed, [paths[1]]);
  await someone.search('Other', 'files');
  await assert.rejects(someone.call('reveal', main, saved.id, cross.outputId, cross.reference), /no longer available/);
  ui.restoreOutputs(session.outputFiles, session.artifacts);
  const reopened = await verify([chat]);
  const freshId = reopened.items.find(item => item.name === 'Memo.docx').fileId;
  assert.ok(freshId && freshId !== oldId);
  assert.equal(ui.recordedFile(freshId), paths[1]);
  assert.equal(ui.recordedFile(oldId), null);
  unlinkSync(paths[1]);
  await assert.rejects(h.call('reveal', main, saved.id, memo.outputId), /moved or deleted/);
  assert.equal(h.revealed.length, 3);
});
