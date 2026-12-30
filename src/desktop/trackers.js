// Only main can choose a file. A window gets a small preview and an
// opaque reference bound to the bot, path and exact bytes the user saw.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { botKnowledge } from '../bot-knowledge.js';
import { saveCsv, trackerSource } from '../trackers/csv.js';
import { exportTable, listTrackers, saveTracker, trackerBot, trackerGrid } from '../trackers/store.js';
import { checkCells, fields } from '../trackers/table.js';

export function createTrackerLibrary({ chooseCsv, chooseExport }) {
  const reviews = new Map();

  async function choose() {
    const path = await chooseCsv();
    if (!path) return null;
    const owner = trackerBot()?.id ?? null;
    const { columns, items, warnings, sha } = trackerSource(path);
    items.forEach(({ cells }, index) => checkCells(cells, columns, index + 1));
    const review_id = randomUUID();
    if (reviews.size >= 8) reviews.delete(reviews.keys().next().value);
    reviews.set(review_id, { owner, path, sha });
    return { review_id, file: basename(path), columns, count: items.length, warnings,
      sample: items.slice(0, 3).map(({ cells }) => cells.map(value => value.length > 80 ? value.slice(0, 79) + '…' : value)) };
  }

  async function create(args) {
    fields(args, ['name', 'columns', 'operation_id', 'review_id']);
    const { review_id, ...data } = args;
    const review = reviews.get(review_id);
    if (review_id !== undefined) {
      if (!review || review.owner !== botKnowledge().id) throw new Error('Review the CSV again for this bot.');
      data.path = review.path;
      data.source_sha256 = review.sha;
    }
    // Another submit can arrive while the first is waiting on the store
    // lock. Allow the same receipt to be returned, never a second import.
    const receiptOnly = !!review?.used;
    if (review) review.used = true;
    try { return await saveTracker({ ...data, action: 'create' }, { receiptOnly }); }
    catch (error) {
      if (review && !receiptOnly) review.used = false; // The user can correct invalid column types.
      throw error;
    }
  }

  function change(args) {
    if (!['add', 'edit', 'undo'].includes(args?.action)) throw new Error('Invalid row change.');
    return saveTracker(args);
  }

  async function exportCsv(id, revision) {
    const table = exportTable(id, revision);
    const target = await chooseExport({ name: table.name, count: table.rows.length });
    if (!target) return null;
    return saveCsv(exportTable(id, revision), target);
  }

  return { list: listTrackers, read: trackerGrid, choose, create, change, exportCsv };
}
