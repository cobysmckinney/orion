// Check the serialized recording before it becomes part of the public demo.
// JSON escapes backslashes, and a path in a URL can use forward slashes.
// Compare the same form throughout and keep local details out of the error.
const normalized = (text) => text.replace(/[\\/]+/g, '/').toLowerCase();

// Long Windows paths can be cut off inside the home folder before the
// regular path replacement runs. Rebuild only an exact match for a
// scripted command's activity line. All other text still has to pass the
// privacy check unchanged.
export function displayActivity(event, rounds, home, shownHome, toolLocation) {
  if (event.type !== 'activity' || !event.text?.startsWith('run_shell\n')
      || !event.text.endsWith('...') || event.text.includes(home)) return event;
  for (const { tool } of rounds) {
    if (tool?.name !== 'run_shell' || !tool.args.command.includes('{HOME}')) continue;
    const line = folder => `run_shell\n${toolLocation({ command: tool.args.command.replaceAll('{HOME}', folder) })}`;
    if (event.text === line(home)) return { ...event, text: line(shownHome) };
  }
  return event;
}

export function assertRecordingPrivate(text, { home, user, temp, fixture }) {
  const flat = normalized(text);
  const local = [home, user, temp, fixture, 'site-fixture'].some(value =>
    value && value.length > 2 && flat.includes(normalized(value)));
  const otherProfile = /[a-z]:\/users\/(?!(?:alex|public)(?:\/|"))[^"/]+/.test(flat);
  if (local || otherProfile) throw new Error('The recording still contains local details. Nothing was published.');
}

// Only answer the known cleanup prompt. A different warning can mean the
// temporary workspace is itself in a protected location. Keep the real
// approval intact and have the operator choose a suitable fixture folder.
export function assertCleanupPrompt(prompt, builds) {
  const { effect, risk } = prompt ?? {};
  if (prompt?.tool !== 'run_shell' || prompt.kind !== 'confirm' || effect?.kind !== 'delete' ||
      effect.count !== 3 || effect.undoable !== 'no' || normalized(effect.where ?? '') !== normalized(builds) ||
      risk?.findings?.length !== 1 || risk.findings[0].label !== 'Deletes files recursively') {
    throw new Error('Expected approval to delete only the three sample builds. Check the fixture and use a temporary folder outside system directories.');
  }
}

// A blocked or failed run still produces a finished event. Only the
// deliberate refusal should end blocked in the public walkthrough.
export function assertRecordingOutcomes(scenarios) {
  for (const { id, branch, events, effects } of scenarios) {
    const expected = branch === 'deny' ? 'Blocked' : 'Finished';
    const finished = events.filter(({ event }) => event.type === 'finished');
    if (finished.length !== 1 || finished[0].event.outcome !== expected) {
      throw new Error(`Unexpected result recording ${id}${branch ? ' ' + branch : ''}. The existing demo was left in place.`);
    }
    if (id === 'research' && effects?.memories?.length) {
      throw new Error('The comparison must not save a preference. The existing demo was left in place.');
    }
    if (id === 'invoices') {
      const renames = events.flatMap(({ event }) => event.type === 'step-finish' && event.ok
        ? [...(event.detail ?? '').matchAll(/^(.+?\.pdf) +-> +(.+?\.pdf) +/gim)] : []);
      if (renames.length !== 5 || new Set(renames.map(row => row[1])).size !== 5 ||
          new Set(renames.map(row => row[2])).size !== 5 || renames.some(([, from, to]) => from === to)) {
        throw new Error('Expected exactly five distinct invoice renames. The existing demo was left in place.');
      }
    }
  }
}
