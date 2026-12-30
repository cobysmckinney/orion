import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureHome } from './helpers/fixture-home.js';

const { home } = fixtureHome('file-actions', { workspace: true });
const { artifactStamp, createArtifactStager } = await import('../src/desktop/artifact-actions.js');
const { stageDesktopAttachments } = await import('../src/desktop/attachment-staging.js');
const { checkArguments } = await import('../src/desktop/ipc/contract.js');
const { methodForChannel } = await import('../src/desktop/ipc/index.js');
const { filePrompt, prepareFileDraft, SECTION_LIMIT } = await import('../src/desktop/renderer/file-draft.js');
const { botMentions } = await import('../src/bot-mentions.js');
const { makeSessionId } = await import('../src/sessions.js');
const { ATTACHMENTS_DIR, CONFIG_DIR, CONFIG_PATH } = await import('../src/constants.js');
const { discardStagedAttachments, MAX_ATTACHMENT_BYTES } = await import('../src/attachments.js');

const chatId = 'chat-000000000001';
const otherChat = 'chat-000000000002';
const conversationId = makeSessionId();
const artifact = { id: 'a1', version: 3, updatedAt: Date.now(), kind: 'html', name: 'draft @peer.html' };
const args = [chatId, conversationId, artifact.id, artifact.version, artifact.updatedAt];
const second = join(home, 'second.txt');
const picked = path => ({ canceled: false, filePaths: [path] });
const stagedFiles = () => existsSync(ATTACHMENTS_DIR)
  ? readdirSync(ATTACHMENTS_DIR, { recursive: true, withFileTypes: true }).filter(item => item.isFile()) : [];

async function host(t, choose = async () => picked(second), copy) {
  const path = join(home, artifact.name);
  writeFileSync(path, '<p>First</p>');
  writeFileSync(second, 'Other file');
  const chat = { agent: { conversationId, ready: true }, botId: '00000001', staged: new Map() };
  const chats = { activeChatId: chatId, get: () => chat, busy: () => false };
  const record = { ...artifact, botId: chat.botId, path, conversationId };
  const source = { chatId, record: { ...record }, identity: await artifactStamp(path) };
  const stage = createArtifactStager({ chats, displayed: () => source, lookup: () => record, choose, copy });
  const call = (...params) => stage(...checkArguments(methodForChannel('artifacts:stage'), params));
  t.after(() => discardStagedAttachments(chat.staged));
  return { call, draft: () => call(...args), compare: () => call(...args, true), chat, chats, record, source, path };
}

test('the stage bridge takes ids and a version, never a path or a different bot’s reference', async t => {
  const { call, chat, chats, record, draft } = await host(t);
  assert.throws(() => call(chatId, conversationId, second, 3, artifact.updatedAt), /Invalid artifact/);
  assert.throws(() => call(...args, second), /Invalid file reference/);
  assert.throws(() => call(chatId, conversationId, 'a1', 0, artifact.updatedAt), /Invalid file reference/);
  for (const [index, value] of [[0, otherChat], [1, makeSessionId()], [2, 'a2'], [3, 4], [4, 1]]) {
    await assert.rejects(call(...args.with(index, value)), /changed/);
  }
  chats.activeChatId = otherChat;
  await assert.rejects(draft, /changed/);
  chats.activeChatId = chatId;
  chat.botId = '00000002';
  await assert.rejects(draft, /changed/);
  chat.botId = record.botId;
  chats.busy = () => true;
  await assert.rejects(draft, /Wait/);
  chats.busy = () => false;
  record.path = second;
  await assert.rejects(draft, /changed/);
  assert.equal(chat.staged.size, 0);
});

test('comparison stages two ordinary independent removable copies, in order, preserving both files and an existing draft', async t => {
  const { compare, chat, path } = await host(t);
  const files = await compare();
  assert.deepEqual(files.map(file => file.name), [artifact.name, 'second.txt']);
  const copies = files.map(file => chat.staged.get(file.id).path);
  assert.deepEqual(copies.map(file => readFileSync(file, 'utf8')), ['<p>First</p>', 'Other file']);
  assert.ok(files.every(file => !('path' in file)));
  await assert.rejects(compare, /attachments/);
  assert.equal(chat.staged.size, 2);
  discardStagedAttachments(chat.staged);
  assert.ok(copies.every(file => !existsSync(file)));
  assert.equal(readFileSync(path, 'utf8'), '<p>First</p>');
  assert.equal(readFileSync(second, 'utf8'), 'Other file');
});

test('a cancelled, duplicate, oversized, missing or private comparison leaves no copies behind', async t => {
  let selected = { canceled: true };
  const { compare, chat, path } = await host(t, async () => selected);
  assert.deepEqual(await compare(), []);
  selected = picked(path);
  await assert.rejects(compare, /different file/);
  selected = picked(second);
  truncateSync(second, MAX_ATTACHMENT_BYTES + 1);
  await assert.rejects(compare, /25 MB/);
  unlinkSync(second);
  await assert.rejects(compare, /regular file/);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, 'fixture');
  selected = picked(CONFIG_PATH);
  await assert.rejects(compare, error => /couldn’t be attached/.test(error.message) && !error.message.includes(CONFIG_PATH));
  assert.equal(chat.staged.size, 0);
  assert.deepEqual(stagedFiles(), []);
});

test('comparison rechecks the displayed file after the picker and refuses overlapping requests', async t => {
  const picker = Promise.withResolvers();
  const opened = Promise.withResolvers();
  const { compare, draft, chat, source } = await host(t, () => { opened.resolve(); return picker.promise; });
  const pending = compare();
  await opened.promise;
  await assert.rejects(draft, /still being attached/);
  source.record.version++;
  picker.resolve(picked(second));
  await assert.rejects(pending, /changed/);
  assert.equal(chat.staged.size, 0);
  assert.deepEqual(stagedFiles(), []);
});

test('a stale preview never opens the picker and a change during either copy discards the whole comparison', async t => {
  let pickers = 0;
  const { compare, path, chat } = await host(t, async () => { pickers++; return picked(second); }, async input => {
    const files = await stageDesktopAttachments(new Map(), input);
    assert.equal(files.length, 2);
    writeFileSync(second, 'Edited during attachment');
    return files;
  });
  await assert.rejects(compare, /changed/);
  assert.equal(chat.staged.size, 0);
  assert.deepEqual(stagedFiles(), []);
  writeFileSync(path, '<p>Another version</p>');
  await assert.rejects(compare, /changed/);
  assert.equal(pickers, 1);
});

function renderer(stage = async () => [{ id: 'one' }]) {
  const chat = { hydrated: true, artifacts: [artifact], failedSends: [] };
  const summary = { id: chatId, conversationId, ready: true };
  const state = { selectedChatId: chatId, chats: { [chatId]: chat }, list: [summary] };
  const saved = {}, field = {}, composed = [], removed = [], calls = [];
  const api = {
    artifacts: { stage: (...args) => { calls.push(args); return stage(...args); } },
    chats: { removeAttachment: async (...args) => removed.push(args) },
  };
  const request = { chatId, conversationId, artifact, action: 'summarize', current: () => true };
  const run = changes => prepareFileDraft({ ...request, ...changes }, {
    api, state: () => state, savedDraft: () => saved, input: () => field, compose: (...args) => composed.push(args),
  });
  return { run, chat, state, summary, saved, field, composed, removed, calls };
}

test('each action makes an editable draft with the right copy and no unintended invitation or send', async t => {
  const { call, chat } = await host(t);
  const { run, composed, calls } = renderer(call);
  const section = 'Page 1\r\n@peer\rSlide 3\u2028@peer';
  for (const action of ['ask', 'summarize', 'explain', 'suggest', 'revise', 'compare']) {
    assert.equal(await run({ action, section }), true);
    const [text, options] = composed.at(-1);
    assert.deepEqual(calls.at(-1), [...args, action === 'compare']);
    assert.equal(options.chatId, chatId);
    assert.equal(options.append, true);
    assert.equal(options.attachments.length, action === 'compare' ? 2 : 1);
    assert.equal(options.attachments[0].name, artifact.name);
    assert.equal(botMentions(text, [{ handle: 'peer', id: 'peer' }]).invited.length, 0);
    if (action === 'explain') assert.match(text, /> Page 1\n> @peer\n> Slide 3/);
    if (action === 'revise') assert.match(text, /new, unused name.*all existing files unchanged/);
    discardStagedAttachments(chat.staged);
  }
  assert.equal(composed.length, 6);
  for (const section of ['', ' ', 'a'.repeat(SECTION_LIMIT + 1)]) assert.throws(() => filePrompt('explain', section), /section/);
  assert.throws(() => filePrompt('send'), /Choose/);
});

test('draft text, active work, dictation and failed messages stay intact and cancel never composes', async () => {
  const { run, chat, saved, field, calls, composed } = renderer(async () => []);
  for (const [target, key, value] of [[saved, 'text', 'unfinished'], [saved, 'attachments', [{}]], [chat, 'restoreInput', {}],
    [chat, 'busy', true], [chat, 'prompt', {}], [chat, 'continuation', {}], [chat, 'failedSends', [{}]],
    [field, 'value', 'typed'], [field, 'readOnly', true]]) {
    target[key] = value;
    await assert.rejects(run());
    assert.equal(target[key], value);
    delete target[key];
  }
  assert.deepEqual(calls, []);
  assert.equal(await run({ action: 'compare' }), false);
  assert.deepEqual(composed, []);
});

test('a late copy is removed from its own chat if the user types, closes the panel or changes file or chat', async () => {
  for (const change of [
    r => { r.saved.text = 'typed while waiting'; }, r => { r.state.selectedChatId = otherChat; },
    r => { r.summary.conversationId = makeSessionId(); }, r => { r.chat.artifacts = [{ ...artifact, version: 4 }]; },
    r => { r.closed = true; },
  ]) {
    const r = renderer(async () => { change(r); return [{ id: 'one' }, { id: 'two' }]; });
    await assert.rejects(r.run({ action: 'compare', current: () => !r.closed }), /changed|draft/);
    assert.deepEqual(r.removed, [[chatId, 'one'], [chatId, 'two']]);
    assert.deepEqual(r.composed, []);
  }
});

test('only selected open notes draft, and typing during review staging takes precedence', async () => {
  const note = { id: 'first', version: 3, section: 'Slide 2\n@peer', comment: 'Heading\r\n@peer' };
  const review = { key: 'current', notes: [note] };
  const r = renderer();
  const request = { action: 'review', review };
  for (const notes of [[], [{ ...note, stale: true }], [{ ...note, resolved: true }], [{ ...note, version: 2 }]]) {
    await assert.rejects(r.run({ ...request, review: { ...review, notes } }), /open notes/);
  }
  r.saved.text = 'Unfinished';
  await assert.rejects(r.run(request), /draft/);
  assert.equal(r.saved.text, 'Unfinished');
  assert.deepEqual(r.calls, []);
  delete r.saved.text;
  await r.run(request);
  assert.deepEqual(r.calls, [[...args, false, { key: 'current', ids: ['first'] }]]);
  assert.equal(botMentions(r.composed[0][0], [{ handle: 'peer', id: 'peer' }]).invited.length, 0);
  const late = renderer(async () => { late.field.value = 'New typing'; return [{ id: 'staged' }]; });
  await assert.rejects(late.run(request), /current message/);
  assert.equal(late.field.value, 'New typing');
  assert.deepEqual(late.composed, []);
  assert.deepEqual(late.removed, [[chatId, 'staged']]);
});

test('the review bridge rejects paths, oversized or blank edits, and missing or duplicated note IDs', () => {
  const key = '12345678-1234-1234-1234-123456789abc';
  const add = { key, action: 'add', section: 'Page 1', comment: 'Revise' };
  for (const change of [{ path: second }, { identity: 'my-stamp' }, { key: second }, { action: 'edit' }, { action: 'delete' },
    { id: key }, { comment: ' ' }, { section: 'a'.repeat(501) }, { comment: 'b'.repeat(1501) }]) {
    assert.throws(() => checkArguments(methodForChannel('artifacts:review'), [...args, { ...add, ...change }]), /Invalid file review/);
  }
  for (const ids of [[], [key, key], [key, second], [key, 1], new Array(1)]) {
    assert.throws(() => checkArguments(methodForChannel('artifacts:stage'), [...args, false, { key, ids }]), /Invalid file reference/);
  }
});

test('a review requires the bytes actually previewed even if the source stamp still matches', async t => {
  const { call, record, source, chat } = await host(t);
  const key = '12345678-1234-1234-1234-123456789abc';
  const id = '00000000-1111-2222-3333-000000000000';
  source.reviewKey = key;
  source.revision = '0'.repeat(64);
  record.notes = [{ id, botId: chat.botId, conversationId, version: record.version, updatedAt: record.updatedAt,
    section: 'Report', comment: 'Update', resolved: false, identity: source.identity, revision: source.revision }];
  await assert.rejects(call(...args, false, { key, ids: [id] }), /review the notes/);
  assert.equal(chat.staged.size, 0);
  assert.deepEqual(stagedFiles(), []);
});

test('workbook drafts distinguish advice from a values-only export, including selected review notes', async () => {
  const book = { ...artifact, name: 'Budget.xlsx', kind: 'xlsx' };
  const r = renderer();
  r.chat.artifacts = [book];
  const run = (action, review) => r.run({ action, artifact: book, review });
  const review = { key: 'review-id', notes: [{ section: 'Budget!A2', comment: 'Check ID', version: book.version, id: 'a' }] };
  await assert.rejects(run('revise'), /values-only/);
  await assert.rejects(run('review', review), /review action/);
  await assert.rejects(r.run({ action: 'revise' }), /changed/);
  assert.equal(r.calls.length, 0);
  for (const notes of [undefined, review]) {
    await run('suggest', notes);
    const [advice] = r.composed.at(-1);
    assert.match(advice, /Inspect formulas.*Do not change the workbook or create a file/);
    await run('export', notes);
    const [request, { attachments }] = r.composed.at(-1);
    assert.match(request, /values-only.*cached formula results.*numeric zero.*leading zeros as text/);
    assert.match(request, /missing formula results blank.*list those cells.*Do not guess or recalculate/);
    assert.match(request, /Omit formulas, charts.*new, unused name.*all existing files unchanged/);
    assert.doesNotMatch(request, /same format/);
    for (const text of [request, advice]) assert.equal(text.includes('Budget!A2 — Check ID'), !!notes);
    assert.deepEqual(r.calls.at(-1), [...args, false, ...(notes ? [{ key: review.key, ids: ['a'] }] : [])]);
    assert.equal(attachments.length, 1);
  }
  assert.throws(() => filePrompt('export', '', 'html'), /Choose/);
  assert.match(filePrompt('revise', '', 'pptx'), /revised version/);
});

test('while the window is closing a preview starts nothing new and lets running work finish (#1569)', async t => {
  const { previewContext } = await import('../src/desktop/artifact-actions.js');
  const { chats, source, record } = await host(t);
  const { check, unchanged } = previewContext({ chats, displayed: () => source, lookup: () => record }, ...args);
  chats.draining = true;
  assert.throws(() => check(), /Wait for this conversation/);
  assert.throws(() => unchanged(), /Wait for this conversation/);
  assert.equal(check({ running: true }), record);
  assert.equal(unchanged(true), record);
});
