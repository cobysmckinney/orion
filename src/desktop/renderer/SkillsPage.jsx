import React, { memo, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { GroupWorkflows } from './GroupWorkflows.jsx';
import { Markdown } from './Markdown.jsx';
import { SuggestedMemory } from './MemoryPage.jsx';
import { EditorDialog, useSubmission } from './EditorForm.jsx';
import { LoadError } from './LoadError.jsx';
import { DirectoryPicker } from './DirectoryPicker.jsx';
import { OptionalSkillRow } from './OptionalSkillRow.jsx';
import { useChatActions } from './chat-actions.js';
import { inboxDraft } from './bot-editor.js';
import { readMailAccess } from './app-directory.js';
import { focusIsLost, focusRow, returnFocus, rowsFrom } from './focus-policy.js';
import { findDraft, skillDrafts, strandedDrafts, suggestionProblem } from './skill-drafts.js';
import { skillCategories, skillLibrary } from './skill-library.js';
import { Button, FormError, LibraryPanel, PageHeader, Empty, ExpandableRow, NavigationContext, RowBody, SearchField, SettingsLink, useLoader, LineDiff, Select, MenuItem, onMenuKeys, useMenu } from './ui.jsx';
import { skillBadge, skillStatsText, skillSourceText, canEditSkill, suggestionChanges, curationActivity, skippedSkillFiles, LEARNING_MODE_LABELS,
  skillTitle, skillIdText, skillSummaryText } from './learning-view.js';

const api = window.orion;

// A text editor for skill Markdown with Save and Cancel. draft: its text and
// its save, held outside the page (skill-drafts.js); main checks the text and
// its refusal is shown here. problem: why it can no longer be saved. The text
// then stays to be copied, with any other way out in children.
// onLeave: takes the row when the editor goes with keyboard focus in it.
function SkillTextEditor({ initial, text, draft, onText, label, saveLabel, note, problem, onSave, onCancel, onLeave, children }) {
  const { saving = false, error } = draft;
  const root = useRef(null);
  const latest = useRef(null);
  latest.current = { saving, onLeave };
  const savedFrom = useRef(null);
  // Saving turns the button off, which drops focus. A refusal gives it back.
  useLayoutEffect(() => {
    if (saving) return;
    returnFocus(savedFrom.current);
    savedFrom.current = null;
  }, [saving]);
  useLayoutEffect(() => {
    const node = root.current;
    return () => {
      const { saving, onLeave } = latest.current;
      if (node.contains(document.activeElement) || (saving && focusIsLost())) onLeave(node.closest('.row'));
    };
  }, []);
  const save = () => { savedFrom.current = document.activeElement; onSave(); };
  return <div className="skill-editor" aria-busy={saving} ref={root}>
    <textarea rows={16} value={text} aria-label={label} disabled={saving} readOnly={Boolean(problem)} spellCheck={false}
      onChange={event => onText(event.target.value)} />
    <p className="page-note">{text.length.toLocaleString()} characters. {!problem && note}</p>
    <FormError>{problem || error}</FormError>
    <div className="row-actions">
      <Button small disabled={saving} onClick={onCancel}>Cancel</Button>
      <Button variant="primary" small disabled={saving || Boolean(problem) || !text.trim() || text === initial} onClick={save}>{saveLabel}</Button>
      {children}
    </div>
  </div>;
}

// Opens a personal skill's Markdown and saves the edit as its next version.
// A draft is saved against the version it was opened on, never a later one.
function SkillEditor({ botId, name, draft, edit, onSaved }) {
  const source = useLoader(() => api.learning.source(botId, name), 0, name);
  const data = draft.source ?? source.data;
  if (!data) return <LoadError request={source} label="this skill" loading />;
  return <SkillTextEditor draft={draft} initial={data.text} text={draft.text ?? data.text} label={`Edit the skill ${name}`} saveLabel="Save as new version"
    note="Saving keeps the current version in Versions, and Undo brings it back."
    onText={text => edit.put({ initial: data.text, text, source: data, error: '' })}
    onSave={() => edit.save(({ text }) => api.learning.edit(botId, name, text, data.version, data.revision).then(onSaved))}
    onCancel={edit.clear} onLeave={edit.onLeave} />;
}

// Edited text whose skill or suggestion is gone from the list. left: the
// editor that just went with keyboard focus in it, which goes on to its text.
function StrandedEdit({ draft, reason, left, page, onDiscard }) {
  const row = useRef(null);
  useLayoutEffect(() => {
    if (left.current?.kind === draft.kind && left.current.id === draft.id && focusIsLost()) row.current.querySelector('textarea').focus();
  }, []);
  const discard = () => { focusRow(rowsFrom(page.current, row.current)[1] ?? page.current); onDiscard(); };
  return <article className="row" ref={row} aria-label={`Unsaved edit of ${draft.name}`}><RowBody>
    <p className="row-text"><strong>{draft.name}</strong> · Unsaved edit</p>
    <div className="skill-editor"><textarea readOnly rows={8} value={draft.text} aria-label={`Unsaved text for ${draft.name}`} /></div>
    <FormError>{reason} Copy any text you want to keep.</FormError>
    <div className="row-actions"><Button small onClick={discard}>Discard text</Button></div>
  </RowBody></article>;
}

// Versions of a learned skill, each with a plain-text diff against the one
// it replaced, and a button to bring an earlier version back.
function History({ botId, name, refresh, onChanged, onError }) {
  const history = useLoader(() => api.learning.history(botId, name), refresh, name);
  const [shown, setShown] = useState(null);
  const { run: restore, saving } = useSubmission(version => api.learning.restore(botId, name, version).then(onChanged), onError);
  if (!history.data || history.error) return <LoadError request={history} label="skill history" loading />;
  return <div className="skill-history">
    {history.data.map(entry => <div key={entry.version} className="history-version">
      <div className="row-actions">
        <Button variant="text" small aria-expanded={shown === entry.version}
          onClick={() => setShown(value => (value === entry.version ? null : entry.version))}>
          Version {entry.version}{entry.current ? ' (current)' : ''}{entry.updated ? ` · ${new Date(entry.updated).toLocaleString()}` : ''}
        </Button>
        {!entry.current && <Button small disabled={saving} onClick={() => restore(entry.version)}>Restore</Button>}
      </div>
      {shown === entry.version && <LineDiff diff={entry.diff} label={`Changes in version ${entry.version}`} />}
    </div>)}
  </div>;
}

function SkillRow({ botId, skill, draft, edit, onUse, onChanged, onError, focused }) {
  const [history, setHistory] = useState(false);
  const badge = skillBadge(skill);
  const stats = skillStatsText(skill);
  const source = skillSourceText(skill);
  const undo = () => api.learning.undo(botId, skill.name, skill.learned.version).then(onChanged).catch(onError);
  const archive = () => api.learning.archive(botId, skill.name, skill.learned.version).then(onChanged).catch(onError);
  // The title and summary are for people (#753); the id is what /skills run
  // and the model use, shown when the title does not already say it.
  const id = skillIdText(skill);
  return <ExpandableRow data-skill-name={skill.name} focused={focused} startOpen={Boolean(draft)}
    title={<><span>{skillTitle(skill)}</span>{id && <code className="skill-id truncate caption">{id}</code>}{badge && <span className={skill.builtIn ? 'sr-only' : `tag ${badge.tone}`}>{badge.label}</span>}</>}
    sub={<>
      <div className="row-sub">{skillSummaryText(skill)}</div>
      {stats && <div className="row-sub skill-stats">{stats}</div>}
      {source && <div className="row-sub skill-stats">{source}</div>}
    </>}>
    {skill.example && <p className="page-note">For example: {skill.example}</p>}
    {draft
      ? <SkillEditor botId={botId} name={skill.name} draft={draft} edit={edit} onSaved={onChanged} />
      : <div className="report"><Markdown text={skill.content} /></div>}
    <div className="row-actions">
      <Button variant="primary" small onClick={() => onUse(skill)}>Use skill</Button>
      {canEditSkill(skill) && !draft && <Button small onClick={() => edit.put({ name: skill.name })}>Edit</Button>}
      {skill.learned && <Button small aria-expanded={history} onClick={() => setHistory(value => !value)}>Versions</Button>}
      {skill.learned && skill.learned.version > 0 && <Button variant="text" small onClick={undo}>Undo last change</Button>}
      {skill.learned?.origin === 'learned' && <Button variant="text" small onClick={archive}>Archive</Button>}
    </div>
    {history && <History botId={botId} name={skill.name} refresh={skill.learned?.version} onChanged={onChanged} onError={onError} />}
  </ExpandableRow>;
}

function CurationDetails({ item }) {
  const merge = item.kind === 'merge';
  return <>
    {merge && <p className="page-note">Compare the proposed skill with each original. Undo on {item.name} also restores the copies archived by this merge.</p>}
    {item.inputs.map(input => <React.Fragment key={input.name}>
      <p className="page-note"><strong>{merge && input.name === item.name ? 'Update' : 'Archive'} {input.name}</strong> · {curationActivity(input)}</p>
      {merge && <LineDiff diff={input.diff ?? item.diff} label={`Proposed merge compared with ${input.name}`} />}
    </React.Fragment>)}
    {!merge && <pre className="skill-diff">{item.preview}</pre>}
  </>;
}

// A suggested skill can be edited before approval. A merge compares the
// replacement against every input, including the ones that will be archived.
// draft: the edited text with the suggestion as it was when the editor
// opened, even if the list reloads while the user is correcting it.
function Suggestion({ item, draft, edit, onDecide, onError }) {
  const problem = suggestionProblem(item, draft);
  const changes = item.inputs ? null : suggestionChanges(item);
  const { run: decide, saving } = useSubmission((decision, validThrough) => onDecide(item, decision, null, validThrough), onError);
  if (item.kind === 'memory') return <SuggestedMemory item={item} pending={saving} onDecide={(_, decision, _revision, validThrough) => decide(decision, validThrough)} />;
  const reject = <Button variant="text" small disabled={saving || draft?.saving} aria-label={`Reject ${item.title}`} onClick={() => decide('reject')}>Reject</Button>;
  return <ExpandableRow
    title={<><span>{item.name}</span><span className="tag tag-brass">{item.kind === 'skill' ? (item.mode === 'update' ? 'Update' : 'New skill') : item.kind}</span></>}
    sub={<>
      <div className="row-sub">{item.title}</div>
      {item.reason && <div className="row-sub">{item.reason}</div>}
    </>}
    footer={draft
      ? <SkillTextEditor draft={draft} initial={draft.initial} text={draft.text} onText={text => edit.put({ text, error: '' })} label={`Edit the suggestion for ${item.name}`}
        saveLabel="Approve edited" note="Your text is saved instead of the suggested one." problem={problem}
        onSave={() => edit.save(({ text, source }) => onDecide(source, 'approve', text))} onCancel={edit.clear} onLeave={edit.onLeave}>
        {item.stale && reject}
      </SkillTextEditor>
      : <>
        {problem && <p className="form-error">{problem}</p>}
        <div className="row-actions">
          {!item.stale && <Button variant="primary" small disabled={saving} aria-label={`Approve ${item.title}`} onClick={() => decide('approve')}>Approve</Button>}
          {item.editable && !item.stale && <Button small disabled={saving}
            onClick={() => edit.put({ name: item.name, initial: item.preview, text: item.preview, source: item })}>Edit, then approve</Button>}
          {reject}
        </div>
      </>}>
    {!draft && item.inputs && <CurationDetails item={item} />}
    {!draft && changes?.text && (changes.isDiff
      ? <>
        <p className="page-note">Compared with the current {item.kind === 'notebook' ? 'notebook' : 'skill'} · {changes.added} added, {changes.removed} removed.</p>
        <LineDiff diff={changes.text} label={`Changes suggested for ${item.name}`} />
      </>
      : <pre className="skill-diff">{changes.text}</pre>)}
  </ExpandableRow>;
}

// The learning mode is set in one place, Settings, Behavior (#753, #756): here it is
// named, with a link there.
function LearningMode({ mode }) {
  return <p className="page-note learning-mode">
    Learning from your work · <strong>{LEARNING_MODE_LABELS[mode] ?? mode}</strong> · <SettingsLink tab="behavior" anchor="learning" />
  </p>;
}

// Learning's suggestions waiting for a decision, and the archived skills.
function Learning({ botId, view, drafts, left, onChanged, onError, page }) {
  const rows = useRef(null);
  const decided = useRef(null);
  // Resolves when the decision was applied; the caller shows a refusal.
  const decide = async (item, decision, text = null, validThrough) => {
    const index = view.suggestions.findIndex(({ id }) => id === item.id);
    const result = await api.learning.decide(botId, item.id, decision, text, item.revision, validThrough);
    decided.current = { id: item.id, index };
    drafts.edit('suggestion', item.id).clear();
    onChanged();
    if (result.warning) onError(new Error(result.warning));
  };
  // A decided row leaves with the button that had focus. Go to the row that
  // takes its place, never to a button in it that decides something.
  useLayoutEffect(() => {
    if (!decided.current || view.suggestions.some(({ id }) => id === decided.current.id)) return;
    const { index } = decided.current;
    decided.current = null;
    if (!focusIsLost()) return;
    focusRow(rows.current?.children[Math.min(Math.max(index, 0), view.suggestions.length - 1)] ?? page.current);
  }, [view.suggestions]);
  const unarchive = name => api.learning.unarchive(botId, name).then(onChanged).catch(onError);
  const stranded = drafts.stranded('suggestion', view.suggestions.map(({ id }) => id));
  if (!view.suggestions.length && !view.archived.length && !stranded.length) return null;
  return <>
    <h2 className="section-title">Learning{view.suggestions.length ? ` · ${view.suggestions.length} to review` : ''}</h2>
    {view.suggestions.length > 0 && <div className="rows" ref={rows}>{view.suggestions.map(item => <Suggestion key={item.id} item={item}
      draft={drafts.find('suggestion', item.id)} edit={drafts.edit('suggestion', item.id)} onDecide={decide} onError={onError} />)}</div>}
    {stranded.map(draft => <StrandedEdit key={draft.id} draft={draft} reason="This suggestion is no longer waiting for review."
      left={left} page={page} onDiscard={drafts.edit('suggestion', draft.id).clear} />)}
    {view.archived.length > 0 && <details className="archived-skills subtext">
      <summary>Archived skills ({view.archived.length})</summary>
      <div className="rows">{view.archived.map(item => <div className="rule-row hstack" key={item.name}>
        <div className="row-main"><strong>{item.name}</strong> <span className="row-sub">{item.description}</span></div>
        <Button variant="text" small onClick={() => unarchive(item.name)}>Restore</Button>
      </div>)}</div>
    </details>}
  </>;
}

// Files in the skills folder that Gizmo left out, each with the reason. The
// names and reasons are shown as text.
function SkippedFiles({ files }) {
  if (!files.length) return null;
  return <div role="status" aria-label="Skipped files">
    <p className="page-note">Skipped files: Gizmo could not load {files.length === 1 ? 'this file' : 'these files'} from your skills folder.</p>
    <dl className="row-facts">{files.map(({ file, reason }) => <React.Fragment key={file}><dt>{file}</dt><dd>{reason}</dd></React.Fragment>)}</dl>
  </div>;
}

// Open only on request. Show the exact Markdown main will save as plain text.
function PstackDialog({ botId, onClose, onChanged }) {
  const catalog = useLoader(() => api.learning.pstackCatalog());
  const [review, setReview] = useState(null);
  const { run, saving, error } = useSubmission(async name => {
    if (name) {
      setReview(null);
      setReview(await api.learning.pstackPreview(botId, name));
    } else {
      await api.learning.pstackInstall(botId, review.id);
      onChanged();
      onClose();
    }
  });
  return <EditorDialog className="task-dialog" label="Add a pstack skill" onCancel={onClose}>
    <div className="skill-editor" aria-busy={saving}>
      <h2>Add a pstack skill</h2>
      <p className="page-note">Review the Markdown from Cursor’s public pstack repository on GitHub. Only this bot gets the skill. Start it by name. Scripts, plugins and linked files are not installed.</p>
      <LoadError request={catalog} label="pstack skills" loading />
      {catalog.data && <Select aria-label="pstack skill" disabled={saving} defaultValue="" onChange={event => run(event.target.value)}>
        <option value="" disabled>Choose a skill…</option>
        {catalog.data.map(name => <option key={name}>{name}</option>)}
      </Select>}
      {review && <>
        <p className="page-note">{review.name}</p>
        <textarea readOnly rows={12} value={review.content} aria-label="Skill instructions" />
        <FormError>{review.problem}</FormError>
      </>}
      <FormError>{error}</FormError>
      <div className="row-actions">
        <Button small disabled={saving} onClick={onClose}>Cancel</Button>
        <Button small variant="primary" disabled={saving || !review || Boolean(review.problem)} onClick={() => run()}>
          {saving ? 'Working…' : 'Add to this bot'}
        </Button>
      </div>
    </div>
  </EditorDialog>;
}

function AddSkill({ botId, compose, onChanged }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  const [pstack, setPstack] = useState(false);
  return <div className="add-skill" ref={root}>
    <Button variant="primary" icon="plus" iconSize={16} ref={trigger} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true); }
      }}> Add skill</Button>
    {open && <div role="menu" aria-label="Add skill" className="header-menu" onKeyDown={onMenuKeys}>
      <MenuItem autoFocus onClick={act(() => compose('/learn '))}>
        <span>Teach from a source<small>Use a procedure, document, folder or web page.</small></span>
      </MenuItem>
      <MenuItem onClick={act(() => compose('/author-skill '))}>
        <span>Create with guidance<small>Describe the skill and answer follow-up questions.</small></span>
      </MenuItem>
      <MenuItem onClick={act(() => setPstack(true))}>
        <span>Add from pstack<small>Review a third-party workflow before adding it.</small></span>
      </MenuItem>
    </div>}
    {pstack && <PstackDialog botId={botId} onChanged={onChanged} onClose={() => setPstack(false)} />}
  </div>;
}

function SkillOptions({ options, library, focus, onOpenApp }) {
  const [open, setOpen] = useState(focus);
  return <ul className="app-list skill-options">{options.map(skill =>
    <OptionalSkillRow key={skill.name} skill={skill} library={library} expanded={open === skill.name}
      onExpand={() => setOpen(open === skill.name ? null : skill.name)} focused={focus === skill.name} onOpenApp={onOpenApp} />)}
  </ul>;
}

export const SkillsPage = memo(function SkillsPage({ owner, botId, refresh, onError, onCompose, onChanged, embedded, focus, picker }) {
  const navigate = useContext(NavigationContext);
  const [version, setVersion] = useState(0);
  const revision = `${refresh}:${version}`;
  // The picker, search and filter survive an owner change. Requests are
  // keyed to the bot, and editors and imported previews belong to one bot.
  const skills = useLoader(() => api.skills(botId), revision, botId);
  const lessons = useLoader(() => api.learning.view(botId), revision, botId);
  const optional = useLoader(() => api.optionalSkills(botId), revision, botId);
  const data = skills.data;
  const learning = lessons.data;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const ownerId = botId ?? MAIN_BOT;
  // Each draft names its bot, so another bot's list never finds it.
  const edits = useSyncExternalStore(skillDrafts.subscribe, skillDrafts.all);
  useLayoutEffect(() => skillDrafts.dropUnchanged, []);
  const page = useRef(null);
  // An editor that went with keyboard focus in it: { kind, id, rows }, the
  // rows nearest to it first. Its row can stay, or go with it.
  const left = useRef(null);
  useLayoutEffect(() => {
    if (!left.current) return;
    const { rows } = left.current;
    left.current = null;
    if (focusIsLost()) focusRow(rows.find(row => row.isConnected) ?? page.current);
  });
  const drafts = {
    find: (kind, id) => findDraft(edits, { owner: ownerId, kind, id }),
    stranded: (kind, present) => strandedDrafts(edits, { owner: ownerId, kind }, present),
    edit: (kind, id) => {
      const place = { owner: ownerId, kind, id };
      return { put: fields => skillDrafts.put(place, fields), clear: () => skillDrafts.clear(place), save: action => skillDrafts.save(place, action),
        onLeave: row => { if (page.current) left.current = { kind, id, rows: rowsFrom(page.current, row) }; } };
    },
  };
  const changed = () => { setVersion(value => value + 1); onChanged?.(); };
  const { run, saving, error, setError } = useSubmission(async (name, enabled) => {
    optional.setData(await api.setOptionalSkill(botId, name, enabled));
    changed();
  });
  const { personal, builtIn, options, installed, available, enabled } = skillLibrary(data, optional.data, filter, query);
  const filters = [
    { id: '', name: 'All categories' },
    { id: 'installed', name: optional.data && data ? `Installed (${installed})` : 'Installed' },
    { id: 'available', name: optional.data ? `Available (${available})` : 'Available' },
    ...skillCategories.map(name => ({ id: name, name })),
  ];
  const searching = Boolean(query.trim() || filter);
  const actions = useChatActions();
  const compose = (text, options) => onCompose(ownerId, text, options);
  const library = {
    disabled: saving || !optional.data, demo: optional.data?.demo, owner: ownerId, mailAccess: apps => readMailAccess(api, ownerId, apps), name: owner.qualifiedName ?? owner.name,
    toggle: run, compose: (skill, example = '') => compose(`/skills run ${skill.name} ${example}`),
    inbox: !owner.runsDisabled && !optional.data?.demo && (() => actions.taskDraft(owner.id, inboxDraft())),
  };
  // Only a normal message can invite a bot. The user picks who to share it with.
  const use = skill => skill.builtIn && skill.name === 'ask_bot'
    ? compose('Use ask_bot to get a second opinion. ', { invite: true })
    : compose(`/skills run ${skill.name} `);
  const rows = skills => <div className="rows">{skills.map(skill =>
    <SkillRow botId={botId} key={skill.name} skill={skill} focused={skill.name === focus} onUse={use}
      draft={drafts.find('skill', skill.name)} edit={drafts.edit('skill', skill.name)} onChanged={changed} onError={onError} />)}</div>;
  return <LibraryPanel label="Skills" embedded={embedded} className={picker ? 'apps-page' : undefined}>
    <div className="app-directory skill-library">
      {picker && <div className="skills-heading wrap-row">
        <div className="inline-row"><h2>Skills for</h2>{picker(saving, () => setError(''))}</div>
      </div>}
      <PageHeader description={<>Skills belong to this bot. Find and manage connections in <SettingsLink tab="connections" />.</>}>
        <Button icon="folder" iconSize={15} onClick={() => api.openFolder('skills', botId).catch(onError)}> Open folder</Button>
        <AddSkill key={owner.id} botId={botId} compose={compose} onChanged={changed} />
      </PageHeader>
      <div className="app-search wrap-row">
        <SearchField value={query} onChange={setQuery} placeholder="Search skills" label="Search skills" />
        <DirectoryPicker kind="category" label="Filter skills" current={filters.find(item => item.id === filter)}
          options={filters} onChoose={setFilter} renderOption={item => <span>{item.name}</span>} />
      </div>
      <div key={owner.id} ref={page}>
        <LoadError request={skills} label="skills" />
        <LoadError request={optional} label="optional skills" />
        <FormError>{error}</FormError>
        {data && focus && !data.some(skill => skill.name === focus) && <p role="status">This skill is no longer in this bot’s library.</p>}
        <LoadError request={lessons} label="suggestions" />
        {learning && !searching && <>
          <LearningMode mode={learning.mode} />
          <Learning botId={botId} view={learning} drafts={drafts} left={left} page={page} onChanged={changed} onError={onError} />
        </>}
        {!filter && <GroupWorkflows key={ownerId} botId={botId} refresh={revision} query={query} />}
        {data && searching && !personal.length && !builtIn.length && !options.length && <Empty title="Nothing matches">Try other words or choose All categories.</Empty>}
        {data && (!searching || personal.length > 0) && <>
          <h2 className="section-title">Yours</h2>
          <SkippedFiles files={skippedSkillFiles(learning)} />
          {!searching && drafts.stranded('skill', data.map(skill => skill.name)).map(draft => <StrandedEdit key={draft.id} draft={draft}
            reason="This skill is no longer in this bot’s library." left={left} page={page} onDiscard={drafts.edit('skill', draft.id).clear} />)}
          {personal.length
            ? rows(personal)
            : <Empty title="No skills of your own yet">Choose Add skill to teach this bot a procedure.</Empty>}
        </>}
        {options.length > 0 && <>
          <h2 className="section-title">Optional skills{optional.data && <> · {enabled} enabled</>}</h2>
          {library.demo && <p className="page-note">Skill choices reset on reload.</p>}
          <SkillOptions options={options} library={library} focus={focus}
            onOpenApp={id => navigate('settings', 'connections', 'connection-' + id)} />
        </>}
        {builtIn.length > 0 && <>
          <h2 className="section-title">Gizmo skills</h2>
          {rows(builtIn)}
        </>}
      </div>
    </div>
  </LibraryPanel>;
});
