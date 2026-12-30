import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, renameSync, utimesSync } from 'node:fs';
import { getEventListeners, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { pdfFixture } from './fixtures/pdf-package.js';
import { temporaryFolder } from './helpers/fixture-home.js';
import { runPdfWorker, withPdfSlot } from '../src/pdf-extraction.js';

const root = temporaryFolder('orion-pdf-');
const source = (name, bytes) => { const path = join(root, name); writeFileSync(path, bytes); return path; };

test('a batch reuses bounded readers without mixing documents, then releases both while idle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const files = Array.from({ length: 8 }, (_, i) => source(`batch-${i}.pdf`, pdfFixture({ pages: [`Invoice ${i}`] })));
  const results = await Promise.all(files.map(path => TOOL_REGISTRY.extract_document({ path })));
  results.forEach((result, i) => assert.deepEqual(result.items, [{ page: 1, text: `Invoice ${i}` }]));
  const calls = post.mock.calls.filter(call => call.arguments[0]?.job);
  const workers = new Set(calls.map(call => call.this));
  assert.equal(calls.length, files.length);
  assert.ok(workers.size <= 2);
  for (const worker of workers) assert.equal(worker.listenerCount('message'), 0);
  const exits = [...workers].map(worker => once(worker, 'exit'));
  t.mock.timers.tick(60_000);
  await Promise.all(exits);
});

test('cancelling a reused PDF worker retires it and the next document starts clean', async t => {
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const read = (text, signal) => runPdfWorker(pdfFixture({ pages: [text] }), signal, 10_000);
  const lastJob = () => post.mock.calls.findLast(call => call.arguments[0]?.job);
  await read('Warm up');
  const controller = new AbortController();
  const pending = read('Cancelled', controller.signal);
  const current = lastJob();
  assert.ok(current.arguments[0].job > 1);
  const exiting = once(current.this, 'exit');
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(current.this.listenerCount('message'), 0);
  assert.deepEqual((await read('Fresh')).items, [{ page: 1, text: 'Fresh' }]);
  assert.notEqual(lastJob().this, current.this);
  await exiting;
});

test('simultaneous searches of the same PDF share a parse but keep their own paths, queries and handles', async t => {
  const bytes = pdfFixture({ pages: ['Signed contract', 'Invoice due'] });
  const first = source('original.pdf', bytes), second = source('copy.pdf', bytes);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const signal = new AbortController().signal;
  const [signed, due] = await Promise.all([
    TOOL_REGISTRY.extract_document({ path: first, query: 'signed' }, { signal }),
    TOOL_REGISTRY.extract_document({ path: second, query: 'due' }, { signal }),
  ]);
  assert.equal(post.mock.calls.filter(call => call.arguments[0]?.job).length, 1);
  assert.deepEqual([signed.path, due.path], [first, second]);
  assert.notEqual(signed.handle, due.handle);
  assert.deepEqual([signed.matches[0].location.page, due.matches[0].location.page], [1, 2]);
  writeFileSync(first, pdfFixture({ pages: ['Replaced'] }));
  assert.match((await TOOL_REGISTRY.read_document_excerpt({ handle: signed.handle })).error, /Source changed/);
  assert.equal((await TOOL_REGISTRY.read_document_excerpt({ handle: due.handle, start: 2 })).items[0].text, 'Invoice due');
});

test('PDF excerpts rehash every chunk even when size and timestamp match', async () => {
  const pdf = pdfFixture({ pages: ['Heading', 'Last page'] });
  const bytes = Buffer.concat([pdf.subarray(0, -6), Buffer.alloc(2_100_000, 32), pdf.subarray(-6)]);
  const path = source('large.pdf', bytes);
  const stamp = new Date('2026-01-01T00:00:00Z');
  utimesSync(path, stamp, stamp);
  const first = await TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  const read = () => TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: first.next_start });
  assert.deepEqual((await read()).items, [{ page: 2, text: 'Last page' }]);
  bytes[bytes.length - 7] = 10;
  writeFileSync(path, bytes);
  utimesSync(path, stamp, stamp);
  assert.match((await read()).error, /Source changed/);
});

test('replacing the file while an excerpt is reading invalidates the open copy', async () => {
  const path = source('replace.pdf', pdfFixture({ pages: ['Old'] }));
  const other = source('replacement.pdf', pdfFixture({ pages: ['New'] }));
  for (const file of [path, other]) utimesSync(file, 1000, 1000);
  const first = await TOOL_REGISTRY.extract_document({ path });
  const pending = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle });
  renameSync(path, join(root, 'opened.pdf'));
  renameSync(other, path);
  const result = await pending;
  assert.match(result.error, /Source changed/);
  assert.equal(result.items, undefined);
});

test('PDF text pages retain physical page, SHA-256 and bounded excerpt without invented cells', async () => {
  const bytes = pdfFixture({ pages: ['Page one', 'Page two', 'Page three'] });
  const path = source('pages.pdf', bytes);
  const first = await TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  assert.equal(first.complete, true, JSON.stringify(first));
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.format, 'pdf');
  assert.equal(first.method, 'pdf-text-layer');
  assert.equal(first.total_items, 3);
  assert.deepEqual(first.items, [{ page: 1, text: 'Page one' }]);
  assert.equal(first.has_more, true);
  const rest = await TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 2, max_items: 2 });
  assert.deepEqual(rest.items, [{ page: 2, text: 'Page two' }, { page: 3, text: 'Page three' }]);
  assert.equal(rest.has_more, false);
  assert.equal(rest.source_sha256, first.source_sha256);
  assert(!JSON.stringify(rest).includes('cells'));
  writeFileSync(path, pdfFixture({ pages: ['Changed'] }));
  assert.match((await TOOL_REGISTRY.read_document_excerpt({ handle: first.handle })).error, /Source changed/);
});

test('PDF image-only and mixed pages explicitly report unavailable OCR with page provenance', async () => {
  const path = source('mixed.pdf', pdfFixture({ pages: ['Readable', null] }));
  const mixed = await TOOL_REGISTRY.extract_document({ path });
  assert.equal(mixed.complete, false);
  assert.deepEqual(mixed.items, [{ page: 1, text: 'Readable' }]);
  assert(mixed.warnings.some(w => /page 2.*image-only.*OCR unavailable/i.test(w)));
  const image = await TOOL_REGISTRY.extract_document({ path: source('image.pdf', pdfFixture({ pages: [null], imageOnly: true })) });
  assert.equal(image.complete, false);
  assert.equal(image.items.length, 0);
  assert(image.warnings.some(w => /page 1.*image-only.*OCR unavailable/i.test(w)));
  const gaps = await TOOL_REGISTRY.extract_document({ path: source('gaps.pdf', pdfFixture({ pages: [null, null, 'Keep', '', 'Last', null, null] })) });
  assert.deepEqual(gaps.items.map(item => item.page), [3, 5]);
  assert.equal(gaps.warnings.length, 1);
  assert.match(gaps.warnings[0], /Pages 1-2, 4, 6-7 .*OCR unavailable/);
});

test('PDF malformed, encrypted and huge inputs fail closed without disclosing contents', async () => {
  for (const [name, bytes, expected] of [
    ['bad.pdf', Buffer.from('SECRET not pdf'), /malformed|invalid/i],
    ['encrypted.pdf', readFileSync(new URL('./fixtures/encrypted.pdf', import.meta.url)), /encrypt|password/i],
    ['huge.pdf', Buffer.alloc(25_000_001, 32), /limit/i],
  ]) {
    const result = await TOOL_REGISTRY.extract_document({ path: source(name, bytes) });
    assert.equal(result.complete, false);
    assert.match(result.error, expected);
    assert.equal(result.handle, undefined);
    assert(!JSON.stringify(result).includes('SECRET'));
  }
});

test('PDF cancellation does not retain a handle or disclose page text', async () => {
  const path = source('cancel.pdf', pdfFixture({ pages: ['PRIVATE TEXT'] }));
  const controller = new AbortController(); controller.abort();
  const result = await TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  assert.match(result.error, /cancelled/i);
  assert.equal(result.handle, undefined);
  assert(!JSON.stringify(result).includes('PRIVATE TEXT'));
});

test('PDF reads up to the page limit and truncates oversized decoded page text, with warnings', async () => {
  const pages = Array.from({ length: 102 }, (_unused, at) => `page${at + 1}`);
  const tooMany = await TOOL_REGISTRY.extract_document({ path: source('pages-limit.pdf', pdfFixture({ pages })) });
  assert.equal(tooMany.error, undefined);
  assert.equal(tooMany.complete, false);
  assert.equal(tooMany.total_items, 100);
  assert.equal(tooMany.items[0].text, 'page1');
  assert.ok(tooMany.warnings.some(w => /page limit reached: the document has 102 pages; pages 101-102 omitted/i.test(w)), JSON.stringify(tooMany.warnings));
  const tooLong = await TOOL_REGISTRY.extract_document({ path: source('text-limit.pdf', pdfFixture({ pages: ['x'.repeat(8_001)], width: 100_000 })) });
  assert.equal(tooLong.error, undefined);
  assert.equal(tooLong.complete, false);
  assert.equal(tooLong.items[0].text, 'x'.repeat(8_000));
  assert(tooLong.warnings.some(w => /page 1 text truncated/i.test(w)));
});

test('PDF text limits account for later lines, leading and trailing whitespace and whole characters', async () => {
  const padding = ' '.repeat(17_000);
  const bytes = pdfFixture({
    pages: ['X\nVisible', 'X', 'Y\nHere', 'Z'],
    unicode: { X: 'A' + padding, Y: padding + 'Ready', Z: 'a'.repeat(7_999) + '😀!' },
  });
  const result = await runPdfWorker(bytes, undefined, 10_000);
  assert.equal(result.complete, false);
  assert.equal(result.items[0].text.trimEnd(), 'A');
  assert.equal(result.items[1].text, 'A');
  assert.equal(result.items[2].text, 'Ready\nHere');
  assert.equal(result.items[3].text, 'a'.repeat(7_999));
  assert.deepEqual(result.warnings.map(w => w.match(/^Page (\d+) text truncated/)?.[1]), ['1', '4']);
});

test('a page with more fragments than the worker heap can hold preserves earlier pages and warns at the item limit', async () => {
  // Alternate baselines to force separate items, all inside the page.
  const commands = 'BT /F1 12 Tf 40 100 Td ' + '(A) Tj 0 -24 Td (B) Tj 0 24 Td '.repeat(200_000) + 'ET';
  const bytes = pdfFixture({ pages: ['Keep this', { commands }, 'Omitted'] });
  const result = await TOOL_REGISTRY.extract_document({ path: source('fragments.pdf', bytes) });
  assert.equal(result.error, undefined);
  assert.equal(result.complete, false);
  assert.deepEqual(result.items, [{ page: 1, text: 'Keep this' }]);
  assert.match(result.warnings[0], /text item limit reached; pages 2-3 omitted/i);
});

test('a PDF over the serialized output limit returns whole pages and identifies the omitted range', async () => {
  const text = '"'.repeat(7_500);
  const bytes = pdfFixture({ pages: Array(100).fill('X'), unicode: { X: text } });
  const result = await runPdfWorker(bytes, undefined, 10_000);
  assert.equal(result.complete, false);
  assert.ok(result.items.length > 60 && result.items.length < 100);
  result.items.forEach((item, i) => assert.deepEqual(item, { page: i + 1, text }));
  assert.match(result.warnings[0], new RegExp(`output limit reached; pages ${result.items.length + 1}-100 omitted`));
  assert.ok(JSON.stringify(result).length <= 1_000_000);
  const near = pdfFixture({ pages: Array(100).fill('X'), unicode: { X: '"'.repeat(4_950) } });
  const full = await runPdfWorker(near, undefined, 10_000);
  assert.ok(JSON.stringify(full).length > 990_000);
  assert.equal(full.complete, true);
  assert.equal(full.items.length, 100);
});

test('page truncation warnings stop at the last page kept under the worker output limit', async () => {
  const bytes = pdfFixture({ pages: Array(100).fill('X'), unicode: { X: '"'.repeat(8_100) } });
  const result = await runPdfWorker(bytes, undefined, 10_000);
  const last = result.items.at(-1).page;
  assert.ok(last < 100);
  assert.equal(result.complete, false);
  assert.ok(result.warnings.some(w => w.startsWith('Pages 1-' + last + ' each had text truncated')));
  assert.ok(result.warnings.some(w => w.includes('pages ' + (last + 1) + '-100 omitted')));
  assert.ok(JSON.stringify(result).length <= 1_000_000);
});

test('PDF asynchronous parse observes in-flight cancellation', async () => {
  const path = source('inflight.pdf', pdfFixture({ pages: Array(40).fill('PRIVATE PAGE') }));
  const controller = new AbortController();
  const pending = TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.match(result.error, /cancelled/i);
  assert.equal(result.handle, undefined);
  assert(!JSON.stringify(result).includes('PRIVATE PAGE'));
});

test('a PDF batch admits two reads at a time and hands failed slots to the oldest waiter', async () => {
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers());
  const started = [];
  const reads = gates.map((gate, i) => withPdfSlot(undefined, () => {
    started.push(i);
    return gate.promise;
  }));
  assert.deepEqual(started, [0, 1]);
  gates[1].reject(new Error('Failed read'));
  await assert.rejects(reads[1], /Failed read/);
  // Leave the first read running throughout. Only the other slot turns over.
  for (let i = 2; i < gates.length; i++) {
    assert.equal(started.length, i + 1);
    assert.equal(started[i], i);
    gates[i].resolve(i);
    assert.equal(await reads[i], i);
  }
  gates[0].resolve(0);
  assert.equal(await reads[0], 0);
});

test('queued PDF tools can cancel immediately and get their full deadline after a slot opens', async t => {
  const path = source('queued.pdf', pdfFixture({ pages: ['Queued text'] }));
  const first = await TOOL_REGISTRY.extract_document({ path });
  assert.ok(first.handle);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const active = new AbortController();
  const busy = [1, 2].map(i => TOOL_REGISTRY.extract_document({
    path: source(`busy-${i}.pdf`, pdfFixture({ pages: [`Busy ${i}`] })),
  }, { signal: active.signal }));
  const cancelled = new AbortController();
  const waiting = TOOL_REGISTRY.extract_document({ path }, { signal: cancelled.signal });
  const excerpt = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle });
  const next = TOOL_REGISTRY.extract_document({ path });
  cancelled.abort();
  assert.match((await waiting).error, /cancelled/i);
  // Both slots are still occupied. An excerpt must recheck the file when
  // admitted, and the time spent waiting must not exhaust the next read.
  t.mock.timers.tick(20_000);
  writeFileSync(path, pdfFixture({ pages: ['New text'] }));
  active.abort();
  for (const result of await Promise.all(busy)) assert.match(result.error, /cancelled/i);
  assert.match((await excerpt).error, /Source changed/);
  assert.deepEqual((await next).items, [{ page: 1, text: 'New text' }]);
});

test('PDF noncooperative decode is terminated by hard wall-clock deadline', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  const began = Date.now();
  await assert.rejects(runPdfWorker(Buffer.from('stall'), undefined, 100, { workerUrl: worker }), /time limit/i);
  assert(Date.now() - began < 1500, 'decode must not block the parent event loop');
});

test('a PDF reader that starts slowly does not use up the document time limit', async () => {
  const workerUrl = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  let startup = 0;
  const result = await runPdfWorker(Buffer.from('slow start'), undefined, 200, { workerUrl, onStart: ms => { startup = ms; } });
  assert.deepEqual(result.items, [{ page: 1, text: 'Read' }]);
  assert(startup >= 350, `startup took ${startup} ms`);
});

test('a PDF reader that never starts is stopped with its own error', async () => {
  const workerUrl = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  await assert.rejects(runPdfWorker(Buffer.from('never starts'), undefined, 50, { workerUrl, startMs: 300 }), /took too long to start/);
});

test('PDF oversized worker output is refused before a handle can be issued', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  await assert.rejects(runPdfWorker(Buffer.from('oversize'), undefined, 1000, { workerUrl: worker }), /resource|output limit/i);
});

test('PDF worker heap exhaustion is contained and returns a resource error', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  await assert.rejects(runPdfWorker(Buffer.from('heap'), undefined, 15_000, { workerUrl: worker }), /resource limit/i);
});

test('PDF cancellation terminates worker and discards its late result', async () => {
  const worker = new URL('./fixtures/pdf-worker-stall.js', import.meta.url);
  const controller = new AbortController();
  const pending = runPdfWorker(Buffer.from('late'), controller.signal, 1000, { workerUrl: worker });
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
  await new Promise(resolve => setTimeout(resolve, 90));
});
