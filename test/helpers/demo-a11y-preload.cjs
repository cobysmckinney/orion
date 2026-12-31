// Demo fixtures installed by test/helpers/demo-window.js in the page's
// own world before the demo starts. This script has no Electron access.
// window.a11yDemo.deliver(event) hands an event to the renderer as the demo
// backend would, and a provider "saved" on the Connect screen leads on to
// the last screen (the demo refuses to save one).
'use strict';

let api;
const listeners = new Set();

function wrap(value) {
  const inView = value.chats.inView;
  value.chats.inView = showing => {
    window.a11yDemo.chatVisible = showing;
    return inView(showing);
  };
  const onEvent = value.chats.onEvent;
  value.chats.onEvent = (callback) => {
    listeners.add(callback);
    const off = onEvent(callback);
    return () => { listeners.delete(callback); off(); };
  };
  value.saveProvider = async fields => {
    const { id, name, kind, model, toolMode } = fields;
    window.a11yDemo.providerSaves.push({ id, kind, model, toolMode, hasUrl: 'apiUrl' in fields, hasKey: 'apiKey' in fields });
    const view = await value.providers();
    const saved = { id: id ?? 'a11y-check', name, kind, models: [model], toolMode, apiUrl: fields.apiUrl, keyConfigured: kind === 'api' };
    return { ...view, providers: [...view.providers.filter(entry => entry.id !== saved.id), saved] };
  };
  const profiles = value.bots.view;
  value.bots.view = async () => {
    const data = await profiles();
    const specialist = window.a11yDemo.scheduleSpecialist;
    return { ...data, ...(specialist && { scheduler: { ...data.scheduler, running: true, role: 'background', here: false } }),
      bots: data.bots.map(bot => ({ ...bot, hasPrivateBrowser: true,
        ...(bot.id === specialist && { computer: { ...bot.computer, ownBrowser: true } }) })) };
  };
  const overview = value.overview;
  value.overview = async (...args) => {
    const data = await overview(...args);
    return window.a11yDemo.policy ? { ...data, policy: window.a11yDemo.policy } : data;
  };
  const providers = value.providers;
  value.useModel = async () => providers();
  value.outlook.threads = async () => ({ account: 'dev@example.org', rows: [{
    choice: 'conversation', title: 'Quarterly contract and delivery details for the regional planning team',
    from: 'vendor@example.org', received: new Date().toISOString(),
  }] });
  const source = value.events.source;
  value.events.source = async (...args) => args[1] === 'outlook'
    ? { choice: 'inbox', label: 'dev@example.org', workspace: 'Work' }
    : source(...args);
  return value;
}

Object.defineProperty(window, 'orion', {
  configurable: true,
  get: () => api,
  set: (value) => { api = wrap(value); },
});

// The page's own once-a-minute timers, so a check can let a minute pass.
const minuteTimers = new Map();
const { setInterval: startTimer, clearInterval: stopTimer } = window;
window.setInterval = (callback, ms, ...args) => {
  const id = startTimer.call(window, callback, ms, ...args);
  if (ms === 60_000) minuteTimers.set(id, () => callback(...args));
  return id;
};
window.clearInterval = id => { minuteTimers.delete(id); stopTimer.call(window, id); };

window.a11yDemo = {
  providerSaves: [],
  minutePasses: () => { for (const tick of [...minuteTimers.values()]) tick(); },
  deliver: (event) => { for (const listener of [...listeners]) listener(event); },
  // Deliver the activation now, but hold the reply until another bot is selected.
  holdBotOpen() {
    const open = api.bots.chat;
    const hold = Promise.withResolvers();
    window.a11yDemo.releaseOpen = hold.resolve;
    api.bots.chat = async id => {
      api.bots.chat = open;
      const result = await open(id);
      await hold.promise;
      return result;
    };
  },
  holdRequests(kind) {
    const [host, method] = {
      bot: [api.bots, 'create'], profile: [api.bots, 'action'], task: [api, 'createScheduledTask'], memory: [api, 'saveMemory'], rules: [api, 'permissions'],
      history: [api.browser, 'history'], provider: [api, 'checkProvider'], preferences: [api, 'setPreferences'], storage: [api, 'diagnostics'],
      side: [api.chats, 'sideQuestion'], ready: [api, 'ready'],
      export: [api, 'dataExport'], preview: [api, 'dataImportPreview'], import: [api, 'dataImport'],
    }[kind];
    const original = host[method];
    const calls = window.a11yDemo.calls = [];
    host[method] = value => {
      calls.last = value;
      const { promise, resolve, reject } = Promise.withResolvers();
      calls.push(result => result ? resolve(result) : reject(new Error('Sample refusal')));
      return promise;
    };
    calls.restore = () => { host[method] = original; };
  },
  // Record only which bot was requested. All reads still go through the
  // demo backend. The pstack example is offline and installs nothing.
  watchLibraries() {
    const owners = window.a11yDemo.owners = {};
    const { learning, memories, skills } = api;
    const { view, pstackCatalog, pstackPreview, pstackInstall } = learning;
    api.memories = id => { owners.memories = id; return memories(id); };
    api.skills = id => { owners.skills = id; return skills(id); };
    learning.view = id => { owners.learning = id; return view(id); };
    learning.pstackCatalog = async () => ['example'];
    learning.pstackPreview = async (id, name) => {
      owners.preview = id;
      return { id: 'review', name, content: '# Example\nShow <strong>exact text</strong>.' };
    };
    learning.pstackInstall = async (id, review) => { owners.install = { id, review }; };
    owners.restore = () => {
      Object.assign(api, { memories, skills });
      Object.assign(learning, { view, pstackCatalog, pstackPreview, pstackInstall });
    };
  },
  // No real sign-in. Long names and a second GitHub account exercise the
  // compact layout and the action for changing accounts.
  sampleAccounts(roster) {
    const { connections } = api;
    const microsoft = connections.status;
    const github = connections.github.status;
    const apps = { ...connections.apps };
    const calls = window.a11yDemo.accountCalls = [];
    let connection = { account: 'work@example.invalid', scheduled: true, granted: ['gmail', 'calendar'],
      checkedAt: new Date().toISOString(), botIds: null, accessRevision: 'a'.repeat(64) };
    window.a11yDemo.updateGoogle = fields => { connection = { ...connection, ...fields }; };
    connections.apps.status = async () => {
      const data = await apps.status();
      return { ...data, demo: false,
        bots: roster?.bots ?? [{ id: 'main', name: 'Gizmo' }, { id: 'aaaaaaaa', name: 'Inbox' }, { id: 'bbbbbbbb', name: 'Research' }],
        tasks: roster?.tasks ?? [{ id: 'cccccccc', name: 'Research brief', owner: 'bbbbbbbb', requires: 'google' },
          { id: 'dddddddd', name: 'Inbox summary', owner: 'aaaaaaaa' }],
        apps: data.apps.map(app => app.id === 'google' ? { ...app, connection } : app) };
    };
    connections.apps.botAccess = async (id, botIds, revision) => {
      calls.push(['botAccess', id, botIds, revision]);
      connection = { ...connection, botIds, accessRevision: 'b'.repeat(64) };
      return connections.apps.status();
    };
    for (const method of ['scheduled', 'disconnect', 'refresh']) connections.apps[method] = async (...args) => {
      calls.push([method, ...args]);
      if (method === 'scheduled') connection = { ...connection, scheduled: args[1], accessRevision: 'c'.repeat(64) };
      if (method === 'disconnect') connection = null;
      return connections.apps.status();
    };
    connections.status = async () => ({ microsoft: {
      signedIn: true, saved: true, phase: 'idle', refreshHours: 4,
      account: { name: 'Avery Reed', username: 'avery.reed@regional-planning.example', cloud: 'Global', abilities: ['read your mail', 'read your calendar'] },
    } });
    connections.github.status = async () => ({
      installed: true, phase: 'idle', accounts: ['planning-team', 'avery-reed'].map((login, index) => ({
        host: 'github.com', login, ok: true, active: index === 0, protocol: 'https', source: 'keyring', scopes: ['repo', 'workflow'],
      })),
    });
    window.a11yDemo.restoreAccounts = () => {
      connections.status = microsoft;
      connections.github.status = github;
      Object.assign(connections.apps, apps);
    };
  },
  async holdSkillSelection() {
    const view = api.bots.view;
    const read = api.optionalSkills;
    const data = await view();
    const [planning, editor] = data.bots.slice(0, 2).map((bot, i) => ({ ...bot, name: i ? 'Editor' : 'Planning' }));
    const delayed = Promise.withResolvers();
    const fixture = window.a11yDemo.library = { planning: planning.id, editor: editor.id };
    // The in-memory demo backend provides the actual skill text.
    await api.setOptionalSkill(planning.id, 'meeting-prep', true);
    window.a11yDemo.sampleAccounts({
      bots: [{ id: 'main', name: 'Gizmo' }, ...[planning, editor].map(({ id, name }) => ({ id, name }))],
      tasks: [{ id: 'dddddddd', name: 'Planning brief', owner: planning.id, requires: 'google' },
        { id: 'eeeeeeee', name: 'Delivery status', owner: planning.id, requires: 'linear' }],
    });
    api.bots.view = async () => ({ ...data, bots: fixture.hide ? [planning] : [planning, editor] });
    api.optionalSkills = async id => {
      const selection = await read(id);
      if (id === planning.id && !fixture.started) {
        fixture.started = true;
        await delayed.promise;
        fixture.finished = true;
      }
      return selection;
    };
    fixture.release = delayed.resolve;
    fixture.restore = async () => {
      delayed.resolve();
      api.bots.view = view;
      api.optionalSkills = read;
      await api.setOptionalSkill(planning.id, 'meeting-prep', false);
      window.a11yDemo.restoreAccounts();
      window.a11yDemo.deliver({ type: 'schedule-changed' });
    };
    window.a11yDemo.deliver({ type: 'schedule-changed' });
  },
  // Resolve one edit at a time without writing a settings file.
  async holdSettings() {
    const { saveSettings, getSettings } = api;
    const values = { ...await api.getSettings() };
    const edits = window.a11yDemo.edits = [];
    api.saveSettings = changes => {
      const { promise, resolve, reject } = Promise.withResolvers();
      edits.push({ changes, save: () => { Object.assign(values, changes); resolve({ ...values }); }, reject });
      return promise;
    };
    edits.holdRead = () => {
      const before = { ...values };
      const { promise, resolve } = Promise.withResolvers();
      api.getSettings = () => { edits.read = true; return promise; };
      edits.release = () => resolve(before);
    };
    edits.restore = () => { Object.assign(api, { saveSettings, getSettings }); };
  },
  // The picker can finish after another chat is on screen. No real dialog,
  // file or message is used.
  enableAttachments() {
    const { attachDialog, submit, enqueue, taskState, attachFiles, attachData, removeAttachment, setDraft } = api.chats;
    const files = window.a11yDemo.files = { opened: false, picker: Promise.withResolvers(), sent: [], queued: [], updates: [],
      reads: 0, copies: {}, removed: [], drafts: {} };
    // This check supplies its own status and conversation id for a running
    // task. Keep draft changes with that task until the demo takes over.
    api.chats.setDraft = async (id, occupied) => (files.drafts[id] = occupied);
    api.chats.attachDialog = () => { files.opened = true; return files.picker.promise; };
    api.chats.submit = async (id, text, ids) => { files.sent.push({ id, text, ids }); };
    api.chats.enqueue = async (id, conversation, _request, text, ids) => { files.queued.push({ id, conversation, text, ids }); };
    api.chats.taskState = async id => { files.updates.push(id); return {}; };
    api.chats.removeAttachment = async (id, file) => { files.removed.push([id, file]); };
    api.chats.attachFiles = () => files.drop.promise;
    api.chats.attachData = (_id, name) => {
      const copy = files.copies[name] = Promise.withResolvers();
      return copy.promise;
    };
    files.paste = (names, text = '', sizes = []) => {
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: {
        getData: () => text,
        files: names.map((name, index) => ({ name, size: sizes[index] ?? 1, arrayBuffer() {
          files.reads++;
          return files.read?.[name]?.promise ?? Promise.resolve(new ArrayBuffer(1));
        } })),
      } });
      document.getElementById('input').dispatchEvent(event);
    };
    files.restore = () => {
      Object.assign(api.chats, { attachDialog, submit, enqueue, taskState, attachFiles, attachData, removeAttachment, setDraft });
      return Promise.all(Object.entries(files.drafts).map(([id, occupied]) => setDraft(id, occupied)));
    };
  },
  // Exercise the built composer without granting microphone permission or
  // loading the speech model. The test decides when each pending step ends.
  enableDictation() {
    const mic = window.a11yDemo.mic = { devices: Promise.withResolvers(), words: Promise.withResolvers(),
      opens: 0, stops: 0, worklets: 0, closes: 0, connections: 0, decodes: [], cancelled: [] };
    const original = { ...api.dictation };
    const model = { name: 'Test speech model', license: 'Test license', size: 663_000_000 };
    mic.view = { supported: true, installed: true, retainedBytes: model.size, phase: 'idle', maxSeconds: 300, model };
    const update = changes => (mic.view = { ...mic.view, ...changes });
    api.dictation.status = async () => mic.view;
    api.dictation.download = async () => update({ phase: 'downloading', progress: { received: 0, total: model.size } });
    api.dictation.cancel = async () => update({ phase: 'idle', progress: null });
    api.dictation.remove = async () => update({ installed: false, retainedBytes: 0 });
    api.dictation.prepare = async () => true;
    api.dictation.transcribe = async (_samples, { draft, recordingId }) => {
      mic.decodes.push(recordingId);
      return draft ? 'preview' : mic.words.promise;
    };
    api.dictation.cancelTranscription = async id => { mic.cancelled.push(id); return true; };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: Object.assign(new EventTarget(), {
      enumerateDevices: () => mic.devices.promise,
      getUserMedia: async () => {
        mic.opens++;
        const track = Object.assign(new EventTarget(), { stop() { mic.stops++; } });
        mic.disconnect = () => track.dispatchEvent(new Event('ended'));
        return { getTracks: () => [track] };
      },
    }) });
    const { AudioContext, AudioWorkletNode } = window;
    window.AudioContext = class {
      audioWorklet = { addModule: async () => { mic.worklets++; await mic.worklet?.promise; } };
      createMediaStreamSource() { return { connect: node => node }; }
      async close() { mic.closes++; }
    };
    window.AudioWorkletNode = class extends EventTarget {
      port = { postMessage: () => this.port.onmessage({ data: { flushed: true, samples: new Float32Array() } }) };
      connect() {
        mic.connections++;
        mic.speak = () => this.port.onmessage({ data: { samples: new Float32Array(16000).fill(0.1), level: 0.1 } });
        mic.failProcessor = () => this.dispatchEvent(new Event('processorerror'));
      }
    };
    mic.restore = () => {
      Object.assign(api.dictation, original);
      delete navigator.mediaDevices;
      Object.assign(window, { AudioContext, AudioWorkletNode });
    };
  },
};
