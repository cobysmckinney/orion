// Unsaved skill text on the Skills page, kept out of JSX so it can be tested
// in Node. The page holds the drafts, so a search, a collapsed row or a list
// that reloads never takes the text with it. A draft belongs to one bot and
// one item, and keeps the revision it was opened on:
//   { owner, kind: 'skill' | 'suggestion', id, initial, text, source }
// source: the skill file or the suggestion the text started from.

const same = (draft, { owner, kind, id }) => draft.owner === owner && draft.kind === kind && draft.id === id;

export function findDraft(drafts, place) {
  return drafts.find(draft => same(draft, place)) ?? null;
}

export function putDraft(drafts, place, fields) {
  return [...clearDraft(drafts, place), { ...findDraft(drafts, place), ...fields, ...place }];
}

// savedText: what a finished save wrote. Text typed since then stays.
export function clearDraft(drafts, place, savedText) {
  return drafts.filter(draft => !same(draft, place) || (savedText !== undefined && draft.text !== savedText));
}

// Edited text whose item left the list, such as a suggestion decided in
// another window. present: the ids this bot's list has now.
export function strandedDrafts(drafts, { owner, kind }, present) {
  return drafts.filter(draft => draft.owner === owner && draft.kind === kind && draft.text !== draft.initial && !present.includes(draft.id));
}

const copyFirst = ' Copy any text you want to keep.';

// Why an edited suggestion can no longer be approved, or ''.
export function suggestionProblem(item, draft) {
  if (item.stale) {
    return (item.kind === 'notebook' ? 'This notebook has changed. Reject this suggestion to keep the latest notes.'
      : item.kind === 'skill' ? 'This skill has changed. Reject the suggestion to keep the latest version.'
      : 'This suggestion is out of date. Reject it and run /skills curate again to compare the current skills.') + (draft ? copyFirst : '');
  }
  return draft && draft.source.revision !== item.revision
    ? 'This skill has changed since you started editing.' + copyFirst + ' Then choose Cancel to see the new comparison.' : '';
}
