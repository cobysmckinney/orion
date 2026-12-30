import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon, CloseButton, IconButton } from './Icons.jsx';
import { BRAND } from './brand.js';
import { BotAvatar, BotBadge, BotOwner } from './BotAvatar.jsx';
import { followUpChoices, followUpTarget, mentionedFollowUp } from './bot-follow-up.js';
import { ALL_GROUP_ID, MAIN_BOT_IDENTITY, MAX_INVITES, botMentions, canInviteMore, insertMention, matchingBots, menuInvitation, removeMention, invitationPeers, invitationProblem } from '../../bot-mentions.js';
import { dutySeats, invitedDuties } from '../../bot-duties.js';
import { GroupDuties } from './GroupDuties.jsx';
import { ReplyQuote } from './ReplyQuote.jsx';
import { DictationButton } from './Dictation.jsx';
import { Button, useMenu, onMenuKeys, MenuItem } from './ui.jsx';
import { mayTakeFocus } from './focus-policy.js';
import { heldSkillCommand } from './workspace-view.js';
import { finishDictation, insertDictation } from './dictation-recorder.js';
import { ANSWER_PLACEHOLDER } from '../../approval-wording.js';
import { acceptsAttachments } from '../../message-input.js';
import { assertAttachmentRoom, assertPastedSize } from '../../attachment-limits.js';
import { chipRanges } from './references.js';
import './message-input.js';
import { BUSY_ATTACH_MESSAGE, BUSY_COMMAND_MESSAGE, EMPTY_SIDE_QUESTION_MESSAGE, STAGED_ATTACHMENTS_NOTE, activeSuggestion, busyInputAction, canSend, commandSuggestions, mergeAttachments, pasteAction, questionAsMessage, recallStep, sendsAsTyped, sideQuestion, stageDraftFiles, stagePastedFile } from './composer-input.js';

const api = window.orion;
const destinations = [['update', 'Update current task'], ['queue', 'Queue next task'], ['side', 'Ask a side question']];
const PREVIEW_LOCK = 'Choose Continue here first';

// note: said under the chips while they cannot be sent (a task is running).
function AttachmentChips({ attachments, note, onRemove }) {
  if (!attachments.length) return null;
  return <>
    <ul className="attachment-chips" aria-label="Attachments">
      {attachments.map(item => <li className="attachment-chip reference-chip inline-row" title={item.name} key={item.id}>
        <Icon name="clip" size={13} /><span className="attachment-name truncate">{item.name}</span>
        <CloseButton label={`Remove ${item.name}`} onClick={() => onRemove(item.id)} />
      </li>)}
    </ul>
    {note && <p id="attachment-note" className="attachment-note caption">{note}</p>}
  </>;
}

function FailedText({ text }) {
  if (!text) return null;
  const preview = text.replace(/\s+/g, ' ').slice(0, 140);
  const full = <span className="failed-send-text">{text}</span>;
  return text.length <= 140 && !/\n.*\n.*\n/.test(text) ? full
    : <details><summary>{preview}{preview.length < text.length && '…'}</summary>{full}</details>;
}

// Retry needs the original message and recipients. After a reload only
// the attachments are known, so they need explicit review in a new draft.
const unsentKinds = { side: 'question', update: 'follow-up', queue: 'queued request', attachments: 'attachments' };
function FailedSends({ items, occupied, busy, waiting, turn, conversation, onSend, onRestore, onDiscard }) {
  if (!items.length) return null;
  return <ul className="failed-sends" aria-label="Unsent messages">
    {items.map(item => {
      const command = item.kind === 'command';
      const message = questionAsMessage(item);
      const ended = item.kind === 'update' && (!busy || !turn || item.turn !== turn);
      const changed = ended || item.conversation !== conversation;
      const locked = Boolean(item.pending) || waiting;
      const files = item.attachments.map(file => file.name).join(', ');
      return <li key={item.id} className="failed-send">
        <div className="failed-send-preview">
          {command ? <b>Skill command</b> : <strong>Unsent {unsentKinds[item.kind] ?? 'message'}</strong>}
          {item.quote && <blockquote className="quoted-passage">{item.quote.text}</blockquote>}
          <FailedText text={item.text} />
          {files && <span className="caption"><Icon name="clip" size={13} /> {files}</span>}
          {item.invitees?.length > 0 && <span className="caption">Invited bots: {item.invitees.length}</span>}
          {item.workLabel && <span className="caption">Follow up with {item.workLabel}</span>}
        </div>
        <div className="wrap-row failed-send-actions">
          {!command && item.kind !== 'attachments' && <Button small disabled={locked || changed || (busy && item.kind === 'submit')} onClick={() => onSend(item, 'retry')}>
            {item.pending === 'retry' ? 'Retrying…' : 'Retry'}
          </Button>}
          {message && !changed && <Button small disabled={locked || busy} onClick={() => onSend(message, 'send')}>
            {item.pending === 'send' ? 'Sending…' : 'Send normally'}
          </Button>}
          <Button small disabled={locked || occupied || (busy && (command || !!message || item.kind === 'submit'))} onClick={() => onRestore(message ?? item)}>
            {command ? 'Use command' : message ? 'Edit as message' : 'Restore'}
          </Button>
          <Button small variant="text" disabled={Boolean(item.pending)} onClick={() => onDiscard(item)}>
            {item.pending === 'discard' ? 'Discarding…' : 'Discard'}
          </Button>
        </div>
        {!command && changed && <span className="caption">The original task ended. Review the message before sending again.</span>}
      </li>;
    })}
    {occupied && <li className="caption">Send or clear your current draft to edit another message.</li>}
  </ul>;
}

// Each chip removes its own handle. A group and a direct mention can
// overlap, so also show the actual recipients, once each.
function Invitations({ invited, recipients, lead, problem, attachments, returning, onRemove, limitHelp, assignments, editDuties }) {
  if (!invited.length) return null;
  const grouped = invited.some(target => target.members);
  const audience = grouped ? (recipients.length === 1 ? '1 bot sees' : `${recipients.length} bots see`) : 'Invited bots see';
  return <div className="invitation-bar">
    <ul className="invited-bots" aria-label="Invited bots">
      {invited.map(bot => <li key={bot.id} className="inline-row">
        {bot.members ? <Icon name="agents" size={18} /> : <BotAvatar id={bot.id} size={19} />}
        <BotOwner bot={bot} />
        <CloseButton label={`Remove @${bot.handle}`} onClick={() => onRemove(bot)} />
      </li>)}
    </ul>
    {grouped && !problem && <ul className="group-recipients wrap-row" aria-label="Bots receiving this message" tabIndex={0}>
      {recipients.map(bot => <li key={bot.id} className="inline-row">
        <BotAvatar id={bot.id} size={19} /><BotOwner bot={bot} />
      </li>)}
    </ul>}
    {!problem && !!dutySeats(invited).length && <Button small onClick={editDuties} aria-haspopup="dialog" className="assign-duties">
      {assignments ? `Edit duties (${assignments.duties.length})` : 'Assign duties'}
    </Button>}
    <p className="caption" id="invite-scope" role="status" data-warning={Boolean(problem) || undefined}>
      <strong>Lead · {lead}. </strong>
      {!problem && <span className="sr-only">Sharing with {recipients.map(bot => bot.qualifiedName ?? bot.name).join(', ')}. </span>}
      {problem || audience + ' this message and board posts.' + (returning ? ' Using previous work from ' + returning + '.' : '') +
        (attachments ? ' They won’t receive attachments.' : '')}
      {!problem && limitHelp}
    </p>
  </div>;
}

function GroupCommand({ group, onClick, disabled }) {
  const everyone = group.id === ALL_GROUP_ID;
  const names = group.members.map(bot => bot.qualifiedName ?? bot.name).join(', ');
  return <MenuItem id={everyone ? 'invite-everyone' : undefined} disabled={disabled} onClick={onClick}>
    <Icon name="agents" size={19} />
    <span>{everyone ? 'Invite everyone' : 'Use @' + group.handle + ' instead'} ({group.members.length})
      <small>{names}</small>
    </span>
  </MenuItem>;
}

function RecipientMenu({ choices, target, recipient, onChoose, onInvite, compact, mentioned, groups }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  const { selected, stale, handoff } = target;
  const { replacements, onReplace, savedGroups, everyone, onGroup, blockAll } = groups;
  const label = compact ? 'Choose recipients' : selected ? 'With ' + selected.label : stale ? 'Choose again'
    : handoff === 'solo' ? recipient + ' only' : 'Choose a contributor';
  const inviteFirst = compact && (!!onInvite || replacements.length > 0);
  return <div className="tool-menu-root follow-up-menu" ref={root}>
    <button ref={trigger} type="button" id={compact ? 'invite-bot' : 'continue-with'} className={compact ? 'icon-button' : 'inline-row follow-up-choice'}
      title={compact ? 'Choose recipients or type @ to invite' : label} aria-label={label}
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
      {compact ? '@' : <>
        {selected?.bots.length === 1 ? <BotAvatar id={selected.bots[0].id} size={19} /> :
          <Icon name={handoff === 'solo' ? 'chat' : selected ? 'agents' : 'history'} size={17} />}
        <span>{label}</span><Icon name="chevron" size={14} />
      </>}
    </button>
    {open && <div className="tool-menu" role="menu" aria-label="Choose recipients" onKeyDown={onMenuKeys}>
      {!replacements.length && <MenuItem id="invite-someone" autoFocus={inviteFirst} disabled={!onInvite} onClick={act(onInvite)}>
        <Icon name="agents" size={19} /><span>Invite someone<small>Type @ to name a bot or group</small></span>
      </MenuItem>}
      {replacements.map((bot, index) => <MenuItem key={bot.id} className="header-menu-item replace-invitee"
        autoFocus={index === 0} onClick={act(() => onReplace(bot))}>
        {bot.members ? <Icon name="agents" size={19} /> : <BotAvatar id={bot.id} size={19} />}
        <span>Replace @{bot.handle}…</span>
      </MenuItem>)}
      {savedGroups.map(group => <GroupCommand key={group.id} group={group} onClick={act(() => onGroup(group))} />)}
      {everyone && <GroupCommand group={everyone} disabled={blockAll} onClick={act(() => onGroup(everyone))} />}
      <div className="header-menu-sep" role="separator" />
      {choices.map((option, index) => <MenuItem key={option.key} autoFocus={!inviteFirst && index === 0} role="menuitemradio"
        aria-checked={selected === option} onClick={act(() => onChoose(option.key))}>
        {option.bots.length === 1 ? <BotAvatar id={option.bots[0].id} size={21} /> : <Icon name="agents" size={20} />}
        <span>Continue with {option.label}<small>{mentioned ? 'Replace mentions · ' : ''}
          {!option.local ? 'From ' + option.from : option.writers ? option.bots.length === 1 ? 'Draft writer' : 'Draft writers' : 'Last contribution here'}
        </small></span>
      </MenuItem>)}
      <MenuItem role="menuitemradio" autoFocus={!inviteFirst && !choices.length} aria-checked={handoff === 'solo'} onClick={act(() => onChoose('solo'))}>
        <Icon name="chat" size={17} /><span>Current bot only<small>{recipient}{mentioned ? ' · Remove mentions' : ' · No guests'}</small></span>
      </MenuItem>
      {handoff === 'solo' && <MenuItem id="allow-suggestions" onClick={act(() => onChoose('normal'))}>
        <Icon name="agents" size={17} /><span>Allow suggestions<small>Use your usual invitation rules</small></span>
      </MenuItem>}
    </div>}
  </div>;
}

function FollowUpBar({ menu, attached }) {
  const { target, recipient, onChoose } = menu;
  const { selected, stale, offer } = target;
  return <div className="invitation-bar follow-up-bar">
    <div className="inline-row follow-up-chip">
      <RecipientMenu {...menu} />
      {selected && <CloseButton label={`Send to ${recipient} only`} onClick={() => onChoose('solo')} />}
    </div>
    <p className="caption" id="follow-up-scope" role="status" data-warning={stale || undefined}>
      <strong>Lead · {recipient}. </strong>
      {selected && <span className="sr-only">Sharing with {selected.label}. </span>}
      {stale ? 'That reply or writer is unavailable. Choose who should help before sending.' :
        selected?.direct ? 'This bot will use its last work from your chat together.' :
        selected ? (selected.local ? '' : `From ${selected.from}. `) + 'Each bot gets this message and its own previous work.' :
        offer && menu.choices.length ? 'Choose a previous contribution to use it here.' : 'No other bots will be invited.'}
      {attached && selected && ' Attachments stay with ' + recipient + '.'}
    </p>
  </div>;
}

function BotDescription({ bot }) {
  if (bot.folderUnavailable) return <span className="truncate">Working folder unavailable</span>;
  // In a narrow composer, show what matched before a long @handle.
  const handle = !bot.qualifiedName && bot.name !== bot.handle ? '@' + bot.handle : '';
  const main = bot.id === MAIN_BOT_IDENTITY.id;
  const detail = [main && 'Main bot', bot.rosterSpecialty, handle].filter(Boolean).join(' · ') || 'No specialty listed';
  return <span className="truncate" title={detail}>{detail}</span>;
}

function groupDescription(group) {
  const count = group.members.length === 1 ? '1 bot' : `${group.members.length} bots`;
  return `Group · @${group.handle} · ${count}`;
}

function Suggestions({ items, highlighted, choose }) {
  if (!items.length) return null;
  const bots = Boolean(items[0].handle);
  const label = items.some(item => item.members) ? 'Invite a bot or group' : 'Invite a bot';
  return <div id="suggestions" role="listbox" aria-label={bots ? label : 'Commands'} className={bots ? 'bot-options' : undefined}>
    {items.map((item, index) => <button type="button" role="option" id={`suggestion-${index}`} tabIndex={-1} aria-selected={index === highlighted}
      key={item.id ?? item.command} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
      {item.members ? <>
        <Icon name="agents" size={28} />
        <strong className="truncate">{item.name}</strong>
        <span className="truncate">{groupDescription(item)}</span>
      </> : bots ? <>
        <BotAvatar id={item.id} size={28} />
        <strong className="truncate">{item.name}</strong>
        {item.qualifiedName && <BotBadge bot={item} />}
        <BotDescription bot={item} />
      </> : <>
        <strong>{item.command}</strong>{item.usage && <code className="suggestion-usage">{item.usage}</code>}<span>{item.description}</span>
      </>}
    </button>)}
  </div>;
}

// The message box of one chat. It is keyed by chat, so its text and staged
// attachments start from `saved` and report every change back through
// onDraft; switching chats keeps each chat's draft.
// Draft requests fill an empty box (returned follow-ups), append to the
// existing draft (invitations and panel suggestions), or insert a starter.
// attachRequest: opens the file picker whenever it changes.
// While a task runs, plain text is a follow-up for it (onUpdate); "/btw
// question" asks a side question at any time (onSide), answered in the side
// panel: sideOpen says it is showing, and Escape closes it (onCloseSide).

// The last part of a folder path ("C:" for a drive root).
function folderName(path) {
  const parts = String(path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? String(path ?? '');
}

// The plus menu: attach files, or choose the folder Gizmo works in
// (without one it works in its default workspace), or open that folder.
// The main process shows the dialogs; this only asks for them.
// folder: { directory, ready, onPick, onClear, onOpen }. locked: a task runs
// or a question waits. Staged files can also go to a new, queued task.
function AttachMenu({ folder, locked, preview, filesLocked, busy, onAttach }) {
  const { open, setOpen, root, trigger, act } = useMenu();
  const lockedNote = preview ? PREVIEW_LOCK : locked ? 'Finish or stop the current task first' : '';
  return <div className="tool-menu-root" ref={root}>
    <IconButton ref={trigger} id="attach" icon="plus" size={21} label="Attach files or work in a folder" title="Attach files, or choose a folder to work in"
      aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} />
    {open && <div className="tool-menu attach-menu" role="menu" aria-label="Attach" onKeyDown={onMenuKeys}>
      <MenuItem id="attach-files" autoFocus={!filesLocked} disabled={filesLocked} onClick={act(onAttach)}>
        <Icon name="clip" size={16} /><span>Attach files…<small>{filesLocked ? lockedNote : busy ? 'Only a new task can include files' : 'Or drop or paste them on the message box'}</small></span></MenuItem>
      {folder?.ready && <MenuItem id="folder-pick" disabled={locked} onClick={act(folder.onPick)}>
        <Icon name="folder" size={16} /><span>{folder.directory ? 'Work in a different folder…' : 'Work in a folder…'}<small>{lockedNote || 'Gizmo reads and saves files there'}</small></span></MenuItem>}
      {folder?.ready && folder.onOpen && <MenuItem id="folder-open" autoFocus={filesLocked} onClick={act(folder.onOpen)}>
        <Icon name="external" size={16} /><span>{folder.directory ? `Open ${folderName(folder.directory)}` : "Open Gizmo's workspace"}</span></MenuItem>}
    </div>}
  </div>;
}

// The folder the chat works in, as a chip beside the mode; × goes back to
// the default workspace.
function FolderChip({ folder, locked, preview }) {
  if (!folder?.ready || !folder.directory || folder.isDefault) return null;
  return <span className="folder-chip" title={`Gizmo works in ${folder.directory}`}>
    <Icon name="folder" size={14} /><span className="folder-name">{folderName(folder.directory)}</span>
    <CloseButton id="folder-clear" label={`Stop working in ${folder.directory}`}
      title={preview ? PREVIEW_LOCK : locked ? 'Finish or stop the current task to change the folder' : 'Stop working in this folder (back to the default workspace)'}
      onClick={folder.onClear} disabled={locked} />
  </span>;
}

// recipient: who the message goes to (a bot's name in the chat with that bot).
// Sending a message resumes work marked Done.
// folder: the chat's folder and its actions (AttachMenu, FolderChip).
// sentHistory(): this chat's own sent messages, oldest first, for Up-arrow
// recall; read when an arrow is pressed, not on every streamed frame.
// onFailed: a send was rejected, whether or not this composer is still on screen.
export function Composer({ chatId, chats = [], busy, waiting, covered, answering = false, commands, sentHistory = () => [], saved, onDraft, onSubmit, onUpdate, onSide, sideOpen = false, onCloseSide, onStop, onError, draft, attachRequest, inputRef, recipient = BRAND, profiles, groups, botId,
  failedSends = [], hydrated = true, recoveringFiles = false, onSending, onFailed, onResolve, onRestored, turn, conversation, conversationId, hasQueue, onRules,
  done = false, folder = null, workspaceMismatch = false }) {
  // Keep an explicit choice (including Send now) visible until sending.
  // A file copy does not own the destination of text already in the box.
  const [chosenMode, setChosenMode] = useState(saved?.mode ?? null);
  const mode = chosenMode ?? 'update';
  const [review, setReview] = useState(saved?.review);
  const [staging, setStaging] = useState(saved?.staging ?? null);
  const pendingFiles = useRef(staging);
  const [addressed, setAddressed] = useState(saved?.addressed ?? null);
  const taskAddress = busy ? turn ?? 'starting' : 'new';
  const [choice, setChoice] = useState(saved?.choice ?? null);
  const [assignmentDraft, setAssignments] = useState(saved?.assignments ?? null);
  const [editingDuties, setEditingDuties] = useState(false);
  const queueing = mode === 'queue';
  // A prompt only accepts an answer on its own card. The user can still
  // opt into composing a separate, queued task without answering it.
  const canQueueAside = !!(answering && waiting && busy && conversationId);
  const blocked = workspaceMismatch || waiting && !(canQueueAside && queueing);
  const filesLocked = blocked || busy && !conversationId || !hydrated;
  const [text, setText] = useState(saved?.text ?? '');
  const [clearing, setClearing] = useState(false);
  const [quote, setQuote] = useState(saved?.quote ?? null);
  const [compactPaths, setCompactPaths] = useState(saved?.compactPaths ?? false);
  const [restoring, setRestoring] = useState(null);
  // Live words are a preview. Only a finished recording changes the draft
  // kept across chat switches and navigation.
  const [preview, setPreview] = useState(null);
  const dictationBase = useRef(null);
  // A dialog or a whole-window panel can cover a still-mounted chat.
  // Let the sidebar's layout effect make room for both panes first, then
  // discard before the next paint if the controls are still hidden.
  useLayoutEffect(() => {
    const recording = dictationBase.current;
    if (!covered || !recording) return;
    let hidden = true;
    queueMicrotask(() => { if (hidden && dictationBase.current === recording) recording.discard(); });
    return () => { hidden = false; };
  }, [covered]);
  const dictating = preview !== null;
  const displayedText = preview ?? text;
  const [attachments, setAttachments] = useState(saved?.attachments ?? []);
  // Files alone can start a queued draft. Check both when copying starts
  // and when it finishes: the user can type, switch bots or lose the turn.
  const queueEmptyDraft = !!(busy && !waiting && conversationId && !chosenMode && !addressed &&
    !displayedText.trim() && !quote && !attachments.length && !dictating);
  const [selected, setSelected] = useState(0);
  const [cursor, setCursor] = useState(-1);
  const pendingCaret = useRef(null);
  const [dragging, setDragging] = useState(false);
  // Which sent message Up/Down shows in the box (null: the box's own text).
  const recalled = useRef(null);
  const lastStarter = useRef(saved?.starter ?? null);
  const input = inputRef;
  const marker = useRef(null);
  // The @ button previews an insertion. Leaving by shortcut may unmount
  // this field without a blur, so save the draft before that insertion.
  useLayoutEffect(() => {
    const invite = marker.current?.text === text ? marker.current : null;
    const value = invite?.before ?? text;
    if (lastStarter.current?.value !== value) lastStarter.current = null;
    // If an automatic start or completion occurs mid-draft, require an
    // explicit choice before readdressing the text to a different task.
    const target = mode === 'update' && value.trim() ? addressed ?? staging?.addressed ?? taskAddress : null;
    if (addressed !== target) setAddressed(target);
    onDraft({ text: value, attachments, staging, mode: chosenMode, quote, compactPaths, review, addressed: target, choice, assignments: assignmentDraft, starter: lastStarter.current, selection: invite?.selection, scrollTop: invite?.scrollTop });
    // Acknowledge only after this chat has saved the committed value. If
    // typing won the race, the store keeps the other message separately.
    if (restoring) {
      onRestored(restoring.nonce, Boolean(restoring.text && restoring.text !== value));
      setRestoring(null);
    }
  }, [text, quote, compactPaths, attachments, staging, chosenMode, review, addressed, taskAddress, choice, assignmentDraft, restoring]);
  // Register synchronously: one paste can start several reads before React
  // renders, and requestSubmit() can bypass a disabled Send button.
  const addAttachments = (load, count) => {
    // Wait until any files from the previous window have been accounted
    // for. Otherwise our own copy could appear in the initial snapshot.
    if (!hydrated) { onError(new Error(BUSY_ATTACH_MESSAGE)); return; }
    const destination = { chatId, conversation, conversationId, addressed: addressed ?? taskAddress, queueEmptyDraft };
    pendingFiles.current = stageDraftFiles(pendingFiles.current, destination, load, onError, count);
    setStaging(pendingFiles.current);
  };
  const discardPendingFiles = () => {
    const batch = pendingFiles.current;
    if (!batch) return;
    pendingFiles.current = null;
    setStaging(null);
    batch.ready.then(added => {
      if (!added.length) return;
      for (const file of added) api.chats.removeAttachment(batch.chatId, file.id).catch(() => {});
      onError(new Error('The draft changed before the files were ready. Attach them again.'));
    });
  };
  // The promise belongs to the saved draft. Only its current composer can
  // take the result, even if the user left and came back during the copy.
  useLayoutEffect(() => {
    if (!staging || pendingFiles.current !== staging) return;
    if (staging.chatId !== chatId || staging.conversation !== conversation || (staging.conversationId && staging.conversationId !== conversationId)) {
      discardPendingFiles();
      return;
    }
    let current = true;
    staging.ready.then(added => {
      if (!current || pendingFiles.current !== staging) return;
      pendingFiles.current = null;
      setStaging(null);
      if (!added.length) return;
      if (staging.queueEmptyDraft && queueEmptyDraft && staging.addressed === taskAddress) setChosenMode('queue');
      setAttachments(previous => mergeAttachments(previous, added));
    });
    return () => { current = false; };
  }, [staging, chatId, conversation, conversationId, queueEmptyDraft, taskAddress]);
  const removeAttachment = id => { setAttachments(previous => previous.filter(item => item.id !== id)); api.chats.removeAttachment(chatId, id).catch(() => {}); };
  // An invitation or dictation may already have put a preview in the
  // field. Commit the edit against the text and selection from its start.
  const editDraft = (value, before = text, selection) => {
    if (value !== before) input.current?.rememberEdit(before, selection);
    setText(value);
  };
  const resetDraft = (value = '') => {
    input.current?.clearHistory();
    setCompactPaths(false);
    marker.current = null;
    recalled.current = null;
    pendingCaret.current = null;
    setCursor(-1);
    setSelected(0);
    setText(value);
  };
  const restoreIfEmpty = value => {
    const base = dictationBase.current;
    if (base && !base.text.trim() && value.trim()) base.fallback ??= value;
    if (!text.trim() && !attachments.length) {
      if (draft.mode) setChosenMode(draft.mode);
      if (draft.review) setReview(draft.review);
    }
    if (!text.trim() && value !== text) resetDraft(value);
  };
  useLayoutEffect(() => {
    if (!draft) return;
    // A new draft can already own files or a recording before the user
    // types. Never attach an unread follow-up to that separate request.
    if (draft.ifEmpty && draft.text && (text.trim() || quote || attachments.length || staging || review || pendingFiles.current ||
      ((draft.kind === 'update' || draft.quote) && dictationBase.current))) {
      onRestored(draft.nonce, true);
      return;
    }
    if (draft.nonce != null) setRestoring(draft);
    if (draft.command) {
      // A keystroke or a file picker can still beat the compose request.
      const held = heldSkillCommand(draft.text, conversation, { text, quote, attachments, staging: pendingFiles.current, review, dictating });
      if (held) { onFailed(held); return; }
    }
    if (draft.kind === 'update' || draft.quote || draft.command) setChosenMode(null);
    if (draft.quote) {
      setQuote(draft.quote);
      setChoice(draft.choice ?? null);
      // A refused correction still belongs to the task it was written for.
      if (draft.kind === 'update' && draft.turn) setAddressed(draft.turn);
    } else if (!draft.ifEmpty && !draft.append && !draft.starter) setQuote(null);
    // A replacement owns a different draft. A starter or an appended
    // suggestion just edits this one.
    if (!draft.ifEmpty && !draft.append && !draft.starter) discardPendingFiles();
    if (draft.attachments?.length) {
      if (queueEmptyDraft && !pendingFiles.current && !draft.text?.trim() && draft.kind !== 'update' && !draft.quote) setChosenMode('queue');
      setAttachments(current => mergeAttachments(current, draft.attachments));
    }
    if (draft.ifEmpty) { restoreIfEmpty(draft.text); return; }
    // Stop the preview first. Only use the last committed words.
    const recording = dictationBase.current;
    dictationBase.current = null;
    recording?.discard();
    // Cycling through starters changes only the suggestion. Keep anything
    // the user wrote, including invitations and completed dictation.
    const prior = lastStarter.current;
    const base = draft.starter && prior?.value === text ? prior.base : text;
    const next = (draft.append || draft.starter) && base.trim() ? `${base}\n\n${draft.text}` : draft.text;
    lastStarter.current = draft.starter ? { base, value: next } : null;
    if (draft.append || draft.starter) editDraft(next, recording?.text, recording?.selection);
    else { setChoice(null); setAssignments(null); resetDraft(next); }
    // Focus while applying the starter. A later frame can steal focus
    // from a menu or another bot the user has just opened.
    const field = input.current;
    if (field && mayTakeFocus(document.activeElement, { ownField: field })) {
      field.focus();
      // As with the @ button, Escape or leaving the chat drops the marker.
      // A bot with no peers gets an ordinary, editable question.
      if (draft.invite && canAddInvite) {
        insertBot(null, next, next.length);
      } else {
        field.setSelectionRange(next.length, next.length);
      }
    }
  }, [draft]);
  // Only a request made while this composer is shown opens the picker, not
  // one left over from an earlier showing of the chat.
  const shownAttachRequest = useRef(attachRequest);
  useEffect(() => {
    if (!attachRequest || attachRequest === shownAttachRequest.current) return;
    shownAttachRequest.current = attachRequest;
    if (workspaceMismatch) return;
    addAttachments(() => api.chats.attachDialog(chatId));
  }, [attachRequest, workspaceMismatch]);
  const dismissBots = () => {
    if (marker.current?.text === text) {
      pendingCaret.current = marker.current.selection;
      setText(marker.current.before);
    }
    marker.current = null;
    setCursor(-1);
  };
  const peers = useMemo(() => invitationPeers(profiles, groups, botId), [profiles, groups, botId]);
  const ordinaryDraft = mode === 'update' && !busy && !waiting && !dictating && !text.trimStart().startsWith('/');
  const canInvite = ordinaryDraft && peers.length > 0;
  const mentions = useMemo(() => botMentions(text, canInvite ? peers : [], cursor), [text, peers, canInvite, cursor]);
  const { invited, recipients, active } = mentions;
  const references = useMemo(() => chipRanges(displayedText, invited, undefined, 0, { includePaths: true }), [displayedText, invited]);
  const hasPaths = references.some(range => range.kind !== 'mention');
  const assignments = invitedDuties(assignmentDraft, invited);
  useLayoutEffect(() => {
    // A temporary overlay (e.g. dictation) hides invitations. Reconcile
    // the actual draft when it is editable, including manual chip edits.
    if (ordinaryDraft && assignments !== assignmentDraft) setAssignments(assignments);
    if (editingDuties && !dutySeats(invited).length) setEditingDuties(false);
  }, [ordinaryDraft, invited, assignments, assignmentDraft, editingDuties]);
  useLayoutEffect(() => {
    input.current.render(displayedText, compactPaths ? references : references.filter(range => range.kind === 'mention'));
  }, [displayedText, references, compactPaths]);
  useLayoutEffect(() => {
    const field = input.current;
    if (field && saved?.selection && !draft) {
      field.setSelectionRange(...saved.selection);
      field.scrollTop = saved.scrollTop;
    }
  }, []);
  const canAddInvite = canInvite && profiles?.length > 1 && canInviteMore(mentions, profiles.length - 1);
  const choices = useMemo(() => followUpChoices(chats, profiles ?? [], chatId, botId), [chats, profiles, chatId, botId]);
  const currentChat = chats.find(chat => chat.id === chatId);
  // Keep a stale selection visible even if the last other bot vanished
  // while the user was drafting. Never silently reroute it to the lead.
  const canReturn = ordinaryDraft && (canInvite || !!choice || !!currentChat?.handoff) && !workspaceMismatch && !invited.length && !active;
  const target = canReturn ? followUpTarget(choices, choice, text, attachments.length, currentChat) : mentionedFollowUp(choices, mentions, text);
  // An unclear reference may be about other work. Offer the choice here
  // and leave the usual invitation rules alone until the user picks.
  const showTarget = canReturn && (target.stale || !!target.handoff || (target.offer && choices.length > 0));
  const problem = invitationProblem(mentions) || target.stale || (target.selected && !text.trim());
  // Queue accepts messages and files only, even after the current task finishes.
  const suggestions = useMemo(() => dictating || queueing ? [] : active ? matchingBots(peers, mentions) : commandSuggestions(text, commands, busy),
    [busy, queueing, commands, text, dictating, active, peers, mentions]);
  const exact = active && invited.find(bot => bot.tokens.includes(active));
  const incomplete = active && !exact && !suggestions.length;
  const atLimit = !mentions.inviteAll && recipients.length >= MAX_INVITES;
  const savedGroups = atLimit ? peers.filter(bot => bot.id !== ALL_GROUP_ID && bot.members?.length &&
    !bot.unavailable && !bot.members.some(member => member.folderUnavailable)) : [];
  const everyone = !mentions.inviteAll && peers.find(bot => bot.id === ALL_GROUP_ID && bot.members.length);
  // Set the caret only after React has written the replacement. Never
  // steal focus when a later render restores a different draft.
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.setSelectionRange(...pendingCaret.current);
    pendingCaret.current = null;
  }, [text, cursor]);
  const applyInvitation = (replacement, complete, source = text, at = input.current.selectionStart) => {
    const field = input.current;
    if (replacement.text.length > field.maxLength) { onError(new Error('Shorten your message to add this invitation.')); return; }
    if (complete) editDraft(replacement.text, marker.current?.before, marker.current?.selection);
    else setText(replacement.text);
    field.focus();
    marker.current = complete ? null : { before: source, text: replacement.text, scrollTop: field.scrollTop,
      selection: source === text ? [at, field.selectionEnd, field.selectionDirection] : [at, at] };
    pendingCaret.current = [replacement.caret, replacement.caret];
    setCursor(complete ? -1 : replacement.caret);
    setSelected(0);
    recalled.current = null;
  };
  const insertBot = (bot, source = text, at = input.current.selectionStart) =>
    applyInvitation(insertMention(source, (bot && active) || { start: at, end: at }, bot?.handle), !!bot, source, at);
  const removeBot = bot => {
    const field = input.current;
    const edit = removeMention(text, bot, field.selectionStart, field.selectionEnd);
    editDraft(edit.text);
    pendingCaret.current = [edit.start, edit.end, field.selectionDirection];
    marker.current = null;
    recalled.current = null;
    setCursor(-1);
    field.focus();
  };
  const recipientMenu = {
    choices, target, recipient, mentioned: !!invited.length,
    onInvite: canAddInvite ? () => insertBot() : null,
    groups: {
      replacements: atLimit && recipients.length === MAX_INVITES ? invited : [],
      onReplace: bot => applyInvitation(menuInvitation(text, peers, input.current.selectionStart, [bot]), false),
      savedGroups, everyone,
      blockAll: invited.some(bot => bot.unavailable || bot.ambiguous || bot.members?.length === 0) ||
        (everyone && everyone.members.some(member => member.folderUnavailable)),
      onGroup: group => applyInvitation(menuInvitation(text, peers, input.current.selectionStart,
        group.id === ALL_GROUP_ID ? [] : invited, group), true),
    },
    onChoose(value) {
      // Switching to a different audience is one reversible edit.
      if (invited.length) removeBot({ tokens: invited.flatMap(bot => bot.tokens).sort((a, b) => a.start - b.start) });
      setChoice(value);
      input.current?.focus();
    },
  };
  const trackCursor = field => {
    const [start, end] = field.selection;
    setCursor(start === end ? start : -1);
    setSelected(0);
  };
  const highlighted = activeSuggestion(selected, suggestions.length);
  // The highlighted command stays in view while the arrows move through a long list.
  useEffect(() => { document.getElementById(`suggestion-${highlighted}`)?.scrollIntoView?.({ block: 'nearest' }); }, [highlighted, suggestions.length]);
  const choose = index => {
    const item = suggestions[index];
    if (!item) return;
    if (item.handle) { insertBot(item); return; }
    editDraft(`${item.command} `); setSelected(0); input.current?.focus();
  };
  const pasteFiles = event => {
    const files = Array.from(event.clipboardData?.files ?? []);
    const plain = event.clipboardData?.getData('text/plain');
    const action = pasteAction({ hasFiles: files.length > 0, text: plain, busy: filesLocked });
    event.preventDefault();
    if (action === 'text') { if (plain) input.current.insert(plain); return; }
    if (action === 'refuse') { onError(new Error(BUSY_ATTACH_MESSAGE)); return; }
    try {
      const unsent = failedSends.reduce((count, item) => count + item.attachments.length, 0);
      assertAttachmentRoom(attachments.length + unsent + (pendingFiles.current?.count ?? 0), files.length);
      for (const file of files) assertPastedSize(file.size);
    } catch (error) { onError(error); return; }
    const attach = (name, bytes) => api.chats.attachData(chatId, name, bytes);
    for (const file of files) addAttachments(() => stagePastedFile(file, attach), 1);
  };
  // Dictated words go where the cursor was when dictation started (or
  // replace the selection), and appear there while the user speaks. The
  // message box is read-only meanwhile, so nothing typed is overwritten.
  const dictation = {
    start(discard) {
      const field = input.current;
      const value = field?.value ?? text;
      const selection = field?.selection ?? [value.length, value.length, 'none'];
      dictationBase.current = { text: value, start: selection[0], end: selection[1], selection, discard };
      setPreview(value);
    },
    show(words) {
      const base = dictationBase.current;
      if (!base) return;
      setPreview(insertDictation(base.text, base.start, base.end, words).text);
      const field = input.current;
      if (field && base.end >= base.text.length) requestAnimationFrame(() => { field.scrollTop = field.scrollHeight; });
    },
    // words: the final text, or null when the recording was thrown away.
    end(words) {
      const base = dictationBase.current;
      dictationBase.current = null;
      setPreview(null);
      const result = finishDictation(base, text, words);
      if (!result) return;
      if (words?.trim()) editDraft(result.text, base.text, base.selection);
      // A dialog stopped the microphone. Even if Escape closes it before
      // the next frame, focus belongs to the control that opened it.
      if (covered) return;
      const field = input.current;
      requestAnimationFrame(() => {
        if (!field || field !== input.current || dictationBase.current || field.value !== result.text) return;
        if (!mayTakeFocus(document.activeElement, { ownField: field })) return;
        field.focus();
        field.setSelectionRange(result.start, result.end, result.start === result.end ? 'none' : base.selection[2]);
      });
    },
  };
  const deliver = async item => {
    const text = item.text.trim();
    if (item.kind === 'side') return onSide(sideQuestion(text) ?? text);
    if (item.kind === 'queue') return api.chats.enqueue(chatId, item.conversationId, item.requestId, text, item.attachments.map(file => file.id));
    if (item.kind === 'update') return onUpdate(text, item.turn, item.quote);
    return onSubmit(text, item.attachments.map(file => file.id), item.invitees, item.handoff, item.quote, item.assignments);
  };
  const sendMessage = (kind, value, attachments = [], invitees) => {
    // A refused quote goes back into the message box, so keep the exact draft.
    const item = { kind, text: quote ? text : value, attachments, invitees, turn, conversation, ...(quote && { quote }),
      ...(kind === 'submit' && assignments && { assignments }),
      ...(kind === 'submit' && target.handoff && { handoff: target.handoff, choice: target.handoff === 'solo' ? 'solo' : target.selected?.key,
        workLabel: target.returning ?? target.selected?.label }),
      ...(kind === 'queue' && { conversationId, requestId: crypto.randomUUID() }) };
    resetDraft();
    setChoice(null);
    setAssignments(null);
    setQuote(null);
    setChosenMode(null);
    const sent = onSending?.();
    deliver(item).catch(error => {
      onFailed(item);
      onError(error);
    }).finally(sent);
  };
  const occupied = Boolean(text || quote || attachments.length || staging || dictating || review);
  const restore = item => {
    if (occupied || pendingFiles.current) return;
    onResolve(item.id, 'restore', () => {
      resetDraft(item.text);
      const queue = item.kind === 'queue' || (item.kind === 'attachments' && busy && conversationId);
      setChosenMode(queue ? 'queue' : item.kind === 'side' ? 'side' : null);
      setAddressed(item.kind === 'update' ? item.turn ?? null : null);
      setChoice(item.choice ?? null);
      setQuote(item.quote ?? null);
      setAssignments(item.assignments ?? null);
      setAttachments(item.attachments);
      input.current?.focus();
    });
  };
  // A side question leaves the task and any staged attachments as they are.
  const askAside = (value, question) => {
    if (!question) { onError(new Error(EMPTY_SIDE_QUESTION_MESSAGE)); return; }
    sendMessage('side', value);
  };
  const send = event => {
    event.preventDefault();
    if (pendingFiles.current || sendLocked) return;
    const value = text.trim();
    const question = sideQuestion(value);
    if (question !== null && !waiting && !queueing) { askAside(value, question); return; }
    if (!canSend({ text: value, attachments: attachments.length, busy: !queueing && (busy || mode === 'side'), waiting: blocked })) return;
    if (mode === 'side' && value !== '/stop') { askAside(value, value); return; }
    if (busy && !queueing) {
      const action = busyInputAction(value, commands);
      if (action === 'stop') { resetDraft(); onStop(); return; }
      if (action === 'refuse') { onError(new Error(BUSY_COMMAND_MESSAGE)); return; }
    }
    if (queueing && !conversationId) { onError(new Error('Wait for this conversation to open before adding a task.')); return; }
    // Keep the command and staged files in place during the native discard
    // prompt. Cancellation is a normal response. A later edit also wins.
    if (!busy && !queueing && value.toLowerCase() === '/new') {
      setClearing(true);
      const sent = onSending?.();
      onSubmit(value, []).then(result => {
        if (result?.cleared) setText(current => current === text ? '' : current);
      }).catch(onError).finally(() => { setClearing(false); sent?.(); });
      return;
    }
    const attached = queueing || (!busy && acceptsAttachments(value)) ? attachments : [];
    if (attached.length) setAttachments([]);
    sendMessage(queueing ? 'queue' : busy ? 'update' : 'submit', value, attached, recipients.length ? recipients.map(member => member.id) : undefined);
  };
  // Up in an empty box shows the previous message sent in this chat, Down the
  // next; not while the box holds other text (recallStep), where the arrows
  // move the caret. A recalled message of several lines steps like any other.
  const recall = event => {
    if (suggestions.length || dictating || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const step = recallStep({ key: event.key, text, sent: sentHistory(), position: recalled.current });
    if (!step) return false;
    event.preventDefault();
    resetDraft(step.text);
    recalled.current = step.position;
    setChoice(null);
    setAssignments(null);
    const field = input.current;
    requestAnimationFrame(() => field?.setSelectionRange(step.text.length, step.text.length));
    return true;
  };
  const keyDown = event => {
    if (event.nativeEvent.isComposing || dictating) return;
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && recall(event)) return;
    // An unfinished handle must never submit the draft. Tab can move on
    // to the recipient menu, where broadcasts require a separate action.
    if (incomplete && !event.shiftKey && event.key === 'Tab' && profiles.length > 1) {
      event.preventDefault();
      document.getElementById('invite-bot')?.focus();
      return;
    }
    if (suggestions.length && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && ['ArrowDown', 'ArrowUp', 'Tab'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Tab') choose(highlighted);
      else setSelected((highlighted + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (incomplete) return;
      if (exact?.id === ALL_GROUP_ID && !suggestions.length) { insertBot(exact); return; }
      if (suggestions.length && !sendsAsTyped(text, suggestions[highlighted])) choose(highlighted);
      else event.currentTarget.form?.requestSubmit();
    } else if (event.key === 'Escape' && (suggestions.length || active)) {
      event.preventDefault(); event.stopPropagation();
      if (active) dismissBots();
      else resetDraft();
    } else if (event.key === 'Escape' && sideOpen) {
      event.preventDefault(); onCloseSide?.();
    }
  };
  const aside = mode === 'side' || !queueing && sideQuestion(text) !== null;
  const changedTask = !aside && !queueing && !!addressed && addressed !== taskAddress && !!text.trim();
  const scope = changedTask && !waiting ? 'changed-task' : invited.length ? 'invite-scope' : showTarget ? 'follow-up-scope' : '';
  const description = [review && 'restart-review', scope].filter(Boolean).join(' ');
  const quoteProblem = !quote ? '' : quote.conversationId !== conversationId ?
    'The quoted reply belongs to another conversation. Remove the quote or select a passage in this chat.' :
    aside || queueing || text.trimStart().startsWith('/') ? 'Send a message or update the current task, or remove the quote.' : '';
  const sendLocked = blocked || changedTask || !!review || !!staging || dictating || clearing || Boolean(problem || quoteProblem || quote && !text.trim());
  const showModes = !waiting && (busy || chosenMode || changedTask);
  const showFollowUp = canQueueAside && queueing || showModes && !answering && (busy || mode !== 'update');
  const queue = queueing && !aside;
  const correctionWithFiles = !queueing && !aside && !!text.trim() && !!attachments.length && busyInputAction(text, commands) === 'update';
  const sendCorrection = correctionWithFiles && busy && !waiting && !changedTask;
  const queueLabel = attachments.length === 1 ? 'Move text and file to queue' : 'Move text and files to queue';
  const attachmentNote = queue ? 'These files go only with this queued task.'
    : sendCorrection ? 'Only your text will update this task. Files stay here for a new request.'
    : busy || aside ? STAGED_ATTACHMENTS_NOTE : '';
  const placeholder = workspaceMismatch ? 'Read-only preview' : dictating ? 'Listening… your words appear here as you speak' : queue && !blocked ? 'Describe the next task. Files stay with this request…'
    : answering ? ANSWER_PLACEHOLDER : waiting ? `${recipient} is finishing this task in the background…`
    : mode === 'side' ? 'Ask separately without changing the task…' : busy ? 'Add instructions to the current task…'
    : done ? `Message ${recipient} to continue…` : `Message ${recipient}…`;
  const inputLabel = aside ? 'Ask a side question' : queue ? 'Next task' : busy ? 'Follow up on the running task' : `Message ${recipient}`;

  return <><form id="composer" className={`composer${dragging ? ' dragging' : ''}${busy ? ' composer-busy' : ''}`} onSubmit={send} aria-label="Message composer"
    data-waiting={canQueueAside && blocked && !occupied && !failedSends.length && !invited.length || undefined}
    onDragOver={event => { event.preventDefault(); if (!workspaceMismatch) setDragging(true); }} onDragLeave={() => setDragging(false)}
    onDrop={event => {
      event.preventDefault(); setDragging(false);
      if (workspaceMismatch || !event.dataTransfer.files.length) return;
      if (filesLocked) onError(new Error(BUSY_ATTACH_MESSAGE));
      else {
        const files = Array.from(event.dataTransfer.files);
        addAttachments(() => api.chats.attachFiles(chatId, files), files.length);
      }
    }}>
    {review && <div className="caption changed-task wrap-row">
      <span role="status" id="restart-review">{review === 'files'
        ? 'Files couldn’t be restored after the update. Reattach them and check where to send this draft.'
        : 'The original task or recipient may have changed. Check where to send this draft.'}</span>
      <Button small disabled={!!staging} onClick={() => { setReview(undefined); input.current?.focus(); }}>
        {review === 'files' && !attachments.length ? 'Continue without files' : 'I’ve reviewed this draft'}
      </Button>
    </div>}
    {changedTask && !waiting && <p id="changed-task" className="caption changed-task" role="status">The task changed. Choose where to send this draft.</p>}
    {canQueueAside && <div className="composer-destinations">
      <button type="button" aria-pressed={queueing} disabled={!!staging} onClick={() => {
        setChosenMode(queueing ? 'update' : 'queue');
        if (!queueing) requestAnimationFrame(() => input.current?.focus());
      }}>{correctionWithFiles ? queueLabel : 'Queue next task'}</button>
      {queueing && <span className="caption">The request above will keep waiting.</span>}
    </div>}
    {showModes && <div className="composer-destinations" role="group" aria-label="Send this message to">
      {destinations.map(([id, label]) => <button type="button" key={id} aria-pressed={!changedTask && (aside ? 'side' : mode) === id} disabled={!!staging || id === 'queue' && !conversationId}
        onClick={() => { setAddressed(null); setChosenMode(id); input.current?.focus(); }}>
        {!busy && id === 'update' ? 'Send now' : correctionWithFiles && id === 'queue' ? queueLabel : label}
      </button>)}
    </div>}
    <Suggestions items={suggestions} highlighted={highlighted} choose={choose} />
    <FailedSends items={failedSends} occupied={occupied} busy={busy} waiting={waiting} turn={turn} conversation={conversation}
      onSend={(item, action) => onResolve(item.id, action, () => deliver(item))}
      onRestore={restore}
      onDiscard={item => onResolve(item.id, 'discard', () => Promise.all(item.attachments.map(file => api.chats.removeAttachment(chatId, file.id))))} />
    <Invitations invited={invited} recipients={recipients} lead={recipient} problem={problem} attachments={attachments.length} returning={target.returning} onRemove={removeBot}
      assignments={assignments} editDuties={() => setEditingDuties(true)}
      limitHelp={atLimit && (savedGroups.length ? ' Use @ to replace a name or switch to a saved group.' : ' Use @ to replace a name.')} />
    {showTarget && <FollowUpBar menu={recipientMenu} attached={!!attachments.length} />}
    <ReplyQuote conversationId={conversationId} quote={quote} problem={quoteProblem} onError={onError}
      onChange={value => { setQuote(value); input.current?.focus(); }} />
    <AttachmentChips attachments={attachments} note={attachmentNote} onRemove={removeAttachment} />
    {recoveringFiles && <p className="attachment-note caption" role="status">Gizmo is finishing an earlier attachment request.</p>}
    {staging && <p className="attachment-note caption" role="status">Adding files… Wait until they’re ready to send.</p>}
    <div className="composer-tools">
      <message-input id="input" ref={input} role="textbox" aria-multiline="true" contentEditable={blocked || dictating ? 'false' : 'plaintext-only'}
        tabIndex={blocked ? -1 : 0} aria-disabled={blocked ? 'true' : undefined} aria-readonly={dictating ? 'true' : undefined}
        data-empty={!displayedText || undefined}
        data-long={displayedText.includes('\n') || displayedText.length > 48 || undefined}
        onInput={event => {
          const field = event.currentTarget;
          marker.current = null;
          const value = field.draftValue;
          if (!value.trim()) { setChoice(null); setCompactPaths(false); }
          setText(value);
          trackCursor(field);
          recalled.current = null;
        }}
        onKeyDown={keyDown} onPaste={pasteFiles}
        onClick={event => { event.currentTarget.edit(event.target); trackCursor(event.currentTarget); }}
        onBlur={dismissBots} aria-describedby={description || undefined}
        onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) trackCursor(event.currentTarget); }}
        aria-label={inputLabel} aria-controls={suggestions.length ? 'suggestions' : undefined} aria-autocomplete="list"
        aria-activedescendant={suggestions.length ? `suggestion-${highlighted}` : undefined} aria-placeholder={placeholder} />
      <AttachMenu folder={folder} locked={waiting || busy || hasQueue} preview={workspaceMismatch} busy={busy} filesLocked={filesLocked} onAttach={() => addAttachments(() => api.chats.attachDialog(chatId))} />
      {(hasPaths || compactPaths) && <Button small variant="text" id="draft-paths" aria-controls="input" aria-expanded={!compactPaths} disabled={blocked || dictating}
        title={compactPaths ? 'Show the full paths' : 'Shorten paths in this draft without attaching files'}
        onClick={() => {
          input.current.finishPathEdit();
          setCompactPaths(value => !value);
          input.current.focus();
        }}>{compactPaths ? 'Expand paths' : 'Collapse paths'}</Button>}
      {!showTarget && canInvite && profiles?.length > 1 && (active && suggestions.length ?
        <IconButton id="invite-bot" label="Close invitation suggestions" aria-haspopup="listbox" aria-expanded={!!suggestions.length}
          onMouseDown={event => event.preventDefault()} onClick={dismissBots}>@</IconButton> :
        <RecipientMenu {...recipientMenu} compact />)}
      <button id="mode-chip" type="button" className="mode-chip" title="Review which actions Gizmo can take and when it asks" onClick={onRules}><Icon name="shield" size={17} /><span className="sr-only">Review rules</span></button>
      <FolderChip folder={folder} locked={waiting || busy || hasQueue} preview={workspaceMismatch} />
      <div className={`composer-actions hstack${showFollowUp ? ' has-follow-up' : ''}`}>
        <DictationButton disabled={blocked || covered} field={input} onStart={dictation.start} onText={dictation.show} onEnd={dictation.end} onError={onError} />
        <button id="send" className="send-button" type="submit" aria-label="Send message" hidden={busy || answering || showFollowUp} disabled={sendLocked || (!text.trim() && !attachments.length)}><Icon name="arrow" /></button>
        <button id="update-task" className="send-button update-button" type="submit" hidden={!showFollowUp} disabled={sendLocked || (!text.trim() && !(queue && attachments.length))}
          aria-label={aside ? 'Ask the side question' : queue ? 'Add to task queue' : sendCorrection ? 'Send correction now' : 'Send follow-up'}
          aria-describedby={sendCorrection ? 'attachment-note' : undefined}
          title={queue ? "Run this as a new task in the same conversation" : aside ? `${recipient} answers separately while the task keeps running` : `${recipient} reads your follow-up before its next step`}>
          {aside ? 'Ask' : queue ? 'Queue' : sendCorrection ? 'Send correction now' : 'Follow up'}
        </button>
      </div>
    </div>
  </form>
  {editingDuties && !problem && !!dutySeats(invited).length && <GroupDuties
    key={JSON.stringify(dutySeats(invited))} botId={botId} invited={invited} assignments={assignments}
    onChange={setAssignments} close={() => setEditingDuties(false)} />}
  </>;
}
