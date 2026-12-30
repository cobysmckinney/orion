// The first PDF of a process waits for PDF.js to load. In its own file, so
// no reader is already running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractDocument } from '../src/document-extraction.js';
import { pdfFixture } from './fixtures/pdf-package.js';
import { temporaryFolder } from './helpers/fixture-home.js';

const realTimeout = setTimeout;

test('queries that share a PDF whose reader starts slowly all keep their full time', async t => {
  const path = join(temporaryFolder('pdf-slow-start-', t), 'shared.pdf');
  writeFileSync(path, pdfFixture({ pages: ['Shared text'] }));
  const started = new Promise(resolve => process.once('worker', resolve));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { signal } = new AbortController();
  const reads = ['Shared', 'text'].map(query => extractDocument({ path, query }, { signal }));
  await started;
  // Both queries now wait for one reader. Loading it takes longer than this.
  await new Promise(resolve => realTimeout(resolve, 30));
  t.mock.timers.tick(20_000);
  const results = await Promise.all(reads);
  assert.deepEqual(results.map(result => result.error), [undefined, undefined]);
  assert.deepEqual(results.map(result => result.total_matches), [1, 1]);
});
