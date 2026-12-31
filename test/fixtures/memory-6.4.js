// How release 6.4 reads and rewrites a memory file, copied unchanged from
// its src/memory.js (0a05503) with the constants it used. Files this release
// writes must stay readable by it (#826).
const CONVERSATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
export const MEMORY_TYPES = ["user", "preference", "project", "reference", "fact"];
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export function parseMemory(text, fallbackName = "") {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fields = {};
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const field = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]] = field[2].trim();
  }
  return {
    name: fields.name || fallbackName,
    description: fields.description || "",
    type: MEMORY_TYPES.includes(fields.type) ? fields.type : "fact",
    updated: fields.updated || "",
    provenance: ['user-explicit', 'inferred', 'legacy'].includes(fields.provenance) ? fields.provenance : 'legacy',
    project: SCOPE_PATTERN.test(fields.project ?? '') ? fields.project : undefined,
    application: SCOPE_PATTERN.test(fields.application ?? '') ? fields.application : undefined,
    observed_at: DATE_PATTERN.test(fields.observed_at ?? '') ? fields.observed_at : undefined,
    status: ['active', 'replaced'].includes(fields.status) ? fields.status : 'active',
    replaces: NAME_PATTERN.test(fields.replaces ?? '') ? fields.replaces : undefined,
    replaced_by: NAME_PATTERN.test(fields.replaced_by ?? '') ? fields.replaced_by : undefined,
    learned_from: CONVERSATION_PATTERN.test(fields.learned_from ?? '') ? fields.learned_from : undefined,
    content: (match ? match[2] : text).trim(),
  };
}

export function formatMemory(memory) {
  const metadata = ['provenance', 'project', 'application', 'observed_at', 'status', 'replaces', 'replaced_by', 'learned_from']
    .filter(key => memory[key] !== undefined).map(key => `${key}: ${memory[key]}\n`).join('');
  return `---\nname: ${memory.name}\ndescription: ${memory.description}\ntype: ${memory.type}\nupdated: ${memory.updated}\n${metadata}---\n\n${memory.content}\n`;
}
