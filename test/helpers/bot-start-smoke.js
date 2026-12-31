// A bot's starting tools (#1626) and a system folder left from an earlier
// version (#1627), in the real window. bot: the bot under test, which keeps
// everything else it had.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { dirname } from 'node:path';

export async function checkBotStart({ js, until, click, open, back, shot, bot, dialog, chatId }) {
  const { findJob, addJob, removeJob, updateJobs } = await import('../../src/schedule.js');
  const { tasksOf } = await import('../../src/bots.js');
  const { systemFolderLabel } = await import('../../src/start-folder.js');
  const { windowsSystemTool } = await import('../../src/windows-system.js');
  const system = process.platform === 'win32' ? dirname(windowsSystemTool('reg.exe')) : '/';
  const change = fields => updateJobs(jobs => jobs.map(job => job.id === bot.id ? { ...job, ...fields } : job));
  const before = findJob(bot.id);
  const text = selector => js(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);

  await open('Bot settings');
  const tab = "[...document.querySelectorAll('.bot-sections button')].find(button => button.textContent === 'Starting tools')";
  await until(`!!${tab}`);
  await js(`${tab}.click()`);
  const documents = '#starting-tool-documents';
  await until(`!!document.querySelector('${documents}')?.offsetWidth`);
  assert.equal(await js("[...document.querySelectorAll('#bot-starting-tools input')].some(input => input.checked)"), false, 'off by default');
  await js(`document.querySelector('${documents}').click()`);
  await until(`document.querySelector('${documents}').checked`);
  assert.deepEqual(findJob(bot.id).starting_tools, ['documents']);
  assert.match(await text('#bot-starting-tools'), /Your choices add about [\d,.\s]+ tokens to every request/);
  await shot('bot-starting-tools');
  await js(`document.querySelector('${documents}').click()`);
  await until(`!document.querySelector('${documents}').checked`);
  assert.deepEqual(findJob(bot.id), before);
  await back();

  // Its separate folder would lead back to a system folder.
  change({ computer: { ...before.computer, original: system } });
  await open('Folder and browser profile');
  await until("!!document.querySelector('#bot-own-folder')?.offsetWidth");
  await click('#bot-own-folder');
  await until("!!document.querySelector('#bot-system-folder')");
  // Opening the page loads the bot again. A choice made before that answer
  // was for the old folder, so the page asks to review it first.
  await js("[...document.querySelectorAll('#bot-computer button')].find(button => button.textContent === 'Review updated choices')?.click()");
  await until("!!document.querySelector('#bot-computer .primary-button')");
  assert.equal(await js("document.querySelector('#bot-computer .primary-button').disabled"), true, 'waits for a yes');
  await click('#bot-system-folder');
  await until("!document.querySelector('#bot-computer .primary-button').disabled");
  await shot('bot-system-folder-choice');
  await click('#bot-computer .use-home-folder');
  await until("!document.querySelector('#bot-system-folder')");
  assert.deepEqual(findJob(bot.id), { ...before, computer: { ...before.computer, original: homedir() } });
  change({ computer: before.computer });
  await back();

  // The bot works there already, and its tasks with it.
  const task = addJob({ botId: bot.id, name: 'Folder check', schedule: '0 9 * * 1', prompt: 'Use the fixture.' });
  updateJobs(jobs => jobs.map(job => job.id === bot.id ? { ...job, workspace: system, computer: { ...job.computer, original: system, ownFolder: false } }
    : job.ownerBotId === bot.id ? { ...job, workspace: system } : job));
  await open('Bot settings');
  await until("!!document.querySelector('.folder-notice')?.offsetWidth");
  assert.ok((await text('.folder-notice')).includes(systemFolderLabel(system)));
  await shot('bot-system-folder');
  await click('.folder-notice .use-home-folder');
  await until("!document.querySelector('.folder-notice')");
  assert.deepEqual([findJob(bot.id).workspace, findJob(task.id).workspace], [homedir(), homedir()]);
  removeJob(task.id);
  // Back to its separate folder through the app, so its open chat moves too.
  const taskIds = [...tasksOf(bot.id), ...(before.schedule ? [before] : [])].map(item => item.id);
  await js(`window.orion.bots.view().then(({ bots }) => {
    const { locations } = bots.find(item => item.id === ${JSON.stringify(bot.id)});
    return window.orion.bots.action(${JSON.stringify(bot.id)}, 'computer', { ...${JSON.stringify(bot.computer)}, revision: locations.revision,
      taskIds: ${JSON.stringify(taskIds)}, waitForDownloads: false, request: crypto.randomUUID() });
  }).then(() => true)`);
  assert.equal(findJob(bot.id).workspace, before.workspace);
  change({ computer: before.computer });
  await back();

  // Picking one for a chat asks first. Cancel changes nothing.
  const { showOpenDialog, showMessageBox } = dialog;
  const asked = [];
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [system] });
  dialog.showMessageBox = async (_window, question) => { asked.push(question.message); return { response: 0 }; };
  try { assert.notEqual(await js(`window.orion.chats.pickDirectory(${JSON.stringify(chatId)})`), system); }
  finally { Object.assign(dialog, { showOpenDialog, showMessageBox }); }
  assert.deepEqual(asked, [`Work in ${system}?`]);
}
