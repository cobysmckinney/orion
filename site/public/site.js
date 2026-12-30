import { detectOs, installCommand } from './install-command.js';

const NOTES = {
  windows: 'Run in PowerShell on Windows 10 or 11 (x64). Installing for everyone requires administrator access.',
  macos: 'Run in Terminal with Node.js 24 or newer. Adds the gizmo command.',
  linux: 'Run in a terminal with Node.js 24 or newer. Adds the gizmo command.',
};

const detected = detectOs(navigator);
const installer = document.querySelector('[data-install]');
const tabs = [...installer.querySelectorAll('[role=tab]')];
const panel = installer.querySelector('[role=tabpanel]');
const code = installer.querySelector('[data-command]');
const copy = installer.querySelector('[data-copy]');

function showOs(os) {
  const command = installCommand(os, location.origin);
  for (const tab of tabs) {
    const selected = tab.id === os;
    tab.tabIndex = selected ? 0 : -1;
    tab.setAttribute('aria-selected', String(selected));
    if (selected) panel.setAttribute('aria-labelledby', tab.id);
  }
  // Prefer a break before the script name to splitting the host on phones.
  const path = command.lastIndexOf('/');
  code.replaceChildren(command.slice(0, path), document.createElement('wbr'), command.slice(path));
  installer.querySelector('[data-note]').textContent = NOTES[os];
  for (const item of document.querySelectorAll('[data-os-only]')) item.hidden = !item.dataset.osOnly.split(' ').includes(os);
  showCopyResult();
}

for (const tab of tabs) tab.addEventListener('click', () => showOs(tab.id));
installer.querySelector('[role=tablist]').addEventListener('keydown', event => {
  const index = tabs.indexOf(event.target);
  const destination = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (index < 0 || !Number.isInteger(destination)) return;
  event.preventDefault();
  const next = tabs[(destination + tabs.length) % tabs.length];
  next.focus();
  showOs(next.id);
});

async function copyCommand(command) {
  try { await navigator.clipboard.writeText(command); return true; } catch { /* select it for manual copying */ }
  if (code.textContent !== command) return false;
  const selection = getSelection();
  selection.selectAllChildren(code);
  try {
    if (document.execCommand?.('copy')) { selection.removeAllRanges(); return true; }
  } catch { /* leave the text selected */ }
  return false;
}

let resetCopy;
function showCopyResult(result) {
  clearTimeout(resetCopy);
  copy.classList.toggle('copied', result === 'Copied');
  copy.querySelector('span').textContent = result ?? 'Copy';
  copy.setAttribute('aria-label', result ?? 'Copy the install command');
  if (result) resetCopy = setTimeout(showCopyResult, 2000);
}

copy.addEventListener('click', async () => {
  const command = code.textContent;
  const done = await copyCommand(command);
  if (code.textContent !== command) return;
  const shortcut = detected === 'macos' ? 'Press ⌘C' : 'Press Ctrl+C';
  showCopyResult(done ? 'Copied' : detected ? shortcut : 'Copy manually');
});
showOs(detected ?? 'windows');
installer.hidden = false;

// --- The film ----------------------------------------------------------------
// The link also works without JavaScript. Only load the MP4 after a click.
const watch = document.querySelector('.watch');
const dialog = document.querySelector('.film');
const film = dialog.querySelector('video');
const filmError = dialog.querySelector('[data-film-error]');
const tryInvoices = dialog.querySelector('.try-invoices');
watch.addEventListener('click', event => {
  if (!dialog.showModal || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  dialog.showModal();
  filmError.hidden = true;
  tryInvoices.hidden = true;
  film.src = watch.href;
  // A browser can require a second gesture on the native play control.
  film.play().catch(() => {});
});
film.addEventListener('error', () => { if (dialog.open) filmError.hidden = false; });
film.addEventListener('ended', () => { tryInvoices.hidden = false; });
tryInvoices.addEventListener('click', () => {
  dialog.close();
  runTask(document.querySelector('[data-scenario="invoices"]'));
});
dialog.querySelector('button').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => {
  if (event.target === dialog) dialog.close();
});
dialog.addEventListener('close', () => {
  film.pause();
  film.removeAttribute('src');
  film.load();
});

// Existing links to the old Security section should still reveal the answer.
function openPrivacyAnswer() {
  if (location.hash === '#trust') document.getElementById('trust').open = true;
}
addEventListener('hashchange', openPrivacyAnswer);
openPrivacyAnswer();

// --- The live demo ------------------------------------------------------------
const frame = document.querySelector('[data-frame]');
const demo = document.querySelector('[data-demo]');
const demoError = document.querySelector('[data-demo-error]');
const tasks = [...document.querySelectorAll('[data-scenario]')];

const markRunning = running => { for (const task of tasks) task.setAttribute('aria-pressed', String(task === running)); };
let demoLoaded = false, demoVisible = false, demoStarted = false;
let currentReplay, queuedReplay, startTimeout, nextRequestId = 0;
function wake() {
  if (!demoLoaded || !demoVisible || demoStarted) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // A short conversation fits a phone better than the four-column comparison.
  if (frame.clientWidth < 540) return runTask(tasks.find(task => task.dataset.scenario === 'schedule'));
  runTask(tasks[0], 'visible');
}
function runTask(task, type = 'run') {
  demoStarted = true;
  // Keep only the latest choice, coalescing double clicks on the same task.
  queuedReplay = currentReplay?.task === task ? null : { task, type };
  if (!demoLoaded) {
    demo.loading = 'eager';
    if (!demoError.hidden) {
      demoError.hidden = true;
      demo.hidden = false;
      demo.src = demo.src;
    }
    waitForLoad();
    return;
  }
  playPendingTask();
}
function playPendingTask() {
  // Reserve the driver before posting. A film click can arrive on either
  // side of the start acknowledgment, even while the buttons are disabled.
  if (!queuedReplay || currentReplay) return;
  if (!demo.contentWindow) return demoFailed();
  currentReplay = { ...queuedReplay, requestId: ++nextRequestId, accepted: false };
  queuedReplay = null;
  waitForStart();
  const { task, type, requestId } = currentReplay;
  demo.contentWindow.postMessage({
    source: 'edith-site', type, requestId, scenario: task.dataset.scenario,
  }, location.origin);
}
function waitForLoad() {
  clearTimeout(startTimeout);
  startTimeout = setTimeout(() => {
    // Keep the choice: a slow connection can still finish loading the frame.
    const choice = queuedReplay;
    demoFailed();
    queuedReplay = choice;
  }, 60_000);
}
function waitForStart() {
  // An iframe can fire load even for an error page or a missing script.
  clearTimeout(startTimeout);
  startTimeout = setTimeout(demoFailed, 10_000);
}
function demoFailed() {
  clearTimeout(startTimeout);
  currentReplay = queuedReplay = null;
  demoLoaded = false;
  demoStarted = true;
  demo.hidden = true;
  demoError.hidden = false;
  markRunning(null);
  for (const task of tasks) task.disabled = false;
}
function demoReady() {
  if (!demo.contentDocument) return demoFailed();
  if (demo.contentDocument.URL === 'about:blank') return;
  demoLoaded = true;
  demo.hidden = false;
  demoError.hidden = true;
  playPendingTask();
  wake();
}
demo.addEventListener('error', demoFailed);
demo.addEventListener('load', demoReady);
// The cached frame can finish before this deferred script arrives.
if (demo.contentDocument?.readyState === 'complete') demoReady();
new IntersectionObserver(([entry]) => {
  demoVisible = entry.isIntersecting;
  wake();
}).observe(frame);
for (const task of tasks) task.addEventListener('click', () => {
  runTask(task);
  frame.scrollIntoView({ block: 'nearest' });
});
addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== demo.contentWindow || event.data?.source !== 'edith-demo') return;
  const { type, requestId, scenario, busy } = event.data;
  if (type !== 'busy' || !currentReplay || requestId !== currentReplay.requestId || scenario !== currentReplay.task.dataset.scenario) return;
  if (busy === true) {
    clearTimeout(startTimeout);
    currentReplay.accepted = true;
    markRunning(currentReplay.task);
    for (const task of tasks) task.disabled = true;
  } else if (busy === false && currentReplay.accepted) {
    currentReplay = null;
    for (const task of tasks) task.disabled = false;
    playPendingTask();
  }
});
