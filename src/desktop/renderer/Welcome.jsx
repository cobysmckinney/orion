import React, { createContext, useContext } from 'react';
import { Icon, CloseButton } from './Icons.jsx';
import { BotAvatar } from './BotAvatar.jsx';
import { Button, useLoader, useMinute, whenLabel } from './ui.jsx';
import { connectionState } from './connections-view.js';
import { botChatStarters, latestReport, upcomingDayLabel, waitingReportsText } from './bots-view.js';
import { RunItem } from './ScheduleParts.jsx';
import { formatTime } from './date-format.js';
import { BRAND } from './brand.js';
import { outcomeTagClass } from './outcome-tags.js';
import { skillsBriefText } from './learning-view.js';

// What ran since the user last left Gizmo: each opens that bot's chat or
// that task's run.
function RecentRuns({ runs, now, onOpenRun }) {
  if (!Array.isArray(runs) || !runs.length) return null;
  return <div className="brief-runs" role="group" aria-label="Since you last looked">
    {runs.map(run => <BriefRow key={`${run.jobId}-${run.started}`} icon={run.bot ? 'bot' : 'clock'} title={run.name}
      onClick={() => onOpenRun?.(run)} detail={<><span className={outcomeTagClass(run.outcome)}>{run.outcome}</span> {whenLabel(run.started, now)}</>} />)}
  </div>;
}

// Count down the last hour. Further out, give the actual time on the
// calendar, including when tomorrow is less than 24 hours away.
function nextRunLabel(iso, now) {
  const time = Date.parse(iso);
  return time - now >= 3_600_000 ? `${upcomingDayLabel(time, now)} at ${formatTime(time)}` : whenLabel(iso, now);
}

// Starters fill the composer; they never send on their own.
export function everydayStarters(microsoft, google) {
  const permissions = connectionState(microsoft) === 'connected' ? microsoft.account.permissions ?? [] : [];
  const grants = google && !google.removing ? google.granted ?? [] : [];
  const calendar = permissions.some(name => /^Calendars\.Read(Write)?(\.Shared)?$/i.test(name)) ? 'Outlook Calendar'
    : grants.includes('calendar') ? 'Google Calendar' : '';
  const mail = permissions.some(name => /^Mail\.Read(Write)?(\.Shared)?$/i.test(name)) ? 'Outlook' : grants.includes('gmail') ? 'Gmail' : '';
  return [
    { icon: 'doc', label: 'Summarize a file', attach: true, text: 'Summarize this file. Highlight key decisions, deadlines and next steps.' },
    { icon: 'table', label: 'Compare quotes', text: 'Compare these quotes in a table. Flag extra costs, exclusions and differences in delivery dates. ' },
    mail && calendar ? { icon: 'check', label: 'What needs attention?', text: `Check ${mail} and ${calendar} for decisions, deadlines and meetings today. Link to each source, flag anything you couldn't check and leave both accounts unchanged.` }
      : { icon: 'globe', label: 'Research a topic', hint: 'Compare sources on the web', text: 'Find reliable sources for this question. Compare their answers and link to the evidence. ' },
    calendar ? { icon: 'clock', label: 'Prepare for my next meeting', text: `Check ${calendar} for my next meeting. Summarize the agenda and suggest questions to ask.` }
      : { icon: 'clock', label: 'Plan a meeting', text: 'Turn these notes into a meeting agenda with time for decisions and next steps. ' },
    mail ? { icon: 'pencil', label: 'Find emails needing a reply', text: `Find recent messages in ${mail} that still need my reply. Check my sent replies, flag deadlines and include links. Leave my mailbox unchanged.` }
      : { icon: 'pencil', label: 'Draft an email', text: 'Draft an email from these notes for me to review here. ' },
  ];
}

function Starters({ bot, onStart, onAttach }) {
  const account = useLoader(() => bot ? null : window.orion.connections.status(), null, bot?.id);
  const apps = useLoader(() => bot ? null : window.orion.connections.apps.status(), null, bot?.id);
  const google = apps.data?.apps?.find(app => app.id === 'google' && !app.problem)?.connection;
  const starters = bot ? botChatStarters(bot) : everydayStarters(account.data?.microsoft, google);
  return <div className={bot ? 'starters' : 'starters everyday-starters'}>
    {starters.map(({ icon, label, hint, text, attach }) => <button key={label} type="button" className="starter inline-row subtext"
      title={hint ?? text} onClick={() => { onStart(text); if (attach) onAttach(); }}>
      {icon && <Icon name={icon} size={16} />}{label}</button>)}
  </div>;
}

function BriefRow({ icon, title, detail, onClick, hint }) {
  return <button type="button" className="brief-row subtext" title={hint} onClick={onClick}>
    <Icon name={icon} size={17} /><strong>{title}</strong><span>{detail}</span><Icon name="chevron" size={15} />
  </button>;
}

// After an update (#736, board M7): { card, onDismiss, onTour, onNotes }
// from App, or null. card: startupNotice's (whats-new-view.js).
export const WhatsNewContext = createContext(null);

// "What's new in Gizmo 27.2": a few lines from the release notes the
// update carried, shown on the welcome screen until dismissed (×). It never
// takes the keyboard.
export function WhatsNewCard({ card, onDismiss, onTour, onNotes }) {
  if (!card) return null;
  return <section id="whats-new" className="whats-new" aria-labelledby="whats-new-title">
    <h2 id="whats-new-title">{card.title}</h2>
    {card.lines.length > 0 && <ul>{card.lines.map(line => <li key={line}>{line}</li>)}</ul>}
    <div className="whats-new-foot">
      {card.tour && <Button small onClick={onTour}>Show me</Button>}
      <Button variant="text" small onClick={onNotes}>All release notes</Button>
    </div>
    <CloseButton className="whats-new-dismiss" label="Dismiss What's new" title="Dismiss" onClick={onDismiss} />
  </section>;
}

// The tour, offered the first time (#755, board M5): it starts only when
// asked. offer: { onShow, onDismiss }.
function TourOffer({ offer }) {
  if (!offer) return null;
  return <section id="tour-offer" className="tour-offer" aria-labelledby="tour-offer-title">
    <h2 id="tour-offer-title">New here? Take the one-minute tour</h2>
    <p>See how to message {BRAND}, follow its work, answer requests and switch bots.</p>
    <div className="tour-offer-actions">
      <Button id="tour-offer-show" variant="primary" small onClick={offer.onShow}>Show me</Button>
      <Button id="tour-offer-dismiss" variant="text" small onClick={offer.onDismiss}>Not now</Button>
    </div>
    <CloseButton label="Dismiss the tour offer" onClick={offer.onDismiss} />
  </section>;
}

// Keep the same message box mounted between the greeting and shortcuts.
export function Greeting({ bot, state = 'idle' }) {
  return <div className="welcome">
    <BotAvatar id={bot?.id} size={64} state={state} />
    {bot && <h1 title={bot.name}>{bot.name}</h1>}
    {bot && <p className="bot-mission">{bot.mission}</p>}
  </div>;
}

export function Welcome({ bot, mainBot, onTasks, overview, unfinished, onResumeWork, tourOffer, onStart, onNavigate, onAttach, onOpenRun }) {
  const now = useMinute();
  const { next, memories, personalSkills } = overview ?? {};
  const reports = waitingReportsText(mainBot);
  const whatsNew = useContext(WhatsNewContext);
  const skills = skillsBriefText(personalSkills);
  const last = latestReport(bot);
  return <section id="welcome">
    <Starters bot={bot} onStart={onStart} onAttach={onAttach} />
    {last && <ul className="bot-runs bot-latest"><RunItem run={last} bot={bot} latest onOpenSession={session => onOpenRun({ session })} /></ul>}
    {!bot && <WhatsNewCard {...(whatsNew ?? {})} />}
    {!bot && <TourOffer offer={tourOffer} />}
    {!bot && Boolean(unfinished?.length || next || reports || overview?.recentRuns?.length || memories || personalSkills) && <div className="brief">
      {unfinished?.length > 0 && <div className="brief-work" role="group" aria-label="Unfinished work">
        {unfinished.map(row => <BriefRow key={row.chatId} icon={row.label === 'Draft' ? 'pencil' : 'chat'}
          title={row.label} detail={row.detail} onClick={() => onResumeWork(row)} />)}
      </div>}
      {next && <BriefRow icon={next.bot ? 'bot' : 'clock'} title="Upcoming" onClick={() => onTasks(next.bot ? next.id : mainBot.id)}
        detail={`${next.name} · ${nextRunLabel(next.at, now)}`} />}
      {reports && <BriefRow icon="clock" onClick={() => onTasks(mainBot.id)} title="New results" detail={`${reports} · ${BRAND} tasks`} />}
      <RecentRuns now={now} runs={overview?.recentRuns} onOpenRun={onOpenRun} />
      {memories > 0 && <BriefRow icon="memory" title="Memory" onClick={() => onNavigate('memory')}
        detail={`Review ${memories} saved ${memories === 1 ? 'memory' : 'memories'}`} />}
      {personalSkills > 0 && <BriefRow icon="layers" title="Skills" onClick={() => onNavigate('skills')} detail={skills.title} hint={skills.detail} />}
    </div>}
  </section>;
}
