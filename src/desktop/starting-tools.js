// Starting tools in a bot's settings: the groups this bot may use, what each
// adds to a request, and which ones the user chose (src/starting-tools.js).
import { findBot } from '../bots.js';
import { isBotId } from '../bot-tasks.js';
import { withBotKnowledge } from '../bot-knowledge.js';
import { charsPerTokenEstimate } from '../context-window.js';
import { readBundledSkills, readUserSkillFiles } from '../extensions.js';
import { featureRequiredGroups, groupUsable } from '../features/index.js';
import { machinePolicy, toolDisabled } from '../machine-policy.js';
import { chooseStartingTool, savedStartingTools } from '../starting-tools.js';
import { definitionsForSkills, providerToolDefinitions } from '../tool-definitions.js';
import { TOOL_GROUPS, toolGroupCatalog, visibleToolDefinitions } from '../toolsets.js';

// The tools this bot's requests can carry: without Labs that are off,
// workflows it has not enabled and tools the machine's policy disables.
function offeredDefinitions(policy) {
  const personal = readUserSkillFiles();
  return definitionsForSkills([...readBundledSkills(personal.owned), ...personal.skills])
    .filter(({ function: fn }) => !toolDisabled(fn.name, policy));
}

const requestChars = (definitions, loaded, guidance = []) =>
  JSON.stringify(providerToolDefinitions(visibleToolDefinitions(definitions, loaded))).length +
  toolGroupCatalog(definitions, loaded).length + guidance.join('\n').length;

// Roughly what a loaded group adds to every request, from the definitions a
// request really sends. Its line in the list of groups goes away meanwhile.
export function groupTokens(group, definitions) {
  const added = requestChars(definitions, [group.id], group.guidance) - requestChars(definitions, []);
  return Math.max(0, Math.round(added / charsPerTokenEstimate() / 100) * 100);
}

function groupRows(bot, policy) {
  const definitions = offeredDefinitions(policy);
  const names = new Set(definitions.map(tool => tool.function.name));
  const access = headless => ({ headless: () => headless, offers: name => names.has(name), allows: name => names.has(name) });
  const chosen = savedStartingTools(bot);
  // The bot's own tools are always loaded in its chats.
  const always = featureRequiredGroups({ bots: { botId: bot.id } }, { userText: '', access: access(false) });
  const known = TOOL_GROUPS.map(group => {
    const chats = groupUsable(group.id, access(false)), runs = groupUsable(group.id, access(true));
    return { id: group.id, title: group.title, about: group.about, chosen: chosen.includes(group.id), chats, runs,
      ...(always.includes(group.id) && { always: true }), ...((chats || runs) && { tokens: groupTokens(group, definitions) }) };
  });
  // A chosen group that cannot load now stays listed, so it can be removed.
  return [...known.filter(row => row.chats || row.runs || row.chosen),
    ...chosen.filter(id => !known.some(row => row.id === id)).map(id => ({ id, title: id, about: '', chosen: true, chats: false, runs: false }))];
}

function requireBot(id) {
  const bot = isBotId(id) && findBot(id);
  if (!bot) throw new Error('That bot no longer exists.');
  return bot;
}

export function startingToolsView(id, { policy = machinePolicy() } = {}) {
  const bot = requireBot(id);
  return withBotKnowledge(id, () => ({ groups: groupRows(bot, policy) }));
}

export async function setStartingTool(id, group, on, options) {
  if (on && !startingToolsView(id, options).groups.some(row => row.id === group && (row.chats || row.runs))) {
    throw new Error('This bot can’t use those tools now. Check its accounts and try again.');
  }
  await chooseStartingTool(id, group, on);
  return startingToolsView(id, options);
}
