import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { downloadModel, modelBaseUrl, modelInstalled, modelPaths, modelSize, readModelManifest, removeModel, validateModelManifest } from "../src/dictation/model.js";
import { createTranscriber, forkNodeWorker, MAX_SECONDS, SAMPLE_RATE, validateSamples } from "../src/dictation/transcriber.js";
import { createDictationController, dictationSupported, microphonePermissions, workerEnvironment } from "../src/desktop/dictation.js";
import { finishDictation, insertDictation, levelHeight, startRecording } from "../src/desktop/renderer/dictation-recorder.js";
import { createDictationStream, createSpeechGate, joinChunks } from "../src/desktop/renderer/dictation-stream.js";
import { cleanDictation, removeFillers } from "../src/desktop/renderer/dictation-text.js";
import { DEFAULT_DICTATION_PREFS, chooseMicrophone, listMicrophones, normalizeDictationPrefs, readDictationPrefs, writeDictationPrefs } from "../src/desktop/renderer/dictation-prefs.js";
import { diagnosticEvents } from "../src/diagnostics.js";
import { temporaryFolder } from "./helpers/fixture-home.js";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const FAKE_ENGINE = fileURLToPath(new URL("./fixtures/dictation-engine.cjs", import.meta.url));

// A small manifest whose "model" files are served by a fake transport.
function fakeModel(contents = { "encoder.onnx": "encoder bytes", "decoder.onnx": "decoder", "joiner.onnx": "joiner", "tokens.txt": "<unk> 0\n" }) {
  const files = Object.entries(contents).map(([file, text]) => ({ file, size: Buffer.byteLength(text), sha256: sha256(text) }));
  const manifest = validateModelManifest({ id: "test-model", name: "Test model", license: "Test license", sampleRate: 16000,
    roles: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" }, files });
  const requests = [];
  const served = { ...contents };
  const downloads = { retrieve: async (url, onChunk) => {
    requests.push(url);
    const name = url.split("/").pop();
    if (!(name in served)) throw new Error(`404 ${name}`);
    onChunk(Buffer.from(served[name]));
  } };
  return { manifest, downloads, requests, served };
}

test("the committed Parakeet manifest is valid and names all four model files", () => {
  const manifest = readModelManifest();
  assert.equal(manifest.id, "parakeet-unified-en-0.6b-int8");
  assert.equal(manifest.sampleRate, SAMPLE_RATE);
  assert.deepEqual(Object.keys(manifest.roles).sort(), ["decoder", "encoder", "joiner", "tokens"]);
  assert.ok(modelSize(manifest) > 600_000_000);
  assert.equal(modelBaseUrl(manifest, {}), "https://agent.ascii.computer/content/models/parakeet-unified-en-0.6b-int8/");
  assert.equal(modelBaseUrl(manifest, { EDITH_UPDATE_URL: "http://127.0.0.1:9/c" }), "http://127.0.0.1:9/c/models/parakeet-unified-en-0.6b-int8/");
});

test("a model manifest with a bad hash, path or missing role is refused", () => {
  const { manifest } = fakeModel();
  const broken = changes => () => validateModelManifest({ ...manifest, ...changes });
  assert.throws(broken({ files: manifest.files.map((entry, index) => (index ? entry : { ...entry, sha256: "abc" })) }), /invalid values/);
  assert.throws(broken({ files: manifest.files.map((entry, index) => (index ? entry : { ...entry, file: "../encoder.onnx" })) }), /invalid values/);
  assert.throws(broken({ roles: { ...manifest.roles, joiner: "missing.onnx" } }), /invalid values/);
  assert.throws(broken({ id: "Has Spaces" }), /invalid values/);
});

test("downloading the model verifies every file, reports progress and marks it installed", async t => {
  const directory = temporaryFolder("orion-dictation-", t);
  const { manifest, downloads } = fakeModel();
  assert.equal(modelInstalled(manifest, directory), false);
  const progress = [];
  await downloadModel(manifest, { directory, baseUrl: "https://example.test/models/test-model/", downloads, onProgress: value => progress.push(value) });
  assert.equal(modelInstalled(manifest, directory), true);
  assert.deepEqual(progress.at(-1), { received: modelSize(manifest), total: modelSize(manifest) });
  assert.equal(readFileSync(modelPaths(manifest, directory).tokens, "utf8"), "<unk> 0\n");
  // A changed file on disk means the model is no longer installed.
  writeFileSync(join(directory, "joiner.onnx"), "joiner!!");
  assert.equal(modelInstalled(manifest, directory), false);
  removeModel(manifest, directory);
  assert.equal(existsSync(directory), false);
});

test("cancellation before a model download leaves an installed model alone", async t => {
  const directory = temporaryFolder("orion-cancel-model-", t);
  const { manifest, downloads, requests } = fakeModel();
  const options = { directory, downloads, baseUrl: "https://example.test/m/" };
  await downloadModel(manifest, options);
  requests.length = 0;
  await assert.rejects(downloadModel(manifest, { ...options, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.ok(modelInstalled(manifest, directory));
  assert.deepEqual(requests, []);
});

for (const action of ["resume", "remove"]) {
  test(`cancelling after the final model file was verified leaves the full size to ${action} without marking it installed`, async t => {
    const directory = temporaryFolder("orion-final-model-", t);
    const { manifest, downloads, requests, served } = fakeModel();
    for (const [file, contents] of Object.entries(served)) writeFileSync(join(directory, file), contents);
    const controller = new AbortController();
    const options = { directory, downloads, baseUrl: "https://example.test/m/" };
    await assert.rejects(downloadModel(manifest, { ...options, signal: controller.signal,
      onProgress: ({ received, total }) => { if (received === total) controller.abort(); } }), { name: "AbortError" });
    assert.equal(modelInstalled(manifest, directory), false);
    const fresh = createDictationController({ manifest, directory, downloads, supported: true });
    assert.deepEqual([fresh.view().installed, fresh.view().retainedBytes], [false, modelSize(manifest)]);
    if (action === "remove") {
      assert.equal(fresh.remove().retainedBytes, 0);
      assert.equal(existsSync(directory), false);
    } else {
      await downloadModel(manifest, options);
      assert.ok(modelInstalled(manifest, directory));
      assert.equal(fresh.view().retainedBytes, modelSize(manifest));
    }
    assert.deepEqual(requests, []);
  });
}

test("Settings can remove a verified component after cancellation and download the model again", async t => {
  const directory = temporaryFolder("partial-model-", t);
  const { manifest, downloads, requests } = fakeModel();
  const secondFile = Promise.withResolvers();
  let transfer, pause = true;
  const controller = createDictationController({ manifest, directory, supported: true,
    download: (model, options) => (transfer = downloadModel(model, options)),
    downloads: { async retrieve(url, receive, { signal }) {
      if (pause && url.endsWith("decoder.onnx")) {
        pause = false;
        receive(Buffer.from("dec"));
        secondFile.resolve();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return downloads.retrieve(url, receive);
    } },
  });
  t.after(() => controller.dispose());
  assert.equal(controller.download().retainedBytes, 0);
  await secondFile.promise;
  const bytes = manifest.files[0].size;
  assert.equal(controller.view().progress.received, bytes + 3);
  assert.equal(controller.view().retainedBytes, bytes, "the unfinished .part file is not retained");
  assert.throws(() => controller.remove(), /Cancel the download first/);
  controller.cancel();
  await assert.rejects(transfer, { name: "AbortError" });
  const view = controller.view();
  assert.deepEqual([view.phase, view.progress, view.installed, view.retainedBytes], ["idle", null, false, bytes]);
  assert.equal(controller.remove().retainedBytes, 0);
  assert.equal(existsSync(directory), false);
  requests.length = 0;
  controller.download();
  await transfer;
  assert.ok(controller.view().installed);
  assert.deepEqual(requests.map(url => url.split("/").pop()), manifest.files.map(entry => entry.file));
});

test("retained bytes count only the actual files named by the model manifest", t => {
  const directory = temporaryFolder("partial-model-size-", t);
  const { manifest, downloads } = fakeModel();
  const controller = createDictationController({ manifest, directory, downloads, supported: true });
  writeFileSync(join(directory, "encoder.onnx"), "tiny");
  mkdirSync(join(directory, "decoder.onnx"));
  writeFileSync(join(directory, "other.txt"), "unrelated");
  assert.equal(controller.view().retainedBytes, 4);
  assert.equal(controller.view().installed, false);
});

test("a tampered model file is deleted and nothing is marked installed; a retry fetches only what is missing", async t => {
  const directory = temporaryFolder("orion-dictation-", t);
  const { manifest, downloads, requests, served } = fakeModel();
  served["joiner.onnx"] = "jOiner";
  await assert.rejects(downloadModel(manifest, { directory, baseUrl: "https://example.test/m/", downloads }), /joiner\.onnx did not match/);
  assert.equal(existsSync(join(directory, "joiner.onnx")), false);
  assert.equal(modelInstalled(manifest, directory), false);
  served["joiner.onnx"] = "joiner";
  requests.length = 0;
  await downloadModel(manifest, { directory, baseUrl: "https://example.test/m/", downloads });
  assert.deepEqual(requests, ["https://example.test/m/joiner.onnx", "https://example.test/m/tokens.txt"]);
  assert.equal(modelInstalled(manifest, directory), true);
});

test("recordings must be 16 kHz samples within the length limits", () => {
  assert.throws(() => validateSamples([0, 0, 0]), /16 kHz samples/);
  assert.throws(() => validateSamples(new Float32Array(100)), /too short/);
  assert.throws(() => validateSamples(new Float32Array(SAMPLE_RATE * MAX_SECONDS + 1)), /at most 5 minutes/);
  const bad = new Float32Array(SAMPLE_RATE); bad[10] = Number.NaN;
  assert.throws(() => validateSamples(bad), /invalid samples/);
  assert.equal(validateSamples(new Float32Array(SAMPLE_RATE)).length, SAMPLE_RATE);
});

const recording = (first = 0, seconds = 1) => { const samples = new Float32Array(SAMPLE_RATE * seconds); samples[0] = first; return samples; };
const fakeWorker = () => forkNodeWorker({ env: { ...process.env, ORION_TEST_DICTATION_ENGINE: FAKE_ENGINE } });

test("the dictation process transcribes, keeps the model loaded, and reports a failed decode", async () => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    assert.equal(await transcriber.transcribe(recording()), "heard 16000 samples at 16000 with nemo_transducer (load 1)");
    assert.equal(await transcriber.transcribe(recording(0, 2)), "heard 32000 samples at 16000 with nemo_transducer (load 1)");
    await assert.rejects(transcriber.transcribe(recording(1)), /decoder failed/);
    await assert.rejects(transcriber.transcribe(recording(-1)), /no transcription/);
    assert.equal(await transcriber.transcribe(recording(-0.5)), "", "silence is a valid result");
    assert.equal(transcriber.running, true);
  } finally { transcriber.dispose(); }
  assert.equal(transcriber.running, false);
});

test("a crashed dictation process fails its request and the next one starts a fresh process", async () => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    await assert.rejects(transcriber.transcribe(recording(1.25)), /stopped unexpectedly \(exit code 3\)/);
    assert.equal(transcriber.running, false);
    assert.match(await transcriber.transcribe(recording()), /^heard 16000 samples .*\(load 1\)$/);
  } finally { transcriber.dispose(); }
});

test("a broken worker channel leaves no pending timer or process and dictation can restart", async t => {
  const timers = new Set();
  let attempts = 0, killed = 0;
  const transcriber = createTranscriber({
    paths: {},
    setTimer(fn) { timers.add(fn); return fn; }, clearTimer(fn) { timers.delete(fn); },
    fork() {
      const broken = ++attempts <= 2;
      let reply;
      return {
        onMessage(handler) { reply = handler; }, onExit() {}, kill() { killed++; },
        send(message) {
          if (broken) throw new Error("worker channel closed");
          reply({ id: message.id, text: "ready" });
        },
      };
    },
  });
  t.after(() => transcriber.dispose());
  assert.throws(() => transcriber.prepare());
  assert.equal(transcriber.running, false);
  await assert.rejects(transcriber.transcribe(recording()));
  assert.deepEqual([transcriber.running, transcriber.busy, timers.size, killed], [false, false, 0, 2]);
  assert.equal(await transcriber.transcribe(recording()), "ready");
});

test("a queued short dictation gets its full timeout after the longer recording ahead of it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ids = [];
  let reply;
  const fork = () => ({
    onMessage(handler) { reply = handler; }, onExit() {}, kill() {},
    send({ id }) { ids.push(id); },
  });
  const transcriber = createTranscriber({ paths: {}, fork });
  t.after(() => transcriber.dispose());
  const results = Promise.allSettled([transcriber.transcribe(recording(0, 10)), transcriber.transcribe(recording())]);
  // 95s fits the first decode's 110s budget, but exceeds the second's 92s.
  t.mock.timers.tick(95_000);
  reply({ id: ids[0], text: "first" });
  t.mock.timers.tick(50_000);
  reply({ id: ids[1], text: "second" });
  assert.deepEqual(await results, [{ status: "fulfilled", value: "first" }, { status: "fulfilled", value: "second" }]);
  const first = transcriber.transcribe(recording());
  const firstId = ids.at(-1);
  const stuck = assert.rejects(transcriber.transcribe(recording()), /too long/);
  assert.equal(ids.at(-1), firstId, "the waiting decode stays out of the worker until it is ready");
  reply({ id: firstId, text: "ready" });
  assert.equal(await first, "ready");
  t.mock.timers.tick(95_000);
  await stuck;
  assert.equal(transcriber.running, false);
});

// Keep references to old callbacks so tests can deliver them after a restart.
function controlledDecoder() {
  const workers = [], timers = new Set();
  const transcriberFor = options => createTranscriber({
    ...options,
    setTimer(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimer(timer) { timers.delete(timer); },
    fork() {
      const worker = {
        sent: [], kills: 0,
        send(message) { this.sent.push(message); }, kill() { this.kills++; },
        onMessage(handler) { this.reply = handler; }, onExit(handler) { this.exit = handler; },
      };
      workers.push(worker);
      return worker;
    },
  });
  return { workers, timers, transcriberFor };
}

test("cancelling queued dictation affects only that recording, even when its worker has started", async t => {
  const { workers, timers, transcriberFor } = controlledDecoder();
  const transcriber = transcriberFor({ paths: {} });
  t.after(() => transcriber.dispose());
  const decode = recordingId => transcriber.transcribe(recording(), { recordingId });
  const first = assert.rejects(decode("first"), /cancelled/);
  const queued = assert.rejects(decode("queued"), /cancelled/);
  const next = decode("next");
  const sameRecording = assert.rejects(decode("first"), /cancelled/);
  assert.equal(transcriber.cancel("queued"), true);
  await queued;
  assert.deepEqual([workers[0].kills, workers[0].sent.length, timers.size], [0, 1, 1]);
  assert.equal(transcriber.cancel("first"), true);
  await Promise.all([first, sameRecording]);
  assert.deepEqual([workers[0].kills, workers[1].sent.length, timers.size], [1, 1, 1]);
  workers[1].reply({ id: workers[1].sent[0].id, text: "next recording" });
  assert.equal(await next, "next recording");
});

test("a timed-out decode leaves the next recording its own worker and time budget", async t => {
  const { workers, timers, transcriberFor } = controlledDecoder();
  const transcriber = transcriberFor({ paths: {} });
  t.after(() => transcriber.dispose());
  const first = assert.rejects(transcriber.transcribe(recording(), { recordingId: "first" }), /too long/);
  const next = transcriber.transcribe(recording(0, 2), { recordingId: "next" });
  const [expired] = timers;
  expired.fn();
  await first;
  assert.deepEqual([...timers].map(timer => timer.ms), [94_000]);
  assert.equal(workers[0].kills, 1);
  workers[1].reply({ id: workers[1].sent[0].id, text: "next recording" });
  assert.equal(await next, "next recording");
});

test("the dictation process is ended after it has been idle", async () => {
  const timers = [];
  const killed = [];
  const fork = () => {
    let handler;
    return { send: message => setImmediate(() => handler({ id: message.id, text: "ok" })), onMessage: h => { handler = h; }, onExit: () => {}, kill: () => killed.push(true) };
  };
  const transcriber = createTranscriber({ paths: {}, fork, idleMs: 1234, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
  assert.equal(await transcriber.transcribe(recording()), "ok");
  const idle = timers.find(timer => timer.ms === 1234);
  assert.ok(idle);
  idle.fn();
  assert.equal(killed.length, 1);
  assert.equal(transcriber.running, false);
});

test("the controller downloads in the background, refuses dictation before it is installed, and removes the model", async t => {
  const directory = temporaryFolder("orion-dictation-", t);
  const { manifest, downloads } = fakeModel();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const transcribed = [];
  const controller = createDictationController({ manifest, directory, downloads, supported: true,
    download: async (...args) => { await gate; return downloadModel(...args); },
    transcriberFor: () => ({ transcribe: async samples => { transcribed.push(samples.length); return "hello there"; }, dispose() {} }) });
  await assert.rejects(controller.transcribe(recording()), /Download the dictation model first/);
  const started = controller.download();
  assert.equal(started.phase, "downloading");
  assert.equal(started.installed, false);
  assert.throws(() => controller.remove(), /Cancel the download first/);
  release();
  for (let tries = 0; controller.view().phase === "downloading" && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(controller.view().phase, "idle");
  assert.equal(controller.view().installed, true);
  assert.equal(await controller.transcribe(recording()), "hello there");
  assert.deepEqual(transcribed, [SAMPLE_RATE]);
  assert.equal(controller.remove().installed, false);
});

test("a cancelled download goes back to idle without an error", async t => {
  const directory = temporaryFolder("orion-dictation-", t);
  const { manifest, downloads } = fakeModel();
  const controller = createDictationController({ manifest, directory, downloads, supported: true,
    download: (_manifest, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")))) });
  controller.download();
  controller.cancel();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual([controller.view().phase, controller.view().error], ["idle", ""]);
});

test("a closed desktop cannot restart a dictation download or worker from a late request", async t => {
  const directory = temporaryFolder("orion-dictation-close-", t);
  const { manifest, downloads } = fakeModel();
  let started = 0, stopped = 0;
  const controller = createDictationController({ manifest, directory, downloads, supported: true,
    transcriberFor: () => ({ prepare() { started++; }, dispose() { stopped++; } }) });
  await downloadModel(manifest, { directory, downloads });
  assert.equal(controller.prepare(), true);
  controller.dispose();
  controller.dispose();
  assert.equal(controller.prepare(), false);
  assert.equal(controller.installed(), false, "no microphone permission after close");
  await assert.rejects(controller.transcribe(recording()), /closing/);
  assert.throws(() => controller.download(), /closing/);
  assert.deepEqual([started, stopped], [1, 1]);
  assert.equal(modelInstalled(manifest, directory), true, "the downloaded model stays installed");
});

test("dictation is offered only where sherpa-onnx's package for this platform is installed", t => {
  const resolve = names => name => { if (!names.includes(name)) throw new Error("not found"); return name; };
  assert.equal(dictationSupported({ platform: "win32", arch: "x64", resolve: resolve(["sherpa-onnx-node", "sherpa-onnx-win-x64/package.json"]) }), true);
  assert.equal(dictationSupported({ platform: "linux", arch: "arm64", resolve: resolve(["sherpa-onnx-node", "sherpa-onnx-win-x64/package.json"]) }), false);
  const controller = createDictationController({ manifest: fakeModel().manifest, directory: temporaryFolder("orion-dictation-", t), supported: false });
  assert.throws(() => controller.download(), /not available on this computer/);
  assert.equal(controller.view().supported, false);
});

test("only Gizmo's own page gets the microphone, only for audio, and only while dictation is ready", () => {
  const page = "file:///C:/EDITH/src/desktop/dist/index.html";
  let url = page + "#settings";
  const contents = { getURL: () => url };
  let ready = true;
  const permissions = microphonePermissions({ contents: () => contents, page, allowed: () => ready });
  const ask = (requester, permission, details) => { let answer; permissions.request(requester, permission, value => { answer = value; }, details); return answer; };
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: page }), true);
  assert.equal(ask(contents, "media", { mediaTypes: ["audio", "video"], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: ["video"], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: [], requestingUrl: page }), false);
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: "https://example.com/" }), false);
  assert.equal(ask({}, "media", { mediaTypes: ["audio"], requestingUrl: page }), false);
  assert.equal(ask(contents, "notifications", { requestingUrl: page }), false);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "audio" }), true);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "video" }), false);
  assert.equal(permissions.check(null, "media", "file:///", { mediaType: "audio" }), false);
  url = "file:///other.html";
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "audio" }), false);
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: page }), false);
  url = page;
  const closed = microphonePermissions({ contents: () => null, page, allowed: () => true });
  assert.equal(closed.check(null, "media", "file:///", { mediaType: "audio" }), false);
  ready = false;
  assert.equal(ask(contents, "media", { mediaTypes: ["audio"], requestingUrl: page }), false);
  assert.equal(permissions.check(contents, "media", "file:///", { mediaType: "audio" }), false);
});

test("dictated words go where the cursor is, spaced from the words around them", () => {
  assert.deepEqual(insertDictation("", 0, 0, " Hello there. "), { text: "Hello there.", caret: 12 });
  assert.deepEqual(insertDictation("Please", 6, 6, "call Ana."), { text: "Please call Ana.", caret: 16 });
  assert.deepEqual(insertDictation("Say  today", 4, 4, "hi"), { text: "Say hi today", caret: 6 });
  assert.deepEqual(insertDictation("Email Bob.", 6, 9, "Ana"), { text: "Email Ana.", caret: 9 });
  assert.deepEqual(insertDictation("Hi", 2, 2, "   "), { text: "Hi", caret: 2 });
  assert.deepEqual(insertDictation("Hi", undefined, undefined, "there"), { text: "Hi there", caret: 8 });
});

test("live dictation survives a returned draft and cancellation keeps the returned text", () => {
  const empty = { text: "", start: 0, end: 0, fallback: "queued" };
  assert.deepEqual(finishDictation(empty, "queued", "Spoken words"), { text: "Spoken words", start: 12, end: 12 });
  assert.deepEqual(finishDictation(empty, "queued", null), { text: "queued", start: 6, end: 6 });
  assert.deepEqual(finishDictation(empty, "queued", "   "), { text: "queued", start: 6, end: 6 });
  assert.equal(finishDictation(empty, "an explicit replacement", "ignore this"), null);
  assert.equal(finishDictation(null, "queued", "ignore this"), null);
  const selection = { text: "Hello Sam", start: 6, end: 9 };
  assert.deepEqual(finishDictation(selection, selection.text, null), selection);
  assert.deepEqual(finishDictation(selection, selection.text, "Lee"), { text: "Hello Lee", start: 9, end: 9 });
});

function substituteAudioGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => { if (original) Object.defineProperty(globalThis, name, original); else delete globalThis[name]; });
}

test("cancelling microphone startup stops a late stream or a pending worklet immediately", async t => {
  const permission = Promise.withResolvers(), worklet = Promise.withResolvers(), loading = Promise.withResolvers();
  let stopped = 0, closed = 0;
  const stream = { getTracks: () => [Object.assign(new EventTarget(), { stop() { stopped++; } })] };
  substituteAudioGlobal(t, "navigator", { mediaDevices: { getUserMedia: () => permission.promise } });
  substituteAudioGlobal(t, "AudioContext", class {
    audioWorklet = { addModule() { loading.resolve(); return worklet.promise; } };
    async close() { closed++; }
  });
  const first = new AbortController();
  const opening = startRecording({ maxSeconds: 60, signal: first.signal });
  first.abort();
  permission.resolve(stream);
  await assert.rejects(opening, { name: "AbortError" });
  assert.deepEqual([stopped, closed], [1, 0]);
  const second = new AbortController();
  const starting = startRecording({ maxSeconds: 60, signal: second.signal });
  await loading.promise;
  second.abort();
  assert.deepEqual([stopped, closed], [2, 1], "release even if the audio worklet never loads");
  worklet.resolve();
  await assert.rejects(starting, { name: "AbortError" });
  assert.deepEqual([stopped, closed], [2, 1], "each resource was released once");
});

function mockAudio(t, { closedPort = false, addModule = async () => {} } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const counts = { stopped: 0, closed: 0, flushes: 0 };
  const track = Object.assign(new EventTarget(), { stop() { counts.stopped++; } });
  const stream = { getTracks: () => [track] };
  const port = { postMessage(message) {
    assert.equal(message, "flush");
    counts.flushes++;
    if (closedPort) throw new Error("disconnected");
  } };
  const capture = Object.assign(new EventTarget(), { port, connect() {} });
  substituteAudioGlobal(t, "navigator", { mediaDevices: { getUserMedia: async () => stream } });
  substituteAudioGlobal(t, "AudioContext", class {
    audioWorklet = { addModule };
    createMediaStreamSource() { return { connect: node => node }; }
    async close() { counts.closed++; }
  });
  substituteAudioGlobal(t, "AudioWorkletNode", class { constructor() { return capture; } });
  const send = (flushed, length = 10) => port.onmessage?.({ data: { samples: new Float32Array(length), level: 0.1, flushed } });
  const released = () => {
    assert.deepEqual([counts.stopped, counts.closed], [1, 1]);
    assert.equal(getEventListeners(track, "ended").length, 0);
    assert.equal(getEventListeners(capture, "processorerror").length, 0);
    assert.ok(!port.onmessage);
  };
  return { counts, track, capture, send, released };
}

for (const ending of ["reply", "closed port", "timeout", "cancel"]) {
  test(`stopping a recording releases the microphone exactly once after a worklet ${ending}`, async t => {
    const { counts, send, released } = mockAudio(t, { closedPort: ending === "closed port" });
    let samples = 0, limits = 0;
    const recorder = await startRecording({ maxSeconds: 10, onAudio: chunk => { samples += chunk.length; }, onLimit: () => { limits++; } });
    send(false);
    const first = recorder.stop();
    const second = recorder.stop();
    if (ending === "reply") send(true);
    if (ending === "timeout") t.mock.timers.tick(1000);
    if (ending === "cancel") recorder.cancel();
    await Promise.all([first, second]);
    assert.equal(first, second, "both callers wait for the same final chunk");
    assert.equal(counts.flushes, 1);
    released();
    recorder.cancel();
    send(true);
    t.mock.timers.tick(11_000);
    assert.equal(samples, ending === "reply" ? 20 : 10);
    assert.equal(limits, 0, "stopping early disarms the recording deadline");
    released();
  });
}

test("a silent worklet gets one flush at the wall-clock deadline and one second to reply", async t => {
  const { counts, released } = mockAudio(t);
  let limits = 0, stopped;
  const recorder = await startRecording({ maxSeconds: 0.1, onLimit() { limits++; stopped = recorder.stop(); } });
  t.mock.timers.tick(99);
  assert.equal(counts.flushes, 0);
  t.mock.timers.tick(1);
  assert.deepEqual([limits, counts.flushes], [1, 1]);
  t.mock.timers.tick(999);
  assert.deepEqual([counts.stopped, counts.closed], [0, 0]);
  t.mock.timers.tick(1);
  released();
  await stopped;
  recorder.cancel();
  t.mock.timers.tick(2000);
  assert.deepEqual([limits, counts.flushes], [1, 1]);
  released();
});

test("a sample limit and a wall-clock deadline cannot stop the same recording twice", async t => {
  const { counts, send, released } = mockAudio(t);
  let samples = 0, limits = 0;
  const recorder = await startRecording({ maxSeconds: 0.1, onAudio: chunk => { samples += chunk.length; }, onLimit: () => { limits++; } });
  send(false, 1601);
  t.mock.timers.tick(100);
  send(true);
  await recorder.stop();
  assert.deepEqual([limits, samples, counts.flushes], [1, 1600, 1]);
  released();
});

test("a manual stop just before the deadline still flushes, and a disconnect ends that wait", async t => {
  const { counts, track, released } = mockAudio(t);
  let limits = 0;
  const recorder = await startRecording({ maxSeconds: 0.1, onLimit: () => { limits++; } });
  t.mock.timers.tick(99);
  const pending = recorder.stop();
  assert.equal(counts.flushes, 1);
  t.mock.timers.tick(1);
  track.dispatchEvent(new Event("ended"));
  released();
  await pending;
  t.mock.timers.tick(1000);
  assert.deepEqual([limits, counts.flushes], [0, 1]);
  released();
});

test("cancelling a live recording never flushes or notifies the composer of a limit", async t => {
  const { counts, capture, released } = mockAudio(t);
  let limits = 0;
  const recorder = await startRecording({ maxSeconds: 0.1, onLimit: () => { limits++; } });
  recorder.cancel();
  capture.dispatchEvent(new Event("processorerror"));
  t.mock.timers.tick(2000);
  assert.deepEqual([limits, counts.flushes], [0, 0]);
  released();
});

for (const event of ["ended", "processorerror"]) {
  test(`a microphone or worklet interruption (${event}) finalizes what arrived and releases once`, async t => {
    const { counts, track, capture, send, released } = mockAudio(t);
    const target = event === "ended" ? track : capture;
    let samples = 0, limits = 0, stopped;
    const recorder = await startRecording({ maxSeconds: 10, onAudio: chunk => { samples += chunk.length; },
      onLimit() { limits++; stopped = recorder.stop(); } });
    send(false);
    target.dispatchEvent(new Event(event));
    released();
    await stopped;
    send(false);
    target.dispatchEvent(new Event(event));
    t.mock.timers.tick(12_000);
    assert.deepEqual([limits, samples, counts.flushes], [1, 10, 0]);
    released();
  });
}

test("a worklet that never loads cannot keep the microphone open past the deadline", async t => {
  const loading = Promise.withResolvers();
  const { released } = mockAudio(t, { addModule() { loading.resolve(); return new Promise(() => {}); } });
  const opening = startRecording({ maxSeconds: 0.1 });
  await loading.promise;
  t.mock.timers.tick(100);
  released();
  await assert.rejects(opening, /before dictation could start/);
});

test("recorded chunks are joined and cut at the length limit", () => {
  const chunks = [new Float32Array([1, 2]), new Float32Array([3, 4, 5]), new Float32Array([6])];
  assert.deepEqual([...joinChunks(chunks)], [1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...joinChunks(chunks, 4)], [1, 2, 3, 4]);
  assert.equal(joinChunks([]).length, 0);
});

test("prepare starts the dictation process and loads the model before the recording arrives", async t => {
  const transcriber = createTranscriber({ paths: { encoder: "e", decoder: "d", joiner: "j", tokens: "t" }, fork: fakeWorker, threads: 1 });
  try {
    assert.equal(transcriber.running, false);
    transcriber.prepare();
    assert.equal(transcriber.running, true);
    assert.equal(await transcriber.transcribe(recording()), "heard 16000 samples at 16000 with nemo_transducer (load 1)");
  } finally { transcriber.dispose(); }
  const controller = createDictationController({ manifest: fakeModel().manifest, directory: temporaryFolder("orion-dictation-", t), supported: true });
  assert.equal(controller.prepare(), false, "nothing to load before the model is installed");
});

test("on Linux and macOS the dictation process finds the addon's libraries through the library path", () => {
  const resolve = name => `/app/node_modules/${name}`;
  assert.equal(workerEnvironment({ env: { A: "1" }, platform: "linux", arch: "x64", resolve }).LD_LIBRARY_PATH, "/app/node_modules/sherpa-onnx-linux-x64");
  assert.equal(workerEnvironment({ env: { DYLD_LIBRARY_PATH: "/x" }, platform: "darwin", arch: "arm64", resolve }).DYLD_LIBRARY_PATH, "/app/node_modules/sherpa-onnx-darwin-arm64:/x");
  const env = { A: "1" };
  assert.equal(workerEnvironment({ env, platform: "win32", arch: "x64", resolve }), env);
});

// Live dictation: synthetic "speech" and silence, fed in the recorder's
// tenth-of-a-second chunks, with a stand-in for the model that names what
// it was given. The speech is a tone in syllables: 0.2 s loud, then 0.05 s
// much quieter, as a voice dips between words.
const tone = (seconds, amplitude = 0.1) => {
  const samples = new Float32Array(Math.round(SAMPLE_RATE * seconds));
  for (let index = 0; index < samples.length; index++) {
    const dip = index % 4000 >= 3200 ? 0.03 : 1;
    samples[index] = dip * amplitude * Math.sin((2 * Math.PI * 220 * index) / SAMPLE_RATE);
  }
  return samples;
};
const near = (actual, expected, tolerance = 0.15) => Math.abs(actual - expected) <= tolerance;
const quiet = seconds => new Float32Array(Math.round(SAMPLE_RATE * seconds));
const audio = (...parts) => joinChunks(parts);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function feed(stream, samples) {
  for (let offset = 0; offset < samples.length; offset += 1600) { stream.push(samples.subarray(offset, offset + 1600)); await tick(); }
}
function liveDictation(options = {}) {
  const calls = [], shown = [], errors = [];
  let pauses = 0;
  const stream = createDictationStream({
    transcribe: async (samples, { draft }) => {
      calls.push({ seconds: Number((samples.length / SAMPLE_RATE).toFixed(1)), draft });
      if (options.fail?.(samples, draft)) throw new Error("decode failed");
      return `${draft ? "draft" : "said"} ${(samples.length / SAMPLE_RATE).toFixed(1)}`;
    },
    onText: text => shown.push(text), onPause: () => { pauses++; }, onError: error => errors.push(error.message), ...options,
  });
  return { stream, calls, shown, errors, pauses: () => pauses };
}

test("repeated finish waits for the same final transcription", async () => {
  const { stream, calls } = liveDictation();
  stream.push(tone(1.5));
  const first = stream.finish();
  const second = stream.finish();
  assert.equal(first, second);
  assert.equal(await first, "said 1.5");
  assert.equal(calls.filter(call => !call.draft).length, 1);
});

test("cancelling before a queued dictation request starts discards the audio", async () => {
  const { stream, calls, shown } = liveDictation();
  stream.push(tone(1.5));
  const pending = stream.finish();
  stream.cancel();
  assert.equal(await pending, "");
  await tick();
  assert.deepEqual(calls, []);
  assert.deepEqual(shown, []);
});

test("discarding an in-flight draft cannot stop the next recording with a stale timeout, exit or cancel", async t => {
  const directory = temporaryFolder("dictation-restart-", t);
  const { manifest, downloads } = fakeModel();
  await downloadModel(manifest, { directory, downloads });
  const { workers, timers, transcriberFor } = controlledDecoder();
  const controller = createDictationController({ manifest, directory, downloads, supported: true, transcriberFor });
  t.after(() => controller.dispose());
  const ids = [], cancelled = [];
  const start = () => {
    controller.prepare();
    return liveDictation({
      transcribe(samples, options) { ids.push(options.recordingId); return controller.transcribe(samples, options); },
      cancelTranscription(id) { cancelled.push(id); controller.cancelTranscription(id); },
    });
  };
  const a = start();
  const [oldIdle] = timers;
  a.stream.push(tone(1));
  await tick();
  const [oldDeadline] = timers;
  assert.equal(oldDeadline.ms, 92_000);
  assert.equal(workers[0].sent.at(-1).type, "transcribe");
  const discarded = a.stream.finish();
  a.stream.cancel();
  a.stream.cancel();
  const b = start();
  b.stream.push(tone(1));
  await tick();
  assert.equal(await discarded, "");
  assert.deepEqual(cancelled, [ids[0]]);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(workers[0].kills, 1);
  assert.equal(timers.has(oldDeadline), false);
  assert.equal(workers[1].sent.at(-1).type, "transcribe");
  oldDeadline.fn();
  oldIdle.fn();
  workers[0].exit(1);
  workers[0].reply({ id: workers[0].sent.at(-1).id, text: "stale" });
  assert.equal(controller.cancelTranscription(ids[0]), false);
  assert.equal(workers[1].kills, 0);
  assert.equal(controller.view().transcribing, true);
  workers[1].reply({ id: workers[1].sent.at(-1).id, text: "preview" });
  const final = b.stream.finish();
  await tick();
  assert.equal(ids[2], ids[1], "draft and final belong to the same recording");
  workers[1].reply({ id: workers[1].sent.at(-1).id, text: "new words" });
  assert.equal(await final, "new words");
  assert.equal(controller.view().transcribing, false);
  assert.deepEqual([a.shown, a.errors, b.shown, b.errors], [[], [], ["preview", "new words"], []]);
});

test("live dictation shows drafts while the user speaks and the final text of each utterance after a pause", async () => {
  const { stream, calls, shown } = liveDictation();
  await feed(stream, audio(quiet(1), tone(2), quiet(1), tone(1), quiet(0.4)));
  const text = await stream.finish();
  assert.match(text, /^said \d\.\d said \d\.\d$/);
  assert.ok(shown.some(value => value.startsWith("draft")), "a draft was shown before the first utterance ended");
  assert.equal(shown.at(-1), text);
  // Each utterance keeps about 0.3 s of silence on either side of the speech.
  const finals = calls.filter(call => !call.draft).map(call => call.seconds);
  assert.equal(finals.length, 2);
  assert.ok(near(finals[0], 2.6) && near(finals[1], 1.6), finals.join());
});

test("a long silence after speech ends dictation once; silence before any speech does not", async () => {
  const { stream, pauses } = liveDictation({ pauseSeconds: 2 });
  await feed(stream, quiet(5));
  assert.equal(pauses(), 0);
  await feed(stream, audio(tone(1), quiet(1.5)));
  assert.equal(pauses(), 0);
  await feed(stream, quiet(1));
  assert.equal(pauses(), 1);
  await feed(stream, audio(tone(0.5), quiet(3)));
  assert.equal(pauses(), 1);
  const never = liveDictation({ pauseSeconds: 0 });
  await feed(never.stream, audio(tone(1), quiet(12)));
  assert.equal(never.pauses(), 0);
});

test("when no speech is ever detected the whole recording is transcribed, as before streaming", async () => {
  const { stream, calls } = liveDictation();
  await feed(stream, tone(1.5, 0.003));
  assert.equal(await stream.finish(), "said 1.5");
  assert.deepEqual(calls, [{ seconds: 1.5, draft: false }]);
  const silent = liveDictation();
  await feed(silent.stream, quiet(0.1));
  assert.equal(await silent.stream.finish(), "");
  assert.equal(silent.calls.length, 0);
});

test("an utterance without a pause is cut at its quietest moment, never past 20 seconds", async () => {
  const { stream, calls } = liveDictation();
  await feed(stream, audio(tone(16), quiet(0.06), tone(8)));
  await stream.finish();
  const finals = calls.filter(call => !call.draft).map(call => call.seconds);
  assert.equal(finals.length, 2);
  assert.ok(finals.every(seconds => seconds <= 20.3), finals.join());
  assert.ok(near(finals[0], 16), `cut at the pause: ${finals[0]}`);
});

test("a 20-second cut during a pause never transcribes a silent tail", async () => {
  for (const [speech, pause] of [[19.6, 1], [19.9, 0.2]]) {
    const { stream, calls } = liveDictation();
    await feed(stream, audio(tone(speech), quiet(pause)));
    await stream.finish();
    const finals = calls.filter(call => !call.draft);
    assert.equal(finals.length, 1, JSON.stringify(finals));
    assert.ok(finals[0].seconds >= speech && finals[0].seconds <= 20);
    assert.equal(calls.at(-1), finals[0], "no draft after the final text");
  }
});

test("speech on both sides of a cut during a short pause is kept exactly once", async () => {
  const recorded = [];
  const { stream } = liveDictation({
    transcribe: async (samples, { draft }) => { if (!draft) recorded.push(samples); return "words"; },
  });
  const input = audio(tone(19.9), quiet(0.12), tone(1));
  await feed(stream, input);
  await stream.finish();
  assert.equal(recorded.length, 2);
  assert.deepEqual(audio(...recorded), input);
});

test("a discarded dictation shows nothing more; a failed decode keeps the draft and is reported once", async () => {
  const discarded = liveDictation();
  await feed(discarded.stream, tone(1.5));
  const before = discarded.shown.length;
  discarded.stream.cancel();
  await feed(discarded.stream, audio(tone(1), quiet(1)));
  assert.equal(await discarded.stream.finish(), "");
  assert.equal(discarded.shown.length, before);

  const failing = liveDictation({ fail: (_samples, draft) => !draft });
  await feed(failing.stream, audio(tone(1.5), quiet(1), tone(1.5), quiet(1)));
  const text = await failing.stream.finish();
  assert.deepEqual(failing.errors, ["decode failed"]);
  assert.match(text, /^draft \d\.\d draft \d\.\d$/);
});

test("the speech gate learns steady background noise but still hears a voice over it", () => {
  const gate = createSpeechGate();
  const frame = loudness => gate(loudness);
  const noisy = Array.from({ length: 200 }, (_, index) => frame(0.012 + (index % 5) * 0.001));
  assert.equal(noisy.slice(-50).some(Boolean), false, "a steady fan is not speech after a few seconds");
  assert.equal(frame(0.08), true);
  assert.equal(createSpeechGate()(0.002), false);
});

test("filler sounds are taken out with their commas; real words and the model's casing are kept", () => {
  assert.equal(removeFillers("Um, so I think we should, uh, ship it."), "So I think we should ship it.");
  assert.equal(removeFillers("I, uh, think so. Uhm, maybe tomorrow."), "I think so. Maybe tomorrow.");
  assert.equal(removeFillers("It was like, hmm, fine. So, um"), "It was like fine. So");
  assert.equal(removeFillers("Send it to Erm Smith? Er, no. Mm."), "Send it to Smith? No.");
  assert.equal(removeFillers("The umbrella and the hummus."), "The umbrella and the hummus.");
  assert.equal(removeFillers("Um."), "");
  assert.equal(cleanDictation(" Um, hello. ", { removeFillers: false }), "Um, hello.");
  assert.equal(cleanDictation(" Um, hello. "), "Hello.");
});

test("dictation preferences fall back to the defaults and keep only valid choices", () => {
  const store = new Map();
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.deepEqual(readDictationPrefs(storage), DEFAULT_DICTATION_PREFS);
  writeDictationPrefs({ autoStopSeconds: 5, microphone: { id: "abc", label: "USB mic" } }, storage);
  writeDictationPrefs({ removeFillers: false }, storage);
  assert.deepEqual(readDictationPrefs(storage), { microphone: { id: "abc", label: "USB mic" }, removeFillers: false, autoStopSeconds: 5 });
  assert.deepEqual(normalizeDictationPrefs({ autoStopSeconds: 7, removeFillers: "yes", microphone: { id: 3 } }), DEFAULT_DICTATION_PREFS);
  store.set("orion.dictation", "{not json");
  assert.deepEqual(readDictationPrefs(storage), DEFAULT_DICTATION_PREFS);
  assert.deepEqual(readDictationPrefs({ getItem() { throw new Error("blocked"); } }), DEFAULT_DICTATION_PREFS);
});

test("microphones are listed without the default aliases and a saved one is found by id or name", () => {
  const devices = [
    { kind: "audioinput", deviceId: "default", label: "Default - Headset (USB)" },
    { kind: "audioinput", deviceId: "communications", label: "Communications - Headset (USB)" },
    { kind: "audioinput", deviceId: "a1", label: "Headset (USB)" },
    { kind: "audioinput", deviceId: "b2", label: "" },
    { kind: "audiooutput", deviceId: "c3", label: "Speakers" },
  ];
  const { defaultLabel, microphones } = listMicrophones(devices);
  assert.equal(defaultLabel, "Headset (USB)");
  assert.deepEqual(microphones, [{ id: "a1", label: "Headset (USB)", named: true }, { id: "b2", label: "Microphone 2", named: false }]);
  assert.deepEqual(chooseMicrophone(null, microphones), { id: null, missing: false });
  assert.deepEqual(chooseMicrophone({ id: "b2", label: "" }, microphones), { id: "b2", missing: false });
  assert.deepEqual(chooseMicrophone({ id: "old", label: "Headset (USB)" }, microphones), { id: "a1", missing: false });
  assert.deepEqual(chooseMicrophone({ id: "old", label: "Microphone 2" }, microphones), { id: null, missing: true });
});

test("the waveform rises with loudness on a decibel scale", () => {
  assert.equal(levelHeight(0), 0);
  assert.equal(levelHeight(0.0005), 0);
  assert.ok(levelHeight(0.01) > 0.3 && levelHeight(0.01) < 0.5);
  assert.equal(levelHeight(1), 1);
});

test("draft decodes are not written to diagnostics; final ones are", async t => {
  const directory = temporaryFolder("orion-dictation-", t);
  const { manifest, downloads } = fakeModel();
  await downloadModel(manifest, { directory, baseUrl: "https://example.test/m/", downloads });
  const controller = createDictationController({ manifest, directory, downloads, supported: true,
    transcriberFor: () => ({ async transcribe(samples) { if (samples[0] === 1) throw new Error("decoder failed"); return "words"; }, dispose() {} }) });
  const count = () => diagnosticEvents().filter(event => event.event === "dictation").length;
  const before = count();
  assert.equal(await controller.transcribe(recording(), { draft: true }), "words");
  await assert.rejects(controller.transcribe(recording(1), { draft: true }), /decoder failed/);
  assert.equal(count(), before);
  await controller.transcribe(recording());
  assert.equal(count(), before + 1);
  await assert.rejects(controller.transcribe(recording(1)), /decoder failed/);
  assert.equal(count(), before + 2);
  assert.equal(controller.view().transcribing, false);
});
