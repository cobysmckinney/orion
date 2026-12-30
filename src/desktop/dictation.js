// Dictation in the desktop app: the composer's microphone button records in
// the renderer and sends 16 kHz samples here; the speech model turns them
// into text on this computer (src/dictation/). Nothing leaves the machine.
// The model is a one-time download the user starts; Settings shows its
// progress by polling view(), like Updates.
//
// The renderer may use the microphone only while the model is installed,
// only from Gizmo's own page, and only for audio (microphonePermissions).
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { recordDiagnostic } from '../diagnostics.js';
import { downloadModel, modelDirectory, modelInstalled, modelPaths, modelSize, readModelManifest, removeModel, retainedModelBytes } from '../dictation/model.js';
import { createTranscriber, MAX_SECONDS, SAMPLE_RATE } from '../dictation/transcriber.js';
import { updateDownloads } from './updates.js';

const require = createRequire(import.meta.url);

// sherpa-onnx ships its native addon as one optional package per platform;
// dictation is offered only where npm installed the one for this computer.
const nativePackage = (platform, arch) => `sherpa-onnx-${platform === 'win32' ? 'win' : platform}-${arch}`;
export function dictationSupported({ platform = process.platform, arch = process.arch, resolve = require.resolve } = {}) {
  try { resolve('sherpa-onnx-node'); resolve(`${nativePackage(platform, arch)}/package.json`); return true; } catch { return false; }
}

// The dictation process's environment. On Linux and macOS the addon's
// shared libraries sit beside it and are found through the library path
// (sherpa-onnx's own instructions); Windows finds them beside the addon.
export function workerEnvironment({ env = process.env, platform = process.platform, arch = process.arch, resolve = require.resolve } = {}) {
  const variable = { linux: 'LD_LIBRARY_PATH', darwin: 'DYLD_LIBRARY_PATH' }[platform];
  if (!variable) return env;
  let directory;
  try { directory = dirname(resolve(`${nativePackage(platform, arch)}/package.json`)); } catch { return env; }
  return { ...env, [variable]: env[variable] ? `${directory}:${env[variable]}` : directory };
}

// fork: starts src/dictation/worker.js (an Electron utility process in the
// app).
export function createDictationController({ manifest = readModelManifest(), directory = modelDirectory(manifest), downloads = updateDownloads(),
  fork, supported = dictationSupported(), download = downloadModel, remove = removeModel, transcriberFor = createTranscriber } = {}) {
  let state = { phase: 'idle', progress: null, error: '' };
  let controller = null, transcriber = null, transcribing = 0, disposed = false;
  const set = changes => { state = { ...state, ...changes }; };
  const installed = () => !disposed && supported && modelInstalled(manifest, directory);

  function view() {
    const ready = installed(), size = modelSize(manifest);
    return {
      supported, installed: ready, phase: state.phase, progress: state.progress, error: state.error, transcribing: transcribing > 0,
      retainedBytes: ready ? size : retainedModelBytes(manifest, directory),
      model: { name: manifest.name, license: manifest.license, licenseUrl: manifest.licenseUrl, size },
      sampleRate: SAMPLE_RATE, maxSeconds: MAX_SECONDS,
    };
  }

  // Resolves at once; the download continues and view() reports it.
  function startDownload() {
    if (disposed) throw new Error('Gizmo is closing.');
    if (!supported) throw new Error('Dictation is not available on this computer.');
    if (state.phase === 'downloading' || installed()) return view();
    controller = new AbortController();
    const signal = controller.signal;
    const started = Date.now();
    set({ phase: 'downloading', progress: { received: 0, total: modelSize(manifest) }, error: '' });
    download(manifest, { directory, downloads, signal, onProgress: progress => { if (!signal.aborted) set({ progress }); } }).then(() => {
      recordDiagnostic('dictation_model', { phase: 'download', ok: true, bytes: modelSize(manifest), duration_ms: Date.now() - started });
      set({ phase: 'idle', progress: null });
    }, error => {
      const cancelled = signal.aborted;
      recordDiagnostic('dictation_model', { phase: 'download', ok: false, outcome: cancelled ? 'cancelled' : 'failed', error, duration_ms: Date.now() - started });
      set(cancelled ? { phase: 'idle', progress: null } : { phase: 'error', progress: null, error: String(error?.message ?? error) });
    }).finally(() => { if (controller?.signal === signal) controller = null; });
    return view();
  }

  function cancelDownload() {
    controller?.abort();
    return view();
  }

  function removeDownload() {
    if (disposed) throw new Error('Gizmo is closing.');
    if (state.phase === 'downloading') throw new Error('Cancel the download first.');
    if (transcribing) throw new Error('Wait for the current dictation to finish.');
    transcriber?.dispose();
    transcriber = null;
    remove(manifest, directory);
    recordDiagnostic('dictation_model', { phase: 'remove', ok: true });
    set({ phase: 'idle', progress: null, error: '' });
    return view();
  }

  // A recording started: load the model while the user speaks.
  function prepare() {
    if (!installed()) return false;
    transcriber ??= transcriberFor({ paths: modelPaths(manifest, directory), fork });
    transcriber.prepare();
    return true;
  }

  // The text of one recording (an utterance of live dictation). Diagnostics
  // keep only its length and timing, and nothing for a draft: the preview of
  // an utterance still being spoken, decoded again when it ends.
  async function transcribe(samples, { draft = false, recordingId } = {}) {
    if (disposed) throw new Error('Gizmo is closing.');
    if (!installed()) throw new Error('Download the dictation model first (Settings, General).');
    transcriber ??= transcriberFor({ paths: modelPaths(manifest, directory), fork });
    const started = Date.now();
    transcribing++;
    try {
      const text = await transcriber.transcribe(samples, { recordingId });
      if (!draft) recordDiagnostic('dictation', { phase: 'transcribe', ok: true, duration_ms: Date.now() - started,
        count: Math.round(samples.length / SAMPLE_RATE), chars: text.length });
      return text;
    } catch (error) {
      if (!draft) recordDiagnostic('dictation', { phase: 'transcribe', ok: false, error, duration_ms: Date.now() - started });
      throw error;
    } finally { transcribing--; }
  }

  return {
    view, download: startDownload, cancel: cancelDownload, remove: removeDownload, prepare, transcribe, installed,
    cancelTranscription(recordingId) { return transcriber?.cancel(recordingId) ?? false; },
    dispose() {
      if (disposed) return;
      disposed = true;
      controller?.abort();
      transcriber?.dispose();
      transcriber = null;
    },
  };
}

// Electron's permission handlers for the app window's session: the
// microphone for Gizmo's own page while dictation is ready, nothing else.
// Camera, screen capture, notifications and every other permission stay
// refused. Gizmo's browser has its own session and is not affected.
export function microphonePermissions({ contents, page, allowed }) {
  const ownPage = url => typeof url === 'string' && url.split('#')[0] === page;
  const ownWindow = requester => Boolean(requester && !requester.isDestroyed?.() && requester === contents() && ownPage(requester.getURL?.()));
  return {
    request(requester, permission, callback, details = {}) {
      const types = details.mediaTypes ?? [];
      callback(permission === 'media' && types.length > 0 && types.every(type => type === 'audio')
        && ownPage(details.requestingUrl) && ownWindow(requester) && allowed());
    },
    check(requester, permission, _origin, details = {}) {
      return permission === 'media' && details.mediaType === 'audio' && ownWindow(requester) && allowed();
    },
  };
}
