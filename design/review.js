// npm run design:review. Capture only the isolated demo, never an installed
// copy or the screen. The self-contained review opens locally without Gizmo.
import { nativeTheme } from 'electron';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { runDemo } from '../test/helpers/demo-window.js';
import { SCENARIOS } from '../site/demo/scenarios.js';
import { populate, postBoard, browserExamples } from './sample-work.js';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const checkOnly = process.argv.includes('--check');

// Keep only the demo's original animated SVG faces live above each capture.
// Never serialize a message, a page, a whole window or arbitrary markup.
function takeFaces() {
  const root = document.querySelector('dialog[open]') || document;
  const faces = [];
  for (const face of root.querySelectorAll('svg.bot-avatar:not(.face-still)')) {
    const { x, y, width, height } = face.getBoundingClientRect();
    if (!width || x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight) continue;
    const front = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!face.contains(front) && !front?.contains(face)) continue;
    if (face.closest('.avatar-expressions [aria-pressed=false]')) continue;
    const position = `left:${100 * x / innerWidth}%;top:${100 * y / innerHeight}%;width:${100 * width / innerWidth}%`;
    faces.push(`<span style="${position}">${face.outerHTML}</span>`);
    face.style.visibility = 'hidden';
  }
  return faces.join('');
}

runDemo(async window => {
  const page = window.webContents;
  const js = code => page.executeJavaScript(code, true);
  const run = (fn, ...args) => js(`(${fn})(...${JSON.stringify(args)})`);
  const wait = async (selector, label) => {
    for (let i = 0; i < 160; i++) {
      const found = await run((query, text) => {
        const nodes = [...document.querySelectorAll(query)];
        return nodes.findIndex(node => node.checkVisibility({ visibilityProperty: true }) && (!text || node.textContent.trim() === text));
      }, selector, label);
      if (found >= 0) return found;
      await pause(50);
    }
    throw new Error(`Missing visible review control ${selector} ${label ?? ''}`);
  };
  const click = async (selector, label) => {
    const index = await wait(selector, label);
    await run((query, i) => document.querySelectorAll(query)[i].click(), selector, index);
  };
  const type = async (selector, value) => {
    const index = await wait(selector);
    await run((s, i, text) => {
      const input = document.querySelectorAll(s)[i];
      input.focus();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, selector, index, value);
  };
  const botSettings = async id => {
    const row = `#bots-list [data-bot-id="${id}"]`;
    await wait(row + ' .chat-open');
    await run(query => document.querySelector(query).focus(), row + ' .chat-open');
    await click(row + ' .chat-actions button');
    await click(row + ' [role=menuitem]', 'Bot settings');
    await wait('.bot-sections');
  };
  const scenes = [];
  const capture = async (id, name, description, selector) => {
    await wait(selector);
    if (!['invite', 'search', 'switch'].includes(id)) await js('document.activeElement?.blur()');
    if (await js("!!document.querySelector('.view-error, .load-error')")) throw new Error(`Could not load ${name}`);
    if (checkOnly) {
      console.log('Checked', name);
      return;
    }
    await pause(300);
    const faces = await run(takeFaces);
    const images = [];
    for (const theme of ['dark', 'light']) {
      nativeTheme.themeSource = theme;
      page.invalidate();
      await pause(250);
      await page.capturePage(); // A resized window can still show the previous surface.
      await pause(90);
      const image = await page.capturePage();
      if (image.isEmpty()) throw new Error(`Empty capture for ${name}`);
      images.push(`<img class="${theme}" src="data:image/png;base64,${image.toPNG().toString('base64')}" alt="${name} in ${theme} mode">`);
    }
    await js("document.querySelectorAll('svg.bot-avatar').forEach(face => face.style.removeProperty('visibility'))");
    scenes.push(`<template id="${id}" data-title="${name}" data-description="${description}">${images.join('')}${faces}</template>`);
    console.log('Captured', name);
  };

  // Never photograph a theme transition halfway through. Live expressions
  // in the output follow the reader's own motion preference.
  await page.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  window.setContentSize(1200, 820);
  await wait('#input:not(:disabled)');
  // The website demo accepts focus only after a trusted interaction.
  for (const type of ['rawKeyDown', 'keyUp']) {
    await page.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
  }
  const research = await run(populate);
  await wait(`[data-bot-id="${research}"] .chat-title`, 'Research');
  await capture('home', 'Gizmo', 'Start a request or catch up on scheduled work from the main chat.', '#welcome');
  await click(`[data-bot-id="${research}"] .chat-open`);
  await wait(`[data-bot-id="${research}"].selected`);
  await capture('research', 'Research', 'Each specialist keeps its own work, reports and drafts.', '#input:not(:disabled)');
  await type('#sidebar-search', 'Inbox');
  await capture('switch', 'Switch bots', 'Find a bot by name or instructions. Press Enter to open the first match.', '#bots-list .bot-item:only-child');
  await type('#sidebar-search', '');
  await botSettings(research);
  await capture('manage', 'Bot settings', 'Edit the research instructions or switch to this bot’s tasks, notebook, skills and memory.', '.bots-page .bot-editor textarea');
  await click('.bot-sections button', 'Tasks');
  await capture('tasks', 'Scheduled tasks', 'Review upcoming checks and pause individual tasks for Research.', '.bots-page [data-task-id]');
  await click('[data-task-id] .row-head');
  await capture('reports', 'Recent reports', 'Open a task to inspect what happened on previous runs.', '[data-task-id] .bot-run');
  await click('.bot-sections button', 'Computer');
  await capture('computer', 'Local computer', 'Separate folders and browser profiles still use the same operating system permissions.', '#bot-computer');
  await click('#place-back');
  await click('#settings');
  await capture('appearance', 'Settings', 'Preview a theme, adjust text size or choose whether avatars move.', '#setting-theme');
  await type('#settings-search', 'scheduled tasks');
  await capture('search', 'Find a setting', 'Search for scheduled tasks to find the switch that affects every bot.', '.settings-results button');
  await click('.settings-results button');
  await capture('defaults', 'Behavior', 'Pause all scheduled tasks or change how many requests can run at once.', '#settings-scheduling');
  await click('#settings-tab-permissions');
  await capture('rules', 'Rules', 'Review which actions Gizmo should allow, ask about or block.', '#settings-permissions');
  await click('#place-back');
  await click('#new-bot');
  await click('.bot-starters button', 'Briefing');
  await capture('create', 'Create a bot', 'Choose what to include in a daily brief and when it should run.', '#schedule-brief');
  await click('#place-back');
  await botSettings('main');
  await click('.custom-shape');
  await type('[aria-label="Width"]', 110);
  await type('[aria-label="Slant"]', 34);
  await capture('shape', 'Custom shape', 'Start from a preset and adjust its proportions. The preview shows how the bot moves.', '.look-dialog[open]');
  await click('.look-dialog .editor-actions .primary-button');
  await click('.custom-color');
  await type('.look-dialog .hex-input', '#5A78DE');
  await capture('color', 'Custom color', 'Choose a color on the wheel or enter a hex code.', '.color-wheel');
  await click('.look-dialog .editor-actions .primary-button');
  await click('#place-back');
  await wait('#input');
  await js("document.getElementById('input').focus()");
  await page.debugger.sendCommand('Input.insertText', { text: 'Compare the latest offers with @Inbox and @' });
  await capture('invite', 'Invite bots', 'Type @ to choose who can see this request and the board replies.', '#suggestions.bot-options');
  await type('#input', '');
  await js("document.getElementById('input').blur()");
  await run(postBoard);
  await capture('working', 'Working together', 'Watch the active bot and its helpers work. Reduced motion keeps their expressions still.', '.step-head .face-working');
  await js('window.a11yDemo.finishExample()');
  await click('button.work-summary');
  await capture('board', 'Bot board', 'Expand a reply to see the exchange. Research gives you one recommendation.', '.board-post');
  await click('button.work-summary');
  await click('#browser-toggle');
  await wait('#browser-panel .browser-empty');
  await run(browserExamples, false);
  await capture('browser', 'Bot browser', 'The header shows which bot owns the tabs and whether it has a separate profile.', '.browser-empty-bookmarks');
  await click('#browser-library-toggle');
  await capture('bookmarks', 'Bookmarks', 'Search every saved page by title, site or note. Filter by folder or see what your bots saved.', '.browser-bookmark-filter');
  await click('#browser-library-page');
  await run(browserExamples, true);
  await click('#browser-library-toggle');
  await wait('#browser-attention');
  await capture('tabs', 'Browser handoff', 'Find the tab waiting for you, take over, then hand it back to Research.', '#browser-library .browser-rows');
  await click('#browser-toggle');
  await click('[data-bot-id=main] .chat-open');
  await wait('[data-bot-id=main].selected');
  const cleanup = SCENARIOS.find(item => item.id === 'cleanup');
  await run(async request => {
    const api = window.orion.chats;
    await api.submit((await api.list()).activeChatId, request);
  }, cleanup.request);
  await capture('approval', 'Approval', 'Check the affected files, whether deletion can be undone and the exact command.', '#approval-effect');
  await click('#nav-review');
  await capture('review', 'Needs review', 'Return to the request waiting for your decision.', '.review-wait button');
  await click('#nav-apps');
  await capture('apps', 'Apps & skills', 'Choose a bot before turning on a skill. Connected apps are shared.', '.optional-skill input:enabled');

  const style = source('../src/desktop/style.css').match(/\/\* Bot expressions\.[\s\S]*?(?=\.avatar-error \{)/)?.[0];
  if (!style) throw new Error('The bot expressions could not be found.');
  const template = source('review.html');
  if (!template.includes('/* EXPRESSIONS */') || !template.includes('<!-- SCENES -->')) {
    throw new Error('The review template needs placeholders for the bot expressions and gallery scenes.');
  }
  if (checkOnly) return;
  const html = template.replace('/* EXPRESSIONS */', () => style).replace('<!-- SCENES -->', () => scenes.join('\n'));
  const file = join(mkdtempSync(join(tmpdir(), 'gizmo-review-')), 'Gizmo.html');
  writeFileSync(file, html, { flag: 'wx' });
  console.log('Gizmo review saved to', file);
});
