// The desktop's kill stage (#774): npm run test:desktop:kill.
//
// Starts the real desktop app (test/desktop-kill-driver.js runs it through
// the boot guard, as src/main.js does) in an isolated home with a local fake
// provider, gives it a long task, and kills the whole Electron process tree
// while the task's shell command runs, as a crash or a power cut would.
// Then it starts the app three more times:
//   check  exactly one "Gizmo closed unexpectedly" notice and one
//          previous_run_unclean pack; the command pending at the kill shows
//          its outcome as unknown; Details opens the pack; a renderer
//          process.crash() leaves a dump in <data>/crashes; a clean quit.
//   clean  no notice or new pack. Cancel and retry the first message.
//   restored  a completed chat reopens without another prompt.
// Never touches the user's own data folder or credentials.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { removeTreeSync } from '../src/core/remove-tree.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { createProgressReporter, resolveElectronExecutable } from '../src/desktop/launch.js';
import { windowsSystemTool } from '../src/windows-system.js';

const DRIVER = fileURLToPath(new URL('./desktop-kill-driver.js', import.meta.url));
const PHASE_TIMEOUT_MS = 150_000;
// On POSIX run_shell has a separate process group. A single long sleep
// would survive the simulated crash, holding Electron's pipes for minutes.
// Give it the lifetime of this fixture, with a limit if the harness dies.
const LONG_COMMAND = process.platform === 'win32' ? 'Start-Sleep -Seconds 300'
  : 'while [ -d "$ORION_KILL_FIXTURE" ] && [ "$SECONDS" -lt 300 ]; do sleep 0.2; done';
const LONG_TASK = 'Run the long task';

const sse = (response, ...chunks) => {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of chunks.slice(0, -1)) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end(`data: ${JSON.stringify(chunks.at(-1))}\n\ndata: [DONE]\n\n`);
};

// The model: a long shell command for the long task, a short reply otherwise.
function fakeProvider(request, response, body) {
  if (request.url.endsWith('/models')) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
    return;
  }
  let messages = [];
  try { messages = JSON.parse(body).messages ?? []; } catch { /* none */ }
  const asked = messages.some(message => message.role === 'user' && JSON.stringify(message.content ?? '').includes(LONG_TASK));
  const answered = messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_long');
  if (asked && !answered) {
    sse(response, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_long', type: 'function',
      function: { name: 'run_shell', arguments: JSON.stringify({ command: LONG_COMMAND }) } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    return;
  }
  sse(response, { choices: [{ index: 0, delta: { content: 'Done.' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
}

// Ends a process and every process it started, at once, as a crash would.
function killTree(pid) {
  if (process.platform === 'win32') {
    const result = spawnSync(windowsSystemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error(`taskkill failed: ${result.stderr || result.stdout}`);
    return;
  }
  process.kill(-pid, 'SIGKILL');
}

// One start of the app in a phase. Lines the driver prints as
// "KILL-SMOKE {json}" are its messages.
function startPhase(executable, phase, env, cwd) {
  const child = spawn(executable, [DRIVER, `--phase=${phase}`], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const messages = [];
  const waiters = [];
  const output = [];
  const take = line => {
    output.push(line);
    if (output.length > 200) output.shift();
    const match = /^KILL-SMOKE (\{.*\})$/.exec(line.trim());
    if (!match) return;
    const message = JSON.parse(match[1]);
    messages.push(message);
    for (const waiter of waiters.filter(entry => entry.type === message.type)) waiter.resolve(message);
  };
  createInterface({ input: child.stdout }).on('line', take);
  createInterface({ input: child.stderr }).on('line', line => { output.push(line); if (output.length > 200) output.shift(); });
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { killTree(child.pid); } catch { /* keep the timeout as the failure */ }
      reject(new Error(`The ${phase} phase timed out.\n${output.join('\n')}`));
    }, PHASE_TIMEOUT_MS).unref();
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  return {
    child, messages, output: () => output.join('\n'),
    wait: type => Promise.race([new Promise(resolve => {
      const seen = messages.find(message => message.type === type);
      if (seen) resolve(seen); else waiters.push({ type, resolve });
    }), exited.then(({ code }) => { throw new Error(`The ${phase} phase ended (exit ${code}) before "${type}".\n${output.join('\n')}`); })]),
    exited,
  };
}

async function finished(run, phase) {
  const { code } = await run.exited;
  const failed = run.messages.find(message => message.type === 'failed');
  if (failed || code !== 0 || !run.messages.some(message => message.type === 'passed')) {
    throw new Error(`The ${phase} phase failed (exit ${code}): ${failed?.message ?? 'no result'}\n${run.output()}`);
  }
}

const incidentPacks = dataDir => {
  try { return readdirSync(join(dataDir, 'debug')).filter(name => name.endsWith('incident-previous_run_unclean.txt')); } catch { return []; }
};
const launchRecord = dataDir => JSON.parse(readFileSync(join(dataDir, 'run', 'desktop.json'), 'utf8'));

async function runKillSmoke() {
  const executable = await resolveElectronExecutable({ report: createProgressReporter() });
  const fixture = mkdtempSync(join(tmpdir(), 'orion-kill-smoke-'));
  const dataDir = join(fixture, '.edith');
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => fakeProvider(request, response, body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'config'), `API_URL=http://127.0.0.1:${server.address().port}/v1\nAPI_KEY=smoke-fixture\nMODEL=fixture\nTOOL_MODE=native\n`);
  const env = { ...process.env, ORION_KILL_FIXTURE: fixture, HOME: fixture, USERPROFILE: fixture };
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ORION_HOME', 'WINGMAN_HOME', 'API_URL', 'API_KEY', 'MODEL', 'NODE_TEST_CONTEXT', 'EDITH_LOG']) delete env[key];
  try {
    // Start in a project, then relaunch from the home folder as a shortcut
    // would. The changed launch folder must not hide the interrupted work.
    const project = join(fixture, 'previous project');
    mkdirSync(project);
    const work = startPhase(executable, 'work', env, project);
    await work.wait('ready-to-kill');
    killTree(work.child.pid);
    await work.exited;
    const killed = launchRecord(dataDir);
    if (killed.closedAt !== null) throw new Error(`The killed run's record says it closed: ${JSON.stringify(killed)}`);

    const check = startPhase(executable, 'check', env, fixture);
    await finished(check, 'check');
    if (incidentPacks(dataDir).length !== 1) throw new Error(`Expected one previous_run_unclean pack, found ${incidentPacks(dataDir).length}.`);
    if (!launchRecord(dataDir).closedAt) throw new Error('A clean quit did not close the launch record.');

    const clean = startPhase(executable, 'clean', env, fixture);
    await finished(clean, 'clean');
    if (incidentPacks(dataDir).length !== 1) throw new Error('A clean quit was reported as an unclean exit.');
    await finished(startPhase(executable, 'restored', env, fixture), 'restored');
    console.log('Desktop kill smoke passed: killed mid-task, one notice and one incident after the relaunch, the pending command shown as outcome unknown, a local crash dump, none after a clean quit.');
  } finally {
    server.closeAllConnections();
    server.close();
    try { removeTreeSync(fixture, { maxRetries: 10, retryDelay: 200 }); } catch { /* Windows may still hold a file */ }
  }
}

runKillSmoke().catch(error => { console.error(error); process.exitCode = 1; });
