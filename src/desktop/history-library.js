// Desktop History searches only the user's own library. Use the same bot
// binding and store readers as Memory and Skills, without asking a model,
// embedding the query or adding a copy of bundled skills for every bot.
import { lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import { botKnowledge, knowledgeDirectory, withBotKnowledge } from '../bot-knowledge.js';
import { listMemories } from '../memory.js';
import { memoryExpired } from '../memory-validity.js';
import { readUserSkillFiles } from '../extensions.js';
import { skillDisplay } from '../skill-display.js';

// The store readers load a whole folder (including memory replacements).
// Bound it first, including backups. Defer those reads until the first
// candidate on this page, and charge that folder once to the batch budget.
const MAX_ENTRIES = 4096;
const MAX_FOLDER_BYTES = 16_000_000;

function catalogue(owner, type) {
  const memory = type === 'memory';
  const folder = knowledgeDirectory(memory ? botKnowledge().memory : botKnowledge().skills);
  const library = { owner, type, remainingBytes: 0 };
  const rows = [];
  const dir = opendirSync(folder);
  try {
    let count = 0, entry;
    while ((entry = dir.readSync())) {
      if (++count > MAX_ENTRIES) throw new Error('Large library.');
      if (!entry.isFile() || !/\.(?:md|txt)(?:\.bak)?$/i.test(entry.name)) continue;
      const path = join(folder, entry.name);
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1) continue;
      library.remainingBytes += info.size;
      if (library.remainingBytes > MAX_FOLDER_BYTES) throw new Error('Large library.');
      if (/\.bak$/i.test(entry.name) || (memory && !/^[a-z0-9][a-z0-9-]{0,63}\.md$/.test(entry.name))) continue;
      rows.push({ at: info.mtimeMs, path, library });
    }
  } finally { dir.closeSync(); }
  return rows;
}

export function libraryCandidates(owner, filter) {
  const rows = [];
  let incomplete = false;
  for (const [type, choice] of [['memory', 'memories'], ['skill', 'skills']]) {
    if (filter !== 'all' && filter !== choice) continue;
    try { rows.push(...withBotKnowledge(owner, () => catalogue(owner, type))); }
    catch (error) { if (error.code !== 'ENOENT') incomplete = true; }
  }
  return { rows, incomplete };
}

function load(library) {
  library.remainingBytes = 0;
  library.byPath = new Map();
  withBotKnowledge(library.owner, () => {
    const records = library.type === 'memory' ? listMemories() : readUserSkillFiles().skills;
    for (const record of records) library.byPath.set(record.path, record);
  });
}

export function libraryRecord({ library, path, at }) {
  if (!library.byPath) load(library);
  const record = library.byPath.get(path);
  if (!record) return null; // Skipped by the library, or removed since the listing.
  const { name, content } = record;
  const { type } = library;
  if (type === 'memory') {
    const title = (record.description || name).slice(0, 200);
    const status = record.status === 'replaced' ? 'Replaced' : memoryExpired(record.valid_through) ? 'Expired' : record.type;
    return { item: { type, name, title, status, at: Date.parse(record.updated) || at },
      body: [content, record.project, record.application].filter(Boolean).join('\n'), preview: content };
  }
  const { title, summary } = skillDisplay(record);
  return { item: { type, name, title, at: Date.parse(record.learned?.updated) || at },
    body: [summary, record.description, content].filter(Boolean).join('\n'), preview: summary || content };
}
