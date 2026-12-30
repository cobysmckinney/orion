// First-run setup (#755), including the no-key help on the Connect step.
import { OTHER_GOOGLE_PRESET, OTHER_NAME, DEFAULT_TOOL_MODE, findPreset, hasResource, presetAddress, presetConnection, presetModel, formKey, serviceMenu, isOtherService, canQueryModels } from '../../provider-presets.js';

// The services Connect offers, in order: the offered API services, any
// other OpenAI- or Google-compatible server (one choice, with its API
// format beside it), then the two local sign-ins.
//   kind: the provider's connection ('api', 'codex' or 'claude').
export const FIRST_RUN_SERVICES = Object.freeze([
  ...serviceMenu().map(entry => Object.freeze({ ...entry, kind: 'api' })),
  Object.freeze({ id: 'codex', name: 'Codex', kind: 'codex' }),
  Object.freeze({ id: 'claude', name: 'Claude Code', kind: 'claude' }),
]);

// A service by id. A Google-compatible "Other" server is the Other choice
// in its other format; a preset no longer offered is still known by id.
export function serviceOf(id) {
  const listed = FIRST_RUN_SERVICES.find(service => service.id === id);
  if (listed) return listed;
  if (id === OTHER_GOOGLE_PRESET) return Object.freeze({ id, name: OTHER_NAME, kind: 'api' });
  const preset = findPreset(id);
  return preset ? Object.freeze({ id, name: preset.name, kind: 'api' }) : FIRST_RUN_SERVICES[0];
}

// Whether Connect can list the models on its own: a local sign-in at once,
// an API service once its address and key are in.
export function modelQueryReady(values) {
  const service = serviceOf(values.service);
  if (service.kind !== 'api') return true;
  return canQueryModels({ preset: findPreset(service.id), apiUrl: connectionAddress(values), apiKey: values.apiKey });
}

// The form's starting values: the first preset, nothing typed.
export const BLANK_CONNECTION = Object.freeze({ service: FIRST_RUN_SERVICES[0].id, apiUrl: '', resource: '', apiKey: '', model: '' });

// Initialize the whole editor before discovery runs. A shortcut changes
// both kind and destination. Only switching format on the same Other
// server can carry typed credentials across a change of service.
export function setupConnection(id, previous = BLANK_CONNECTION) {
  const { id: service, kind } = serviceOf(id);
  const preset = findPreset(service);
  const same = previous.service === service || (isOtherService(previous.service) && isOtherService(service));
  const draft = same ? previous : { ...BLANK_CONNECTION, model: presetModel(preset) };
  const values = { ...draft, kind, service };
  return { ...values, apiUrl: connectionAddress(values), apiKey: kind === 'api' && !preset?.keyless ? draft.apiKey : '' };
}

// Moving back is not a save. Keep only the fields needed to resume typing
// and never carry a key or a URL with embedded credentials through Back.
export function connectionDraft({ service, apiUrl, resource, model, toolMode }) {
  return { ...BLANK_CONNECTION, service, apiUrl: /@|[?#]/.test(apiUrl) ? '' : apiUrl, resource, model, ...(toolMode && { toolMode }) };
}

export const KEY_STORAGE_HINT = 'Gizmo uses the system key store when available. A plain-text copy stays in your Gizmo data folder for compatibility with older versions. Only this service receives the key.';

// The address a connection reaches: a preset's (with its resource), what was
// typed for another server, nothing for a local sign-in.
export function connectionAddress(values) {
  const service = serviceOf(values.service);
  if (service.kind !== 'api') return '';
  const preset = findPreset(service.id);
  if (isOtherService(service.id) || service.id === 'envision' || preset?.customAddress) return String(values.apiUrl ?? '').trim();
  return presetAddress(preset, values.resource);
}

// What still has to be filled before Test can run, in words, or '' when
// nothing does.
export function missingForCheck(values) {
  const service = serviceOf(values.service);
  if (service.kind !== 'api') return '';
  const preset = findPreset(service.id);
  if (hasResource(preset) && !connectionAddress(values)) return 'Enter the resource name.';
  if (service.id === 'envision' && !connectionAddress(values)) return 'Enter the complete Envision query URL.';
  if ((isOtherService(service.id) || preset?.customAddress) && !connectionAddress(values)) return 'Enter the server address.';
  if (!preset?.keyless && !String(values.apiKey ?? '').trim()) return service.id === 'palantir' || service.id === 'envision-google' ? 'Paste the Foundry token.' : 'Paste the key.';
  return '';
}

// The fields a connection check takes (src/desktop/providers-controller.js):
// never a field only a save takes. A keyless local server is sent the
// placeholder key.
export function checkFields(values, model = '') {
  const service = serviceOf(values.service);
  const fields = { kind: service.kind, name: providerName(service), model: String(model ?? '').trim() };
  if (service.kind === 'api') {
    const preset = findPreset(service.id);
    const apiUrl = connectionAddress(values);
    Object.assign(fields, presetConnection(preset, apiUrl), { apiKey: formKey(String(values.apiKey ?? ''), { preset, provider: null, apiUrl }) });
  }
  return fields;
}

// An empty choice means use the check, falling back to the preset if
// there is no model to test. Only a concrete mode goes into the store.
// A saved choice always wins, including a managed gateway's text bridge.
export function connectionToolMode(values, check) {
  if ((values.kind ?? serviceOf(values.service).kind) !== 'api' || values.service === 'envision') return 'bridge';
  return values.toolMode || check?.toolMode || findPreset(values.service)?.toolMode || DEFAULT_TOOL_MODE;
}

// The fields Continue saves: the checked ones, with the model and what the
// newest check of that model found (its tool mode, and whether the provider
// takes system messages, #791).
//   check: the newest check result for this model ({ toolMode, instructionRole }), or null.
export function saveFields(values, check) {
  const service = serviceOf(values.service);
  const model = String(values.model ?? '').trim();
  const fields = { ...checkFields(values, model), toolMode: connectionToolMode(values, check) };
  if (service.kind === 'api') {
    fields.dialect ??= 'openai';
    if (typeof check?.instructionRole === 'string') fields.instructionRole = check.instructionRole;
  }
  return fields;
}

// How the provider is named in the model picker. "Other server" has no
// name of its own: its address's host stands in (src/providers.js).
function providerName(service) {
  if (service.kind === 'codex') return 'Codex';
  if (service.kind === 'claude') return 'Claude Code';
  return isOtherService(service.id) || findPreset(service.id)?.customAddress ? '' : service.name;
}

// Discovery alone never qualifies a provider for Continue. A text reply
// can pass independently of the native tool check (the bridge can be used).
export function checkPassed(check) {
  return Boolean(check && !check.running && !check.error && check.reachable === true && check.auth === 'ok' &&
    check.generation === 'pass' && !check.kind);
}

export function checkFailed(check) {
  if (!check || check.running) return false;
  return Boolean(check.error || check.reachable === false || check.auth === 'rejected' || check.kind === 'model_not_found' ||
    check.generation === 'fail' || (check.model && !checkPassed(check)) ||
    (check.kind && !['not_found', 'permission_denied'].includes(check.kind) && !checkPassed(check)));
}

// "I don't have a key": what to ask whoever runs the model server for,
// ready to copy into a message.
export const NO_KEY_REQUEST = [
  "I'd like to use Gizmo, a general-purpose AI agent, on my computer.",
  'It needs access to an AI model service that you approve:',
  '• the service\'s address (an OpenAI- or Google-compatible endpoint)',
  '• a key for it',
  '• which model to use',
  'Gizmo keeps the key on this computer and sends it only to that service.',
  'By default, my requests use that provider alone. I can opt in to additional providers for quota fallback or load balancing.',
].join('\n');
