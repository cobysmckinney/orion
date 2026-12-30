import test from 'node:test';
import assert from 'node:assert/strict';
import { skillCategories, skillLibrary } from '../src/desktop/renderer/skill-library.js';
import { OPTIONAL_SKILLS } from '../src/optional-skills/catalog.js';

const personal = { name: 'travel', content: 'Check the itinerary.', learned: { source: 'Guide' } };
const builtIn = { name: 'teach_bot', builtIn: true };
const prep = { name: 'meeting-prep', optional: true, builtIn: true, content: 'Read the handover file.', stats: { uses: 3 } };
const selected = { enabled: [prep.name], conflicts: [] };

test('installed and available count procedures once and preserve the selected bot’s sources', () => {
  const skills = [personal, builtIn, prep];
  const { installed, available, enabled, options, ...sections } = skillLibrary(skills, selected, 'installed', '');
  assert.deepEqual(sections, { personal: [personal], builtIn: [builtIn] });
  assert.deepEqual([installed, available, enabled], [3, OPTIONAL_SKILLS.length - 1, 1]);
  assert.deepEqual(options.map(skill => skill.name), [prep.name]);
  assert.equal(options[0].content, prep.content);
  assert.deepEqual(options[0].stats, prep.stats);
  assert.deepEqual(skillLibrary(skills, selected, 'installed', 'handover file').options, options);
  const other = skillLibrary(skills, { enabled: [], conflicts: [] }, 'available', 'meeting-prep');
  assert.equal(other.installed, 2);
  assert.equal(other.available, OPTIONAL_SKILLS.length);
  assert.deepEqual(other.personal, []);
  assert.deepEqual(other.builtIn, []);
  assert.equal(other.options[0].enabled, false);
  assert.equal(other.options[0].content, undefined);
  assert.equal(other.options[0].stats, undefined);
});

test('a conflicting personal copy stays installed and the catalog explains the disabled option', () => {
  const copy = { name: prep.name, content: 'My own procedure' };
  const conflict = { ...selected, conflicts: [prep.name] };
  const all = skillLibrary([copy, prep], conflict, '', 'meeting-prep');
  assert.equal(all.installed, 1);
  assert.equal(all.enabled, 0);
  assert.equal(all.available, OPTIONAL_SKILLS.length - 1);
  assert.deepEqual(all.personal, [copy]);
  assert.equal(all.options[0].content, undefined);
  assert.equal(all.options[0].conflict, true);
  assert.equal(all.options[0].enabled, true, 'the selected option can still be turned off');
  for (const filter of ['installed', 'available']) {
    assert.deepEqual(skillLibrary([copy], conflict, filter, 'meeting-prep').options, []);
  }
});

test('search discovers app links from public names and aliases while selections are loading', () => {
  const search = (query, filter = '') => skillLibrary(null, null, filter, query).options;
  assert.ok(skillCategories.includes('Productivity'));
  assert.deepEqual(search('Outlook agenda', 'Productivity').map(item => item.name), [prep.name]);
  assert.deepEqual(search('Outlook agenda', 'Design'), []);
  assert.deepEqual(search('GitHub rollout').map(item => item.name), []);
  assert.deepEqual(search('GitHub release').map(item => item.name), ['release-readiness']);
  assert.deepEqual(search('meeting-prep')[0].apps.map(app => app.id), ['google', 'microsoft', 'notion', 'calendly']);
  for (const item of search('')) {
    const skill = OPTIONAL_SKILLS.find(candidate => candidate.name === item.name);
    assert.deepEqual(item.apps.map(app => app.id), skill.apps);
    assert.ok(item.apps.every(app => app.name && !app.account && !app.connection));
  }
});
