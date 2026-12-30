import { RUN_ONCE_LABEL } from '../approval-wording.js';

// Only the native question sees the reviewed names and headers. Keep
// external text on one quoted line and never render it as markup.
const quoted = text => JSON.stringify(String(text)).replace(/[\u0085\u2028-\u202e\u2066-\u2069]/g,
  character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
const when = at => new Date(at).toLocaleString();

function triggerReview({ name, label, source, action, count, items }) {
  const files = source === 'file';
  const noun = files ? 'files' : 'items';
  const waiting = count === null ? 'Gizmo couldn’t check the full history.'
    : count === 1 ? (files ? '1 file is waiting.' : '1 item is waiting.') : `${count} ${noun} are waiting.`;
  const skip = 'Resume from now skips waiting ' + noun + ', including arrivals during the pause.';
  const include = action === 'notify' ? 'Gizmo will send one alert without running a model.'
    : 'The saved task may create or change files.' + (files ? ' Files must finish copying first.' : '');
  return {
    title: 'Resume ' + quoted(name) + '?',
    detail: waiting + ' ' + skip + ' ' + (items ? include : (count ? 'The limit is 20. ' : '') + 'Cancel to review the source first.') + '\n\n' + quoted(label),
    rows: items?.map(quoted) ?? [],
    include: items && 'Include listed ' + noun,
  };
}

function scheduleReview({ timers, replies }) {
  const notes = [];
  if (timers.length) notes.push((timers.length === 1 ? '1 task is waiting.' : `${timers.length} tasks are waiting.`) +
    ' Resume from now skips overdue runs and queued requests. Missed one-time tasks stay paused. Running the listed tasks once may make changes.');
  if (replies.length) notes.push('Reply watches keep their deadlines and check for replies received during the pause.');
  return {
    title: timers.length ? 'Resume scheduled tasks?' : 'Resume reply watches?',
    detail: notes.join('\n\n'),
    rows: [
      ...timers.map(job => quoted(job.name) + (job.queued ? ` · ${RUN_ONCE_LABEL} requested ` : ' · Due ') + when(job.due)),
      ...replies.map(watch => 'Reply watch · ' + quoted(watch.name) + ' · Deadline ' + when(watch.deadline)),
    ],
    skip: timers.length ? 'Resume from now' : 'Resume checks',
    include: timers.length ? 'Run listed tasks once' : null,
  };
}

// A system message box has limited space. Never let someone include a
// long list after seeing only the first few names.
export async function reviewMissedItems(preview, ask) {
  const review = preview.timers ? scheduleReview(preview) : triggerReview(preview);
  const prompt = (message, detail, buttons) => ask({
    type: 'question', title: 'Gizmo', message, detail, buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true,
  });
  const skip = review.skip ?? 'Resume from now';
  if (review.include) {
    const { response } = await prompt(review.title, review.detail, [skip, 'Review missed items', 'Cancel']);
    if (response !== 1) return response === 0 ? 'now' : null;
  }
  const pages = [''];
  for (const row of review.rows) {
    const line = '\n• ' + row;
    if (pages.at(-1) && (pages.at(-1).length + line.length > 800 || pages.at(-1).split('\n').length > 10)) pages.push('');
    pages[pages.length - 1] += line;
  }
  for (const [index, page] of pages.entries()) {
    const last = index === pages.length - 1;
    const buttons = last ? [skip, ...(review.include ? [review.include] : []), 'Cancel'] : ['Next', 'Cancel'];
    const title = review.include ? 'Review missed items · ' + review.title : review.title;
    const { response } = await prompt(title + (pages.length === 1 ? '' : ` · ${index + 1} of ${pages.length}`), review.detail + '\n' + page, buttons);
    if (response === 0) {
      if (last) return 'now';
    } else return last && response === 1 && review.include ? 'include' : null;
  }
}
