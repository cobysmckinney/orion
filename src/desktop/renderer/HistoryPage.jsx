import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { formatDate } from './date-format.js';
import { Button, Select, Empty, Field, FormError, SearchField, useLatest, useLoader } from './ui.jsx';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { LoadError } from './LoadError.jsx';
import { RunReport } from './RunReport.jsx';
import { Markdown } from './Markdown.jsx';
import { useSubmission } from './EditorForm.jsx';
import { historyChat, historyKey } from './search-view.js';
import { OpenConversations, openConversations } from './OpenConversations.jsx';

const api = window.orion;
const FILTERS = [
  ['all', 'All'], ['chats', 'Conversations'], ['pinned', 'Kept'],
  ['reports', 'Reports'], ['tasks', 'Tasks'], ['files', 'Files'],
  ['memories', 'Memories'], ['skills', 'Skills'],
];
const FILES = [['files', 'All files'], ['documents', 'Documents'], ['attachments', 'Attachments']];
const TYPES = { chat: ['chat', 'Conversation'], report: ['doc', 'Report'], task: ['clock', 'Task'],
  file: ['folder', 'Document'], memory: ['memory', 'Memory'], skill: ['layers', 'Skill'] };
const profileName = bot => bot.qualifiedName ?? bot.name;

export function SavedChat({ chatId, row, onResume }) {
  const [page, setPage] = useState(row.page ?? 0);
  const detail = useLoader(() => api.historyDetail(chatId, row.sessionId, page, row.reference), null, page);
  if (!detail.data) return <LoadError request={detail} label="saved conversation" loading />;
  const { report, pageCount, truncated, entries } = detail.data;
  return <>
    <div className="row-actions">
      {onResume && <Button small onClick={() => onResume(row.sessionId)}>Open conversation</Button>}
      {truncated && <>
        <Button small disabled={!page} onClick={() => setPage(page - 1)}>Previous page</Button>
        <span aria-live="polite">Page {page + 1} of {pageCount}</span>
        <Button small disabled={page + 1 >= pageCount} onClick={() => setPage(page + 1)}>Next page</Button>
      </>}
    </div>
    {entries?.length ? entries.map(({ speaker, text, user }, index) => <section className="history-message" key={index}>
      <h2 className="subtext">{speaker}</h2>
      {user ? <p className="report-page">{text}</p> : <Markdown text={text} />}
    </section>) : <p className="report-page">{report || 'No messages to show.'}</p>}
  </>;
}

function AttachmentAction({ row, chatId, attach }) {
  // A refresh can replace the row while its file is being copied. The
  // list's key keeps this button with the same attachment meanwhile, and
  // the host checks again that the file is the one the search found.
  const [refused, setRefused] = useState(null);
  const unavailable = !row.retained || refused === row;
  const latest = useLatest(row);
  const visible = useRef(false);
  useLayoutEffect(() => {
    visible.current = true;
    return () => { visible.current = false; };
  }, []);
  const action = useSubmission(async () => {
    const added = await attach(chatId, row, unavailable, () => visible.current);
    if (added === null) setRefused(latest.current);
  });
  return <div className="history-attachment">
    <Button small icon="clip" aria-describedby={'copy-' + row.attachmentId} aria-disabled={action.saving || undefined}
      onClick={() => action.run()}>{action.saving ? 'Attaching…' : unavailable ? 'Choose file' : 'Use in draft'}</Button>
    {unavailable && <span className="caption" role="status">The saved copy is unavailable or has changed.</span>}
    <FormError>{action.error}</FormError>
  </div>;
}

function HistoryRow({ row, chatId, owner, profile, list, handlers, inspect, expanded, onExpand }) {
  const attached = row.type === 'file' && row.status === 'Attachment';
  const [icon, type] = attached ? ['clip', 'Attachment'] : TYPES[row.type];
  const live = historyChat(row, list, MAIN_BOT);
  // An older match can be outside an open chat's window. Read that page
  // here, with the same option to open the conversation as a kept one.
  const preview = row.type === 'report' || (row.type === 'chat' && !!row.sessionId && (!live || row.pinned || row.previewMatch));
  const folder = row.type === 'file' && !row.inChat && (!row.artifactId || !live?.ready);
  const open = useSubmission(async () => {
    if (preview) return onExpand();
    if (['task', 'memory', 'skill'].includes(row.type)) return inspect(row);
    if (row.type === 'file') {
      if (row.fileId && live) return api.chats.revealFile(live.id, row.fileId);
      if (row.inChat && live) return handlers.openWork(live.id);
      if (folder && row.sessionId && !row.fileId) return api.revealHistoryFile(chatId, row.sessionId, row.attachmentId ?? row.outputId ?? row.artifactId, row.reference);
      if (live?.ready && row.artifactId) return handlers.chatActions.openHistoryFile(live.id, row);
    } else if (live) return handlers.openWork(live.id);
    throw new Error('This item is no longer available. Refresh history.');
  });
  const meta = [row.position ? `${type} ${row.position}` : type, attached && row.size >= 0 && `${row.size.toLocaleString()} ${row.size === 1 ? 'byte' : 'bytes'}`,
    row.pinned && 'Kept', row.done && 'Done', !attached && row.status].filter(Boolean).join(' · ');
  const action = folder ? 'Show in folder' : row.inChat ? 'Open conversation' : preview ? (expanded ? 'Hide' : 'Read') : 'Open';
  return <li className="history-item" data-kind={row.type} data-owner={row.owner} data-history-chat={row.chatId}>
    <button className="history-hit" type="button" onClick={() => open.run()} aria-disabled={open.saving || undefined}
      aria-expanded={preview ? expanded : undefined} title={action}>
      <Icon name={row.pinned ? 'bookmarks' : icon} size={17} />
      <span className="history-copy" id={row.attachmentId && 'copy-' + row.attachmentId}>
        <span className="history-meta caption">
          <span><b>{profile ? profileName(profile) : row.bot}</b> · {meta}</span>{row.at > 0 && <time dateTime={new Date(row.at).toISOString()}>
            {formatDate(row.at, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
        </span>
        <strong>{row.title}{row.name && row.name !== row.title && <span className="caption"> · {row.name}</span>}
          {row.location && <span className="caption"> · in {row.location}</span>}</strong>
        {row.snippet && row.snippet !== row.title && <span className="history-snippet subtext">{row.snippet}</span>}
      </span>
      <span className="sr-only">{action}</span>
      <Icon name={folder ? 'external' : preview ? 'chevron' : 'arrow'} size={15} />
    </button>
    <FormError>{open.error}</FormError>
    {attached && row.attachmentId && row.owner === owner.id &&
      <AttachmentAction row={row} chatId={chatId} attach={handlers.attachHistoryFile} />}
    {preview && expanded && <div className="history-body">
      {row.type === 'report' ? <RunReport id={row.reportId} initialPage={row.page}>{(run, body) => <>
        {run.errors.length > 0 && <p>{run.errors.join('\n')}</p>}{body}
      </>}</RunReport> : <SavedChat chatId={chatId} row={row} onResume={live ? () => handlers.openWork(live.id)
        : row.owner === MAIN_BOT ? handlers.openSession
        : profile ? () => handlers.openHistoryChat(chatId, row) : null} />}
    </div>}
  </li>;
}

// The owner key on HistoryPage resets query, paging and focus when the
// selected bot changes. useLoader hides the old hits during the debounce.
export function HistoryPage({ chatId, owner, profiles, list, handlers, onManage, onMemory, refresh, rememberSearch, previous, initialFilter = 'all' }) {
  const input = useRef(null), results = useRef(null);
  const restore = useRef(previous);
  const [query, setQuery] = useState(previous?.query ?? '');
  const [filter, setFilter] = useState(previous?.filter ?? initialFilter);
  const [scope, setScope] = useState(previous?.scope ?? 'current');
  const [from, setFrom] = useState(previous?.from ?? '');
  const [through, setThrough] = useState(previous?.through ?? '');
  const [showDates, setShowDates] = useState(previous?.showDates ?? false);
  const [starts, setStarts] = useState(previous?.starts ?? [0]);
  const [expanded, setExpanded] = useState(null);
  const offset = starts.at(-1);
  // Returning to the same text is a fresh search. Its former saved-file
  // references expired as soon as the user changed the query.
  // Background work refreshes the same results. Keep the expanded reader
  // and its keyboard focus while the new metadata is loading.
  const key = useMemo(() => [query, filter, starts, scope, from, through], [query, filter, starts, scope, from, through]);
  const invalidRange = from && through && from > through;
  const request = useLoader(() => invalidRange ? null : api.searchHistory(chatId, query, filter, offset, scope, from, through), refresh, key, query ? 160 : 0);
  const { items: matches = [], next, incomplete } = request.data ?? {};
  const paused = !matches.length && next != null;
  const newer = starts.length > 1;
  const selected = scope === 'current' ? owner : profiles.find(bot => bot.id === scope);
  // Continuing a paused search is still the first page of results.
  const open = useMemo(() => !newer && !from && !through && ['all', 'chats'].includes(filter)
    ? openConversations(list, profiles, handlers.savedDraft, scope === 'current' ? owner.id : scope, query) : [],
  [newer, from, through, filter, list, profiles, handlers.savedDraft, scope, owner.id, query]);
  // Retain pinned previews, which can be read without leaving the page.
  const shown = new Set(open.map(item => item.chat));
  const items = matches.filter(row => row.type !== 'chat' || row.pinned || !shown.has(historyChat(row, list, MAIN_BOT)));
  const name = scope === 'all' ? 'all bots' : selected ? profileName(selected) : 'unavailable bot';
  const files = FILES.some(([kind]) => kind === filter);
  useEffect(() => () => { api.cancelHistory(chatId).catch(() => {}); }, [chatId, key]);
  useLayoutEffect(() => { input.current.focus(); }, []);
  useLayoutEffect(() => {
    // Results may have changed. Reissue the local query and restore the
    // same result only if the user hasn't moved on while it loaded.
    if (!restore.current || !request.data) return;
    const visit = restore.current;
    restore.current = null;
    if (document.activeElement !== input.current) return;
    const index = items.findIndex(item => historyKey(item) === visit.anchor);
    if (index < 0) return;
    results.current.closest('.history-page').scrollTop = visit.scroll;
    const button = results.current.querySelectorAll('.history-hit')[index];
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
  }, [request.data]);
  function inspect(row) {
    const page = { task: 'bots', memory: 'memory', skill: 'skills' }[row.type];
    rememberSearch?.({ chatId, page, target: row.owner, query, filter, scope, from, through, showDates, starts,
      scroll: results.current.closest('.history-page').scrollTop, anchor: historyKey(row) });
    if (row.type === 'memory') return onMemory(row.owner, row.name);
    return onManage(row.owner, row.type === 'task' ? 'tasks' : 'skills', row.jobId ?? row.name);
  }
  function change(set, value) {
    restore.current = null;
    set(value);
    setStarts([0]);
    setExpanded(null);
  }
  function clearDates() {
    change(setFrom, '');
    setThrough('');
    document.getElementById('history-from').focus();
  }
  function page(stack) {
    setExpanded(null);
    setStarts(stack);
    input.current.focus();
  }
  function keys(event) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const search = event.target === input.current;
    if (search && event.key === 'Escape' && query) { event.preventDefault(); change(setQuery, ''); return; }
    if (!search && !event.target.matches('.history-hit')) return;
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) && !(search && event.key === 'Enter')) return;
    const buttons = [...event.currentTarget.querySelectorAll('.history-hit:enabled')];
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.indexOf(event.target);
    if (event.key === 'ArrowUp') (index <= 0 ? input.current : buttons[index - 1]).focus();
    else if (event.key === 'ArrowDown') buttons[Math.min(index + 1, buttons.length - 1)].focus();
    else if (!event.repeat) { buttons[0].focus(); buttons[0].click(); }
  }
  return <main className="page history-page" aria-label={`History for ${name}`} onKeyDown={keys}>
    <div className="hstack history-query">
      <SearchField id="history-search" inputRef={input} data-page-search="true" value={query}
        label={`Search history for ${name}`} placeholder="Search by name, date or words…" maxLength={200}
        onChange={text => change(setQuery, text)} />
      <IconButton icon="reload" label="Refresh history" onClick={() => { setExpanded(null); setStarts(incomplete ? [0] : [...starts]); }} />
    </div>
    <div className="history-range">
      <Field label="Bot">
        <Select id="history-scope" value={scope} onChange={event => change(setScope, event.target.value)}>
          <option value="current">{profileName(owner)} (this bot)</option>
          <option value="all">All bots</option>
          {profiles.filter(bot => bot.id !== owner.id).map(bot => <option key={bot.id} value={bot.id}>{profileName(bot)}</option>)}
          {!selected && scope !== 'all' && <option value={scope}>Bot unavailable</option>}
        </Select>
      </Field>
      <Button className="history-date-toggle" aria-expanded={showDates} aria-controls="history-dates"
        onClick={() => setShowDates(open => !open)}>
        {showDates ? 'Hide dates' : from || through ? 'Dates · Active' : 'Filter by date'}
      </Button>
      <div id="history-dates">
        <Field label="From"><input id="history-from" type="date" value={from} max={through || '9999-12-31'} onChange={event => change(setFrom, event.target.value)} /></Field>
        <Field label="Through"><input id="history-through" type="date" value={through} min={from} max="9999-12-31" onChange={event => change(setThrough, event.target.value)} /></Field>
        {(from || through) && <CloseButton label="Clear dates" onClick={clearDates} />}
      </div>
    </div>
    {invalidRange && <FormError>Choose an end date on or after the start date.</FormError>}
    <div className="segmented" role="group" aria-label="History filters">
      {FILTERS.map(([id, label]) => <button key={id} type="button" data-filter={id} aria-pressed={id === 'files' ? files : filter === id}
        onClick={() => change(setFilter, id)}>{label}</button>)}
    </div>
    {files && <div className="history-file-types" role="group" aria-label="File types">
      {FILES.map(([id, label]) => <button key={id} type="button" aria-pressed={filter === id}
        onClick={() => change(setFilter, id)}>{label}</button>)}
    </div>}
    <OpenConversations rows={open} list={list} handlers={handlers} onClosed={() => { setStarts([...starts]); input.current?.focus(); }} />
    <p className="caption history-status" role="status">{paused ? 'Search paused. There are older items to check.' : request.data
      ? `${items.length} ${open.length ? 'other ' : ''}${items.length === 1 ? 'result' : 'results'}${newer || next != null ? ' on this page' : ''} · On this computer`
      : !invalidRange && !request.error && (offset ? 'Checking older items on this computer…' : 'Searching this computer, including older items…')}</p>
    <LoadError request={request} label="history" />
    {incomplete && <p className="page-note" role="status">Some items couldn’t be checked. Refresh history to search again.</p>}
    <ul className="history-results" ref={results} aria-label="Search results">
      {items.map(row => <HistoryRow key={historyKey(row)} row={row} chatId={chatId} owner={owner} profile={profiles.find(bot => bot.id === row.owner)} list={list}
        handlers={handlers} inspect={inspect} expanded={expanded === historyKey(row)}
        onExpand={() => setExpanded(expanded === historyKey(row) ? null : historyKey(row))} />)}
    </ul>
    {request.data && !items.length && !open.length && !paused && <Empty title={incomplete ? 'No results in the items checked' : newer ? 'No more matches'
      : query.trim() || from || through ? 'No matches' : filter === 'pinned' ? 'No kept conversations' : 'Nothing here yet'}>
      {filter === 'all' && !query.trim() && !from && !through ? `Conversations, reports, tasks, files, memories and skills for ${name} will appear here.`
        : <Button variant="text" small onClick={() => { clearDates(); setQuery(''); setFilter('all'); input.current.focus(); }}>Clear filters</Button>}
    </Empty>}
    {(newer || next != null) && <div className="row-actions">
      {newer && <Button small onClick={() => page(starts.slice(0, -1))}>Newer items</Button>}
      {next != null && <Button small onClick={() => page([...(paused ? starts.slice(0, -1) : starts), next])}>
        {paused ? 'Continue search' : 'Search older items'}
      </Button>}
    </div>}
  </main>;
}
