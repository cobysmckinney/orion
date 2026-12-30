import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Markdown } from './Markdown.jsx';
import { Button, CopyButton, FormError, useLoader, useMinute } from './ui.jsx';
import { useSubmission } from './EditorForm.jsx';
import { useChatActions } from './chat-actions.js';
import { SpeakingBot } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { BRIDGE_NAME } from '../ipc/contract.js';
import { formatDate } from './date-format.js';
import { briefActions, briefDraft, briefFollowUp, briefItemKey, briefParts, tomorrowLocal } from './briefing.js';

const api = window[BRIDGE_NAME];
const CHANGED = 'brief-decision-changed';

export function Briefing({ text, owner, active = false, receipt, completed }) {
  const speaker = useContext(SpeakingBot);
  const parts = useMemo(() => active ? null : briefParts(text), [active, text]);
  if (!parts) return <Markdown text={text} receipt={receipt} completed={completed} />;
  return <DecisionBrief bot={owner ?? speaker ?? MAIN_BOT} parts={parts} />;
}

function useDecisions(bot, parts) {
  const owner = bot === MAIN_BOT ? null : bot;
  const scope = useMemo(() => Symbol('brief'), [owner, parts]);
  const { data, error, reload, setData } = useLoader(async () => {
    const keys = await Promise.all(parts.map(part => part.item ? briefItemKey(owner, part) : null));
    return { keys, saved: await api.brief.status(owner, keys.filter(Boolean)) };
  }, null, scope);
  // The same report can be open in the conversation and the task list.
  useEffect(() => {
    const changed = ({ detail }) => {
      if (detail.source !== scope && detail.owner === owner && data?.keys.includes(detail.id)) reload();
    };
    window.addEventListener(CHANGED, changed);
    return () => window.removeEventListener(CHANGED, changed);
  }, [scope, data, reload]);
  const { run, saving, error: saveError, setError } = useSubmission(async (index, action, date = '') => {
    const id = data.keys[index];
    const existing = data.saved[id];
    const active = existing && (!existing.until || existing.until > Date.now());
    const decision = await api.brief.change(owner, id, action, date, active ? existing.revision : null);
    setData({ ...data, saved: { ...data.saved, [id]: decision } });
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: { source: scope, owner, id } }));
  }, reload);
  return { data, pending: saving || !data, change: run, error: error || saveError, reload: () => { setError(''); reload(); } };
}

function MoreActions({ part, bot, disabled, change, now }) {
  const [date, setDate] = useState('');
  const actions = useChatActions();
  return <details className="brief-more">
    <summary>Resolve, snooze or follow up</summary>
    <div className="brief-options">
      <Button small disabled={disabled} onClick={() => change('resolve')}>Resolve</Button>
      <Button small onClick={() => actions.taskDraft(bot, briefFollowUp(part))}>Follow up…</Button>
    </div>
    <p className="caption">Decisions stay in Gizmo. A change to the item brings it back. Follow up opens a task draft.</p>
    <fieldset className="brief-snooze" disabled={disabled}>
      <legend>Snooze until</legend>
      <div className="brief-options">
        <Button small onClick={() => change('today')}>Later today</Button>
        <Button small onClick={() => change('tomorrow')}>Tomorrow</Button>
      </div>
      <div className="brief-options">
        <input aria-label="Choose snooze date" type="date" min={tomorrowLocal(now)} value={date}
          onChange={event => setDate(event.target.value)} />
        <Button small disabled={!date || date < tomorrowLocal(now)} onClick={() => change('date', date)}>Snooze</Button>
      </div>
      <p className="caption">Later today lasts up to 3 hours, ending at midnight. Other dates start at 8 a.m. local time.</p>
    </fieldset>
  </details>;
}

function DecisionBrief({ bot, parts }) {
  const actions = useChatActions();
  const { data, pending, change, error, reload } = useDecisions(bot, parts);
  const [shown, setShown] = useState(null);
  const now = useMinute();
  const root = useRef(null);
  const focus = useRef(null);
  useEffect(() => {
    if (pending || focus.current === null) return;
    root.current?.querySelector('[data-brief-index="' + focus.current + '"] button:not(:disabled)')?.focus({ preventScroll: true });
    focus.current = null;
  }, [pending, data]);
  function decide(index, action, date) {
    focus.current = index;
    setShown(null);
    change(index, action, date);
  }
  const loading = !data && !error;
  return <section className="decision-brief" aria-label="Daily brief" aria-busy={loading} ref={root}>
    {loading && <p role="status" className="subtext">Checking saved decisions…</p>}
    {error && <div className="brief-options"><FormError>{error}</FormError><Button small onClick={reload}>Reload decisions</Button></div>}
    {parts.map((part, index) => {
      const { heading, item, draft, source, checked, text } = part;
      if (heading) return <h3 key={index}>{heading}</h3>;
      if (!item) return <Markdown key={index} text={text} />;
      const saved = data?.saved[data.keys[index]];
      if (saved && (!saved.until || saved.until > now)) return <div className="brief-hidden subtext" key={index} data-brief-index={index}>
        <span role="status">{saved.action === 'dismiss' ? 'Dismissed' : saved.action === 'resolve' ? 'Resolved'
          : 'Snoozed until ' + formatDate(saved.until, { dateStyle: 'medium', timeStyle: 'short' })}</span>
        <Button small variant="text" disabled={pending} onClick={() => decide(index, 'undo')}>Undo</Button>
      </div>;
      const { reply, watch } = briefActions(part);
      return <div className="brief-item" key={index} data-brief-index={index} hidden={loading}>
        <Markdown text={item} />
        {(!source || !checked) && <p className="caption">{[!source && 'No source link', !checked && 'Check date or time unavailable'].filter(Boolean).join(' · ')}</p>}
        <div className="row-actions">
          {draft ? <Button small aria-expanded={shown === index} onClick={() => setShown(shown === index ? null : index)}>
            {shown === index ? 'Hide draft' : 'Show draft'}
          </Button> : reply && <Button small onClick={() => actions.briefDraft(bot, briefDraft(item))}>Draft a reply</Button>}
          {watch && <Button small onClick={() => actions.taskDraft(bot, { watch: true, context: item })}>Watch for a reply</Button>}
          <Button small variant="text" disabled={pending} onClick={() => decide(index, 'dismiss')}>Dismiss</Button>
        </div>
        {draft && shown === index && <div className="brief-reply">
          <p>{draft}</p>
          <div className="row-actions">
            <CopyButton text={draft} label="Copy draft" />
            <Button small onClick={() => actions.briefDraft(bot, briefDraft(item, draft))}>Revise in chat</Button>
          </div>
        </div>}
        <MoreActions part={part} bot={bot} disabled={pending} now={now} change={(action, date) => decide(index, action, date)} />
      </div>;
    })}
  </section>;
}
