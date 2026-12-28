import React from 'react';
import { Icon } from './Icons.jsx';
import { MAIN_BOT } from './bot-appearance.js';
import { taskCountText } from './bots-view.js';
import { MenuItem } from './ui.jsx';

// The same destinations for Gizmo and every specialist, including bots
// that haven't been given any scheduled work yet.
export function BotMenuItems({ bot, onManage }) {
  const paused = bot.runsDisabled;
  return <>
    <MenuItem id="manage-bot" onClick={() => onManage('profile')}><Icon name="settings" size={16} />Bot settings</MenuItem>
    <MenuItem id="bot-tasks" onClick={() => onManage('tasks')} title={paused ? undefined : taskCountText(bot)}>
      <Icon name="clock" size={16} /><span>Scheduled tasks{paused && <small>Paused by administrator</small>}</span></MenuItem>
    {bot.id !== MAIN_BOT && <MenuItem onClick={() => onManage('notebook')}><Icon name="library" size={16} />Notebook</MenuItem>}
    <MenuItem onClick={() => onManage('skills')}><Icon name="layers" size={16} />Skills</MenuItem>
    <MenuItem onClick={() => onManage('memory')}><Icon name="memory" size={16} />Memory</MenuItem>
  </>;
}
