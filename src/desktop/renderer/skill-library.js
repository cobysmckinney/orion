// Only public catalog information belongs in the library. No accounts are
// loaded here, even when a bot has enabled a skill that can use an app.
// An open mail skill checks access by itself (OptionalSkillRow.jsx).
import { APP_INFO } from '../../apps/directory.js';
import { OPTIONAL_SKILLS } from '../../optional-skills/catalog.js';
import { matchingApps } from './app-directory.js';
import { filterSkills } from './learning-view.js';

const related = {
  ...APP_INFO, microsoft: { id: 'microsoft', name: 'Microsoft 365', aliases: 'Outlook OneDrive Teams' },
  github: { id: 'github', name: 'GitHub', aliases: 'gh' },
};
const catalog = OPTIONAL_SKILLS.map(skill => {
  const apps = skill.apps.map(id => related[id]).filter(Boolean);
  return { ...skill, apps, aliases: [skill.aliases, skill.example, ...apps.flatMap(app => [app.name, app.aliases])].join(' ') };
});

export const skillCategories = [...new Set(catalog.map(skill => skill.category))].sort();

export function skillLibrary(skills, selection, filter, query) {
  const installed = (skills ?? []).filter(skill => !skill.optional);
  const active = new Map((skills ?? []).filter(skill => skill.optional).map(skill => [skill.name, skill]));
  const choices = catalog.map(skill => {
    const enabled = selection?.enabled.includes(skill.name) ?? false;
    const conflict = selection?.conflicts.includes(skill.name) ?? false;
    const source = enabled && !conflict ? active.get(skill.name) : null;
    return { ...skill, enabled, conflict, content: source?.content, description: source?.content, stats: source?.stats };
  });
  const enabled = choices.filter(skill => skill.enabled && !skill.conflict);
  // A blocked name stays visible in the catalog with its explanation,
  // but the only installed copy is the personal one.
  const available = choices.filter(skill => !skill.enabled && !skill.conflict);
  const normal = !filter || filter === 'installed' ? filterSkills(installed, query) : [];
  const optional = filter === 'installed' ? enabled : filter === 'available' ? available : choices;
  return {
    personal: normal.filter(skill => !skill.builtIn),
    builtIn: normal.filter(skill => skill.builtIn),
    options: matchingApps(optional, skillCategories.includes(filter) ? filter : '', query),
    installed: installed.length + enabled.length, available: available.length, enabled: enabled.length,
  };
}
