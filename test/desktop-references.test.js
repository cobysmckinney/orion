import test from 'node:test';
import assert from 'node:assert/strict';
import { botMentions, invitationPeers } from '../src/bot-mentions.js';
import { sentMessageParts } from '../src/desktop/renderer/composer-input.js';
import { chipRanges, referenceRanges, replyFileId } from '../src/desktop/renderer/references.js';

const review = { id: 'aaaaaaaa', handle: 'Review', name: 'Review' };
const group = { id: 'team', name: 'Admin Team', handle: 'Admin-Team', members: [review] };
const peers = invitationPeers([review], [group]);
const refs = text => referenceRanges(text, botMentions(text, peers).invited);
const labels = text => refs(text).map(ref => ref.label);

test('only recorded attachments are removed from the prompt, even when the two texts are identical', () => {
  const text = 'Reminder\n\n📎 Bring form';
  assert.deepEqual(sentMessageParts(text, []), { prompt: text, attachments: [] });
  assert.deepEqual(sentMessageParts(text, ['Bring form']), { prompt: 'Reminder', attachments: ['Bring form'] });
  assert.deepEqual(sentMessageParts(text), { prompt: text, attachments: [] }, 'ambiguous legacy prose stays intact');
  const literal = 'Review\n\n📎 notes.txt';
  assert.deepEqual(sentMessageParts(literal, []), { prompt: literal, attachments: [] });
  assert.deepEqual(sentMessageParts(literal + '\n\n📎 notes.txt', ['notes.txt'], literal),
    { prompt: literal, attachments: ['notes.txt'] });
});

test('a typed paperclip preserves prose and mentions before the attachment list', () => {
  const message = '📎 Ask @Review about notes.pdf\n\n📎 Keep this line.\nMore details.';
  const attachments = '\n\n📎 Q4 report.pdf\n📎 @Review notes.txt';
  const names = ['Q4 report.pdf', '@Review notes.txt'];
  assert.deepEqual(sentMessageParts(message), { prompt: message, attachments: [] });
  assert.deepEqual(sentMessageParts(attachments), { prompt: '', attachments: names });
  const { prompt } = sentMessageParts(message + attachments);
  assert.equal(prompt, message);
  assert.deepEqual(labels(prompt), ['@Review', 'notes.pdf']);
  for (const fence of ['```', '~~~']) {
    const code = fence + 'text\nexample.txt';
    assert.deepEqual(sentMessageParts(code + attachments), { prompt: code, attachments: names });
  }
});

test('a pasted folder with spaces takes one slot in a sentence and keeps its exact text', () => {
  const path = String.raw`U:\04 - Projects\Team\04 - Review Checklists\Sample Servers\Q4 Checklists`;
  const before = '📁 Help me work on this ';
  const text = before + path + ' with @Review, please.';
  const ranges = refs(text);
  assert.deepEqual(ranges[0], { start: before.length, end: before.length + path.length, kind: 'folder', label: 'Q4 Checklists', value: path });
  assert.deepEqual(ranges.map(r => text.slice(r.start, r.end)), [path, '@Review']);
  assert.deepEqual(labels('Use ' + path + ' and compare totals.xlsx.'), ['Q4 Checklists', 'totals.xlsx']);
  assert.deepEqual(labels('Check C:\\Marketing\\shared files'), ['shared files']);
  for (const name of ['资料 夹', 'תיקיית צוות', '팀 공유 폴더', 'مجلد الفريق']) {
    const folder = 'C:\\Team\\' + name;
    const [match] = refs('Review ' + folder + ' with @Review.');
    assert.equal(match.label, name);
    assert.equal(match.value, folder);
  }
  assert.deepEqual(labels('Read ' + path + ' later.'), ['Q4 Checklists']);
  assert.deepEqual(labels('Check C:\\Reports\\Q4 (2) now'), ['Q4 (2)']);
  const report = 'C:\\Sales and Support\\Plan for 2026.xlsx';
  assert.deepEqual(refs('Check ' + report + ' and totals.xlsx.').map(r => r.value), [report, 'totals.xlsx']);
  assert.deepEqual(labels('Check Team.cklb, Q4.xlsm and script.ps1.'), ['Team.cklb', 'Q4.xlsm', 'script.ps1']);
  assert.deepEqual(labels('Use C:\\files\\name with spaces.txt'), ['name with spaces.txt']);
  for (const path of ['C:\\Team Files\\folder with spaces\\Q4.xlsx', '/work/sales and marketing/Q4 report.pdf',
    'C:\\notes for work\\team reports\\readme.md', 'C:\\files\\Plan for 2026.cklb']) {
    assert.deepEqual(refs('Check ' + path).map(r => r.value), [path]);
  }
  assert.deepEqual(labels('In src/desktop/ and .\\Reports\\'), ['desktop', 'Reports']);
  assert.deepEqual(labels('Use ./ or C:\\ or ~/'), ['./', 'C:\\', '~/']);
});

test('a relative path later in the sentence cannot absorb an earlier folder and the intervening prose', () => {
  const folder = 'C:\\Team\\Q4 Checklists';
  for (const [first, words, second] of [
    ['C:\\Reports', 'excluding', 'backups.zip'],
    ['C:\\Reports', 'excluding', 'docs\\backups.zip'],
    ['/work/reports', 'except', 'backups.zip'],
    [folder, 'then open', 'docs/readme.md'],
    [folder, 'before opening', 'docs\\readme.md'],
    [folder, 'once you have checked', 'docs\\archive\\readme.md'],
    [folder, 'while reviewing', 'docs/readme.md'],
    [folder, 'beside', 'Docs\\Report.pdf'],
    [folder, 'before reading', 'summary.pdf'],
    [folder, 'ouvre maintenant', 'Docs\\Rapport.pdf'],
    ['/work/Q4 Checklists', 'before opening', 'docs/readme.md'],
    ['C:\\Team\\Archive', 'after reviewing', 'docs\\readme.md'],
    [folder, 'and', 'docs\\readme.md'],
    [folder, 'with', 'docs/report.pdf'],
    [folder, 'or', 'Docs/Report.pdf'],
    [folder, 'and', 'Docs\\Report.pdf'],
    [folder, 'compared to', 'docs/readme.md'],
    [folder, 'plus', 'Report.pdf'],
    [folder, 'then review', 'src/tests/'],
    ['/work/Q4 Checklists', 'then open', 'docs/readme.md'],
    ['\\\\files\\Sales and Support\\Q4', 'using', 'docs/guide.pdf'],
  ]) {
    const text = 'See ' + first + ' ' + words + ' ' + second;
    const ranges = refs(text);
    assert.deepEqual(ranges.map(r => r.value), [first, second], text);
    assert.equal(text.slice(ranges[0].end, ranges[1].start), ' ' + words + ' ');
  }
  assert.deepEqual(labels('See ' + folder + ' then open example.org/docs/report.pdf.'), ['Q4 Checklists']);
  const quoted = '"C:\\Reports excluding backups.zip"';
  const text = 'Zip ' + quoted;
  assert.deepEqual(refs(text).map(r => text.slice(r.start, r.end)), [quoted]);
});

test('different paths with the same name include enough parent context, keeping exact offsets', () => {
  const text = './a/notes.txt and ./b/notes.txt\nThen ./a/notes.txt';
  const ranges = refs(text);
  assert.deepEqual(ranges.map(r => r.label), ['a/notes.txt', 'b/notes.txt', 'a/notes.txt']);
  assert.deepEqual(ranges.map(r => text.slice(r.start, r.end)), ['./a/notes.txt', './b/notes.txt', './a/notes.txt']);
  assert.deepEqual(labels('C:\\a\\notes.txt and D:\\a\\notes.txt'), ['C:\\a\\notes.txt', 'D:\\a\\notes.txt']);
  assert.deepEqual(labels('./a/notes.txt and ./a/notes.txt'), ['notes.txt', 'notes.txt']);
  assert.deepEqual(labels('./a/Reports/ and ./b/Reports/'), ['a/Reports', 'b/Reports']);
});

test('only invited people and unique recorded outputs become references without a display choice', () => {
  const text = 'Please do not create notes.md yet';
  const zip = 'Zip C:\\Reports excluding backups.zip';
  const comparison = 'Compare "notes.md" and ./old/notes.md';
  const paths = 'Compare "C:\\Team Folder\\notes.md" and "./b/notes.md"';
  const collapsed = value => chipRanges(value, [], undefined, 0, { includePaths: true });
  for (const value of [text, zip, comparison, paths, '/tmp/results.json', '📎 notes.txt', 'Open docs/readme.md']) {
    assert.deepEqual(chipRanges(value), [], value);
  }
  assert.deepEqual(collapsed(text), []);
  assert.deepEqual(collapsed(zip).map(r => r.value), ['C:\\Reports']);
  assert.deepEqual(collapsed(comparison).map(r => r.value), ['./old/notes.md']);
  assert.deepEqual(collapsed(paths).map(r => [r.label, paths.slice(r.start, r.end)]),
    [['Team Folder\\notes.md', '"C:\\Team Folder\\notes.md"'], ['b/notes.md', '"./b/notes.md"']]);
  const request = '@Review ' + paths;
  assert.deepEqual(chipRanges(request, botMentions(request, peers).invited).map(r => r.value), ['@Review']);
  const files = [{ id: 1, name: 'notes.md', folder: '/work' }];
  assert.deepEqual(chipRanges(text, [], files).map(r => replyFileId(r, files)), [1]);
  files.push({ id: 2, name: 'notes.md', folder: '/other' });
  assert.deepEqual(chipRanges(text, [], files), []);
  assert.deepEqual(chipRanges('See /work/notes.md', [], files).map(r => replyFileId(r, files)), [1]);
});

test('quotes, network paths, file names, line numbers and punctuation have distinct boundaries', () => {
  const folder = 'D:\\Work\\sales and support\\';
  const share = '\\\\files\\Shared Documents\\Q4 Forecast.xlsx';
  const text = 'Use "' + folder + '" and ' + share + ', then check (notes.md).';
  assert.deepEqual(refs(text).map(r => [r.kind, r.label, r.value, text.slice(r.start, r.end)]), [
    ['folder', 'sales and support', folder, '"' + folder + '"'],
    ['file', 'Q4 Forecast.xlsx', share, share],
    ['file', 'notes.md', 'notes.md', 'notes.md'],
  ]);
  assert.deepEqual(labels('On /home/alex/Reports/Q4.xlsx, ~/notes.txt or ./src/ui.jsx:12:5 and docs/index.md#L3-L6'),
    ['Q4.xlsx', 'notes.txt', 'ui.jsx:12:5', 'index.md#L3-L6']);
  assert.deepEqual(labels('C:\\work\\one.txt D:\\archive\\two.pdf and “Q4 summary.csv”'), ['one.txt', 'two.pdf', 'Q4 summary.csv']);
  assert.deepEqual(labels('/btw Can you compare tax.pdf and files/old.pdf?'), ['tax.pdf', 'old.pdf']);
  assert.deepEqual(labels('𐐀.invalid 📂 数据.csv résumé.PDF'), ['数据.csv', 'résumé.PDF']);
});

test('references follow the invitation parser, including repeated and spaced group names', () => {
  const text = 'Ask @Admin Team, @review and @Review about report.pdf. @missing';
  assert.deepEqual(labels(text), ['@Admin Team', '@review', '@Review', 'report.pdf']);
  assert.deepEqual(referenceRanges(text).map(r => r.label), ['report.pdf']);
  assert.deepEqual(labels('Use "C:\\notes\\draft @Review copy.txt"'), ['@Review'], 'a filename cannot mask an actual invitation');
  assert.deepEqual(labels('Contact person@Review, billing@example.org or mail@notes.md.'), []);
});

test('Markdown fragments keep the original invitation boundaries', () => {
  const source = '**@Review** and **ask @Review now** then @Admin Team and @Review again.';
  const { invited } = botMentions(source, peers);
  const fragment = text => referenceRanges(text, invited, [], source.indexOf(text));
  assert.deepEqual(fragment('@Review'), []);
  assert.deepEqual(fragment('ask @Review now'), [{ start: 4, end: 11, kind: 'mention', label: '@Review', value: '@Review' }]);
  assert.deepEqual(fragment(' then @Admin Team').map(r => r.value), ['@Admin Team']);
  assert.deepEqual(fragment(' and @Review again.').map(r => [r.start, r.value]), [[5, '@Review']]);
});

test('code, links, slash commands and ordinary text stay literal in the draft', () => {
  for (const text of [
    'https://example.org/docs/manual.pdf?x=yes https://host/@Review https://site/notes.md',
    'example.org/notes.pdf www.example.com/test.txt https://example.org/?download=notes.md',
    'a/b 1/2 2026/12/10 v2.2.1 127.0.0.1 www.example.com 3.14',
    '/stop', '/schedule list', '/btw @Review', '/help', '/new', 'file:///tmp/report.pdf',
    '\x60@Review C:\\docs\\file.pdf\x60', '~~~shell\ncat /tmp/notes.txt @Review\n~~~',
    '\x60\x60\x60js\n"/home/sample/a.js"\n\x60\x60\x60', '> @Review quoted.txt',
  ]) assert.deepEqual(refs(text), [], text);
  assert.deepEqual(labels('Before \x60./skip.pdf\x60 and after ./keep.pdf'), ['keep.pdf']);
});

test('only exact, unambiguous recorded files can use Show in folder', () => {
  const files = [{ id: 7, name: 'Q4.xlsx', folder: 'C:\\Reports' }, { id: 8, name: 'other.md', folder: '/tmp' }];
  const id = value => replyFileId({ kind: 'file', value }, files);
  assert.equal(id('Q4.xlsx'), 7);
  assert.equal(id('C:\\Reports\\Q4.xlsx'), 7);
  assert.equal(id('C:/Reports/Q4.xlsx'), 7);
  assert.equal(id('/tmp/other.md'), 8);
  for (const value of ['C:\\Elsewhere\\Q4.xlsx', '/tmp/../other.md', 'other.md.exe', 'file:///tmp/other.md']) assert.equal(id(value), undefined);
  files.push({ id: 9, name: 'Q4.xlsx', folder: 'D:\\Elsewhere' });
  assert.equal(id('Q4.xlsx'), undefined);
  assert.equal(id('D:\\Elsewhere\\Q4.xlsx'), 9);
  assert.equal(replyFileId({ kind: 'attachment', value: 'other.md' }, files), undefined);
});

test('recorded multiword names remain whole without guessing where a sentence starts', () => {
  const files = [{ id: 1, name: 'Report.xlsx' }, { id: 2, name: 'Q4 Report.xlsx' }];
  const text = 'Saved Q4 Report.xlsx. Also see Report.xlsx and Report.xlsx.bak.';
  const ranges = referenceRanges(text, [], files);
  assert.deepEqual(ranges.map(r => r.label), ['Q4 Report.xlsx', 'Report.xlsx', 'Report.xlsx.bak']);
  assert.deepEqual(ranges.map(r => replyFileId(r, files)), [2, 1, undefined]);
});
