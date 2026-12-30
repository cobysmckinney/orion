// The window gets a label and a short-lived choice, never a mailbox id,
// directory identity or writable path. A choice also fixes the owning bot.
import { randomUUID } from 'node:crypto';
import { isRecord } from '../is-record.js';
import { MAX_NAME_CHARS } from '../schedule-spec.js';
import { eventTarget, verifyTarget } from '../event-sources.js';
import { readLinearIssue } from '../apps/linear-watch.js';
import { readJobs } from '../schedule.js';
import { armEventTask, eventDefinition } from '../event-triggers.js';

const keys = new Set(['source', 'action', 'name', 'minutes', 'filter', 'sender', 'condition', 'issue', 'status', 'prompt', 'allowChanges']);

export function eventPicker({ chooseFolder, now = Date.now, ...deps } = {}) {
  const choices = new Map();
  function offer(target, issue) {
    const choice = randomUUID();
    choices.set(choice, { target, issue, until: now() + 10 * 60_000 });
    while (choices.size > 64) choices.delete(choices.keys().next().value);
    return choice;
  }
  function select(choice) {
    const entry = choices.get(choice);
    if (!entry || entry.until <= now()) throw new Error('Choose the event source again.');
    return entry;
  }
  async function source(botId, source, taskId = null, pickFolder = false) {
    if (pickFolder && source !== 'file') throw new Error('Choose a file trigger first.');
    const folder = pickFolder ? await chooseFolder() : undefined;
    if (pickFolder && !folder) return null;
    const target = eventTarget({ botId, source, taskId, folder }, deps);
    return { choice: offer(target), label: target.label, workspace: target.workspace, ownBrowser: Boolean(target.browser) };
  }

  async function linearStatuses(choice, issue) {
    const { target } = select(choice);
    if (target.source !== 'linear') throw new Error('Choose a Linear account first.');
    const guard = () => {
      select(choice);
      verifyTarget(target, target.botId, readJobs(), deps);
    };
    guard();
    const { id, identifier, states } = await readLinearIssue({ ...target, issue }, target.botId, true, { ...deps, guard });
    guard();
    return { choice: offer(target, { id, identifier, states }), issue: identifier, statuses: states.map(state => state.name) };
  }

  async function create(choice, fields) {
    const entry = select(choice);
    if (!isRecord(fields) || Object.keys(fields).some(key => !keys.has(key)) ||
        typeof fields.name !== 'string' || fields.name.length > MAX_NAME_CHARS ||
        (fields.allowChanges !== undefined && (fields.action !== 'run' || typeof fields.allowChanges !== 'boolean'))) {
      throw new Error('Invalid event trigger.');
    }
    const definition = eventDefinition(entry.target, fields, fields.allowChanges ? 'auto' : 'ask');
    if (fields.source === 'linear') {
      const status = entry.issue?.states.find(state => state.name === fields.status);
      if (!status || entry.issue.identifier !== definition.event.issue) throw new Error('Choose the Linear issue and status again.');
      definition.event.binding = { ...entry.target.binding, id: entry.issue.id, stateId: status.id };
    }
    choices.delete(choice);
    try { return await armEventTask(definition, { ...deps, now }); }
    catch (error) {
      // A failed check can be retried in the open editor.
      if (entry.until > now() && choices.size < 64) choices.set(choice, entry);
      throw error;
    }
  }
  return { source, linearStatuses, create };
}
