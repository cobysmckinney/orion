import React, { useCallback, useEffect, useState } from 'react';
import { Button, useLatest } from './ui.jsx';
import { placeTitle } from './nav-view.js';
import { CloseButton, IconButton } from './Icons.jsx';
import { EditorDialog } from './EditorForm.jsx';
import { SettingsPanel, SettingsStatus } from './SettingsPanel.jsx';
import { MemoryPage } from './MemoryPage.jsx';
import { BotsPage } from './BotsPage.jsx';
import { SkillsPage } from './SkillsPage.jsx';
import { AppsPage } from './AppsPage.jsx';
import { ReviewPage, ChangesPage } from './ReviewPage.jsx';
import { HistoryPage } from './HistoryPage.jsx';
import { UsageSettings } from './UsageSettings.jsx';
import { libraryOwnerProps, orion } from './bots-view.js';
import { HelpPage } from './HelpPage.jsx';
import { escapeGoesBack } from './place-keys.js';
import { SidebarOpener } from './Sidebar.jsx';

// Remount a library on owner change so drafts and late replies cannot cross bots.
function placeContent({ page, review, chatId, list, owner, refresh, requests, handlers, onError, directory, timetable, onBack, onLibraryChanged,
  providers, onProvidersChanged, update, onStartTour, unknownWindows, previous, rememberSearch }) {
  if (page === 'skills' && !owner) return <AppsPage profiles={directory.profiles} onSelect={requests.showBots} />;
  if (['memory', 'bot-history'].includes(page) && !owner) return <main className="page">This bot is unavailable.</main>;
  switch (page) {
    case 'apps': return <AppsPage owner={owner} refresh={refresh} profiles={directory.profiles} onSelect={requests.showBots}
      onCompose={handlers.composeForBot} onError={onError} onChanged={onLibraryChanged} />;
    case 'memory': return <MemoryPage key={owner.id} {...libraryOwnerProps(owner.id, onLibraryChanged)} directory={directory} refresh={refresh} focus={requests.memoryFocus} onError={onError} onOpenSession={handlers.openSession} />;
    case 'bots': return <BotsPage key={requests.botFocus?.nonce} bots={directory} tasks={timetable} focus={requests.botFocus}
      refresh={refresh} onLibraryChanged={onLibraryChanged} onCompose={handlers.composeForBot}
      onEdit={handlers.manageBot} onSpecialist={handlers.chatActions.specialistDraft} onCancel={onBack} onError={onError} onChat={handlers.openBot} onOpenSession={handlers.openSession} />;
    case 'skills': return <SkillsPage key={owner.id} owner={owner} {...libraryOwnerProps(owner.id, onLibraryChanged)} refresh={refresh} focus={requests.botFocus?.skillName} onError={onError} onCompose={handlers.composeForBot} />;
    case 'review': return <ReviewPage review={review} handlers={handlers} />;
    case 'bot-history': return <HistoryPage key={chatId + owner.id} chatId={chatId} owner={owner} list={list} previous={previous} rememberSearch={rememberSearch} initialFilter={requests.historyFilter}
      profiles={directory.profiles} handlers={handlers} onManage={requests.showBots} onMemory={requests.showMemory} refresh={refresh} />;
    case 'action-history': return <ChangesPage key={chatId} chatId={chatId} refresh={refresh} />;
    case 'usage': return <main className="page" aria-label="Usage"><UsageSettings refresh={refresh} /></main>;
    case 'help': return <HelpPage request={requests.helpRequest} />;
    case 'settings': return <SettingsPanel loads={requests.loads} target={requests.settingsTarget} onTab={requests.setSettingsTab} onSave={requests.saveSettings} onError={onError}
      configWarnings={requests.configWarnings}
      providers={providers} onProvidersChanged={onProvidersChanged} onUseModel={handlers.switchModel} onStartTour={onStartTour}
      update={update} values={requests.displayed.settings} unknownWindows={unknownWindows}
      preferences={requests.displayed.preferences} onPreferences={requests.savePreferences}
      textSize={requests.displayed.textSize} onTextSize={requests.chooseTextSize} />;
    default: return null;
  }
}

// Escape goes back to the chat while a place is shown, unless something in
// the window uses the key first (escapeGoesBack).
function useEscapeBack(shown, onBack) {
  const back = useLatest(onBack);
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = event => {
      // A disabled field loses focus while saving. Escape must not discard
      // that editor before a refusal can return the draft to the user.
      if (!escapeGoesBack(event, document) || document.querySelector('.place [aria-busy=true]')) return;
      event.preventDefault();
      back.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);
}

// Creation and the directory open over the current conversation. Native
// dialogs keep the rail and chat inert and stack with nested previews.
export function dialogPage(page, focus) {
  return page === 'apps' || (page === 'bots' && (focus?.target === 'new' || focus?.section === 'duplicate'));
}

// A place in the main area: Settings, Usage, Skills...
// It replaces the place shown before it; "Back to bot",
// Escape or Ctrl+W return to the chat (onBack). The pages are memoized and
// every handler given to them keeps one identity, so a streamed frame does
// not re-render them. requests: the pages' requests (usePageRequests);
// handlers: the window's chat handlers (useChatHandlers).
export function SectionPage(props) {
  const focus = props.page === 'bots' && props.requests.botFocus;
  const dialog = dialogPage(props.page, focus);
  const onBack = props.onBack;
  const selected = props.page === 'bot-history' && props.list.find(chat => chat.id === props.chatId);
  const target = props.page === 'bot-history' ? selected && (selected.botId ?? orion.id) : props.requests.botFocus?.target;
  const owner = props.directory.profiles.find(profile => profile.id === target);
  const library = ['skills', 'memory'].includes(props.page);
  const title = focus?.section === 'duplicate' ? 'Use as a template'
    : dialog && focus ? 'Create a bot' : focus?.section === 'appearance' ? 'Bot appearance'
    : library && owner ? `${owner.qualifiedName ?? owner.name} · ${placeTitle(props.page)}` : placeTitle(props.page);
  // Keep one return trip to a result's management page, never the rows
  // themselves or any expiring references issued by the main process.
  const [search, rememberSearch] = useState(null);
  const { navigate } = props.requests;
  const returnToResults = useCallback(() => navigate('bot-history'), [navigate]);
  const previous = search?.chatId === props.chatId ? search : null;
  const showResults = previous && previous.page === props.page && previous.target === target && !dialog;
  useEffect(() => { if (search && !showResults) rememberSearch(null); }, [search, showResults]);
  const content = placeContent({ ...props, owner, onBack, previous, rememberSearch });
  useEscapeBack(Boolean(content) && !dialog, onBack);
  if (!content) return null;
  if (dialog) return <EditorDialog label={title} className={`place-dialog ${focus ? 'creation-dialog' : 'directory-dialog'}`}
    initialFocus={focus ? '.bot-editor input' : '.app-search input'} onCancel={onBack}>
    <div className="place" data-place={props.page}>
      <header className="place-nav hstack">
        <h1>{title}</h1>
        <CloseButton id="place-back" label="Back to bot" title="Close (Esc)" onClick={onBack} />
      </header>
      {props.notices}
      {content}
    </div>
  </EditorDialog>;
  return <div className="place" data-place={props.page}>
    <header className="place-nav hstack">
      <SidebarOpener />
      <IconButton id="place-back" icon="back" size={18} label="Back to bot" onClick={onBack} title="Back (Esc)" />
      <h1>{title}</h1>
      {showResults && <Button small className="return-results" icon="search" onClick={returnToResults}>Back to results</Button>}
      {props.page === 'settings' && <SettingsStatus saving={props.requests.saving}
        error={props.requests.settingsError} saved={props.requests.settingsSaved} />}
    </header>
    {content}
  </div>;
}
