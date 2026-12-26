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

// A blocked or failed run still produces a finished event. Only the
// deliberate refusal should end blocked in the public walkthrough.
export function assertRecordingOutcomes(scenarios) {
  for (const { id, branch, events } of scenarios) {
    const expected = branch === 'deny' ? 'Blocked' : 'Finished';
    const finished = events.filter(({ event }) => event.type === 'finished');
    if (finished.length !== 1 || finished[0].event.outcome !== expected) {
      throw new Error(`Unexpected result recording ${id}${branch ? ' ' + branch : ''}. The existing demo was left in place.`);
    }
  }
}
