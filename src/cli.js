// The modes behind src/main.js (the launcher): the terminal interface, the
// scheduler daemon, one scheduled job, the desktop app, and the commands for
// troubleshooting (check, debug, --version, --help; src/cli-usage.js).
import { settlesWithin } from "./core/wait.js";
import { clipLine } from "./plain-text.js";
import { recordDiagnostic } from "./diagnostics.js";
import { installCrashReporting, reportIncident } from "./incidents.js";
import { trustSystemCertificates } from "./system-ca.js";
import { isSuccess } from "./outcomes.js";
import { asNodeEnvironment, insideElectronMain } from "./launcher-executable.js";
import { releaseTerminalInput, terminalInput } from "./console-input.js";
import { MINIMUM_NODE_MAJOR, nextNodeNotice, nodeMajor } from "./node-floor.js";

// Company root certificates from the Windows store, for HTTPS on work networks.
trustSystemCertificates();

// How long the terminal waits for a clean shutdown (runtimes) before
// exiting anyway, so a stuck backend cannot hang the terminal.
const QUIT_DEADLINE_MS = 5_000;

async function main() {
  // Raised to 24 in the release after 27.1, which 27.1 holds on Node.js 22 (#833).
  if (nodeMajor(process.versions.node) < MINIMUM_NODE_MAJOR) {
    throw new Error(`Gizmo requires Node.js ${MINIMUM_NODE_MAJOR} or newer.`);
  }

  // Loaded here so `npm start desktop` does not pull in a terminal UI. A
  // person at a terminal gets the Ink interface; piped input, dumb terminals
  // and ORION_CLASSIC_CLI=1 keep the readline REPL.
  const [tui, { createAgent }] = await Promise.all([
    import("./tui/index.js"),
    import("./agent.js"),
  ]);
  installCrashReporting();
  // The console's input where Node's stdin is not a TTY (Windows: the desktop runtime run as Node).
  const stdin = terminalInput();
  const ui = tui.tuiSupported({ stdin }) ? tui.createTuiUI({ stdin }) : (await import("./repl.js")).createReplUI({ stdin });
  const agent = createAgent(ui, { requestExit: () => ui.onExit() });
  const [{ startScheduler, sendRunNotification }, { providerReachable }, { signInNotice }] =
    await Promise.all([import("./scheduler.js"), import("./provider-reachable.js"), import("./sign-in-check.js")]);
  const scheduler = startScheduler({ notify: sendRunNotification, role: "terminal", networkReady: providerReachable, signInNotice, onEvent: ({ type, job, result, delayText = "" }) => ui.activity((type === "started"
    ? `Scheduled task started: ${job.name}` : `Scheduled task ${job.name}: ${result.outcome}${result.sessionId ? ` (session ${result.sessionId})` : ""}`) + delayText) });
  // Periodic work of features, such as keeping the Microsoft 365 sign-in fresh.
  const stopBackground = (await import("./features/index.js")).startFeatureBackground();
  return runTerminalSession({ ui, agent, stdin, scheduler, stopBackground });
}

export async function runTerminalSession({ ui, agent, stdin, scheduler, stopBackground, host = process }) {
  // A second Ctrl+C, /exit or a signal can arrive while start or submit
  // is still waiting on a backend. Start the deadline before waiting for
  // that call to return. The normal end of input uses the same deadline.
  let deadline, quitting;
  function quit() {
    if (quitting) return quitting;
    deadline = setTimeout(() => {
      console.error(`Gizmo: shutdown did not finish within ${QUIT_DEADLINE_MS / 1000}s; exiting.`);
      host.exit(host.exitCode ?? 0);
    }, QUIT_DEADLINE_MS);
    scheduler.stop();
    stopBackground();
    quitting = agent.quit();
    // quit() closes the UI. A scheduled child can outlive it and keeps
    // its own time limit, separate from the agent's shutdown deadline.
    if (scheduler.runInFlight) {
      // A reply watch or alert can run beside an ordinary task.
      const name = clipLine(scheduler.activeTaskName, 80), others = (scheduler.runCount ?? 1) - 1;
      const task = name ? `scheduled task “${name}”${others > 0 ? ` and ${others} other` : ""}`
        : others > 0 ? `${others + 1} scheduled tasks` : "a scheduled task";
      console.error(`Gizmo is waiting for ${task} to finish before exiting. No new tasks will start in this terminal.`);
    }
    return quitting;
  }
  const terminate = () => quit().catch((error) => {
    recordDiagnostic("shutdown_failure", { error });
    console.error(`Gizmo: ${error.message}`);
    host.exitCode = 1;
  });
  ui.onExit = terminate;
  host.once("SIGTERM", terminate);
  host.once("SIGHUP", terminate);
  try {
    await agent.start();
    // macOS and Linux on a Node.js the next release will not start on.
    const nodeNotice = nextNodeNotice(process.versions.node);
    if (nodeNotice) await ui.notice("Node.js", nodeNotice);
    while (!quitting && (!ui.closed || ui.pendingInput() > 0)) {
      let line;
      try {
        line = await ui.readLine();
      } catch {
        break;
      }
      if (line === null) {
        // Ctrl+C on an empty prompt quits when idle; the agent's cancel
        // handler already ran via the SIGINT listener.
        if (!agent.busy) break;
        continue;
      }
      if (!line.trim()) continue;
      await agent.submit(line);
    }
  } finally {
    try { await quit(); }
    finally {
      clearTimeout(deadline);
      host.removeListener("SIGTERM", terminate);
      host.removeListener("SIGHUP", terminate);
      releaseTerminalInput(stdin);
    }
  }
}

export function start() {
  return main().catch((err) => {
    recordDiagnostic("startup_failure", { error: err });
    reportIncident("startup_failure", { error: err, phase: "terminal" });
    console.error(`Gizmo: ${err.message}`);
    process.exitCode = 1;
  });
}

// Stalls and process health of the long-running modes (src/watchdog.js).
async function startProcessWatchdog(phase) {
  const [{ startWatchdog }, { livePowerShellHosts }] = await Promise.all([import("./watchdog.js"), import("./ps-session.js")]);
  startWatchdog({ phase, facts: () => ({ shell_hosts: livePowerShellHosts() }) });
}

// How often a background scheduler started by "Run when Gizmo is closed"
// checks that the switch is still on.
const SIGN_IN_CHECK_MS = 30_000;

// --detach: starts the scheduler as a hidden process of its own (the sign-in
// entry on Windows uses it, so no console window stays open), and starts it
// again when it fails or is killed (superviseDaemon, src/scheduler-daemon.js).
// This process is itself hidden: the sign-in entry and the desktop start it
// so. The same launcher is run each time, so the active release is the one
// started, an updated one after an update.
async function detachScheduler(options) {
  const [{ spawn }, { homedir }, daemon] = await Promise.all([import("node:child_process"), import("node:os"), import("./scheduler-daemon.js")]);
  installCrashReporting();
  const signIn = options.includes("--sign-in");
  const startChild = () => spawn(process.execPath, [process.argv[1], "scheduler", ...(signIn ? ["--sign-in"] : [])],
    { detached: true, stdio: "ignore", windowsHide: true, cwd: homedir(), env: asNodeEnvironment(process.execPath) });
  // Not when the switch was turned off, or when another one took the place.
  const restartWanted = () => (!signIn || daemon.backgroundWanted()) && !daemon.runningDaemon();
  await daemon.superviseDaemon({ startChild, restartWanted });
}

// Headless scheduler: runs scheduled tasks until stopped. Started by the
// desktop's "Run when Gizmo is closed" switch (with --sign-in), or by hand
// (npm start scheduler, a systemd user service). options: argv after the mode.
async function runSchedulerDaemon(options = []) {
  const { machinePolicy, SCHEDULE_BLOCKED } = await import("./machine-policy.js");
  if (machinePolicy().disableScheduledRuns) { console.log(SCHEDULE_BLOCKED); return; }
  if (options.includes("--detach")) return detachScheduler(options);
  // A service or a sign-in entry can start it in a system folder (#1600).
  (await import("./start-folder.js")).leaveSystemFolder();
  installCrashReporting();
  const log = (text) => console.log(`${new Date().toISOString()}  ${text}`);
  const signIn = options.includes("--sign-in");
  const daemon = await import("./scheduler-daemon.js");
  // An error nothing caught is recorded; the scheduler keeps running.
  daemon.keepDaemonRunning({ log });
  // The switch was turned off since this entry was written: nothing to run.
  if (signIn && !daemon.backgroundWanted()) { log("Run when Gizmo is closed is off; exiting."); return; }
  const [{ startScheduler, schedulerStatus, sendRunNotification }, { providerReachable }, { signInNotice }, { startFeatureBackground }] =
    await Promise.all([import("./scheduler.js"), import("./provider-reachable.js"), import("./sign-in-check.js"), import("./features/index.js")]);
  const releaseDaemon = await daemon.holdDaemon();
  if (!releaseDaemon) {
    log(`Another Gizmo background scheduler (pid ${daemon.runningDaemon()?.pid}) is already running; exiting.`);
    return;
  }

  // A job can be due on the first tick. Listen before it starts, and hold
  // the daemon claim until the job's result and scheduler lease are settled.
  let scheduler, stopBackground, signInCheck, closing;
  async function close() {
    clearInterval(signInCheck);
    try {
      scheduler?.stop({ endRun: true });
      stopBackground?.();
      if (scheduler && !await scheduler.idle({ timeoutMs: QUIT_DEADLINE_MS })) {
        recordDiagnostic("scheduler_shutdown_timeout", { phase: "scheduler" });
      }
    } finally { await releaseDaemon(); }
  }
  function stop() {
    if (closing) return;
    closing = close();
    // A stuck resource must not keep a service alive indefinitely.
    settlesWithin(closing, QUIT_DEADLINE_MS + 1_000).then(clean => {
      if (!clean) log("Scheduler cleanup timed out. The next start will check for unfinished runs.");
      process.exit(0);
    }, error => { failed(error); process.exit(1); });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await startProcessWatchdog("scheduler");
    if (closing) return;
    scheduler = startScheduler({ keepAlive: true, notify: sendRunNotification, role: "background", networkReady: providerReachable, signInNotice, onEvent: ({ type, job, result, delayText = "" }) =>
      log((type === "started" ? `started ${job.id} ${job.name}` : `finished ${job.id} ${job.name}: ${result.outcome}${result.runRecord ? ` (${result.runRecord})` : ""}`) + delayText) });
    stopBackground = startFeatureBackground();
    await scheduler.tick();
    if (closing) return;
    const status = schedulerStatus();
    log(status.self ? "Gizmo scheduler running. Ctrl+C stops it." : status.blocked
      ? `Gizmo scheduler blocked: ${status.reason} Keeps checking; Ctrl+C stops it.`
      : `Another Gizmo process (pid ${status.pid}) runs scheduled tasks; this daemon takes over if that process exits.`);
    // Turned off from Settings: stop between runs, never in the middle of one.
    if (signIn) {
      signInCheck = setInterval(() => {
        if (!daemon.backgroundWanted() && !scheduler.running) { log("Run when Gizmo is closed was turned off; exiting."); stop(); }
      }, SIGN_IN_CHECK_MS);
    }
  } catch (error) {
    closing ??= close();
    await closing;
    throw error;
  }
}

function failed(error) {
  console.error(`Gizmo: ${error.message}`);
  process.exitCode = 1;
}

function runJob(argv) {
  installCrashReporting();
  startProcessWatchdog("run-job").catch((error) => recordDiagnostic("watchdog_start_failed", { phase: "run-job", error }));
  return import("./scheduler.js").then(({ runJobCli }) => runJobCli(argv[3])).then((result) => {
    // Finished or Verified: the run went as planned.
    process.exitCode = isSuccess(result.outcome) ? 0 : 1;
  }).catch((error) => {
    reportIncident("scheduled_job_crashed", { error, phase: "run-job" });
    console.error(`Gizmo job: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => {
    // The result is already reported; a leftover handle must not hold the
    // job open until the owner's timeout. Unref'd: a clean exit is not delayed.
    setTimeout(() => process.exit(), 10_000).unref();
  });
}

const printHelp = () => import("./cli-usage.js").then(({ USAGE }) => console.log(USAGE)).catch(failed);
const printVersion = () => import("./cli-usage.js").then(({ versionText }) => console.log(versionText())).catch(failed);

// A mode whose modules are loaded first. A module that cannot load rejects
// here, outside the mode's own error handling, so the boot guard
// (src/update/boot-guard.js, through src/main.js) can start the release
// before this one; without one, the launcher reports it. The mode's own
// imports of those modules are then answered from the module cache.
// Literal imports keep each entry point visible to the release bundler.
const loading = (loaders, mode) => (argv) => Promise.all(loaders.map((load) => load())).then(() => mode(argv));
const TERMINAL_MODULES = [() => import("./tui/index.js"), () => import("./agent.js"), () => import("./repl.js"), () => import("./scheduler.js"), () => import("./features/index.js")];

// What each first argument starts. They run in whichever release the
// launcher (src/main.js) started, so in an updated install `check`, `debug`
// and `--version` speak for the active release, not the install folder's copy.
const MODES = {
  // node src/main.js scheduler [--detach] [--sign-in]
  scheduler: (argv) => loading(argv.includes("--detach") ? [] : [() => import("./scheduler-daemon.js"), () => import("./scheduler.js"), () => import("./features/index.js")],
    () => runSchedulerDaemon(argv.slice(3)).catch((error) => { console.error(`Gizmo scheduler: ${error.message}`); process.exitCode = 1; }))(argv),
  "run-job": loading([() => import("./scheduler.js")], runJob),
  desktop: loading([() => import("./desktop/launch.js")], () => import("./desktop/launch.js").then(({ launchDesktop }) => launchDesktop()).catch(failed)),
  // node src/main.js check [--runtime-dir <folder>] [--every-percent]
  check: loading([() => import("./desktop/launch.js")], (argv) => import("./desktop/launch.js").then(({ runRuntimeCheck }) => runRuntimeCheck(argv.slice(3))).catch(failed)),
  // node src/main.js debug [--list|--latest|--read [file]|--run|--print]
  debug: loading([() => import("./debug.js")], (argv) => import("./debug.js").then(({ runDebugCli, reportDebugFailure }) => runDebugCli(argv.slice(3)).catch(reportDebugFailure)).catch(failed)),
  // node src/main.js export <folder> [--with-keys] / import <folder> [--replace]
  export: loading([() => import("./data-transfer.js")], (argv) => import("./data-transfer.js").then(({ runTransferCli }) => runTransferCli("export", argv.slice(3))).catch(failed)),
  import: loading([() => import("./data-transfer.js")], (argv) => import("./data-transfer.js").then(({ runTransferCli }) => runTransferCli("import", argv.slice(3))).catch(failed)),
  // node src/main.js data-folder [--revert|--move]: where the data folder is;
  // move it back to its old name, or forward again (src/data-folder-cli.js)
  "data-folder": loading([() => import("./data-folder-cli.js")], (argv) => import("./data-folder-cli.js").then(({ runDataFolderCli }) => runDataFolderCli(argv.slice(3))).catch(failed)),
  // node src/main.js uninstall [--data] [--yes] (installed copies only)
  uninstall: loading([() => import("./update/uninstall.js")], (argv) => import("./update/uninstall.js").then(({ runUninstallCli }) => runUninstallCli(argv.slice(3))).catch(failed)),
  // node src/main.js update [--channel stable|beta] [--runtime-dir <folder>] [--keep <commit>]
  // (installed copies; the desktop runs it as an administrator under Program Files)
  update: loading([() => import("./update/update-cli.js")], (argv) => import("./update/update-cli.js").then(({ runUpdateCli }) => runUpdateCli(argv.slice(3))).catch(failed)),
  // node src/main.js update-task on --runtime-dir <folder> | off | status
  // (Windows, a copy under Program Files; on and off as an administrator)
  "update-task": loading([() => import("./update/update-cli.js")], (argv) => import("./update/update-cli.js").then(({ runUpdateTaskCli }) => runUpdateTaskCli(argv.slice(3))).catch(failed)),
  version: printVersion, "--version": printVersion, "-v": printVersion,
  help: printHelp, "--help": printHelp, "-h": printHelp,
};

// A first argument that names no mode: a typo must not open the terminal
// interface (and, on a computer not set up yet, its setup questions).
function unknownMode(mode) {
  return import("./cli-usage.js").then(({ USAGE }) => {
    console.error(`Gizmo: unknown mode "${String(mode).replace(/[^\x20-\x7e]/g, "?").slice(0, 60)}".\n\n${USAGE}`);
    process.exitCode = 2;
  }).catch(failed);
}

// The mode named by argv[2] (process.argv of src/main.js, the launcher).
// No argument opens the terminal interface. Started as Electron rather than
// Node (the Windows shortcuts, src/desktop/electron-launcher.js), the mode
// runs from Electron's main process. hooks: from the boot guard
// (src/update/boot-guard.js); onStartFailure(error) for a desktop that fails
// to start in Electron's main process.
export function runCli(argv = process.argv, hooks = {}) {
  if (insideElectronMain()) {
    return import("./desktop/electron-launcher.js").then(({ runInElectronMain }) => runInElectronMain(argv, { onStartFailure: hooks.onStartFailure ?? null }));
  }
  // Read once, when the desktop runtime started as Node. Programs Orion
  // starts must not inherit it: another Electron app (an editor, a chat app)
  // would start as Node too. Code that starts Gizmo again as Node sets it
  // itself (src/launcher-executable.js).
  delete process.env.ELECTRON_RUN_AS_NODE;
  const mode = argv[2];
  if (mode === undefined) return loading(TERMINAL_MODULES, start)(argv);
  return Object.hasOwn(MODES, mode) ? MODES[mode](argv) : unknownMode(mode);
}
