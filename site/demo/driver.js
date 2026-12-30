// Lets the host page drive the demo: it types a scenario's request into the
// real composer and sends it, as a person would. Messages come from the
// same-origin page that embeds the demo:
//   { source: 'edith-site', type: 'run', scenario: '<id>', requestId }
//   { source: 'edith-site', type: 'visible', requestId }   (autoplays once)
// The demo echoes the request id and scenario when it starts and finishes
// typing. A previous example can keep running or wait for an answer.
import { SCENARIOS } from './scenarios.js';

const TYPE_MS = 16;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, timeoutMs = 8000) {
  for (const start = Date.now(); Date.now() - start < timeoutMs; await pause(50)) if (check()) return true;
  return false;
}

function setValue(field, value) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

// The splash has gone and the composer can take a message.
const composerReady = () => {
  const input = document.getElementById('input');
  return input && !input.disabled && !document.querySelector('.splash');
};

export function startDriver() {
  let running = false;
  let autoplayed = false;

  async function run(id, requestId) {
    const scenario = SCENARIOS.find(item => item.id === id);
    if (!scenario || running) return;
    const report = () => window.parent.postMessage({
      source: 'edith-demo', type: 'busy', busy: running, scenario: id, requestId,
    }, window.location.origin);
    running = true; report();
    try {
      if (!await until(() => document.querySelector('.app-shell') && !document.querySelector('.splash, dialog[open]'))) return;
      // Keep earlier examples and drafts available in History. The sample
      // request belongs to Gizmo even when a visitor has opened a bot.
      const current = document.getElementById('input');
      const chatId = document.querySelector('[data-bot-id=main].selected')?.dataset.chatId;
      const chats = window.orion.chats;
      // A second example can start after Enter but before the first reply
      // renders. Don't send the example as an update to the running task.
      if (!current || current.disabled || current.value || document.querySelector('#messages .turn') ||
          !chatId || (await chats.taskState(chatId)).taskId) {
        const { id } = await chats.create();
        if (!await until(() => composerReady() && document.querySelector(`[data-chat-id="${id}"].selected`))) return;
      }
      const input = document.getElementById('input');
      let typed = '';
      while (typed !== scenario.request) {
        if (!input.isConnected || input.disabled || input.value !== typed) return;
        typed = scenario.request.slice(0, typed.length + 2);
        setValue(input, typed);
        await pause(TYPE_MS);
      }
      await pause(250);
      if (!input.isConnected || input.disabled || input.value !== typed) return;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    } finally {
      running = false;
      report();
    }
  }

  window.addEventListener('message', event => {
    if (event.origin !== window.location.origin || event.source !== window.parent || event.data?.source !== 'edith-site') return;
    const { type, scenario, requestId } = event.data;
    if (type === 'run') run(String(scenario), requestId);
    if (type === 'visible' && !autoplayed) { autoplayed = true; run(SCENARIOS[0].id, requestId); }
  });
}
