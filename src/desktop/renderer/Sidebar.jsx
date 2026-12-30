import React, { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { trapTab } from './focus-policy.js';
import { escapeGoesBack } from './place-keys.js';
import { CloseButton, Icon, IconButton } from './Icons.jsx';
import { BotAvatar, BotBadge } from './BotAvatar.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { LogoMark } from './Logo.jsx';
import { BRAND } from './brand.js';
import { relativeTime } from './chat-store.js';
import { orion, FOLDER_SETTINGS, findBots, sidebarRoster, botPresence, botRowLabel, mainConversation, botChatOf, otherBotWork } from './bots-view.js';
import { MAX_PINNED_BOTS, toggleBotPin } from './bot-pins.js';
import { SearchField, whenLabel, useMinute, useChange, useMenu, onMenuKeys, MenuItem } from './ui.jsx';
import { PLACES, FOOT_PLACES } from './nav-view.js';
import { withShortcut } from '../shortcuts.js';
import { IS_MAC } from './app-shortcuts.js';
import { UpdateLine } from './UpdateLine.jsx';
import { NewGroup, SidebarGroups } from './SidebarGroups.jsx';

// Shortcut keys shown in the tooltips of the controls that have one.
const SHORTCUT_OF = { settings: 'settings', help: 'shortcuts' };
const tip = (title, id) => (id ? withShortcut(title, id, { mac: IS_MAC }) : title);

// The hidden sidebar, for the button that brings it back wherever the
// window's top left is (the chat's header, a place, the panel with the whole
// place): { collapsed, waiting, onShow }, from App.
export const SidebarOpenerContext = createContext(null);

// The "Show sidebar" button, while the sidebar is hidden; nothing otherwise.
export function SidebarOpener() {
  const { collapsed, waiting = 0, onShow } = useContext(SidebarOpenerContext) ?? {};
  if (!collapsed) return null;
  const label = waiting > 0 ? `Show sidebar: ${waiting} ${waiting === 1 ? 'request needs' : 'requests need'} you` : 'Show sidebar';
  return <IconButton className={waiting > 0 ? 'show-sidebar has-badge' : 'show-sidebar'} onClick={onShow} label={label} title={tip(label, 'toggle-sidebar')}>
    <Icon name="panel" size={17} />
    {waiting > 0 && <span className="chat-badge sidebar-badge" aria-hidden="true">{waiting}</span>}
  </IconButton>;
}

// There is one destination per bot, regardless of how many saved sessions
// date from before the roster.
const BotRow = memo(function BotRow({ bot, chat, draft, tile, pinned, pinsFull, onTogglePin, selected, onOpen, onManage, otherWork, onOpenWork, draggable, reveal }) {
  const main = bot.id === MAIN_BOT;
  const now = useMinute();
  const { root, trigger, open, setOpen, act } = useMenu();
  const menu = useRef(null);
  const position = useRef(null);
  const showMenu = event => {
    event.preventDefault();
    // Escape returns to the control that opened the menu, including the
    // visible Options button on touch screens and compact layouts.
    trigger.current = event.target.closest('.chat-open, .chat-actions button') ?? root.current.querySelector('.chat-open');
    const row = root.current.getBoundingClientRect();
    position.current = event.type === 'contextmenu' && event.clientX
      ? [event.clientX, event.clientY] : [row.right - 28, row.top + 28];
    setOpen(true);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const [x, y] = position.current;
    const element = menu.current;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px';
    element.style.top = Math.max(8, Math.min(y, window.innerHeight - height - 8)) + 'px';
    const close = () => setOpen(false);
    const scroll = root.current.closest('.sidebar-scroll');
    scroll.addEventListener('scroll', close);
    window.addEventListener('resize', close);
    return () => {
      scroll.removeEventListener('scroll', close);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  const presence = botPresence(bot, chat, at => whenLabel(at, now), draft);
  const { tone, sub, state, draft: unsent } = presence;
  const age = chat?.sessionId || chat?.customTitle ? relativeTime(chat.lastActivity, now) : '';
  const extra = otherWork?.length ?? 0;
  const label = botRowLabel(bot, chat, presence, age, pinned) + (extra ? ` · ${extra} more in Options` : '');
  const pinHint = !onTogglePin ? 'The bot list and preferences must load first.'
    : !pinned && pinsFull ? 'All three spots are full. Unpin a bot first.' : '';
  return <li ref={root} onContextMenu={showMenu} className={`bot-item bot-${tone}${selected ? ' selected' : ''}`} data-bot-id={bot.id} data-chat-id={chat?.id}
    data-tile={tile || undefined} data-pinned={pinned || undefined} data-draft={unsent || undefined}>
    <button type="button" className="chat-open" aria-haspopup="menu" aria-expanded={open} aria-current={selected ? 'page' : undefined} draggable={draggable || undefined}
      onClick={() => onOpen(bot.id)} onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) showMenu(event);
      }} title={label}>
      <BotAvatar id={bot.id} size={tile ? 62 : 40} state={state} />
      {main && tile && <span className="main-star" aria-hidden="true"><Icon name="star" size={12} /></span>}
      {pinned && !tile && <span className="bot-pin"><Icon name="pin" size={14} /></span>}
      <span className="chat-text vstack">
        <span className="roster-name hstack"><span className="chat-title">{bot.name}</span>{' '}
          <BotBadge bot={bot} />{' '}
          {extra > 0 && <span className="chat-badge" aria-label={`${extra} more in Options`}>+{extra}</span>}</span>{' '}
        {sub && <span className="chat-sub">{unsent && <b>Draft · </b>}{sub}</span>}
        {tone === 'working' && sub !== 'Working' && sub !== 'Running' && <span className="sr-only"> Working</span>}
        {pinned && <span className="sr-only"> Pinned bot</span>}
        {chat?.kept && <span className="sr-only"> Conversation kept in History</span>}
      </span>
    </button>
    <span className="chat-actions">
      <IconButton icon="more" label={`Options for ${bot.qualifiedName ?? bot.name}`} aria-haspopup="menu" aria-expanded={open}
        onClick={open ? () => setOpen(false) : showMenu} />
    </span>
    {open && <div ref={menu} className="header-menu bot-options" role="menu" aria-label={bot.qualifiedName ?? bot.name} onKeyDown={onMenuKeys}>
      {[
        ['profile', 'sliders', 'Bot settings'],
        ['tasks', 'clock', 'Scheduled tasks'],
        ['skills', 'layers', 'Skills'],
        ['memory', 'memory', 'Memory'],
        ...(!main ? [['notebook', 'library', 'Notebook']] : []),
        ['computer', 'folder', FOLDER_SETTINGS],
        ...(!main ? [['duplicate', 'copy', 'Use as a template']] : []),
      ].map(([section, icon, text], index) => <MenuItem key={section} autoFocus={!index} onClick={act(() => onManage(bot.id, section))}>
        <Icon name={icon} size={16} />{text}
      </MenuItem>)}
      <div className="header-menu-sep" role="separator" />
      <MenuItem aria-disabled={pinHint ? true : undefined} onClick={pinHint ? undefined : act(() => {
        reveal?.();
        onTogglePin(bot.id);
      })}>
        <Icon name="pin" size={16} /><span>{pinned ? 'Unpin bot' : 'Pin bot'}
          {pinHint && <small>{pinHint}</small>}
        </span>
      </MenuItem>
      {extra > 0 && <div className="header-menu-sep" role="separator" />}
      {otherWork?.map(item => <MenuItem key={item.id} data-work-id={item.id} onClick={act(() => onOpenWork(item.id))}>
        <Icon name="chat" size={16} /><span>{item.label}<small>{item.title}</small></span>
      </MenuItem>)}
      {!main && <>
        <div className="header-menu-sep" role="separator" />
        <MenuItem className="header-menu-item danger" aria-haspopup="dialog" onClick={act(() => onManage(bot.id, 'delete'))}>
          <Icon name="trash" size={16} />Delete
        </MenuItem>
      </>}
    </div>}
  </li>;
});

// A place's row: its icon and its name. A place opens in the main area.
// dot: why the row has a dot, such as an update waiting for an
// administrator on Settings (updates-view.js settingsDot); '' for none.
function PlaceRow({ id, label, icon, page, onNavigate, count, dot = '', domId = `nav-${id}` }) {
  const name = dot ? `${label} · ${dot}` : label;
  return <button type="button" id={domId} className={`place-row${dot ? ' has-dot' : ''}`} aria-current={page === id ? 'page' : undefined}
    aria-label={count ? `${label} ${count}` : dot ? `${label} (${dot})` : label} title={tip(name, SHORTCUT_OF[id])} onClick={() => onNavigate(id)}>
    <Icon name={icon} size={16} /><span>{label}</span>{count > 0 && <> <span className="review-count" aria-hidden="true">{count}</span></>}{dot && <span className="nav-dot" aria-hidden="true" />}
  </button>;
}

// Search opens the first matching bot on Enter.
export const Sidebar = memo(function Sidebar({ reviewCount, list, selectedChatId, page, main, savedDraft, bots, mainBot = orion, roster, onEditGroup, onSaveGroups, collapsed, compact, onCompact, overlay, finding, onToggle, settingsDot = '', update = null,
  pinnedBots, onPreferences, notice, onNavigate, onOpenBot, onManageBot, onNewBot, onOpenWork }) {
  const closeButton = useRef(null);
  const search = useRef(null);
  const scroll = useRef(null);
  const [query, setQuery] = useState('');
  const rail = compact && !overlay;
  useChange(overlay, open => {
    if (document.querySelector('[aria-modal=true]')) return;
    if (open) (finding ? search : closeButton).current?.focus();
    else if (collapsed && (document.activeElement === document.body || document.activeElement?.closest('#sidebar'))) {
      [...document.querySelectorAll('.show-sidebar')].find(button => button.offsetWidth)?.focus();
    }
  });
  const overlayKey = event => {
    if (escapeGoesBack(event, document)) { event.preventDefault(); onToggle(); }
    else trapTab(event, event.currentTarget);
  };
  const primary = main ?? mainConversation(list, bots, selectedChatId);
  const otherWork = useMemo(() => otherBotWork(list, bots, primary, savedDraft), [list, bots, primary, savedDraft]);
  const placeProps = { page, onNavigate };
  const sorted = roster?.ordered ?? bots;
  const { entries: ordered, pins } = useMemo(() => sidebarRoster(mainBot, sorted, pinnedBots), [mainBot, sorted, pinnedBots]);
  // Search includes the members of closed groups. The rail follows the shortcut order.
  const entries = !rail && query ? findBots(mainBot, sorted, query, roster?.groups) : ordered;
  const grouped = !rail && !query && Boolean(roster?.groups.length);
  const tiles = !rail && !query && pins.length > 0;
  // From New bot, Tab reaches the first bot before the group controls.
  const firstRows = tiles ? pins.length : 1;
  // Moving out of a group replaces the row. Follow the pin across that
  // move and a possible rollback, unless focus has gone elsewhere.
  const moving = useRef(null);
  const togglePin = React.useCallback(async id => {
    const move = { id, pinned: pins.includes(id) };
    moving.current = move;
    const next = toggleBotPin(pinnedBots, pins, id);
    if (await onPreferences({ pinnedBots: next }) && moving.current === move) moving.current = null;
  }, [pinnedBots, pins, onPreferences]);
  useLayoutEffect(() => {
    const move = moving.current;
    if (!move || move.pinned === pins.includes(move.id)) return;
    const row = scroll.current.querySelector(`[data-bot-id="${move.id}"]`);
    if (move.rollback) moving.current = null;
    else { move.pinned = !move.pinned; move.rollback = true; }
    if (!row || (document.activeElement !== document.body && !row.contains(document.activeElement))) return;
    row.querySelector('.chat-open').focus({ preventScroll: true });
    if (row.dataset.tile) scroll.current.scrollTop = 0;
    else row.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }, [pins]);
  useLayoutEffect(() => {
    if (collapsed) return;
    if (query) scroll.current.scrollTop = 0;
    else scroll.current.querySelector('.selected')?.scrollIntoView({ block: 'nearest', container: 'nearest' });
  }, [selectedChatId, page, query, collapsed, rail, entries.length]);
  const clear = () => setQuery('');
  // Blurring an empty search brings the logo back and moves the button
  // out from under the pointer before the click lands.
  const keepSearchFocus = event => {
    if (event.button === 0 && document.activeElement === search.current) event.preventDefault();
  };
  const toggleCompact = event => {
    event.currentTarget.focus();
    clear();
    onCompact(!compact);
  };
  const openBot = React.useCallback(id => { setQuery(''); onOpenBot(id); }, [onOpenBot]);
  useChange(selectedChatId, clear);
  useChange(page, clear);
  const searchKeys = event => {
    if (event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    const field = event.target === search.current;
    if (!field && !event.target.matches('.chat-open')) return;
    if (event.key === 'Escape' && (finding || query || field && overlay)) {
      event.preventDefault();
      if (finding || !query) onToggle();
      else search.current?.focus();
      clear();
    } else if (event.key === 'Enter' && field && entries.length) {
      event.preventDefault();
      clear();
      onOpenBot(entries[0].id);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const rows = [...scroll.current.querySelectorAll('.chat-open')].filter(row => row.offsetWidth);
      const index = rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1);
      event.preventDefault();
      (rows[index] ?? search.current)?.focus();
    }
  };
  const row = (bot, tile = false, reveal) => {
    const chat = bot.id === MAIN_BOT ? primary : botChatOf(list, bot.id);
    const selected = page === 'chat' && chat?.id === selectedChatId && Boolean(chat);
    return <BotRow key={bot.id} bot={bot} chat={chat} selected={selected} tile={tile} draggable={grouped} reveal={reveal}
      pinned={pins.includes(bot.id)} pinsFull={pins.length >= MAX_PINNED_BOTS} onTogglePin={onPreferences ? togglePin : null}
      draft={chat && !selected ? savedDraft?.(chat.id) : null} onManage={onManageBot} onOpen={openBot}
      otherWork={bot.id === MAIN_BOT ? otherWork : null} onOpenWork={onOpenWork} />;
  };
  const selected = page === 'chat' ? list.find(chat => chat.id === selectedChatId) : null;
  return <aside id="sidebar" className={`sidebar${collapsed ? ' collapsed' : ''}${rail ? ' compact' : ''}${overlay ? ' overlay' : ''}`} aria-label="Bots and places" onKeyDown={event => { searchKeys(event); if (overlay) overlayKey(event); }}>
    <div className="sidebar-top hstack">
      {!rail && <span className="brand inline-row"><LogoMark size={30} />{BRAND}</span>}
      {overlay
        ? <CloseButton ref={closeButton} label="Close sidebar" title={tip('Close sidebar', 'toggle-sidebar')}
            onMouseDown={keepSearchFocus} onClick={onToggle} />
        : <IconButton icon="panel" size={18} label={rail ? 'Expand bot list' : 'Compact bot list'}
            onMouseDown={keepSearchFocus} onClick={toggleCompact} />}
      {!rail && <SearchField id="sidebar-search" inputRef={search} value={query} placeholder="Find a bot" label="Find a bot"
        title={tip('Find a bot', 'find-bot')} aria-controls="bots-list" onChange={setQuery} />}
      <IconButton id="new-bot" icon="plus" size={20} label="New bot" title={tip('New bot', 'new-chat')}
        onClick={() => { clear(); onNewBot(); }} />
    </div>
    {notice}
    <div ref={scroll} className="sidebar-scroll">
      <nav className="bots-group" aria-label="Bots">
        {query && <span className="sr-only" role="status">{entries.length === 1 ? 'One matching bot' : `${entries.length} matching bots`}</span>}
        {tiles && <div className="pinned-heading inline-row subtext"><Icon name="pin" size={15} />Pinned</div>}
        {grouped ? <SidebarGroups roster={roster} mainBot={mainBot} selected={selected && (selected.botId ?? MAIN_BOT)}
          pinned={entries.slice(0, pins.length)} onEdit={onEditGroup} onSave={onSaveGroups} row={row} /> :
          <ul id="bots-list" className={tiles ? 'side-list with-tiles' : 'side-list vstack'}>
            {entries.slice(0, firstRows).map(bot => row(bot, tiles))}
            {!rail && !query && <li className="group-heading spread subtext">
              {tiles && entries.length > pins.length && <span>More bots</span>}
              <NewGroup onEdit={onEditGroup} />
            </li>}
            {entries.slice(firstRows).map(bot => row(bot))}
          </ul>}
        {!entries.length && <button type="button" className="side-empty subtext" onClick={clear}>No matches · Clear search</button>}
      </nav>
    </div>
    <nav id="places" className="places" aria-label="Places">
      {PLACES.map(place => <PlaceRow count={place.id === 'review' ? reviewCount : undefined} key={place.id} {...place} {...placeProps} />)}
    </nav>
    <nav className="sidebar-foot" aria-label="Help and settings">
      {FOOT_PLACES.map(place => <PlaceRow key={place.id} {...place} {...placeProps} domId={place.id === 'settings' ? 'settings' : undefined}
        dot={place.id === 'settings' ? settingsDot : ''} />)}
    </nav>
    {update && <UpdateLine {...update} onExpand={rail ? () => onCompact(false) : undefined} />}
  </aside>;
});
