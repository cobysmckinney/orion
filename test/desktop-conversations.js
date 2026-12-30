// The mounted renderer with the real manager and browser on the local
// desktop smoke fixture. No saved conversations are needed to fill a slot.
import assert from 'node:assert/strict';
import { MAX_OPEN_CHATS } from '../src/desktop/chat-capacity.js';

export async function checkOpenConversations({ js, fill, idle, until, selectedChat, browserState, send, shot, shotAcross, click, projectFolder, waitForRequest }) {
  const view = () => js('window.orion.chats.list()');
  const live = id => `[data-live-chat="${id}"]`;
  const inChat = id => until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId === '${id}' && !!document.getElementById('input')`);
  const open = async id => {
    await click(`${live(id)} .history-hit`);
    await inChat(id);
  };
  const preview = async () => {
    await click('#start-conversation:enabled');
    await until("document.activeElement?.textContent === 'Cancel' && !!document.querySelector('#conversation-start-confirm:enabled')");
    assert.equal(await js("document.querySelector('#conversation-start-text .conversation-folder strong').textContent"), projectFolder);
    assert.match(await js("document.getElementById('conversation-start-text').textContent"), /empty message box and no tabs.*draft, open tabs.*History/);
  };
  const start = async previous => {
    await preview();
    await click('#conversation-start-confirm:enabled');
    await until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId !== '${previous}' && ${idle}`);
    const id = await selectedChat();
    assert.ok(id);
    return id;
  };
  const first = await selectedChat();
  assert.equal(await js("document.querySelectorAll('header [aria-label=\"New conversation\"]').length"), 1);
  assert.equal(await js("!!document.querySelector('#clear-chat')"), false);
  for (let i = 0; i < 30; i++) {
    await click('#start-conversation:enabled');
    assert.equal((await view()).activeChatId, first);
  }
  assert.equal((await view()).chats.length, 1);
  await fill('#input', 'Pick this draft up later');
  await preview();
  await shot('new-conversation-preview');
  await js('document.activeElement.click()');
  await until("document.activeElement?.id === 'start-conversation'");
  assert.equal((await view()).activeChatId, first);
  assert.equal(await js("document.getElementById('input').value"), 'Pick this draft up later');
  const second = await start(first);
  await until("document.querySelector('.folder-chip .folder-name')?.textContent === 'Smoke project'");
  assert.equal(await js("document.getElementById('input').value"), '');
  const tab = await js("window.orion.browser.open('')");
  await until("window.orion.chats.list().then(view => view.chats.some(chat => chat.active && chat.hasTabs))");
  const third = await start(second);
  assert.ok(![first, second].includes(third), 'a hidden text draft and a tab each keep their own chat');
  assert.ok((await view()).chats.every(chat => chat.directory === projectFolder));
  assert.deepEqual((await browserState()).tabs, []);
  await click('#history-toggle');
  await until(`document.querySelector('${live(first)}')?.textContent.includes('Pick this draft up later') &&
    document.querySelector('${live(second)}')?.textContent.includes('Tabs open')`);
  assert.equal(await js(`!!document.querySelector('${live(first)} button[aria-label^=Close]')`), false);
  assert.equal(await js("document.querySelector('[data-live-chat]').dataset.liveChat"), first);
  await shotAcross('open-conversations');
  await fill('#history-search', 'pick draft');
  await until("document.querySelectorAll('[data-live-chat]').length === 1");
  await open(first);
  assert.equal(await js("document.getElementById('input').value"), 'Pick this draft up later');
  assert.equal(await start(first), third);
  await click('#history-toggle');
  await open(second);
  await until(`window.orion.browser.state().then(state => state.activeTabId === '${tab}')`);
  assert.equal(await start(second), third);
  // Keep a real request running and return to it without cancelling.
  await send('Wait for cancellation');
  await until("!document.getElementById('stop').hidden");
  await waitForRequest();
  const fourth = await start(third);
  await click('#history-toggle');
  await until(`document.querySelector('${live(third)} .close-reason')?.textContent.includes('review')`);
  await open(third);
  await until("!document.getElementById('stop').hidden");
  await click('#stop');
  await until(idle);
  await click('#history-toggle');
  await open(fourth);
  await js(`window.orion.chats.rename('${fourth}', 'Current workspace')`);
  let closeId;
  for (let count = (await view()).chats.length; count < MAX_OPEN_CHATS; count++) {
    closeId = await js(`window.orion.chats.create({ activate: false, title: 'Extra ${count}' }).then(chat => chat.id)`);
  }
  await until("window.orion.chats.list().then(view => view.chats.every(chat => chat.status !== 'working'))");
  await preview();
  await click('#conversation-start-confirm:enabled');
  await until("document.querySelector('.open-conversations .page-note')?.textContent.includes('limit')");
  await shot('conversation-capacity');
  assert.equal(await js("document.querySelectorAll('[data-live-chat]').length"), MAX_OPEN_CHATS);
  const close = `${live(closeId)} button[aria-label^=Close]`;
  await click(close);
  await until("document.activeElement?.textContent === 'Cancel'");
  assert.match(await js("document.getElementById('close-conversation-text').textContent"), /empty conversation.*tabs will close/);
  await js('document.activeElement.click()');
  await until(`document.activeElement.matches('${close}')`);
  assert.equal((await view()).chats.length, MAX_OPEN_CHATS);
  await click(close);
  await click('#close-conversation-confirm:enabled');
  await until(`!document.querySelector('${live(closeId)}') && !document.querySelector('.open-conversations .page-note')`);
  assert.equal((await view()).chats.length, MAX_OPEN_CHATS - 1);
  await open(fourth);
  const available = await start(fourth);
  const after = await view();
  assert.equal(after.chats.length, MAX_OPEN_CHATS);
  assert.ok(!after.chats.some(chat => chat.settled));
  assert.equal(after.chats.find(chat => chat.id === available).directory, projectFolder);
  // Paste from an isolated DataTransfer, never the operating system clipboard.
  await js(`(() => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(['Check this file'], 'Review.txt', { type: 'text/plain' }));
    document.getElementById('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  })()`);
  await until("document.querySelector('.attachment-chip .attachment-name')?.textContent === 'Review.txt'");
  await preview();
  await click('#conversation-start-confirm:enabled');
  await until(`document.querySelector('${live(available)}')?.textContent.includes('Draft with files')`);
  assert.equal(await js(`!!document.querySelector('${live(available)} button[aria-label^=Close]')`), false);
  await open(first);
  assert.equal(await js("document.getElementById('input').value"), 'Pick this draft up later');
  await click('#history-toggle');
  await open(second);
  await until(`window.orion.browser.state().then(state => state.activeTabId === '${tab}')`);
  await click('#history-toggle');
  await open(available);
  await until("document.querySelector('.attachment-chip .attachment-name')?.textContent === 'Review.txt'");
  assert.equal(await js("document.getElementById('input').value"), '');
  // Even the explicit in-place reset consumes only the command. A staged
  // file was never submitted to the agent and is still the user's draft.
  await send('/new');
  await until(idle + " && !document.getElementById('input').value && !!document.querySelector('.attachment-chip')");
  assert.equal(await js("document.querySelector('.attachment-chip .attachment-name').textContent"), 'Review.txt');
  assert.equal(await selectedChat(), available);

  // The specialist uses one slot. Preview both choices with a real stopped
  // request, a folder, an open browser tab and an unsent text-only draft.
  await click('#bots-list [data-bot-id=b0b0b0b0] .chat-open');
  await until("document.querySelector('#bots-list [data-bot-id=b0b0b0b0].selected') && " + idle);
  const specialist = await selectedChat();
  const current = async () => (await view()).chats.find(chat => chat.id === specialist);
  await click('#attach');
  await click('#folder-pick:enabled');
  await until("document.querySelector('.folder-chip .folder-name')?.textContent === 'Smoke project'");
  const retained = await js("window.orion.browser.open('')");
  await send('Wait for cancellation');
  await waitForRequest();
  await until("document.getElementById('start-conversation').disabled");
  await click('#stop');
  await until(idle + " && !!document.querySelector('.continuing-chip button')");
  const previous = (await current()).conversationId;
  assert.ok(previous);
  const draft = 'Unsent specialist note';
  await fill('#input', draft);
  await click('#start-conversation');
  await until("document.activeElement?.textContent === 'Cancel' && document.querySelector('#conversation-start-confirm:disabled')");
  assert.match(await js("document.getElementById('conversation-start-text').textContent"), /open tabs stay here.*Smoke project.*earlier task.*draft/);
  await shotAcross('protected-specialist');
  await js('document.activeElement.click()');
  const newTask = async () => {
    await click('#chat-menu-toggle');
    await until("document.activeElement?.id === 'new-chat-task'");
    assert.equal(await js("!!document.querySelector('#new-conversation, #settle-chat')"), false);
    await click('#new-chat-task');
    await until("document.activeElement?.textContent === 'Cancel' && !!document.querySelector('#task-start-confirm:enabled')");
    assert.match(await js("document.getElementById('task-start-text').textContent"), /Messages, your draft, queued work and open tabs stay here.*Smoke project/);
  };
  await newTask();
  await shot('new-task-preview');
  await js('document.activeElement.click()');
  await until("document.activeElement?.id === 'chat-menu-toggle' && !!document.querySelector('.continuing-chip button')");
  assert.equal((await current()).conversationId, previous);
  await newTask();
  await click('#task-start-confirm');
  await until(idle + " && !document.querySelector('.continuing-chip')");
  assert.equal((await current()).conversationId, previous);
  assert.equal(await js("document.getElementById('input').value"), draft);
  assert.equal(await js("document.getElementById('messages').textContent.includes('Wait for cancellation')"), true);
  assert.equal((await browserState()).activeTabId, retained);
  await click('#start-conversation');
  await until("!!document.querySelector('#conversation-start-confirm:disabled')");
  assert.match(await js("document.getElementById('conversation-start-text').textContent"), /draft/);
  await js('document.activeElement.click()');
  await fill('#input', '');
  await click('#start-conversation');
  await until("!!document.querySelector('#conversation-start-confirm:enabled')");
  await js('document.activeElement.click()');
  assert.equal((await current()).conversationId, previous, 'cancel leaves the specialist conversation intact');
  await click('#start-conversation');
  await click('#conversation-start-confirm:enabled');
  await until(idle + " && !!document.querySelector('.landing #messages:empty')");
  assert.equal(await selectedChat(), specialist);
  assert.equal((await current()).conversationId, null);
  assert.equal((await current()).directory, projectFolder);
  assert.equal((await browserState()).activeTabId, retained);
  assert.ok(!(await view()).chats.some(chat => chat.settled), 'neither new action marks unrelated work Done');
  // The fixture uses app.exit directly. Release its active native browser
  // view first, as the app's normal quit path does.
  await js(`window.orion.browser.close('${retained}')`);
  await until("window.orion.browser.state().then(state => !state.tabs.length)");
}
