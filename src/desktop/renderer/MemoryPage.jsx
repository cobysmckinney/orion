import React, { useEffect, useId, useMemo, useRef, useState, memo } from 'react';
import { LoadError } from './LoadError.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { BotNotebook } from './BotNotebook.jsx';
import { inputsFor, useSubmission } from './EditorForm.jsx';
import { Button, LibraryPanel, PageHeader, Field, Empty, ConfirmButton, CopyButton, ExpandableRow, RowBody, SearchField, useLoader, useOfferedFilter, whenLabel, Select } from './ui.jsx';
import { localMemoryDay, memoryExpired, validMemoryDate } from '../../memory-validity.js';
import {
  MEMORY_SOURCES, MEMORY_SORTS, MAX_MEMORY_DESCRIPTION, MAX_MEMORY_CONTENT,
  memorySlug, provenanceTag, scopeTags, memoryFacts, sourcesOf, scopesOf, recallDescription,
  visibleMemories, relatedRows, countInferredMemories, relatedMemory, willReactivateOnDelete,
  reactivatedAfterDelete, canConfirmMemory, confirmMemoryPayload, prepareMemorySave, memoryDayLabel,
  conflictPairsOf, needsCheck, canShowSource,
} from './memory-view.js';

const api = window.orion;

export const MEMORY_TYPES = [
  ['user', 'About you'], ['preference', 'Preference'], ['project', 'Project'], ['reference', 'Reference'], ['fact', 'Fact'],
];
const MEMORY_TYPE_IDS = MEMORY_TYPES.map(([id]) => id);
const typeLabel = type => MEMORY_TYPES.find(([id]) => id === type)?.[1] ?? type;
const sourceLabel = source => MEMORY_SOURCES.find(([id]) => id === source)?.[1] ?? source;
const memoryLabel = memory => memory?.description || memory?.name || '';

function ValidThrough({ value, onChange, disabled }) {
  const hintId = useId();
  const hint = !value ? 'Optional. Leave blank for no end date.' :
    memoryExpired(value) ? `Expired after ${memoryDayLabel(value)}. Choose a later date to renew.` :
      `The last local day for recall is ${memoryDayLabel(value)}.`;
  return <Field label="Valid through" hint={<span id={hintId}>{hint}</span>}>
    <input type="date" aria-label="Valid through" aria-describedby={hintId} max="9999-12-31" disabled={disabled}
      value={value ?? ''} onChange={event => onChange(event.target.value)} />
  </Field>;
}

// Retain unsaved drafts when the page stays open overnight or the computer
// wakes on another day. Only the labels change, never the memory files.
function useLocalDay() {
  const [day, setDay] = useState(localMemoryDay);
  useEffect(() => {
    let timer;
    const update = () => {
      clearTimeout(timer);
      const now = new Date();
      setDay(localMemoryDay(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(update, midnight - now);
    };
    update();
    window.addEventListener('focus', update);
    return () => { clearTimeout(timer); window.removeEventListener('focus', update); };
  }, []);
  return day;
}

export function MemoryEditor({ memory, memories = [], inline = false, draft, onDraft, onSave, onCancel, onEditExisting, changed, onReview }) {
  const editing = Boolean(memory);
  const [fields, setFields] = useState(draft ?? (memory
    ? { name: memory.name, description: memory.description ?? '', type: memory.type ?? 'fact', content: memory.content ?? '', validThrough: memory.validThrough ?? undefined }
    : { name: '', description: '', type: 'fact', content: '', project: '', application: '' }));
  const [duplicateName, setDuplicateName] = useState('');
  const formRef = useRef(null);

  useEffect(() => {
    formRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  const change = (key, value) => {
    setError('');
    setDuplicateName('');
    const next = { ...fields, [key]: value };
    setFields(next);
    onDraft?.(next);
  };

  const input = inputsFor(fields, change);
  const previewSlug = editing ? fields.name : memorySlug(fields.name.trim() || fields.description.trim());
  const scope = editing ? scopeTags(memory) : [];
  const replacedBy = editing && memory.replacedBy ? memories.find(item => item.name === memory.replacedBy) : null;

  const { submit, saving, error, setError } = useSubmission(() => {
    if (changed) return;
    const prepared = prepareMemorySave(fields, { editing, existingMemories: memories, allowedTypes: MEMORY_TYPE_IDS });
    setDuplicateName(prepared.duplicateName ?? '');
    if (prepared.error) { setError(prepared.error); return; }
    return onSave(prepared.payload);
  });

  const onKeyDown = event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!saving) onCancel();
    }
  };

  const duplicateMemory = duplicateName ? memories.find(item => item.name === duplicateName) : null;

  return <form ref={formRef} className={inline ? 'editor memory-inline-editor' : 'editor'} onSubmit={submit} onKeyDown={onKeyDown}
    aria-busy={saving} aria-label={editing ? `Edit ${fields.name}` : 'Add a memory'}>
    <h2>{editing ? `Edit ${fields.name}` : 'Add a memory'}</h2>
    <fieldset className="editor-grid" disabled={saving}>
      <Field label="Summary" hint="One line to help Gizmo find the right memory.">
        <input {...input('description')} maxLength={MAX_MEMORY_DESCRIPTION} required autoFocus />
      </Field>
      <Field label="Kind">
        <Select {...input('type')}>
          {MEMORY_TYPES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </Select>
      </Field>
      {!editing && <Field label="Short name"
        hint={previewSlug
          ? `Optional. Lowercase words joined by dashes; will save as ${previewSlug}.md.`
          : 'Optional. Lowercase words joined by dashes; made from the summary if left empty.'}>
        <input {...input('name')} maxLength={64} placeholder="prefers-short-replies" />
      </Field>}
      <ValidThrough value={fields.validThrough} onChange={value => change('validThrough', value)} />
      {!editing && <>
        <Field label="Project" hint="Optional. Only recall for requests naming this project.">
          <input {...input('project')} name="project" maxLength={64} placeholder="North Star" />
        </Field>
        <Field label="App" hint="Optional. If you give both names, both must match.">
          <input {...input('application')} name="application" maxLength={64} placeholder="Ledger" />
        </Field>
      </>}
      <div className="wide"><Field label="Details"
        hint={`What Gizmo should know, with enough context to be useful months from now. No passwords or keys. (${fields.content.length.toLocaleString()} / ${MAX_MEMORY_CONTENT.toLocaleString()} characters)`}>
        <textarea rows={5} {...input('content')} maxLength={MAX_MEMORY_CONTENT} required />
      </Field></div>
    </fieldset>
    {editing && memory.provenance === 'inferred' && <p className="memory-editor-meta">Gizmo inferred this memory. Saving your edit marks it as something you told Gizmo.</p>}
    {editing && memory.excluded && <p className="memory-editor-meta">Automatic recall will stay off when you save.</p>}
    {editing && memory.status === 'replaced' && <p className="memory-editor-meta memory-editor-warning">
      Replaced by {memoryLabel(replacedBy) || memory.replacedBy}. Editing this copy does not make it current again.
    </p>}
    {editing && scope.length > 0 && <p className="memory-editor-meta">Applies to {scope.join(', ')}. Scope stays unchanged when editing.</p>}
    {changed && <div className="memory-editor-error wrap-row" role="alert">
      <p className="form-error">This memory changed elsewhere. Compare your draft with the latest saved version before saving.</p>
      <strong>{memory.description}</strong>
      <p className="row-text">{memory.content}</p>
      <p>{memory.validThrough ? `Valid through ${memoryDayLabel(memory.validThrough)}` : 'No end date'}</p>
      <Button small onClick={() => { setError(''); onReview(); }}>Keep editing my draft</Button>
    </div>}
    {error && !changed && <div className="memory-editor-error wrap-row" role="alert">
      <p className="form-error">{error}</p>
      {duplicateMemory && onEditExisting && <Button small onClick={() => onEditExisting(duplicateMemory)}>Edit existing memory</Button>}
    </div>}
    <div className="editor-actions">
      <Button onClick={onCancel} disabled={saving}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={saving || changed}>{saving ? 'Saving…' : 'Save memory'}</Button>
    </div>
  </form>;
}

// An open memory's text, facts and actions.
export function MemoryDetails({ memory, memories, busy = false, sourceState = '', checking = false, onEdit, onConfirm, onStillRight, onShowSource, onRecall, onUndo, onDelete, onOpenSession, onJump }) {
  const facts = memoryFacts(memory, memories, whenLabel, sourceState);
  // Under Facts to check the row itself offers Still right, Update and Delete.
  const check = !checking && Boolean(onStillRight) && needsCheck(memory, { [memory.name]: sourceState });
  const related = relatedMemory(memory, memories);
  const predecessor = willReactivateOnDelete(memory, memories);
  return <>
    <p className="row-text">{memory.content}</p>
    <p className="subtext">{recallDescription(memory)}</p>
    {facts.length > 0 && <dl className="row-facts">{facts.map(([label, text]) => <React.Fragment key={label}><dt>{label}</dt><dd>{text}</dd></React.Fragment>)}</dl>}
    <p className="memory-file caption">Saved as <code>{memory.name}.md</code></p>
    <div className="row-actions">
      {!checking && <Button small icon="pencil" disabled={busy} onClick={() => onEdit(memory)}> Edit</Button>}
      {onUndo && memory.undoVersion && <Button small disabled={busy} onClick={() => onUndo(memory)}>Undo memory update</Button>}
      {onRecall && !memory.expired && memory.status !== 'replaced' && <Button small disabled={busy} onClick={() => onRecall(memory)}>
        {memory.excluded ? 'Include in automatic recall' : 'Exclude from automatic recall'}
      </Button>}
      {check && <Button small icon="check" disabled={busy} onClick={() => onStillRight(memory)}> Still right</Button>}
      {!check && !checking && canConfirmMemory(memory) && <Button small icon="check" disabled={busy} onClick={() => onConfirm(memory)}> Confirm</Button>}
      <CopyButton text={memory.content} label="Copy" />
      {memory.learnedFrom?.sessionId && <Button small onClick={() => onOpenSession(memory.learnedFrom.sessionId)}>Open the conversation</Button>}
      {onShowSource && canShowSource(memory, sourceState) && <Button small onClick={() => onShowSource(memory)}>Show file in folder</Button>}
      {related && onJump && <Button small onClick={() => onJump(related.memory.name)}>
        {related.kind === 'replacedBy' ? 'View newer memory' : 'View replaced memory'}
      </Button>}
      {!checking && <ConfirmButton disabled={busy} confirmLabel={predecessor ? 'Confirm: forget & restore older' : 'Confirm: forget this'} onConfirm={() => onDelete(memory.name)}>Forget</ConfirmButton>}
    </div>
  </>;
}

// focused: a nonce when the page was opened on this memory (View on its chat notice).
export function MemoryRow({ memory, memories, focused, sourceState = '', checking = false, onStillRight, onShowSource, isEditing = false, busy = false, draft, onDraft, onEdit, onSave, onCancelEdit, onConfirm, onRecall, onUndo, onDelete, onOpenSession, onJump, changed, onReview }) {
  const origin = provenanceTag(memory);
  return <ExpandableRow focused={focused} meta={whenLabel(memory.updated)} data-memory-name={memory.name}
    title={<>
      <span>{memory.description || memory.name}</span><span className="tag">{typeLabel(memory.type)}</span>
      {memory.validThrough !== undefined && <span className="tag">{memory.expired ? 'Expired' : `Valid through ${memory.validThrough}`}</span>}
      {memory.excluded && <span className="tag">Recall off</span>}
      {sourceState === 'changed' && memory.status !== 'replaced' && <span className="tag tag-brass">Source changed</span>}
      {origin && <span className={`tag ${origin.tone}`}>{origin.label}</span>}
      {scopeTags(memory).map(label => <span className="tag" key={label}>{label}</span>)}
    </>}
    sub={<div className="row-sub row-preview">{memory.content}</div>}
    footer={checking && !isEditing ? <div className="row-actions" role="group" aria-label={`Check ${memoryLabel(memory)}`}>
      <Button small icon="check" disabled={busy} onClick={() => onStillRight(memory)}> Still right</Button>
      <Button small disabled={busy} onClick={() => onEdit(memory)}>Update</Button>
      <ConfirmButton disabled={busy} confirmLabel="Confirm: delete this" onConfirm={() => onDelete(memory.name)}>Delete</ConfirmButton>
    </div> : undefined}>
    {isEditing
      ? <MemoryEditor key={memory.name} inline memory={memory} memories={memories} draft={draft} onDraft={onDraft} onSave={onSave} onCancel={onCancelEdit} changed={changed} onReview={onReview} />
      : <MemoryDetails memory={memory} memories={memories} busy={busy} sourceState={sourceState} checking={checking} onStillRight={onStillRight} onShowSource={onShowSource} onEdit={onEdit} onConfirm={onConfirm} onRecall={onRecall} onUndo={onUndo} onDelete={onDelete}
          onOpenSession={onOpenSession} onJump={onJump} />}
  </ExpandableRow>;
}

// Two memories that may disagree, in full and side by side. Gizmo keeps using
// both until the user decides.
export function ConflictPair({ pair, busy = false, onEdit, onDelete, onKeep }) {
  return <article className="row memory-comparison" aria-label={`Possible conflict: ${pair.map(memoryLabel).join(' and ')}`}>
    <RowBody>
      {pair.map((memory, index) => <div key={memory.name} className={index ? 'memory-proposed' : undefined}>
        <p className="row-text"><strong>{memoryLabel(memory)}</strong> · {whenLabel(memory.updated)}</p>
        {memory.content !== memory.description && <p className="row-text">{memory.content}</p>}
        <p className="subtext">{[provenanceTag(memory)?.label, ...scopeTags(memory)].filter(Boolean).join(' · ')}</p>
        <div className="row-actions">
          <Button small disabled={busy} aria-label={`Edit ${memoryLabel(memory)}`} onClick={() => onEdit(memory)}>Edit</Button>
          <ConfirmButton disabled={busy} confirmLabel="Confirm: forget this" label={`Forget ${memoryLabel(memory)}`} onConfirm={() => onDelete(memory.name)}>Forget</ConfirmButton>
        </div>
      </div>)}
      <div className="row-actions">
        <Button small disabled={busy} onClick={() => onKeep(pair)}>Keep both</Button>
      </div>
    </RowBody>
  </article>;
}

export function ConflictList({ conflicts, more = false, failed = false, loading = false, isBusy, onRetry, onEdit, onDelete, onKeep }) {
  return <section aria-label="Possible conflicts">
    <h2 className="section-title">Possible conflicts</h2>
    <p className="subtext">These may give different answers to the same question. Gizmo uses both until you change one.</p>
    {failed && <div className="load-error spread">
      <span role="alert">Couldn’t compare the memories, so this list is missing.</span>
      <Button small onClick={onRetry} aria-label="Try comparing the memories again">Try again</Button>
    </div>}
    {more && <p className="subtext" role="status">Only the first {conflicts.length} pairs are listed. More appear as you review these.</p>}
    {conflicts.length > 0 && <div className="rows">{conflicts.map(pair => <ConflictPair key={pair.map(memory => memory.name).join(' ')} pair={pair}
      busy={pair.some(memory => isBusy(memory.name))} onEdit={onEdit} onDelete={onDelete} onKeep={onKeep} />)}</div>}
    {!conflicts.length && !failed && (loading ? <p className="page-note" role="status">Comparing the memories…</p>
      : <Empty title="No possible conflicts">Every pair has been reviewed.</Empty>)}
  </section>;
}

// Keep the whole comparison visible with its actions. A collapsed preview
// can hide the very facts that accepting the proposal would remove.
export function SuggestedMemory({ item, pending = false, onDecide }) {
  const [date, setDate] = useState(item.validThrough);
  const blocked = pending || item.stale || Boolean(item.replaces && !item.previous) ||
    (date !== undefined && date !== '' && !validMemoryDate(date));
  const actions = <form className="memory-review" onSubmit={event => {
    event.preventDefault();
    if (!blocked) onDecide(item.id, 'approve', item.revision, date);
  }}>
    {scopeTags(item).length > 0 && <p className="subtext">{recallDescription(item)}</p>}
    <ValidThrough value={date} onChange={setDate} disabled={pending || item.stale} />
    <div className="row-actions">
      <Button type="submit" variant="primary" small disabled={blocked}
        aria-label={item.replaces ? `Replace memory ${item.replaces}` : `Remember this · ${item.title || item.name}`}>
        {item.replaces ? 'Replace memory' : 'Remember this'}
      </Button>
      <Button variant="text" small aria-label={`Reject suggested memory ${item.name}`} disabled={pending} onClick={() => onDecide(item.id, 'reject')}>Reject</Button>
    </div>
  </form>;
  if (item.replaces) return <article className="row memory-comparison" aria-label="Suggested memory update">
    <RowBody>
      {item.previous ? <>
        <p className="row-text"><strong>Current memory</strong> · {item.replaces}</p>
        <p className="row-text">{item.previous.description}</p>
        <p className="row-text">{item.previous.content}</p>
        {scopeTags(item.previous).length > 0 && <p>{scopeTags(item.previous).join(' · ')}</p>}
        {item.previous.validThrough && <p>Valid through {memoryDayLabel(item.previous.validThrough)}</p>}
      </> : <p className="form-error">The original memory changed or is no longer active. This suggestion is out of date.</p>}
      <p className="row-text memory-proposed"><strong>Proposed replacement</strong> · {item.name}</p>
      <p className="row-text">{item.title}</p>
      <p className="row-text">{item.preview}</p>
      {actions}
    </RowBody>
  </article>;
  return <ExpandableRow meta={whenLabel(item.createdAt)}
    title={<><span>{item.title || item.name}</span><span className="tag tag-brass">Suggested memory</span></>}
    sub={<div className="row-sub row-preview">{item.preview}</div>}
    footer={actions}>
    <p className="row-text">{item.preview}</p>
    {item.reason && <dl className="row-facts"><dt>Why</dt><dd>{item.reason}</dd></dl>}
  </ExpandableRow>;
}

// Compare the full proposed replacement with the saved instructions, never
// with an unsaved draft. Approval checks this revision again under lock.
export function SuggestedInstructions({ bot, item, pending = false, onDecide }) {
  const stale = !Number.isSafeInteger(item.notebookRevision) || item.notebookRevision !== bot.notebookRevision;
  return <article className="row memory-comparison" aria-label="Suggested standing instructions">
    <RowBody>
      <p className="row-text"><strong>Current standing instructions</strong></p>
      <p className="row-text">{bot.notebook || 'None yet'}</p>
      <p className="row-text memory-proposed"><strong>Proposed standing instructions</strong></p>
      <p className="row-text">{item.preview}</p>
      {item.reason && <dl className="row-facts"><dt>Why</dt><dd>{item.reason}</dd></dl>}
      {stale && <p className="form-error">The instructions have changed. This suggestion is out of date.</p>}
      <div className="row-actions">
        <Button variant="primary" small disabled={pending || stale} onClick={() => onDecide(item.id, 'approve')}>Replace instructions</Button>
        <Button variant="text" small disabled={pending} onClick={() => onDecide(item.id, 'reject')}>Reject</Button>
      </div>
    </RowBody>
  </article>;
}

// Feedback banner after confirming, editing or forgetting (including reactivated replacements).
export function MemoryNotice({ notice, onJump, onDelete, onDismiss }) {
  if (!notice) return null;
  const attention = notice.kind === 'reactivated';
  return <div className={attention ? 'memory-notice spread memory-notice-attention' : 'memory-notice spread'} role="status">
    <span className="memory-notice-text">{notice.text}</span>
    <div className="memory-notice-actions wrap-row">
      {notice.targetName && onJump && <Button small onClick={() => onJump(notice.targetName)}>{notice.targetLabel || 'Show it'}</Button>}
      {notice.forgetName && onDelete && <ConfirmButton confirmLabel="Confirm: forget this too" onConfirm={() => onDelete(notice.forgetName)}>
        Forget it too
      </ConfirmButton>}
      <Button variant="text" small onClick={onDismiss}>Dismiss</Button>
    </div>
  </div>;
}

// Secondary filter bar (source, scope, sort) and review/count summary.
export function MemoryFilters({ sources, source, onSource, scopes, scope, onScope, sort, onSort,
  totalActive, shownActive, shownReplaced, expiredCount, inferredCount, conflictCount = 0, moreConflicts = false, conflictsFailed = false, checkCount = 0, review = '', onReview, hasFilters, onReviewInferred, onClear }) {
  const showSource = sources.length > 1;
  const showScope = scopes.choices.length > 1;
  const countText = `${hasFilters ? `Showing ${shownActive} of ` : ''}${totalActive} ${expiredCount ? 'saved' : 'active'} ${totalActive === 1 ? 'memory' : 'memories'}` +
    (expiredCount ? ` · ${expiredCount} expired` : '') + (hasFilters && shownReplaced ? ` · ${shownReplaced} replaced` : '');
  return <>
    <div className="memory-filters wrap-row">
      {showSource && <Select aria-label="Filter by source" value={source} onChange={event => onSource(event.target.value)}>
        <option value="">All sources</option>
        {sources.map(id => <option key={id} value={id}>{sourceLabel(id)}</option>)}
      </Select>}
      {showScope && <Select aria-label="Filter by scope" value={scope} onChange={event => onScope(event.target.value)}>
        <option value="">All scopes</option>
        {scopes.choices.map(id => <option key={id} value={id}>{scopes.labels[id]}</option>)}
      </Select>}
      <Select aria-label="Sort memories" value={sort} onChange={event => onSort(event.target.value)}>
        {MEMORY_SORTS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </Select>
    </div>
    <div className="memory-status-bar spread caption">
      <span>{countText}</span>
      <div className="memory-status-actions wrap-row">
        {showSource && inferredCount > 0 && source !== 'inferred' && <Button variant="text" small onClick={onReviewInferred}>
          Review inferred ({inferredCount})
        </Button>}
        {(conflictCount > 0 || conflictsFailed) && review !== 'conflicts' && <Button variant="text" small onClick={() => onReview('conflicts')}>
          Possible conflicts{conflictCount > 0 && ` (${conflictCount}${moreConflicts ? '+' : ''})`}
        </Button>}
        {checkCount > 0 && review !== 'check' && <Button variant="text" small onClick={() => onReview('check')}>
          Facts to check ({checkCount})
        </Button>}
        {(hasFilters || review) && <Button variant="text" small onClick={onClear}>{review ? 'Show all memories' : 'Clear filters'}</Button>}
      </div>
    </div>
  </>;
}

// Literal filtering remains immediate. Only ask for related results after
// typing stops. A previous search or a refresh cannot replace a newer one.
function useRelatedMemories(botId, query, data) {
  const [result, setResult] = useState(null);
  const request = useMemo(() => data?.length && query && query.length <= 512 ? { botId, query } : null, [botId, data, query]);
  useEffect(() => {
    if (!request) return;
    let active = true;
    const timer = setTimeout(() => {
      api.relatedMemories(request.botId, request.query).then(hits => {
        if (active) setResult({ request, hits });
      }, () => {
        if (active) setResult({ request, hits: [] });
      });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [request]);
  if (!request) return [];
  return result?.request === request ? result.hits : null;
}

// Ask whether the source files changed after the list is on screen.
function useSourceStates(botId, data) {
  const [states, setStates] = useState({});
  useEffect(() => {
    if (!data?.some(memory => memory.source?.file)) { setStates({}); return; }
    let active = true;
    api.memorySourceStates(botId).then(next => { if (active) setStates(next); }, () => { if (active) setStates({}); });
    return () => { active = false; };
  }, [botId, data]);
  return states;
}

// Comparing a full library takes a while, so this too comes after the list.
// hide(pair) takes a pair out at once and returns how to put it back.
const NO_CONFLICTS = { pairs: [], more: false };
const samePair = (a, b) => a.every(memory => b.some(other => other.name === memory.name && other.revision === memory.revision));
function useConflicts(botId, data) {
  const [found, setFound] = useState(NO_CONFLICTS);
  const [hidden, setHidden] = useState([]);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { setHidden([]); }, [botId]);
  useEffect(() => {
    if (!(data?.length > 1)) { setFound(NO_CONFLICTS); return; }
    let active = true;
    setFound(previous => ({ ...previous, loading: true }));
    api.memoryConflicts(botId).then(next => { if (active) setFound(next); }, () => { if (active) setFound({ ...NO_CONFLICTS, failed: true }); });
    return () => { active = false; };
  }, [botId, data, attempt]);
  return { ...found, pairs: found.pairs.filter(pair => !hidden.some(other => samePair(pair, other))),
    retry: () => setAttempt(count => count + 1),
    hide(pair) {
      setHidden(previous => [...previous, pair]);
      return () => setHidden(previous => previous.filter(other => other !== pair));
    } };
}

// focus: { name, nonce } opens the page on one memory. onOpenSession(id) resumes a saved conversation.
export const MemoryPage = memo(function MemoryPage({ botId, directory, refresh, focus, onError, onChanged, onOpenSession, embedded }) {
  const bot = directory?.profiles.find(profile => profile.id === (botId ?? MAIN_BOT));
  const memories = useLoader(() => api.memories(botId), refresh, botId);
  const lessons = useLoader(() => api.learning.view(botId), refresh, botId);
  const { setData, reload } = memories;
  const day = useLocalDay();
  const data = useMemo(() => memories.data?.map(item => item.validThrough === undefined ? item :
    { ...item, expired: memoryExpired(item.validThrough, day) }), [memories.data, day]);
  const { data: learning, reload: reloadLearning } = lessons;
  const [query, setQuery] = useState('');
  const [type, setType] = useState('all');
  const [sort, setSort] = useState('newest');
  const [editing, setEditing] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busyNames, setBusyNames] = useState(() => new Set());
  const [pendingSuggestions, setPendingSuggestions] = useState(() => new Set());
  const [localFocus, setLocalFocus] = useState({ name: '', nonce: 0 });
  const [replacedOpen, setReplacedOpen] = useState(false);
  const [review, setReview] = useState('');
  const sourceState = useSourceStates(botId, memories.data);
  const found = useConflicts(botId, memories.data);

  const sources = useMemo(() => sourcesOf(data), [data]);
  const scopes = useMemo(() => scopesOf(data), [data]);
  const [source, setSource] = useOfferedFilter(sources.length > 1 ? sources : []);
  const [scope, setScope] = useOfferedFilter(scopes.choices.length > 1 ? scopes.choices : []);

  const suggestions = learning?.memorySuggestions ?? [];
  const instructions = learning?.suggestions?.filter(item => item.kind === 'notebook') ?? [];
  const totalActive = useMemo(() => (data ?? []).filter(memory => memory.status !== 'replaced').length, [data]);
  const inferredCount = useMemo(() => countInferredMemories(data), [data]);
  const hasFilters = Boolean(query.trim()) || type !== 'all' || Boolean(source) || Boolean(scope);

  const conflicts = conflictPairsOf(data ?? [], found.pairs);
  const toCheck = useMemo(() => (data ?? []).filter(memory => needsCheck(memory, sourceState)), [data, sourceState]);
  const { current: literal, replaced } = useMemo(
    () => visibleMemories(review === 'check' ? toCheck : data, { query, type, source, scope, sort }),
    [data, toCheck, review, query, type, source, scope, sort],
  );
  const hits = useRelatedMemories(botId, literal.length ? '' : query.trim(), data);
  const current = literal.length || !hits?.length ? literal : relatedRows(data, hits, { type, source, scope, sort });

  const clearFilters = () => {
    setQuery('');
    setType('all');
    setSource('');
    setScope('');
    setReview('');
  };

  // External focus (e.g. "View" on a chat notice): clear active filters so the target is visible.
  useEffect(() => {
    if (!focus?.nonce || !focus?.name) return;
    clearFilters();
    setLocalFocus(previous => ({ name: focus.name, nonce: previous.nonce + 1 }));
  }, [focus?.nonce, focus?.name]);

  const { name: activeFocusName, nonce: activeFocusNonce } = localFocus;
  const focusedNonce = name => (activeFocusName === name ? activeFocusNonce : 0);

  // Open Replaced disclosure when a focused memory lives there, or when filtering matches only replaced items.
  useEffect(() => {
    if (replaced.some(memory => focusedNonce(memory.name))) setReplacedOpen(true);
    else if (hasFilters && !current.length && replaced.length > 0) setReplacedOpen(true);
  }, [activeFocusName, activeFocusNonce, hasFilters, current.length, replaced.length]);

  // If the memory being edited was deleted externally, close the stale editor.
  useEffect(() => {
    if (editing?.name && data && !data.some(memory => memory.name === editing.name)) setEditing(null);
  }, [data, editing?.name]);

  const jumpToMemory = (name, { edit = false } = {}) => {
    const target = (data ?? []).find(memory => memory.name === name);
    if (!target) return;
    const isVisible = current.some(item => item.name === name) || replaced.some(item => item.name === name);
    // The list of conflicts takes the place of the memories themselves.
    if (!isVisible || review === 'conflicts') clearFilters();
    if (target.status === 'replaced') setReplacedOpen(true);
    setLocalFocus(previous => ({ name, nonce: previous.nonce + 1 }));
    if (edit) setEditing(target);
  };

  const withBusy = (name, run) => {
    setBusyNames(previous => new Set(previous).add(name));
    return Promise.resolve().then(run).finally(() => {
      setBusyNames(previous => {
        if (!previous.has(name)) return previous;
        const next = new Set(previous);
        next.delete(name);
        return next;
      });
    });
  };

  const save = fields => api.saveMemory(botId, { ...fields, revision: editing?.revision }).catch(problem => {
    reload();
    throw problem;
  }).then(next => {
    const wasInferred = editing?.provenance === 'inferred';
    const isNew = Boolean(fields.create);
    setData(next);
    setEditing(active => active?.name === editing?.name ? null : active);
    onChanged();
    setNotice({
      kind: 'saved',
      text: isNew
        ? `Saved "${fields.description}".`
        : wasInferred
          ? `Saved "${fields.description}". Gizmo now treats this as something you told it.`
          : `Updated "${fields.description}".`,
      targetName: fields.name,
      targetLabel: 'Show it',
    });
  });

  const toggleRecall = memory => {
    if (busyNames.has(memory.name)) return;
    withBusy(memory.name, () => api.setMemoryRecall(botId, memory.name, memory.revision, !!memory.excluded).then(next => {
      setData(next);
      onChanged();
      setNotice({ text: memory.excluded ? 'Automatic recall is back on.' : 'Excluded from automatic recall. Earlier messages stay in this conversation.' });
    }).catch(problem => { reload(); onError(problem); }));
  };

  const confirmInferred = memory => {
    if (busyNames.has(memory.name)) return;
    const payload = confirmMemoryPayload(memory);
    withBusy(memory.name, () => api.saveMemory(botId, { ...payload, revision: memory.revision }).then(next => {
      setData(next);
      onChanged();
      setNotice({
        kind: 'confirmed',
        text: `Confirmed "${payload.description}". Gizmo now treats this as something you told it.`,
        targetName: memory.name,
        targetLabel: 'Show it',
      });
    }).catch(problem => { reload(); onError(problem); }));
  };

  const stillRight = memory => {
    if (busyNames.has(memory.name)) return;
    withBusy(memory.name, () => api.confirmMemory(botId, memory.name, memory.revision).then(next => {
      setData(next);
      onChanged();
      setNotice({ text: `Confirmed "${memoryLabel(memory)}".`, targetName: memory.name, targetLabel: 'Show it' });
    }).catch(problem => { reload(); onError(problem); }));
  };

  const keepBoth = pair => {
    const [first, second] = pair;
    if (busyNames.has(first.name)) return;
    const putBack = found.hide(pair);
    withBusy(first.name, () => api.keepMemories(botId, first.name, first.revision, second.name, second.revision).then(next => {
      setData(next);
      setNotice({ text: 'Kept both. Gizmo lists them again only if one of them changes.' });
    }).catch(problem => { putBack(); reload(); onError(problem); }));
  };

  const undo = memory => {
    if (busyNames.has(memory.name)) return;
    withBusy(memory.name, () => api.undoMemory(botId, memory.name, memory.undoVersion).then(result => {
      setNotice(result.action === 'memory_restored' || result.reactivated ?
        { text: 'Restored the previous memory.', targetName: result.reactivated ?? memory.name } :
        { text: 'Removed the new memory. The earlier memory was no longer available.' });
      onChanged();
    }).catch(onError).finally(() => { reload(); reloadLearning(); }));
  };

  const remove = name => {
    if (busyNames.has(name)) return;
    const before = data ?? [];
    const removed = before.find(memory => memory.name === name);
    if (!removed) return;
    withBusy(name, () => api.deleteMemory(botId, name, removed?.revision).then(next => {
      setData(next);
      if (editing?.name === name) setEditing(null);
      onChanged();
      const reactivated = reactivatedAfterDelete(before, next, name);
      if (reactivated) {
        setNotice({
          kind: 'reactivated',
          text: `Forgot "${memoryLabel(removed) || name}". "${memoryLabel(reactivated)}" ${reactivated.expired ? 'is still expired' : 'is current again'}.`,
          targetName: reactivated.name,
          targetLabel: 'Review it',
          forgetName: reactivated.name,
        });
      } else {
        setNotice({
          kind: 'deleted',
          text: `Forgot "${memoryLabel(removed) || name}".`,
        });
      }
    }).catch(problem => { reload(); onError(problem); }));
  };

  const saveInstructions = async (id, action, payload) => {
    try { directory.setData(await api.bots.action(id, action, payload)); }
    catch (problem) { directory.reload(); throw problem; }
  };

  // The list is read again either way: a refused approval leaves the suggestion listed.
  const decide = (id, decision, revision, validThrough) => {
    if (pendingSuggestions.has(id)) return;
    const item = suggestions.find(suggestion => suggestion.id === id);
    const notebook = instructions.some(suggestion => suggestion.id === id);
    setPendingSuggestions(previous => new Set(previous).add(id));
    api.learning.decide(botId, id, decision, null, revision, validThrough)
      .then(() => {
        if (decision === 'approve' && item?.replaces) {
          setNotice({ text: 'Updated the memory. Open it to review or undo the change.', targetName: item.name });
        }
      })
      .catch(onError)
      .then(() => {
        if (notebook) directory.reload();
        else { reload(); onChanged(); }
        reloadLearning();
      })
      .finally(() => {
        setPendingSuggestions(previous => {
          if (!previous.has(id)) return previous;
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      });
  };

  const editingHidden = Boolean(
    editing?.name
    && data?.some(memory => memory.name === editing.name)
    && !current.some(memory => memory.name === editing.name)
    && !replaced.some(memory => memory.name === editing.name),
  );

  const edit = target => {
    if (editing?.draft) {
      setNotice({ text: 'Save or cancel your current draft before editing another memory.', targetName: editing.name, targetLabel: 'Show draft' });
      return;
    }
    setEditing(target);
  };
  const rememberDraft = draft => setEditing(previous => previous && { ...previous, draft });
  const rowFor = memory => <MemoryRow key={memory.name} memory={memory} memories={data ?? []} focused={focusedNonce(memory.name)}
    isEditing={editing?.name === memory.name} busy={busyNames.has(memory.name)}
    draft={editing?.draft} onDraft={rememberDraft}
    changed={Boolean(editing?.revision && editing.revision !== memory.revision)}
    onReview={() => setEditing(previous => ({ ...memory, draft: previous.draft }))}
    sourceState={sourceState[memory.name]} checking={review === 'check'} onStillRight={stillRight}
    onShowSource={item => api.revealMemorySource(botId, item.name).catch(onError)}
    onEdit={edit} onSave={save} onCancelEdit={() => setEditing(null)}
    onConfirm={confirmInferred} onRecall={toggleRecall} onUndo={undo} onDelete={remove} onOpenSession={onOpenSession} onJump={jumpToMemory} />;

  return <LibraryPanel label="Memory" embedded={embedded}>
    {directory && <LoadError request={directory} label="standing instructions" />}
    {bot?.notebookRevision !== undefined &&
      <BotNotebook bot={bot} limit={directory.data?.limits?.notebook} onAction={saveInstructions} />}
    <section aria-label="Pending changes">
      <h2 className="section-title memory-heading">Pending changes</h2>
      <LoadError request={lessons} label="suggestions" />
      {learning && !instructions.length && !suggestions.length && <p className="subtext">Nothing awaiting review.</p>}
      {bot && instructions.length > 0 && <div className="rows">{instructions.map(item =>
        <SuggestedInstructions key={item.id} bot={bot} item={item} pending={pendingSuggestions.has(item.id)} onDecide={decide} />)}</div>}
      {suggestions.length > 0 && <section aria-label="Suggested memories">
        <div className="rows">{suggestions.map(item => <SuggestedMemory key={item.id} item={item} pending={pendingSuggestions.has(item.id)} onDecide={decide} />)}</div>
      </section>}
    </section>
    <section aria-label="Relevant facts">
      <h2 className="section-title memory-heading">Relevant facts</h2>
      <PageHeader description="This bot can recall up to three facts on a matching topic. The request must also name any project and app you set.">
        <Button variant="primary" icon="plus" iconSize={16} disabled={Boolean(editing && !editing.name)} onClick={() => edit({})}> Add memory</Button>
      </PageHeader>
      {editing && !editing.name && <MemoryEditor key="new" memory={null} memories={data ?? []} onSave={save} onCancel={() => setEditing(null)} onDraft={rememberDraft}
        onEditExisting={existing => jumpToMemory(existing.name, { edit: true })} />}
      <LoadError request={memories} label="memories" />
      {data && data.length > 0 && <>
        <div className="page-toolbar">
          <SearchField value={query} onChange={setQuery} placeholder="Search memories" label="Search memories" />
          <div className="segmented" role="group" aria-label="Kind">
            {[['all', 'All'], ...MEMORY_TYPES].map(([id, label]) => <button key={id} type="button" aria-pressed={type === id} onClick={() => setType(id)}>{label}</button>)}
          </div>
        </div>
        <MemoryFilters
          sources={sources} source={source} onSource={setSource}
          scopes={scopes} scope={scope} onScope={setScope}
          sort={sort} onSort={setSort}
          totalActive={totalActive} shownActive={current.length} shownReplaced={replaced.length}
          expiredCount={data.filter(memory => memory.expired && memory.status !== 'replaced').length}
          inferredCount={inferredCount} conflictCount={conflicts.length} moreConflicts={found.more} conflictsFailed={found.failed} checkCount={toCheck.length}
          review={review} onReview={next => { clearFilters(); setReview(next); }} hasFilters={hasFilters}
          onReviewInferred={() => { clearFilters(); setSource('inferred'); }} onClear={clearFilters}
        />
      </>}
      <MemoryNotice notice={notice} onJump={name => jumpToMemory(name)} onDelete={remove} onDismiss={() => setNotice(null)} />
      {editingHidden && <div className="memory-notice spread" role="status">
        <span className="memory-notice-text">Editing "{memoryLabel(editing)}" (hidden by current filters).</span>
        <div className="memory-notice-actions wrap-row">
          <Button small onClick={() => jumpToMemory(editing.name)}>Show memory</Button>
          <Button variant="text" small onClick={() => setEditing(null)}>Cancel edit</Button>
        </div>
      </div>}
      {review === 'conflicts' && <ConflictList conflicts={conflicts} more={found.more} failed={found.failed} loading={found.loading} onRetry={found.retry}
        isBusy={name => busyNames.has(name)} onDelete={remove} onKeep={keepBoth}
        onEdit={memory => (editing?.draft ? edit(memory) : jumpToMemory(memory.name, { edit: true }))} />}
      {review === 'check' && <p className="subtext">The file these came from has changed, or nobody has confirmed them for six months. Gizmo still uses them.</p>}
      {review !== 'conflicts' && !literal.length && current.length > 0 && <h2 className="section-title">Related by meaning</h2>}
      {review !== 'conflicts' && hits === null && <p className="page-note" role="status">Looking for related memories…</p>}
      {review !== 'conflicts' && data && hits !== null && (current.length
        ? <div className="rows">{current.map(rowFor)}</div>
        : !replaced.length && <Empty title={review === 'check' && !toCheck.length ? 'Nothing left to check' : data.length ? 'Nothing matches' : 'Nothing remembered yet'}>
            {data.length
              ? <>
                <span>Try another search, kind or filter.</span>
                {(hasFilters || review) && <div className="memory-empty-action"><Button small onClick={clearFilters}>{review ? 'Show all memories' : 'Clear filters'}</Button></div>}
              </>
              : 'Add a fact here or ask this bot to remember it.'}
          </Empty>)}
      {!review && replaced.length > 0 && <details className="archived-skills subtext" open={replacedOpen} onToggle={event => setReplacedOpen(event.currentTarget.open)}>
        <summary>Replaced by a newer memory ({replaced.length})</summary>
        <div className="rows">{replaced.map(rowFor)}</div>
      </details>}
      <p className="page-note">Facts are Markdown files you own. <button type="button" onClick={() => api.openFolder('memory', botId).catch(onError)}>Open the memory folder</button></p>
    </section>
  </LibraryPanel>;
});
