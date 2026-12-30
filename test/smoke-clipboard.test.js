// Both sides of the smoke test's clipboard check are fake. Run its actual
// page code against a stand-in navigator, without loading Electron.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createCopyCheck } from './helpers/smoke-clipboard.js';

const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };

function fixture({ formats = ['text/plain'], text = 'original', osFocus = true, env = hosted, locked = false } = {}) {
  const board = { text, formats, inspections: 0, reads: 0, writes: 0, warnings: [] };
  const clipboard = {
    availableFormats() { board.inspections++; return board.formats; },
    readText() { board.reads++; if (locked) throw new Error('locked'); return board.text; },
    writeText(value) { board.writes++; board.text = value; board.formats = ['text/plain']; },
    clear() { board.writes++; board.text = ''; board.formats = []; },
  };
  const writeText = async value => {
    if (board.delay) await new Promise(resolve => setTimeout(resolve, 10));
    clipboard.writeText(value.replace(/\n/g, '\r\n'));
    board.afterCopy?.();
  };
  const page = Object.create({ writeText });
  const window = {
    focus() { board.onFocus?.(); },
    webContents: {
      focus() {},
      executeJavaScript(code, gesture) {
        assert.equal(gesture, true);
        return runInNewContext(code, { navigator: { clipboard: page }, setTimeout });
      },
    },
  };
  const check = createCopyCheck({ window, clipboard, osFocus, env, warn: message => board.warnings.push(message) });
  const copy = (value, matches = actual => actual === value) =>
    check(`({ click: () => navigator.clipboard.writeText(${JSON.stringify(value)}) })`, matches, 'copy check failed');
  return { board, copy, check, page, writeText };
}

test('local and unfocused smoke checks never inspect or write the native clipboard', async () => {
  for (const options of [{ env: {} }, { osFocus: false }, { env: { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' } }]) {
    const { board, copy, page, writeText } = fixture(options);
    await copy('in the page');
    assert.deepEqual([board.inspections, board.reads, board.writes], [0, 0, 0]);
    assert.equal(page.writeText, writeText);
    assert.equal(Object.hasOwn(page, 'writeText'), false);
  }
});

test('mixed, non-text and unknown formats use the page stub before the first native write (#1312)', async () => {
  for (const formats of [['text/plain', 'text/html'], ['image/png'], ['text/uri-list'], ['text/rtf'], null]) {
    const { board, copy } = fixture({ formats });
    await copy('folder');
    await copy('file');
    assert.equal(board.inspections, 1);
    assert.equal(board.warnings.length, 1);
    assert.deepEqual([board.text, board.formats, board.reads, board.writes], ['original', formats, 0, 0]);
  }
  const locked = fixture({ locked: true });
  await locked.copy('text');
  assert.equal(locked.board.writes, 0);
  assert.doesNotMatch(locked.board.warnings.join(' '), /locked|original/);
});

test('an unchanged native test copy restores only the original plain text or empty clipboard', async () => {
  for (const initial of [{ text: 'saved\r\ntext', formats: ['text/plain'] }, { text: '', formats: [] }]) {
    const { board, copy } = fixture(initial);
    await copy('one\ntwo');
    assert.deepEqual([board.text, board.formats, board.writes], [initial.text, initial.formats, 2]);
    await assert.rejects(copy('other', () => false), /copy check failed/);
    assert.deepEqual([board.text, board.formats, board.writes], [initial.text, initial.formats, 4]);
  }
});

test('matching old text cannot pass a copy check while the native write is still pending', async () => {
  const { board, copy } = fixture({ text: 'same' });
  board.delay = true;
  await copy('same');
  assert.equal(board.writes, 1);
});

test('a newer copy during focus or between chip clicks prevents further native writes', async () => {
  const first = fixture();
  first.board.onFocus = () => { first.board.text = 'copied during focus'; };
  await first.copy('folder');
  assert.deepEqual([first.board.text, first.board.writes], ['copied during focus', 0]);

  const { board, copy } = fixture();
  await copy('folder');
  board.text = 'newer copy';
  await copy('file');
  await copy('whole message');
  assert.deepEqual([board.text, board.writes], ['newer copy', 2]);
});

test('failure never restores over newer text or newly added formats', async () => {
  for (const mixed of [false, true]) {
    const { board, copy, page, writeText } = fixture();
    await assert.rejects(copy('test', () => {
      if (mixed) board.formats.push('text/html');
      else board.text = 'newer copy';
      throw new Error('failed assertion');
    }), /failed assertion/);
    assert.equal(board.writes, 1);
    assert.equal(board.text, mixed ? 'test' : 'newer copy');
    assert.equal(board.formats.includes('text/html'), mixed);
    assert.equal(page.writeText, writeText);
  }
});

test('a newer copy that matches only the expected prefix never counts as the test write', async () => {
  const { board, copy } = fixture();
  board.afterCopy = () => { board.text = 'reply with an intervening change'; };
  await assert.rejects(copy('reply', text => text.startsWith('reply')), /copy check failed/);
  assert.deepEqual([board.text, board.writes], ['reply with an intervening change', 1]);
});

test('a failed click leaves the clipboard and the page method alone', async () => {
  const { board, check, page, writeText } = fixture();
  await assert.rejects(check('({ click() { throw new Error("no click"); } })', () => true, 'unexpected copy'), /no click/);
  assert.deepEqual([board.text, board.writes], ['original', 0]);
  assert.equal(page.writeText, writeText);
});
