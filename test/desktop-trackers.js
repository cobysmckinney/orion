// Run by desktop-smoke --trackers with an isolated home and fake provider.
// Only the native file pickers are replaced. The real bridge, tracker
// store and approval card handle the data.
import assert from 'node:assert/strict';
import { dialog } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { listTrackers, saveTracker, trackerPage } from '../src/trackers/store.js';

export async function checkTrackers({ fixture, js, fill, click, until, shot, shotAcross, send, idle }) {
  const input = join(fixture, 'Loans.csv'), output = join(fixture, 'Export.csv');
  const csv = 'Loan ID,Item,Team,Units,Status\nA,Adapter,Field,10,On loan\nB,Adapter,Field,5,On loan\nC,Cable,Studio,30,Returned\n';
  writeFileSync(input, csv);
  const choose = dialog.showOpenDialog, save = dialog.showSaveDialog;
  dialog.showOpenDialog = async (_, options) => {
    assert.deepEqual(options.filters[0].extensions, ['csv']);
    return { canceled: false, filePaths: [input] };
  };
  dialog.showSaveDialog = async (_, options) => {
    assert.match(options.title, /all 3 rows/);
    return { canceled: false, filePath: output };
  };

  const labeled = async (selector, name) => {
    const button = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(b => b.textContent.trim() === ' + JSON.stringify(name) + ')';
    await until('!!' + button);
    await js(button + '.click()');
  };
  const control = name => labeled('.trackers button:enabled', name);
  const submit = () => click('.tracker-dialog button[type=submit]:enabled');
  const noDialog = () => until("!document.querySelector('.tracker-dialog')");
  const open = async () => {
    await click('#bot-panel-toggle');
    await labeled('.bot-panel-tabs button', 'Library');
    await labeled('.bot-panel .bot-destination', 'Trackers');
    await until("!!document.querySelector('.trackers .page-actions')");
  };
  const total = "document.querySelector('.tracker-total')?.textContent";
  const status = '.tracker-dialog .field:last-child textarea';
  const noOverflow = async () => {
    assert.ok(await js("[...document.querySelectorAll('.bots-page,.trackers,.tracker-dialog')].every(node => node.scrollWidth <= node.clientWidth + 1)"));
  };
  const axe = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  await js(axe);
  const audit = async selector => {
    const failures = await js('axe.run(document.querySelector(' + JSON.stringify(selector) + '), { resultTypes: ["violations"] })'
      + '.then(r => r.violations.filter(v => ["serious","critical"].includes(v.impact)).map(v => [v.id, v.nodes.map(n => n.target)]))');
    assert.deepEqual(failures, []);
    await noOverflow();
  };
  try {
    await open();
    await control('Blank tracker');
    await until("document.activeElement?.matches('.tracker-dialog input')");
    await fill('.tracker-dialog input', 'Orders');
    await fill('.tracker-column input', 'Due date');
    await fill('.tracker-column select', 'date');
    await control('Add column');
    await fill('.tracker-column + .tracker-column input', 'Item');
    await audit('.tracker-dialog');
    await submit();
    await noDialog();
    await control('Add row');
    await fill('.tracker-dialog input[type=date]', '2027-02-26');
    await fill('.tracker-dialog textarea', 'Cable');
    await submit();
    await until("document.querySelector('.tracker-scroll tbody')?.textContent.includes('Cable')");
    await control('Review CSV');
    await until("document.querySelector('.tracker-dialog .tracker-scroll')?.textContent.includes('Returned')");
    assert.deepEqual(listTrackers().map(table => table.name), ['Orders']);
    await fill('.tracker-types select[aria-label="Type of Units"]', 'number');
    await audit('.tracker-dialog');
    await shot('tracker-review');
    await submit();
    await noDialog();
    await until(total + " === 'All rows · 3 of 3 rows'");
    const { tracker_id } = listTrackers().find(item => item.name === 'Loans');
    await fill('.tracker-pages select', '1');
    await until("!!document.querySelector('.tracker-pager')");
    await fill('.tracker-filters .field:first-child select', 'Status');
    await fill('.tracker-filters input', 'On loan');
    await fill('.tracker-filters .field:nth-child(3) select', 'Team');
    await fill('.tracker-filters .field:nth-child(4) select', 'Units');
    await control('Apply');
    await until(total + " === 'Status = \"On loan\" · 2 of 3 rows · 15 Units'");
    await click('[aria-label="Row pages"] button:last-child');
    await until("!!document.querySelector('[aria-label=\"Edit row 2\"]')");
    assert.deepEqual(await js("[...document.querySelectorAll('[aria-label=\"Group totals\"] tbody tr > *')].map(n => n.textContent)"), ['Field', '2', '15']);
    await audit('.trackers');
    await shotAcross('trackers', null, noOverflow);

    // Another chat changes B while the old row is open. The draft stays
    // intact, the underlying filtered results and totals refresh together.
    await click('[aria-label="Edit row 2"]');
    await until("!!document.querySelector('.tracker-dialog')");
    assert.equal(await js("document.querySelector('.tracker-dialog textarea').value"), 'B');
    await fill(status, 'Missing');
    await saveTracker({ tracker_id, action: 'edit', operation_id: 'other-chat', row_id: 2, version: 1,
      changes: [{ column: 'Status', value: 'Returned' }] });
    await submit();
    await until("document.querySelector('.tracker-dialog [role=alert]')?.textContent.includes('Conflict')");
    assert.equal(await js("document.querySelector('" + status + "').value"), 'Missing');
    assert.ok(await js("document.querySelector('.tracker-dialog button[type=submit]').disabled"));
    await control('See updated rows');
    await until(total + "?.includes('1 of 3 rows · 10 Units')");
    await control('Export all rows');
    await until("document.querySelector('.trackers')?.textContent.includes('Exported all 3 rows')");
    assert.equal(readFileSync(output, 'utf8').replaceAll('\r\n', '\n'), csv.replace('B,Adapter,Field,5,On loan', 'B,Adapter,Field,5,Returned'));
    await control('Undo edit #2');
    await control('Confirm undo');
    await until(total + "?.includes('2 of 3 rows · 15 Units')");
    await click('[aria-label="Edit row 2"]');
    await fill(status, 'Returned');
    await submit();
    await noDialog();
    await until(total + "?.includes('1 of 3 rows · 10 Units')");
    await control('Undo edit #2');
    await control('Confirm undo');
    await until(total + "?.includes('2 of 3 rows · 15 Units')");
    await click('#place-back');
    await until("!document.querySelector('.trackers') && !!document.querySelector('#input')");
    await send('Return fixture loan in ' + tracker_id);
    await until("document.querySelector('#prompt-label')?.innerText.includes('Returned')");
    assert.equal(await js("document.querySelector('#prompt-title').textContent"), 'Review this tracker change');
    assert.equal(await js("document.querySelector('#always')"), null);
    assert.equal(trackerPage({ tracker_id }).items[1].cells.at(-1), 'On loan');
    await shot('tracker-approval');
    await until("document.querySelector('#confirm')?.getAttribute('aria-disabled') === 'false'");
    await click('#confirm');
    await until("document.querySelector('#messages')?.innerText.includes('Return saved.') && " + idle);
    assert.equal(trackerPage({ tracker_id }).items[1].cells.at(-1), 'Returned');
    // A fresh visit must read back what the chat just changed.
    await open();
    await until("document.querySelector('.trackers .tracker-stack > .field select')?.options.length === 2");
    await fill('.trackers .tracker-stack > .field select', tracker_id);
    await until("document.querySelector('.tracker-rows tbody tr:nth-child(2) td:last-child')?.textContent === 'Returned'");
    assert.equal(await js("document.querySelector('.tracker-rows tbody tr:nth-child(2) .caption').textContent"), 'v6');
    assert.equal(readFileSync(input, 'utf8'), csv);
  } finally { dialog.showOpenDialog = choose; dialog.showSaveDialog = save; }
}
