// Memories, skills and the learning loop. Main revalidates names and ids.
import { arg, method, methodsFor, v } from './declare.js';
import { OPTIONAL_SKILL_NAMES } from '../../optional-skills/catalog.js';

const learning = methodsFor('learning');
// Explicit null for the main Gizmo bot. An omitted owner is a stale or
// incomplete request and must never save a different bot's knowledge.
const bot = arg('botId', v.nullOr(v.string({ pattern: 'BOT_ID' })), { message: 'Invalid bot.' });
const trackerFields = [bot, arg('fields', v.plainObject())];

export default [
  method('libraryCounts', 'library-counts'),
  method('trackers.list', 'trackers:list', { params: [bot] }),
  method('trackers.read', 'trackers:read', { params: trackerFields, invalid: 'Invalid tracker query.' }),
  method('trackers.choose', 'trackers:choose', { params: [bot] }),
  method('trackers.create', 'trackers:create', { params: trackerFields, invalid: 'Invalid tracker.' }),
  method('trackers.change', 'trackers:change', { params: trackerFields, invalid: 'Invalid row change.' }),
  method('trackers.exportCsv', 'trackers:export', {
    params: [bot, arg('id', v.string({ pattern: 'REPLY_ID' })), arg('revision', v.integer({ min: 1 }))],
    invalid: 'Invalid tracker export.',
  }),
  method('memories', 'memories', { params: [bot] }),
  method('relatedMemories', 'memory-related', {
    params: [bot, arg('query', v.string({ nonBlank: true, max: 512 }))],
    invalid: 'Invalid memory query.',
  }),
  method('saveMemory', 'memory-save', { params: [bot, arg('fields', v.plainObject())], invalid: 'Invalid memory.' }),
  method('setMemoryRecall', 'memory-recall', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 })), arg('enabled', v.boolean())],
    invalid: 'Invalid memory preference.',
  }),
  method('memoryConflicts', 'memory-conflicts', { params: [bot] }),
  method('memorySourceStates', 'memory-sources', { params: [bot] }),
  method('revealMemorySource', 'memory-source-reveal', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 }))], invalid: 'Invalid memory.',
  }),
  method('confirmMemory', 'memory-confirm', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 }))],
    invalid: 'Invalid memory.',
  }),
  method('keepMemories', 'memory-keep-both', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 })),
      arg('otherName', v.string({ min: 1, max: 64 })), arg('otherRevision', v.string({ min: 64, max: 64 }))],
    invalid: 'Invalid memories.',
  }),
  method('deleteMemory', 'memory-delete', {
    params: [bot, arg('name', v.string({ min: 1, max: 64 })), arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid memory.',
  }),
  // Undo a learned creation or update with the version shown by the host.
  method('undoMemory', 'memory-undo', {
    params: [bot, arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid memory.',
  }),
  method('skills', 'skills', { params: [bot] }),
  method('optionalSkills', 'optional-skills', {
    params: [bot], returns: '`{ enabled, conflicts }`', notes: 'Bundled skill selections and personal name conflicts for this bot.',
  }),
  method('setOptionalSkill', 'optional-skill-set', {
    params: [bot, arg('name', v.oneOf(...OPTIONAL_SKILL_NAMES)), arg('enabled', v.boolean())],
    invalid: 'Invalid optional skill.', returns: '`{ enabled, conflicts }`',
    notes: 'Enable or disable one packaged workflow for this bot. Account access stays unchanged.',
  }),
  learning('pstackCatalog', 'pstack-catalog', {
    returns: 'skill names',
    notes: 'Only on request, from the public Cursor pstack repository.',
  }),
  learning('pstackPreview', 'pstack-preview', {
    params: [bot, arg('name', v.string({ min: 1, max: 57 }))],
    invalid: 'Invalid pstack skill.',
    returns: 'review',
    notes: 'Checks the Markdown and returns the source, text, any problem and a one-use review id. Never executes plugin code.',
  }),
  learning('pstackInstall', 'pstack-install', {
    params: [bot, arg('id', v.string({ min: 36, max: 36 }))],
    invalid: 'Invalid pstack review.',
    returns: 'skill name and version',
    notes: 'Creates only the reviewed skill for its original bot. Refuses an existing name.',
  }),
  learning('view', 'learning', {
    params: [bot],
    returns: '`{ mode, dailyLimit, suggestions, memorySuggestions, archived, skillWarnings }`',
    notes: '`mode`: `auto`, `suggest` or `off` (`LEARNING` in `{dataDir}/config`). The Memory page reviews notebook entries in `suggestions` and facts in `memorySuggestions` (`{ id, kind: \'memory\', createdAt, reason, name, title, preview, project?, application?, validThrough? }`). Other suggestions stay on Skills. A proposed replacement includes `replaces` plus either `previous` (description, content and optional last day) and `revision`, or `stale: true`. `skillWarnings`: `[{ file, reason }]`, one per file in this bot\'s skills folder that did not load (too long, a malformed metadata block, unreadable): the file\'s name and the reason, never its text. The same lines go to Activity once per change.',
  }),
  learning('groupDuties', 'group-duties', {
    params: [bot], returns: 'Saved group duties for this lead',
    notes: 'For review in the invitation. The user must choose a plan each time.',
  }),
  learning('forgetGroupDuties', 'forget-group-duties', {
    params: [bot, arg('id', v.string({ pattern: 'REPLY_ID' }))], invalid: 'Invalid group duties.',
    returns: 'Remaining group duties', notes: 'Forget one saved plan by revision.',
  }),
  learning('workflowSettings', 'group-workflows', {
    params: [bot], returns: 'Saved plans and suggestion preference for this lead',
  }),
  learning('manageProcedure', 'manage-procedure', {
    params: [bot, arg('action', v.oneOf('edit', 'resume', 'task')), arg('fields', v.plainObject())],
    invalid: 'Invalid group workflow.', notes: 'Review an edited plan, re-enable suggestions or draft a checklist for the schedule editor. No tasks or invitations start here.',
  }),
  learning('legacyRoles', 'legacy-roles', {
    returns: 'Earlier pairs and role labels',
    notes: 'For inspection only. No dialogue, approvals or recommendations.',
  }),
  learning('forgetLegacyRoles', 'forget-legacy-roles', {
    params: [arg('id', v.string({ pattern: 'REPLY_ID' }))], invalid: 'Invalid pair.',
    returns: 'Remaining pairs', notes: 'Forget only this pair. Refuse a stale revision.',
  }),
  learning('history', 'learning-history', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    returns: '`[{ version, current, updated, text, diff }]`',
    notes: 'Newest first; `diff` is plain text against the version it replaced.',
  }),
  learning('undo', 'learning-undo', {
    params: [bot, arg('name', v.string()), arg('version', v.nullOr(v.integer()), { default: null })],
    invalid: 'Invalid skill.',
    returns: '`{ action, name, version }`',
    notes: 'Restores the version that change replaced (after an earlier undo that is not always the number below), or removes a newly learned skill (its text stays in `.history`). Rejects when the skill changed since `version`.',
    signature: 'undo(botId, name, version?)',
  }),
  learning('restore', 'learning-restore', {
    params: [bot, arg('name', v.string()), arg('version', v.integer())],
    invalid: 'Invalid version.',
    returns: '`{ action, name, version }`',
    notes: 'An earlier version\'s text becomes a new version. Version numbers are never reused and no history file is written over.',
  }),
  learning('archive', 'learning-archive', {
    params: [bot, arg('name', v.string()), arg('version', v.integer({ min: 1 }), { optional: true })],
    invalid: 'Invalid skill.',
    returns: '`{ action, name }`',
    notes: 'Moves to or from `.archive` in this bot\'s skills folder; never deletes. `unarchive` takes a `name` from the view\'s `archived` list: the skill\'s name, or `<name>.<number>` for a further archived skill of the same name (it comes back as `<name>`).',
  }),
  learning('unarchive', 'learning-unarchive', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    joinPrevious: true,
  }),
  // text: a suggested skill as the user edited it before approving.
  learning('decide', 'learning-suggestion', {
    params: [bot, arg('suggestionId', v.string()), arg('decision', v.oneOf('approve', 'reject')), arg('text', v.nullOr(v.string()), { default: null }),
      arg('revision', v.string({ min: 64, max: 64 }), { optional: true }), arg('validThrough', v.string({ max: 10 }), { optional: true })],
    invalid: 'Invalid suggestion.',
    rules: [['nullUnless', 'text', 'decision', 'approve']],
    returns: 'view',
    notes: 'Use `approve` or `reject` for a queued suggestion. With `approve`, pass the `revision` from the skill or memory comparison. If the original changed, approval is refused and stays pending. A memory approval can set `validThrough` (YYYY-MM-DD, empty to clear). An optional `text` for an editable skill replaces the proposal after the usual checks. Check `warning` in the returned view for an incomplete archive.',
    signature: 'decide(botId, suggestionId, decision, text?, revision?, validThrough?)',
  }),
  // A personal skill's Markdown for the editor, and saving an edit of it as a new version.
  learning('source', 'learning-source', {
    params: [bot, arg('name', v.string())],
    invalid: 'Invalid skill.',
    returns: '`{ name, version, text, revision }`',
    notes: 'A personal skill\'s Markdown for the editor, without the learning front matter. Rejects for built-in skills.',
  }),
  learning('edit', 'learning-edit', {
    params: [bot, arg('name', v.string()), arg('text', v.string()), arg('version', v.integer()),
      arg('revision', v.string({ min: 64, max: 64 }), { optional: true })],
    invalid: 'Invalid skill edit.',
    returns: '`{ action, name, version, previousVersion }`',
    notes: 'Saves the edited Markdown as the skill\'s next version (Versions and Undo work as for any change). `version` is the one `source` returned; the edit is refused when the skill changed since. Main refuses text a learned skill may not contain (a credential, instructions to skip approvals, changes to Gizmo\'s settings), text over the size limit, and an `edith-skill-metadata` block added to a skill that had none. The renderer never writes skill files.',
  }),
];
