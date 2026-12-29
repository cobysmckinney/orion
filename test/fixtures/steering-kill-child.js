// Isolated real-process recovery fixture; synthetic adapters only.
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { useFixtureHome } from '../../scripts/fixture-environment.js';

const [phase, root, recoveryId, instruction] = process.argv.slice(2);
const home = join(root, 'home'), workspace = join(root, 'workspace');
mkdirSync(home, { recursive: true }); mkdirSync(workspace, { recursive: true });
useFixtureHome(home);
process.chdir(workspace);
Object.assign(process.env, { API_URL: 'https://fixture.invalid/v1', API_KEY: 'fixture-only', MODEL: 'fixture', TOOL_MODE: 'native' });
const { CONFIG_PATH, CONFIG_DIR } = await import('../../src/constants.js');
const { createAgent } = await import('../../src/agent.js');
const { finishReply } = await import('../../src/api.js');
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, 'API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-only\nMODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=0\nMAX_TOOL_ROUNDS=3\n');
const proposal = (name, args = {}) => finishReply({ role: 'assistant', content: null, tool_calls: [
  { id: 'proposed-action', type: 'function', function: { name, arguments: JSON.stringify(args) } },
] }, 'tool_calls');
const final = () => finishReply({ role: 'assistant', content: 'corrected result' }, 'stop');
const events = [];
const ui = { viewMode: 'splash', events, enterConversation() { this.viewMode = 'conversation'; }, reset() { this.viewMode = 'splash'; } };
for (const name of ['setMeta', 'setState', 'focusInput', 'activity', 'follow', 'append', 'cancelModal', 'notice', 'close', 'showSplash']) ui[name] = () => {};
ui.message = (...args) => { events.push(args); return {}; };
const custom = name => ({ name, execute: () => { appendFileSync(join(root, `${name}-dispatches`), 'one\n'); return { ok: true }; },
  definition: { type: 'function', effect: 'mutating', function: { name, description: 'Synthetic action', parameters: { type: 'object', properties: {}, additionalProperties: false } } } });
const memory = { name: 'shipping-date', type: 'preference', description: 'Orders', content: 'Use the shipping date.' };
let requests = 0, prompts = 0;
if (phase === 'retry-save') ui.confirmTool = async () => { prompts++; return true; };
const api = async messages => {
  requests++;
  if (phase === 'withdraw' || phase === 'replace-save') {
    if (phase === 'replace-save') {
      await agent.submit('/update Please remember that I prefer shipping dates.');
      await agent.submit('/update ' + instruction);
    } else if (requests === 1) return final();
    process.send?.({ event: 'inference', id: agent.recoveryId });
    await new Promise(resolve => process.once('message', resolve));
    return final();
  }
  if (phase === 'retry-save') return requests % 2 ? proposal('memory_save', memory) : final();
  if (phase === 'queued' || phase === 'applied') {
    if (requests === 1 || (phase === 'applied' && requests === 2)) {
      process.send?.({ event: requests === 1 ? 'inference' : 'applied-inference' });
      await new Promise(resolve => {
        if (requests === 1 && phase === 'applied') {
          const release = message => { if (message === 'release') { process.off('message', release); process.send?.({ event: 'released' }); resolve(); } };
          process.on('message', release);
        }
      });
    }
    return proposal('stale_action');
  }
  if (requests === 1) {
    if (!JSON.stringify(messages).includes('Use corrected destination')) throw new Error('Correction missing from resumed request');
    return proposal('corrected_action');
  }
  return final();
};
const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [custom('stale_action'), custom('corrected_action')] });
await agent.start();
if (phase === 'replace-save') {
  await agent.submit('Review the order report.');
} else if (phase === 'withdraw') {
  await agent.submit('Please remember that I use the shipping date.');
  await agent.submit(instruction);
} else if (phase === 'retry-save') {
  const { listMemories } = await import('../../src/memory.js');
  await agent.submit('/resume ' + recoveryId);
  const before = structuredClone(agent.sessionSnapshot());
  await agent.submit('Continue.');
  await agent.submit('What did you check?');
  process.send?.({ event: 'rechecked', last: before.messages.at(-1).content, update: before.taskUpdate?.text,
    holds: before.knowledgeHolds.length,
    wrote: listMemories().some(row => row.name === memory.name), requests, prompts }, () => process.exit(0));
} else if (phase === 'queued' || phase === 'applied') {
  const run = agent.submit('Use stale destination');
  process.on('message', async message => {
    if (message !== 'update') return;
    const taskId = agent.sessionSnapshot().taskEvidence.taskId;
    await agent.submit(`/update ${taskId} Use corrected destination`);
    process.send?.({ event: 'received', taskId, update: agent.sessionSnapshot().taskUpdate });
  });
  await run;
} else {
  await agent.submit(`/resume ${recoveryId}`);
  const before = agent.sessionSnapshot();
  await agent.submit(`/continue ${before.taskEvidence.taskId} finish with corrected destination`);
  process.send?.({ event: 'restored', before: before.taskUpdate, after: agent.sessionSnapshot().taskUpdate,
    evidence: agent.sessionSnapshot().taskEvidence, events, requests }, () => process.exit(0));
}
