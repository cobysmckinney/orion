// Unsaved text and keyboard focus in the skill, workflow, plan, teaching,
// tracker and inbox check editors (#1559, #1578, #1573). Part of
// npm run test:a11y; npm run test:a11y -- --editors runs only this.
//
// The built renderer runs in the demo's page. Its bridge is replaced by data
// held here, so a list can reload, a save be refused or a run end at will.
import assert from 'node:assert/strict';

// Runs in the page. Every list the editors read comes from `state`.
function installFixture() {
  const saved = [];
  const stub = (host, methods) => {
    for (const [name, method] of Object.entries(methods)) {
      saved.push([host, name, host[name]]);
      host[name] = method;
    }
  };
  const state = { decisions: [], edits: [], attempts: 0, held: null, steps: 0, tasks: [], refuse: '', suggestions: [], revision: 1, cells: ['Cable', 'Open'] };
  const refusal = () => { if (state.refuse) throw new Error(state.refuse); };
  // Long enough for the browser to take focus off a control it disabled.
  const slowly = async () => { await new Promise(done => setTimeout(done, 60)); await state.held; refusal(); };
  state.hold = () => { const { promise, resolve } = Promise.withResolvers(); state.held = promise; state.release = () => { state.held = null; resolve(); }; };
  const suggestion = id => ({ id, kind: 'skill', mode: 'update', name: 'steps-' + id, title: 'Steps ' + id, reason: '',
    preview: 'Suggested steps', diff: '+ Suggested steps', revision: 'a', editable: true });
  state.suggest = ids => { state.suggestions = ids.map(suggestion); };
  // A memory update whose original is gone: its date and Replace are off.
  state.suggestMemory = () => state.suggestions.push({ id: 'memory', kind: 'memory', name: 'new-address', title: 'New address', preview: 'Use the new address',
    replaces: 'old-address', previous: null, stale: true, revision: 'a', validThrough: '' });
  const orion = window.orion;
  const skills = orion.skills;
  stub(orion, {
    skills: async id => [...(await skills(id)).filter(skill => skill.builtIn), ...(state.noSkill ? [] : [{ name: 'weekly-report',
      title: 'Weekly report', description: 'Weekly report', content: 'Saved steps', learned: { version: 1, origin: 'user' } }])],
    createScheduledTask: async task => { state.tasks.push(task); await slowly(); return orion.schedule(); },
  });
  stub(orion.learning, {
    view: async () => ({ mode: 'review', suggestions: state.suggestions.map(item => ({ ...item })), memorySuggestions: [], archived: [], skillWarnings: [] }),
    source: async () => ({ text: 'Saved steps', version: 1, revision: 'r1' }),
    edit: async (...args) => { state.attempts++; await slowly(); state.edits.push(args); },
    decide: async (bot, id, decision, text, revision) => {
      await slowly();
      state.decisions.push([id, decision, text, revision]);
      state.suggestions = state.suggestions.filter(item => item.id !== id);
      return {};
    },
  });
  const table = () => ({ tracker_id: 't1', name: 'Loans', revision: 'v' + state.revision, columns: [{ name: 'Item', type: 'text' }, { name: 'Status', type: 'text' }],
    rows: [{ row_id: 1, version: state.revision, cells: state.cells }], start: 1, row_count: 1, total_rows: 1,
    undo: state.revision > 1 ? { action: 'edit', row_id: 1 } : null });
  stub(orion.trackers, {
    list: async () => [{ tracker_id: 't1', name: 'Loans' }],
    read: async () => table(),
    exportCsv: async () => { await slowly(); return { row_count: 1, path: 'Export.csv' }; },
    change: async (bot, change) => {
      await slowly();
      state.revision += change.action === 'undo' ? -1 : 1;
      return { action: change.action, row_id: 1 };
    },
  });
  const duties = duty => [{ groupId: 'g', botId: 'aaaaaaaa', handle: 'orders', duty }];
  stub(orion.chats, {
    workflow: async chatId => ({ owner: (await orion.chats.list()).chats.find(chat => chat.id === chatId)?.botId ?? null, canSaveSkill: true, original: { instructions: 'Check orders' },
      fields: Object.fromEntries(['name', 'purpose', 'trigger', 'inputs', 'variables', 'procedure', 'output', 'verify', 'accounts', 'approvals', 'failure']
        .map(key => [key, 'Text'])),
      procedure: { name: 'Orders', source: '2026-12-01T10:00:00.000Z', earlier: '2026-11-01T10:00:00.000Z', owners: duties('Compare totals'),
        procedure: { trigger: 'orders', inputs: 'Files', output: 'Table', verify: 'Totals', failure: 'Ask' } } }),
    prepareWorkflow: async () => ({ instructions: '# Orders\n\nCheck totals.' }),
  });
  const id = n => `0000000${n}-0000-4000-8000-000000000000`;
  const teaching = (phase = 'teaching') => window.a11yDemo.deliver({ type: 'browser-state', view: { chatId: state.chatId, activeTabId: 't1',
    tabs: [{ id: 't1', title: 'Reports', url: 'https://reports.example.invalid/',
      takenOver: { since: 1, id: id(1), teaching: { id: id(2), phase, count: state.steps } } }] } });
  state.teach = teaching;
  stub(orion.browser, {
    confirmTeachingStep: async (tab, session, count, step) => { await slowly(); state.steps = count + 1; teaching(step.kind === 'signin' ? 'signin' : 'teaching'); },
    teachingAction: async (tab, session, action) => {
      await slowly();
      teaching(action === 'review' ? 'review' : 'teaching');
      return { name: '', purpose: '', steps: ['One', 'Two', 'Three'].map(text => ({ kind: 'step', text })) };
    },
    previewTeaching: async () => { await slowly(); return { previewId: 'p', instructions: '# Preview' }; },
  });
  stub(orion.events, { source: async () => ({ choice: 'inbox', label: 'dev@example.org', workspace: 'Work' }) });
  state.restore = () => {
    for (const [host, name, method] of saved.reverse()) host[name] = method;
    window.a11yDemo.deliver({ type: 'schedule-changed' });
  };
  window.a11yEditors = state;
}

export async function checkEditors({ window, js, until: wait, press, click, nextPaint, botAction, selectBotTab, failures }) {
  const quote = JSON.stringify;
  // Everything here is local, so a state that takes three seconds is not coming.
  const until = (code, what = code) => wait(code, what, 120);
  const state = 'window.a11yEditors';
  const text = value => window.webContents.insertText(value);
  const focus = selector => js(`document.querySelector(${quote(selector)}).focus(); true`);
  const button = (label, scope) => `[...document.querySelectorAll(${quote(scope + ' button')})].find(item => (item.getAttribute('aria-label') ?? item.textContent).trim() === ${quote(label)})`;
  // As the keyboard does it: focus the control, then Space.
  const use = async (label, scope) => {
    await until(`!!${button(label, scope)} && !${button(label, scope)}.disabled`, label);
    await js(`${button(label, scope)}.focus(); true`);
    await press(' ', 32);
  };
  const enter = async () => {
    const event = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...event });
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  // Enter held down: one press, then what the keyboard repeats.
  const holdEnter = async repeats => {
    const event = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    for (let count = 0; count <= repeats; count++) {
      await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', autoRepeat: count > 0, ...event });
      await nextPaint();
    }
    await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };
  const rewrite = async (selector, value) => {
    await until(`!!document.querySelector(${quote(selector)})`, selector);
    await js(`document.querySelector(${quote(selector)}).focus(); document.querySelector(${quote(selector)}).select(); true`);
    await text(value);
  };
  const choose = (selector, value) => js(`(() => { const select = document.querySelector(${quote(selector)});
    select.value = ${quote(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const value = selector => js(`document.querySelector(${quote(selector)})?.value ?? null`);
  const reload = () => js("a11yDemo.deliver({ type: 'schedule-changed' }); true");
  const focused = (condition, what) => until(`document.activeElement !== document.body && (${condition})`, what);
  const deliver = event => js(`a11yDemo.deliver({ chatId: ${state}.chatId, ...${quote(event)} }); true`);
  const closeDialogs = async () => {
    for (let tries = 0; tries < 4 && await js("!!document.querySelector('dialog[open]')"); tries++) { await press('Escape', 27); await nextPaint(); }
  };
  async function scenario(name, check) {
    try { await check(); console.log(`checked: ${name}`); }
    catch (error) {
      failures.push(`${name}: ${error.message}`);
      if (process.env.A11Y_TRACE) console.log(name, await js("document.activeElement.outerHTML.slice(0, 200) + ' | ' + (document.querySelector('dialog[open]') ?? document.querySelector('.workspace') ?? document.body).innerText.slice(0, 900)"));
      await js(`${state}.refuse = ''; true`);
      await closeDialogs();
    }
  }
  const search = async query => { await rewrite('[aria-label="Search skills"]', query); await nextPaint(); };
  const clearSearch = async () => { await focus('[aria-label="Search skills"]'); await js("document.activeElement.select(); true"); await press('Backspace', 8); await nextPaint(); };
  const suggested = id => `textarea[aria-label="Edit the suggestion for steps-${id}"]`;
  const learning = 'main[aria-label=Skills]';
  const skillRow = '[data-skill-name=weekly-report]';
  const skillText = 'textarea[aria-label="Edit the skill weekly-report"]';
  const openSkills = async ids => {
    await js(`${state}.suggest(${quote(ids)}); true`);
    await botAction('main', 'Skills');
    await reload();
    await until(`!!document.querySelector('${skillRow}') && document.querySelectorAll('[aria-label^="Reject Steps"], [aria-label^="Edit the suggestion for steps-"]').length === ${ids.length}`, 'the skills load');
  };
  const editSuggestion = async (id, value) => {
    await js(`[...document.querySelectorAll('.row')].find(row => row.textContent.includes('steps-${id}')).querySelectorAll('.row-actions button')[1].click()`);
    await rewrite(suggested(id), value);
  };

  // A hidden page moves focus from scripts only once it has had a real key.
  await press('Tab');
  await nextPaint();
  await js(`(${installFixture})(); true`);
  await js(`orion.chats.list().then(view => { ${state}.chatId = view.activeChatId; })`);
  try {
    await scenario('suggestion draft: searching and reloading', async () => {
      await openSkills(['1', '2', '3']);
      await editSuggestion('1', 'My own steps');
      await search('nothing');
      assert.equal(await value(suggested('1')), null, 'suggestions step aside for a search');
      await clearSearch();
      await until(`document.querySelector(${quote(suggested('1'))})?.value === 'My own steps'`, 'the text is back after the search');
      await js(`${state}.suggestions[0].stale = true; true`);
      await reload();
      await until("document.querySelector('.skill-editor [role=alert]')?.textContent.includes('Copy any text')", 'the reason is announced');
      assert.equal(await value(suggested('1')), 'My own steps');
      assert.equal(await js(`document.querySelector(${quote(suggested('1'))}).readOnly && ${button('Approve edited', learning)}.disabled`), true);
      await use('Reject Steps 1', learning);
      await until(`!document.querySelector(${quote(suggested('1'))})`, 'Reject closes the editor');
      await focused("document.activeElement.matches('.row-head') && document.activeElement.textContent.includes('steps-2')", 'focus after rejecting an edited suggestion');
      await openSkills(['1']);
      assert.equal(await js(`!!${button('Approve Steps 1', learning)} && !document.querySelector('${learning} textarea')`), true, 'Reject cleared the draft');
      await editSuggestion('1', 'Dropped');
      await use('Cancel', learning);
      await js(`${button('Edit, then approve', learning)}.click()`);
      await until(`document.querySelector(${quote(suggested('1'))})?.value === 'Suggested steps'`, 'Cancel cleared the draft');
      await use('Cancel', learning);
    });
    await scenario('suggestions: rejecting keeps focus', async () => {
      await openSkills(['1', '2', '3']);
      for (const [id, next] of [['1', "document.activeElement.matches('.row-head') && document.activeElement.textContent.includes('steps-2')"],
        ['3', "document.activeElement.matches('.row-head') && document.activeElement.textContent.includes('steps-2')"],
        ['2', "document.activeElement.matches('.row-head')"]]) {
        await use('Reject Steps ' + id, learning);
        await until(`!${button('Reject Steps ' + id, learning)}`, 'the suggestion leaves');
        await focused(next, `focus after rejecting ${id}`);
      }
    });
    await scenario('suggestions: rejecting goes to an out-of-date memory update', async () => {
      await openSkills(['1']);
      await js(`${state}.suggestMemory(); true`);
      await reload();
      await until("!!document.querySelector('.memory-comparison input:disabled')", 'the memory update is out of date');
      await use('Reject Steps 1', learning);
      await until(`!${button('Reject Steps 1', learning)}`, 'the suggestion leaves');
      await focused("document.activeElement.matches('.memory-comparison')", 'focus goes to the row, not to its Reject');
      await holdEnter(2);
      assert.equal(await js(`${state}.suggestions.length`), 1, 'a held Enter rejects nothing more');
    });
    await scenario('suggestion decided elsewhere: focus follows the text', async () => {
      await openSkills(['1', '4', '5']);
      await editSuggestion('1', 'Text to keep');
      await js(`${state}.suggestions.shift(); true`);
      await reload();
      await focused("document.activeElement.getAttribute('aria-label') === 'Unsaved text for steps-1'", 'focus goes to the text to copy');
      await use('Discard text', learning);
      await until("!document.querySelector('textarea[aria-label^=\"Unsaved text\"]')", 'the text is discarded');
      await focused("document.activeElement.matches('.row-head, .row')", 'focus goes to the next row');
      await editSuggestion('4', 'Suggested steps');
      await js(`${state}.suggestions.shift(); true`);
      await reload();
      await until(`!document.querySelector(${quote(suggested('4'))})`, 'an unchanged editor leaves with its suggestion');
      await focused("document.activeElement.matches('.row-head') && document.activeElement.textContent.includes('steps-5')", 'focus goes to the row in its place');
    });
    await scenario('suggestion decided elsewhere', async () => {
      await openSkills(['1', '2']);
      await editSuggestion('1', 'Text to keep');
      await js(`${state}.suggestions.shift(); true`);
      await reload();
      await until("document.querySelector('textarea[aria-label=\"Unsaved text for steps-1\"]')?.value === 'Text to keep'", 'the text can still be copied');
      await use('Discard text', learning);
      await until("!document.querySelector('textarea[aria-label^=\"Unsaved text\"]')", 'the text is discarded');
      await editSuggestion('2', 'Approved text');
      await use('Approve edited', learning);
      await until(`${state}.decisions.at(-1)[2] === 'Approved text'`, 'the edited text is approved');
      await until("!document.querySelector('textarea')", 'nothing is left of the draft');
    });
    await scenario('skill draft: collapsing, searching and saving', async () => {
      await openSkills([]);
      const toggle = () => js(`document.querySelector('${skillRow} .row-head').click()`);
      await toggle();
      await use('Edit', skillRow);
      await rewrite(skillText, 'My edit');
      await toggle();
      await until(`!document.querySelector(${quote(skillText)})`, 'the row closes');
      await toggle();
      await until(`document.querySelector(${quote(skillText)})?.value === 'My edit'`, 'the edit is there when the row opens again');
      await search('nothing');
      await clearSearch();
      await until(`document.querySelector(${quote(skillText)})?.value === 'My edit'`, 'the edit is there after a search');
      await js(`${state}.refuse = 'Sample refusal'; true`);
      await use('Save as new version', skillRow);
      await until(`document.querySelector('${skillRow} [role=alert]')?.textContent === 'Sample refusal'`, 'the refusal is announced');
      await focused(`document.activeElement === ${button('Save as new version', skillRow)}`, 'focus returns to Save');
      await js(`${state}.refuse = ''; true`);
      await use('Save as new version', skillRow);
      await until(`!document.querySelector(${quote(skillText)})`, 'the editor closes');
      assert.deepEqual(await js(`${state}.edits.at(-1)`), [null, 'weekly-report', 'My edit', 1, 'r1']);
      await use('Edit', skillRow);
      await until(`document.querySelector(${quote(skillText)})?.value === 'Saved steps'`, 'Save cleared the draft');
      await rewrite(skillText, 'Dropped');
      await use('Cancel', skillRow);
      await use('Edit', skillRow);
      await until(`document.querySelector(${quote(skillText)})?.value === 'Saved steps'`, 'Cancel cleared the draft');
      await rewrite(skillText, 'Left behind');
      await js(`${state}.noSkill = true; true`);
      await reload();
      await until("document.querySelector('textarea[aria-label=\"Unsaved text for weekly-report\"]')?.value === 'Left behind'", 'a skill that left the library keeps its unsaved text');
      await js(`${state}.noSkill = false; true`);
      await reload();
      await until(`!!${button('Cancel', skillRow)}`, 'the skill returns with its edit');
      await use('Cancel', skillRow);
      await focused(`document.activeElement === document.querySelector('${skillRow} .row-head')`, 'Cancel goes to the row');
    });
    await scenario('skill draft: collapsing during a save', async () => {
      await openSkills([]);
      const toggle = () => js(`document.querySelector('${skillRow} .row-head').click()`);
      if (!await js(`!!${button('Edit', skillRow)}`)) await toggle();
      await use('Edit', skillRow);
      await rewrite(skillText, 'Saved once');
      await js(`${state}.attempts = 0; ${state}.refuse = 'Sample refusal'; ${state}.hold(); true`);
      try {
        await use('Save as new version', skillRow);
        await toggle();
        await until(`!document.querySelector(${quote(skillText)})`, 'the row closes during the save');
        await toggle();
        await until(`!!document.querySelector(${quote(skillText)})`, 'the row opens again');
        assert.equal(await js(`document.querySelector(${quote(skillText)}).disabled && ${button('Save as new version', skillRow)}.disabled`), true, 'no second save can start');
        assert.equal(await js(`${state}.attempts`), 1);
        await toggle();
      } finally { await js(`${state}.release(); true`); }
      await new Promise(done => setTimeout(done, 150));
      await toggle();
      await until(`document.querySelector('${skillRow} [role=alert]')?.textContent === 'Sample refusal'`, 'the refusal is shown when the row opens');
      assert.equal(await value(skillText), 'Saved once');
      await js(`${state}.refuse = ''; true`);
      await use('Save as new version', skillRow);
      await until(`!document.querySelector(${quote(skillText)})`, 'the save goes through');
      await focused(`document.activeElement === document.querySelector('${skillRow} .row-head')`, 'a finished save goes to the row');
    });
    await scenario('drafts: another page and back', async () => {
      await openSkills(['1']);
      await editSuggestion('1', 'Half a correction');
      await click('#place-back');
      await until("!!document.getElementById('input')", 'the chat');
      await openSkills(['1']);
      await until(`document.querySelector(${quote(suggested('1'))})?.value === 'Half a correction'`, 'the edit is there on return');
      assert.equal(await js("document.activeElement.matches('.skill-editor textarea')"), false, 'returning takes no focus');
      await use('Cancel', learning);
      await js(`${button('Edit, then approve', learning)}.click()`);
      await until(`!!document.querySelector(${quote(suggested('1'))})`, 'an editor opens');
      await click('#place-back');
      await until("!!document.getElementById('input')", 'the chat again');
      await openSkills(['1']);
      assert.equal(await value(suggested('1')), null, 'an editor without changes is not kept');
    });
    await scenario('skill draft: another bot', async () => {
      await js(`${state}.suggest([]); document.getElementById('nav-apps').click()`);
      const pick = async index => {
        await click('.skill-bot-trigger');
        await until("document.querySelectorAll('.skill-bot-picker [role=menuitemradio]').length > 1", 'the bots are listed');
        await js(`document.querySelectorAll('.skill-bot-picker [role=menuitemradio]')[${index}].click()`);
        await until(`!document.querySelector('.skill-bot-picker [role=menuitemradio]') && !!document.querySelector('${skillRow}')`, 'the other bot’s skills load');
        await nextPaint();
      };
      await pick(0);
      await js(`document.querySelector('${skillRow} .row-head').click()`);
      await use('Edit', skillRow);
      await rewrite(skillText, 'Only for the first bot');
      await pick(1);
      assert.equal(await js("document.querySelector('.skill-library').textContent.includes('Only for the first bot') || !!document.querySelector('.skill-library textarea')"), false,
        'another bot shows no draft');
      await js(`document.querySelector('${skillRow} .row-head').click()`);
      await until(`!!${button('Edit', skillRow)}`, 'the same skill opens without an edit');
      await pick(0);
      await until(`document.querySelector(${quote(skillText)})?.value === 'Only for the first bot'`, 'the first bot keeps its draft');
      await use('Cancel', skillRow);
      await closeDialogs();
    });
    await scenario('tracker: a refused save and undo keep focus', async () => {
      await botAction('main', 'Bot settings');
      await selectBotTab('Trackers');
      const dialog = '.tracker-dialog';
      await use('Edit row 1', '.trackers');
      await rewrite(dialog + ' textarea', 'Adapter');
      await js(`${state}.refuse = 'Sample refusal'; true`);
      await use('Save row', dialog);
      await until(`document.querySelector('${dialog} [role=alert]')?.textContent === 'Sample refusal'`, 'the refusal is announced');
      await focused(`document.activeElement === ${button('Save row', dialog)}`, 'focus returns to Save row');
      // Someone who has gone on to another field stays there.
      await use('Save row', dialog);
      await until(`document.querySelector('${dialog} form').getAttribute('aria-busy') === 'true'`, 'saving again');
      await js("document.body.tabIndex = -1; const probe = document.createElement('button'); probe.id = 'a11y-probe'; document.querySelector('.tracker-dialog').append(probe); probe.focus(); true");
      await until(`document.querySelector('${dialog} form').getAttribute('aria-busy') === 'false'`, 'refused again');
      await nextPaint();
      assert.equal(await js('document.activeElement.id'), 'a11y-probe', 'a refusal leaves focus where the user went');
      await js("document.getElementById('a11y-probe').remove(); document.body.removeAttribute('tabindex'); true");
      await js(`${state}.refuse = 'Conflict. This row changed.'; true`);
      await use('Save row', dialog);
      await focused(`document.activeElement === ${button('See updated rows', dialog)}`, 'a conflict moves on to the button that still works');
      await js(`${state}.refuse = ''; true`);
      await press('Escape', 27);
      for (const count of [2, 3]) {
        await use('Edit row 1', '.trackers');
        await rewrite(dialog + ' textarea', 'Adapter ' + count);
        await use('Save row', dialog);
        await until(`!document.querySelector('${dialog}') && ${state}.revision === ${count}`, 'the row is saved');
        await focused(`document.activeElement === ${button('Edit row 1', '.trackers')}`, 'a saved row returns to Edit');
      }
      for (const next of ['Undo edit #1', 'Export all rows']) {
        await use('Undo edit #1', '.trackers');
        await use('Confirm undo', '.trackers');
        await until("document.querySelector('.trackers [role=status].subtext')?.textContent.startsWith('Undid')", 'the change is undone');
        await focused("document.activeElement.closest('.tracker-tools') && !document.activeElement.disabled", 'undo keeps focus in the toolbar, near ' + next);
      }
    });
    await scenario('tracker: an export returns to its button', async () => {
      await use('Export all rows', '.trackers');
      await until("document.querySelector('.trackers')?.textContent.includes('Exported all 1 rows')", 'the export is done');
      await focused("document.activeElement.textContent.trim() === 'Export all rows'", 'focus returns to Export');
    });
    await scenario('inbox check: the suggested time moves on, a chosen one is refused', async () => {
      await selectBotTab('Tasks');
      const dialog = '.task-dialog';
      const later = minutes => js(`(() => { const now = Date.now; ${state}.realNow = now; Date.now = () => now() + ${minutes * 60_000}; })()`);
      const onTime = () => js(`${state}.realNow && (Date.now = ${state}.realNow); true`);
      const scheduled = () => js(`Date.parse(${state}.tasks.at(-1).schedule.slice(3)) - Date.now()`);
      try {
        await use('Check my inbox', '.bots-page');
        const before = await value(dialog + ' input[type=datetime-local]');
        assert.ok(before);
        await until(`!!document.querySelector('${dialog} [type=submit]:enabled')`, 'the account is suggested');
        await later(6);
        await click(dialog + ' [type=submit]');
        await until(`${state}.tasks.length === 1`, 'the check is saved');
        const ahead = await scheduled();
        assert.ok(ahead > 0 && ahead <= 5 * 60_000, `the time moved forward (${ahead} ms)`);
        await until(`!document.querySelector('${dialog}')`, 'the dialog closes');
        await onTime();
        await use('Check my inbox', '.bots-page');
        await until(`!!document.querySelector('${dialog} [type=submit]:enabled')`, 'the account is suggested');
        await js(`(() => { const field = document.querySelector('${dialog} input[type=datetime-local]');
          const at = new Date(Date.now() + 2 * 60_000);
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, new Date(at - at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16));
          field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await later(6);
        await click(dialog + ' [type=submit]');
        await until(`document.querySelector('${dialog} .form-error')?.textContent.includes('That time has passed')`, 'a chosen time is refused');
        assert.equal(await js(`${state}.tasks.length`), 1);
      } finally { await onTime(); }
      await closeDialogs();
    });
    await scenario('inbox check: a suggested time that passes moves once', async () => {
      await selectBotTab('Tasks');
      const dialog = '.task-dialog';
      const field = () => value(dialog + ' input[type=datetime-local]');
      const heading = () => js(`document.querySelector('${dialog} [aria-live] time').textContent`);
      // Another key in the form draws it again, as the minute clock does.
      const wait = async minutes => { await js(`Date.now = () => ${state}.realNow() + ${minutes * 60_000}; true`); await focus(dialog + ' textarea'); await text('x'); await nextPaint(); };
      const matches = async () => assert.equal(await js(`(() => { const shown = document.querySelector('${dialog} [aria-live] time');
        return new Date(shown.dateTime).getTime() === new Date(document.querySelector('${dialog} input[type=datetime-local]').value).getTime(); })()`), true, 'the date field and the preview agree');
      await js(`${state}.realNow = Date.now; true`);
      try {
        await use('Check my inbox', '.bots-page');
        const first = await field();
        await wait(6);
        const [moved, said] = [await field(), await heading()];
        assert.notEqual(moved, first, 'the date field moves on');
        await matches();
        for (const minutes of [7, 8, 9]) { await wait(minutes); assert.deepEqual([await field(), await heading()], [moved, said], `nothing new to announce after ${minutes} minutes`); }
        await wait(12);
        assert.notEqual(await field(), moved, 'it moves again once the new time passes');
        await matches();
      } finally { await js(`Date.now = ${state}.realNow; true`); await closeDialogs(); }
    });
    await scenario('inbox check: the minute that moves the time keeps the preview', async () => {
      await selectBotTab('Tasks');
      const preview = '.task-dialog .brief-preview';
      const at = () => js(`document.querySelector('${preview} h3 time').dateTime`);
      await js(`${state}.realNow = Date.now; true`);
      try {
        await use('Check my inbox', '.bots-page');
        await until(`!!document.querySelector('${preview} summary')`, 'the preview');
        await focus(preview + ' summary');
        await press(' ', 32);
        await until(`document.querySelector('${preview} details').open`, 'the details open');
        const first = await at();
        await js(`${state}.heading = document.querySelector('${preview} [aria-live]'); Date.now = () => ${state}.realNow() + 6 * 60_000; a11yDemo.minutePasses(); true`);
        await until(`document.querySelector('${preview} h3 time')?.dateTime !== ${quote(first)}`, 'the time moves on');
        await nextPaint();
        assert.deepEqual(await js(`[document.querySelector('${preview} details').open, document.activeElement === document.querySelector('${preview} summary'),
          document.querySelector('${preview} [aria-live]') === ${state}.heading]`), [true, true, true], 'the details stay open, focus stays and the same heading announces the new time');
      } finally { await js(`Date.now = ${state}.realNow; true`); await closeDialogs(); }
    });
    await scenario('mail watch: one short announcement', async () => {
      await use('Watch mail', '.bots-page');
      await js("[...document.querySelectorAll('.mail-watch-chooser .bot-destination')][1].click()");
      const preview = '.mail-watch-preview';
      await until(`!!document.querySelector('${preview}')`, 'the watch details');
      const live = `[...document.querySelectorAll('${preview}, ${preview} [aria-live], ${preview} [role=status]')].filter(node => node.matches('[aria-live], [role=status]')).map(node => node.textContent)`;
      assert.deepEqual(await js(live), [''], 'the details are not a live region');
      await js(`[...document.querySelectorAll('.event-fields select')][1].id = 'a11y-interval'`);
      await choose('#a11y-interval', '15');
      await until(`${live}.join() === 'Checks every 15 minutes.'`, 'only the interval is announced');
      await use('Run a task', '.event-fields');
      await until(`${live}.join() === 'Starts a task on new matches.'`, 'only the response is announced');
      await closeDialogs();
    });

    await click('#place-back');
    await until("!!document.getElementById('input')", 'the chat');
    await scenario('plan step: the instruction stays when the run ends or pauses', async () => {
      const plan = { type: 'plan', plan: [{ text: 'Read files', status: 'in_progress' }, { text: 'Write summary', status: 'pending' }], control: { revision: 'one', requests: [] } };
      const dialog = '.plan-step-dialog';
      const area = `document.querySelector('${dialog} textarea')`;
      await deliver({ type: 'run-start', pauseId: '00000003-0000-4000-8000-000000000000' });
      await deliver({ type: 'state', busy: true, phase: 'Working' });
      await deliver(plan);
      await click('#plan .plan-items li:last-child button');
      await rewrite(dialog + ' textarea', 'Mention delays');
      await deliver({ type: 'follow-up', status: 'queued', text: '', pausing: true });
      await until(`${area}?.readOnly && document.querySelector('${dialog} [role=alert]')?.textContent.includes('pausing')`, 'a pause keeps the text');
      assert.equal(await value(dialog + ' textarea'), 'Mention delays');
      await deliver({ type: 'finished', outcome: 'Finished' });
      await deliver({ type: 'state', busy: false, phase: 'Ready' });
      await until(`${area}?.readOnly && document.querySelector('${dialog} [role=alert]')?.textContent.includes('no running task')`, 'an ended run keeps the text');
      assert.equal(await value(dialog + ' textarea'), 'Mention delays');
      assert.equal(await js(`document.querySelector('${dialog} [type=submit]').disabled`), true);
      await use('Close', dialog);
      await click('#plan .plan-items li:last-child button');
      await until(`!!document.querySelector('${dialog}') && !${area}`, 'closing cleared it');
      await use('Close', dialog);
    });
    await scenario('plan step: a run that ends under an empty field', async () => {
      await deliver({ type: 'run-start', pauseId: '00000003-0000-4000-8000-000000000000' });
      await deliver({ type: 'state', busy: true, phase: 'Working' });
      await deliver({ type: 'plan', plan: [{ text: 'Read files', status: 'in_progress' }, { text: 'Write summary', status: 'pending' }], control: { revision: 'two', requests: [] } });
      await click('#plan .plan-items li:last-child button');
      await until("!!document.querySelector('.plan-step-dialog textarea')", 'the step');
      await focus('.plan-step-dialog textarea');
      await deliver({ type: 'finished', outcome: 'Finished' });
      await deliver({ type: 'state', busy: false, phase: 'Ready' });
      await focused("document.activeElement.textContent.includes('no running task')", 'focus goes to the reason');
      await closeDialogs();
    });
    await scenario('group workflow: switching the destination keeps the duty', async () => {
      await deliver({ type: 'run-start' });
      await deliver({ type: 'message', entry: { id: 'a11y-reply', role: 'GIZMO', text: 'The totals match.' } });
      await deliver({ type: 'finished', outcome: 'Finished', receipt: { id: '00000004-0000-4000-8000-000000000000', workflow: true, outcome: 'Finished', actions: 0, sources: 0 } });
      const dialog = '.workflow-editor';
      const reuse = "[...document.querySelectorAll('.turn')].find(turn => turn.textContent.includes('The totals match.'))?.querySelector('.reply-reuse')";
      await until(`!!${reuse}`, 'the reply can be reused');
      await js(`${reuse}.click()`);
      await until(`!!document.querySelector('${dialog} .procedure-editor')`, 'the group workflow');
      await js(`[...document.querySelectorAll('${dialog} .procedure-editor .field')].find(node => node.textContent.includes('@orders')).querySelector('input').id = 'a11y-duty'`);
      await rewrite('#a11y-duty', 'Check totals twice');
      await use('Schedule', dialog);
      await until(`!document.querySelector('${dialog} .procedure-editor')`, 'another destination');
      await use('Group workflow', dialog);
      await until(`[...document.querySelectorAll('${dialog} .procedure-editor input')].some(input => input.value === 'Check totals twice')`, 'the duty is still there');
      await use('Cancel', dialog);
    });
    await scenario('teaching: three steps without Tab, then edit the list', async () => {
      await js("document.getElementById('browser-toggle').click()");
      await until("!!document.getElementById('browser-panel')", 'the Browser panel');
      await js(`${state}.teach(); true`);
      const field = '.browser-teaching form input';
      await until(`!!document.querySelector('${field}')`, 'teaching starts');
      assert.equal(await js(`document.activeElement === document.querySelector('${field}')`), false, 'opening the form takes no focus');
      await focus(field);
      for (const [count, name] of [[1, 'One'], [2, 'Two'], [3, 'Three']]) {
        await text(name);
        await enter();
        await until(`${state}.steps === ${count}`, 'the step is confirmed');
        await focused(`document.activeElement === document.querySelector('${field}') && !document.activeElement.value`, `step ${count + 1} can be typed at once`);
      }
      await js(`${state}.refuse = 'Sample refusal'; true`);
      await text('Four');
      await enter();
      await until("document.querySelector('.browser-teaching [role=alert]')?.textContent === 'Sample refusal'", 'the refusal is announced');
      await focused(`document.activeElement.matches('${field}') && document.activeElement.value === 'Four'`, 'a refused step keeps its text and focus');
      await js(`${state}.refuse = ''; true`);
      await choose('.browser-teaching form select', 'signin');
      await use('Confirm step', '.browser-teaching');
      await focused("document.activeElement.textContent === 'Resume teaching'", 'a sign-in pause moves on to Resume');
      await press(' ', 32);
      await focused(`document.activeElement.matches('${field}')`, 'resuming returns to the form');
      const dialog = '.teaching-review';
      const order = `[...document.querySelectorAll('${dialog} li input')].map(input => input.value).join()`;
      await use('Stop and review', '.browser-teaching');
      await until(`${order} === 'One,Two,Three'`, 'the review');
      await js(`${button('Move step 1 down', dialog)}.focus(); true`);
      await holdEnter(3);
      assert.equal(await js(order), 'Two,One,Three', 'a held Enter moves a step once');
      await use('Move step 2 up', dialog);
      await until(`${order} === 'One,Two,Three'`, 'the step is back');
      await use('Move step 2 up', dialog);
      await until(`${order} === 'Two,One,Three'`, 'the step moved');
      await focused("document.activeElement.getAttribute('aria-label') === 'Move step 1 down'", 'focus stays with the moved step');
      await press(' ', 32);
      await until(`${order} === 'One,Two,Three'`, 'the step moved back');
      await focused("document.activeElement.getAttribute('aria-label') === 'Move step 2 down'", 'the same button is ready again');
      for (const [step, left, label] of [[2, 'One,Three', 'Step 2 action'], [2, 'One', 'Step 1 action'], [1, '', 'Add step']]) {
        await use('Remove step ' + step, dialog);
        await until(`${order} === '${left}'`, 'the step is gone');
        await focused(`(document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent) === '${label}'`, `${label} is next`);
      }
    });
    await closeDialogs();
    await js("window.a11yDemo.deliver({ type: 'browser-state', view: { tabs: [] } }); document.getElementById('browser-toggle').click()");
    await until("!document.getElementById('browser-panel')", 'the Browser panel closes');
  } finally { await js(`${state}.restore(); delete window.a11yEditors; true`); }
}
