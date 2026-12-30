// Unsaved skill text on the Skills page, kept out of JSX so it can be tested
// in Node. The window holds the drafts in memory, so a search, a collapsed
// row, a list that reloads or another page never takes the text with it. They
// are never written to disk. A draft belongs to one bot and one item, and
// keeps the revision it was opened on:
//   { owner, kind: 'skill' | 'suggestion', id, initial, text, source, saving, error }
// source: the skill file or the suggestion the text started from.
// saving, error: its save, which goes on while the editor is off screen.

const same = (draft, { owner, kind, id }) => draft.owner === owner && draft.kind === kind && draft.id === id;

export function findDraft(drafts, place) {
  return drafts.find(draft => same(draft, place)) ?? null;
}

export function putDraft(drafts, place, fields) {
  return [...clearDraft(drafts, place), { ...findDraft(drafts, place), ...fields, ...place }];
}

export function clearDraft(drafts, place) {
  return drafts.filter(draft => !same(draft, place));
}

const edited = draft => draft.text !== draft.initial;

// Edited text whose item left the list, such as a suggestion decided in
// another window. present: the ids this bot's list has now. A save that is
// under way can take its own item off the list before it answers.
export function strandedDrafts(drafts, { owner, kind }, present) {
  return drafts.filter(draft => draft.owner === owner && draft.kind === kind && edited(draft) && !draft.saving && !present.includes(draft.id));
}

export function createDraftStore() {
  let drafts = [];
  const listeners = new Set();
  const set = next => { drafts = next; for (const listener of [...listeners]) listener(); };
  const store = {
    all: () => drafts,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    put: (place, fields) => set(putDraft(drafts, place, fields)),
    clear: place => set(clearDraft(drafts, place)),
    // Leaving the page keeps text, not editors nobody typed in.
    dropUnchanged: () => set(drafts.filter(edited)),
    // One save at a time for each draft. action resolves once the text was
    // saved, which clears the draft; a refusal stays with it.
    async save(place, action) {
      const draft = findDraft(drafts, place);
      if (!draft || draft.saving) return;
      store.put(place, { saving: true, error: '' });
      try { await action(draft); store.clear(place); }
      catch (error) {
        if (findDraft(drafts, place)) store.put(place, { saving: false, error: error?.message || String(error) });
      }
    },
  };
  return store;
}

export const skillDrafts = createDraftStore();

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
