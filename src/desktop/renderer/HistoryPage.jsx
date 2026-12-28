import React, { useLayoutEffect, useRef, useState } from 'react';
import { MAIN_BOT } from './bot-appearance.js';
import { formatDate } from './date-format.js';
import { Button, Empty, FormError, SearchField, useLoader } from './ui.jsx';
import { Icon, IconButton } from './Icons.jsx';
import { LoadError } from './LoadError.jsx';
import { RunReport } from './RunReport.jsx';
import { Markdown } from './Markdown.jsx';
import { useSubmission } from './EditorForm.jsx';

const FILTERS = [
  ['all', 'All'], ['chats', 'Conversations'], ['pinned', 'Pinned'],
  ['reports', 'Reports'], ['tasks', 'Tasks'], ['files', 'Files'],
];
const TYPES = { chat: ['chat', 'Conversation'], report: ['doc', 'Report'], task: ['clock', 'Task'], file: ['folder', 'File'] };
const keyOf = row => row.reportId ?? row.jobId ?? [row.type, row.chatId || row.sessionId,
  row.artifactId ?? row.fileId ?? row.attachmentId ?? (row.inChat ? row.at + row.name : '')].join('/');

// An artifact id belongs to one conversation. /new can reuse both the
// chat id and 'a1'. Fall back to the checked save if that happens.
function liveChat(row, list, owner) {
  return row.chatId && list.find(chat => chat.id === row.chatId && (chat.botId ?? MAIN_BOT) === owner &&
    (chat.conversationId ? chat.conversationId === row.conversationId : chat.sessionId && chat.sessionId === row.sessionId));
}

function SavedChat({ chatId, row, onResume }) {
  const [page, setPage] = useState(row.page ?? 0);
  const detail = useLoader(() => window.orion.historyDetail(chatId, row.sessionId, page), null, page);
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

function HistoryRow({ row, chatId, owner, list, handlers, onTasks, expanded, onExpand }) {
  const [icon, type] = TYPES[row.type];
  const live = liveChat(row, list, owner.id);
  const preview = row.type === 'report' || (row.type === 'chat' && !live && row.sessionId);
  const folder = row.type === 'file' && !row.inChat && (!row.artifactId || !live?.ready);
  const open = useSubmission(async () => {
    if (preview) return onExpand();
    if (row.type === 'task') return onTasks(owner.id, 'tasks', row.jobId);
    if (row.type === 'file') {
      if (row.fileId && live) return window.orion.chats.revealFile(live.id, row.fileId);
      if (row.inChat && live) return handlers.openWork(live.id);
      if (folder && row.sessionId && !row.fileId) return window.orion.revealHistoryFile(chatId, row.sessionId, row.attachmentId ?? row.artifactId);
      if (live?.ready && row.artifactId) {
        handlers.openWork(live.id);
        handlers.chatActions.openArtifact(live.id, row.artifactId);
        return;
      }
    } else if (live) return handlers.openWork(live.id);
    throw new Error('This item is no longer available. Refresh history.');
  });
  const meta = [type, row.pinned && 'Pinned', row.done && 'Done', row.status].filter(Boolean).join(' · ');
  const action = folder ? 'Show in folder' : row.inChat ? 'Open conversation' : preview ? (expanded ? 'Hide' : 'Read') : 'Open';
  return <li className="history-item" data-kind={row.type} data-history-chat={row.chatId}>
    <button className="history-hit" type="button" onClick={() => open.run()} aria-disabled={open.saving || undefined}
      aria-expanded={preview ? expanded : undefined} title={action}>
      <Icon name={row.pinned ? 'pin' : icon} size={17} />
      <span className="history-copy">
        <span className="history-meta caption">
          <span>{meta}</span>{row.at > 0 && <time dateTime={new Date(row.at).toISOString()}>
            {formatDate(row.at, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
        </span>
        <strong>{row.title}{row.name && row.name !== row.title && <span className="caption"> · {row.name}</span>}</strong>
        {row.snippet && row.snippet !== row.title && <span className="history-snippet subtext">{row.snippet}</span>}
      </span>
      <span className="sr-only">{action}</span>
      <Icon name={folder ? 'external' : preview ? 'chevron' : 'arrow'} size={15} />
    </button>
    <FormError>{open.error}</FormError>
    {preview && expanded && <div className="history-body">
      {row.type === 'report' ? <RunReport id={row.reportId} initialPage={row.page}>{(run, body) => <>
        {run.errors.length > 0 && <p>{run.errors.join('\n')}</p>}{body}
      </>}</RunReport> : <SavedChat chatId={chatId} row={row} onResume={owner.id === MAIN_BOT ? handlers.openSession : null} />}
    </div>}
  </li>;
}

// The owner key on HistoryPage resets query, paging and focus when the
// selected bot changes. useLoader hides the old hits during the debounce.
export function HistoryPage({ chatId, owner, list, handlers, onTasks, refresh }) {
  const input = useRef(null), results = useRef(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [starts, setStarts] = useState([0]);
  const [expanded, setExpanded] = useState(null);
  const offset = starts.at(-1);
  const key = JSON.stringify([query, filter, offset]);
  const request = useLoader(() => window.orion.searchHistory(chatId, query, filter, offset), refresh, key, query ? 160 : 0);
  const { items = [], next, incomplete } = request.data ?? {};
  const name = owner.qualifiedName ?? owner.name;
  useLayoutEffect(() => { input.current.focus(); }, []);
  function change(text, kind) {
    setQuery(text);
    setFilter(kind);
    setStarts([0]);
    setExpanded(null);
  }
  function page(stack) {
    setExpanded(null);
    setStarts(stack);
    input.current.focus();
  }
  function keys(event) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const search = event.target === input.current;
    if (search && event.key === 'Escape' && query) { event.preventDefault(); change('', filter); return; }
    if (!search && !event.target.matches('.history-hit')) return;
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) && !(search && event.key === 'Enter')) return;
    const buttons = [...results.current.querySelectorAll('.history-hit:enabled')];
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
        onChange={text => change(text, filter)} />
      <IconButton icon="reload" label="Refresh history" onClick={() => { setExpanded(null); request.reload(); }} />
    </div>
    <div className="segmented" role="group" aria-label="History filters">
      {FILTERS.map(([id, label]) => <button key={id} type="button" data-filter={id} aria-pressed={filter === id}
        onClick={() => change(query, id)}>{label}</button>)}
    </div>
    <p className="caption history-status" role="status">{request.data
      ? `${items.length} ${items.length === 1 ? 'result' : 'results'}${offset || next != null ? ' on this page' : ''} · On this computer`
      : !request.error && 'Searching on this computer…'}</p>
    <LoadError request={request} label="history" />
    {incomplete && <p className="page-note">Some items couldn’t be checked. Refresh history to search again.</p>}
    <ul className="history-results" ref={results} aria-label="Search results">
      {items.map(row => <HistoryRow key={keyOf(row)} row={row} chatId={chatId} owner={owner} list={list}
        handlers={handlers} onTasks={onTasks} expanded={expanded === keyOf(row)}
        onExpand={() => setExpanded(expanded === keyOf(row) ? null : keyOf(row))} />)}
    </ul>
    {request.data && !items.length && <Empty title={next != null || offset ? 'No matches on this page'
      : query.trim() ? 'No matches' : filter === 'pinned' ? 'No pinned conversations' : 'Nothing here yet'}>
      {filter === 'all' && !query.trim() ? `Conversations, reports, tasks and files for ${name} will appear here.`
        : <Button variant="text" small onClick={() => { change('', 'all'); input.current.focus(); }}>Show all history</Button>}
    </Empty>}
    {(offset > 0 || next != null) && <div className="row-actions">
      {offset > 0 && <Button small onClick={() => page(starts.slice(0, -1))}>Newer items</Button>}
      {next != null && <Button small onClick={() => page([...starts, next])}>Search older items</Button>}
    </div>}
  </main>;
}
