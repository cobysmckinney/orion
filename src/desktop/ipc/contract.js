// What both ends of the desktop bridge share: the names the window and main
// use for it, the id formats, and the checks every method's arguments pass
// before its handler runs. main.js imports this module; scripts/build-ipc.js
// copies it unchanged (only `export` is dropped) into the sandboxed preload,
// which cannot import. So it imports nothing, and every name it uses is
// defined here or built into JavaScript.
//
// A method's declaration (src/desktop/ipc/<domain>.js) is plain data:
//   { path, channel, params: [{ name, check?, message?, default?, optional?,
//     last?, prepare?, shape? }], invalid, rules? }
// check and shape are [name, options?]; prepare is a preload-only step that
// turns what the page passed into what is sent (dropped files into paths).

// The bridge's names: the renderer's window.orion and its channels (#766;
// there is no alias under the old name). They are written nowhere else.
export const BRIDGE_NAME = 'orion';
export const CHANNEL_PREFIX = 'orion:';
export const EVENT_CHANNEL = 'orion:event';

// Id formats. test/desktop-ipc-parity.test.js pins them to the main
// process's own (src/desktop/ids.js, src/artifacts/store.js).
export const CHAT_ID = /^chat-[0-9a-f]{12}$/;
export const BOT_ID = /^[a-f0-9]{8}$/;
export const TAB_ID = /^t[1-9][0-9]{0,5}$/;
export const ARTIFACT_ID = /^a[1-9][0-9]{0,5}$/;
// An artifact id, a saved attachment copy (h) or a saved output (o).
export const HISTORY_FILE_ID = /^(?:a[1-9][0-9]{0,5}|[ho][0-9a-f]{64})$/;
export const HISTORY_ATTACHMENT_ID = /^h[0-9a-f]{64}$/;
export const BOOKMARK_ID = /^b[1-9][0-9]{0,8}$/;
export const DOWNLOAD_ID = /^d[1-9][0-9]{0,8}$/;
export const CERTIFICATE_REQUEST_ID = /^c[1-9][0-9]{0,8}$/;
export const SIGN_IN_REQUEST_ID = /^s[1-9][0-9]{0,8}$/;
export const HELP_TOPIC_ID = /^[a-z0-9-]{1,64}$/;
export const PERMISSION_RULE_ID = /^[0-9a-f]{16}$/;
export const ERROR_AREA = /^[a-z][a-z-]{0,29}$/;
export const ID_PATTERNS = Object.freeze({
  REPLY_ID: /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
  CHAT_ID, BOT_ID, TAB_ID, ARTIFACT_ID, HISTORY_FILE_ID, HISTORY_ATTACHMENT_ID, BOOKMARK_ID, DOWNLOAD_ID,
  CERTIFICATE_REQUEST_ID, SIGN_IN_REQUEST_ID, HELP_TOPIC_ID, PERMISSION_RULE_ID,
});

// A dictation recording: 16 kHz mono samples, at most five minutes.
export const MAX_DICTATION_SAMPLES = 16000 * 300;
export const BOUNDS_KEYS = ['x', 'y', 'width', 'height'];
export const MAX_BOUNDS = 20000;
// The fields a bookmark's editor sets, with their longest length.
export const BOOKMARK_FIELDS = Object.freeze({ title: 200, note: 300, folder: 60 });
export const TEACHING_LIMITS = Object.freeze({ name: 64, purpose: 240, steps: 24, text: 140, input: 32 });
export const RENDERER_ERROR_KINDS = ['component', 'script', 'rejection'];
export const SIGN_IN_CLOUDS = ['Global', 'USGov', 'USGovDedicated', 'USGovDoD'];
export const SIGN_IN_METHODS = ['browser', 'device_code'];
// What Restart hands the next window: the open chat and its message box's
// text, at most this long (src/desktop/restart-restore-store.js).
export const MAX_RESTORE_TEXT = 100_000;
export const MAX_REPLY_QUOTE = 4000;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Staged files belong to the old process. Only the need to review them
// travels with the draft, never file names, paths, IDs or pending reads.
// Older records can have just a chat id and the text.
export function restartRestoreOf(value) {
  if (!isPlainObject(value) || typeof value.chatId !== 'string' || !CHAT_ID.test(value.chatId)) return null;
  const { chatId, text = '', mode, review } = value;
  if (typeof text !== 'string' || text.length > MAX_RESTORE_TEXT) return null;
  if (mode !== undefined && mode !== 'queue' && mode !== 'side') return null;
  if (review !== undefined && review !== 'files' && review !== 'destination') return null;
  return { chatId, text, ...(mode && { mode }), ...(review && { review }) };
}
// An error report's frame names: at most 25, each at most 200 characters.
const validFrames = list => Array.isArray(list) && list.length <= 25 && list.every(frame => typeof frame === 'string' && frame.length <= 200);

// No page, value, selector, coordinates or approval fields. Sign-in has
// exactly one meaning and no text. Inputs are names, never sample values.
function teachingStep(step) {
  if (!isPlainObject(step) || Object.keys(step).length !== 2 || !Object.hasOwn(step, 'kind') ||
      !Object.hasOwn(step, 'text') || typeof step.text !== 'string') return false;
  if (step.kind === 'signin') return step.text === '';
  if (step.kind === 'input') return step.text.length <= TEACHING_LIMITS.input && /^[a-z][a-z0-9_]*$/.test(step.text);
  return ['step', 'check'].includes(step.kind) && step.text.length <= TEACHING_LIMITS.text && !!step.text.trim();
}

// check name -> (value, options) => boolean
export const CHECKS = Object.freeze({
  fileNote: (value, limits) => {
    if (!isPlainObject(value) || !CHECKS.string(value.key, { pattern: 'REPLY_ID' })) return false;
    const { action, id, section, comment } = value;
    if (!['add', 'edit', 'resolve', 'reopen'].includes(action)) return false;
    const fields = ['key', 'action'];
    if (action !== 'add') {
      if (!CHECKS.string(id, { pattern: 'REPLY_ID' })) return false;
      fields.push('id');
    }
    if (action === 'add' || action === 'edit') {
      if (!CHECKS.string(section, { nonBlank: true, max: limits.section }) ||
          !CHECKS.string(comment, { nonBlank: true, max: limits.comment })) return false;
      fields.push('section', 'comment');
    }
    return Object.keys(value).every(key => fields.includes(key));
  },
  fileNotes: (value, max) => isPlainObject(value) && Object.keys(value).every(key => key === 'key' || key === 'ids') &&
    CHECKS.string(value.key, { pattern: 'REPLY_ID' }) && Array.isArray(value.ids) && value.ids.length > 0 &&
    value.ids.length <= max && new Set(value.ids).size === value.ids.length &&
    [...value.ids].every(id => CHECKS.string(id, { pattern: 'REPLY_ID' })),
  teachingStep,
  teachingDraft: value => isPlainObject(value) && Object.keys(value).length === 3 &&
    ['name', 'purpose'].every(key => Object.hasOwn(value, key) && typeof value[key] === 'string' &&
      value[key].length <= TEACHING_LIMITS[key] && !!value[key].trim()) &&
    Object.hasOwn(value, 'steps') && Array.isArray(value.steps) && value.steps.length > 0 &&
    value.steps.length <= TEACHING_LIMITS.steps && Object.keys(value.steps).length === value.steps.length &&
    Array.from(value.steps).every(teachingStep),
  reviewEdit: value => isPlainObject(value) && typeof value.name === 'string' && value.name.trim().length > 0 &&
    value.name.length <= 100 && !/[\\/:\0]/.test(value.name) && Object.keys(value).every(key => key === 'name' || key === 'text') &&
    (!Object.hasOwn(value, 'text') || typeof value.text === 'string' && value.text.length <= 700 && !!value.text.trim()),
  attachmentIds: value => Array.isArray(value) && value.length <= 10 && new Set(value).size === value.length &&
    value.every(id => typeof id === 'string' && ID_PATTERNS.REPLY_ID.test(id)),
  appScopes: value => Array.isArray(value) && value.length > 0 && value.length <= 20 &&
    new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id)),
  boolean: value => typeof value === 'boolean',
  // options: min/max length, nonBlank (more than white space), pattern (a name in ID_PATTERNS).
  string: (value, { min, max, nonBlank, pattern } = {}) => typeof value === 'string'
    && (!nonBlank || value.trim() !== '')
    && (min === undefined || value.length >= min) && (max === undefined || value.length <= max)
    && (pattern === undefined || ID_PATTERNS[pattern].test(value)),
  // A safe integer (any integer with safe: false), within min and max.
  integer: (value, { min, max, safe = true } = {}) => (safe ? Number.isSafeInteger(value) : Number.isInteger(value))
    && (min === undefined || value >= min) && (max === undefined || value <= max),
  oneOf: (value, choices) => choices.includes(value),
  nullOr: (value, inner) => value === null || passes(inner, value),
  plainObject: value => isPlainObject(value),
  // Where a panel shows its page, in window coordinates; null hides it.
  bounds: value => value === null || (Boolean(value) && typeof value === 'object'
    && BOUNDS_KEYS.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= MAX_BOUNDS)),
  bookmarkFields: value => isPlainObject(value)
    && Object.entries(value).every(([key, text]) => Object.hasOwn(BOOKMARK_FIELDS, key) && typeof text === 'string' && text.length <= BOOKMARK_FIELDS[key]),
  // A sign-in request from Settings, Accounts: a cloud, optionally a tenant,
  // a method and whether to ask only for permissions already granted.
  signIn: value => isPlainObject(value) && SIGN_IN_CLOUDS.includes(value.cloud)
    && (value.tenant === undefined || (typeof value.tenant === 'string' && value.tenant.length <= 253))
    && (value.method === undefined || SIGN_IN_METHODS.includes(value.method))
    && (value.grantedOnly === undefined || typeof value.grantedOnly === 'boolean'),
  // A secure credential prompt's answer: { username, password } (strings), or null to cancel.
  credential: value => value === null
    || (Boolean(value) && typeof value === 'object' && typeof value.username === 'string' && typeof value.password === 'string'),
  // An error the window caught (src/desktop/renderer/error-report.js): where,
  // the error's type, and frame names only; main checks every frame again.
  errorReport: value => Boolean(value) && typeof value === 'object' && RENDERER_ERROR_KINDS.includes(value.kind)
    && typeof value.area === 'string' && ERROR_AREA.test(value.area)
    && typeof value.name === 'string' && value.name.length <= 40 && validFrames(value.frames) && validFrames(value.components),
  replyQuote: value => isPlainObject(value) &&
    Object.keys(value).every(key => ['conversationId', 'replyId', 'digest', 'start', 'text'].includes(key)) &&
    CHECKS.string(value.conversationId, { nonBlank: true, max: 160 }) &&
    CHECKS.string(value.replyId, { pattern: 'REPLY_ID' }) &&
    typeof value.digest === 'string' && /^[0-9a-f]{64}$/.test(value.digest) &&
    CHECKS.integer(value.start, { min: 0 }) && CHECKS.string(value.text, { nonBlank: true, max: MAX_REPLY_QUOTE }) &&
    value.text.isWellFormed(),
  botInvites: (ids, max) => Array.isArray(ids) && ids.length <= max && new Set(ids).size === ids.length
    && ids.every(id => id === 'main' || (typeof id === 'string' && BOT_ID.test(id))),
  botDuties: (value, { max, length }) => isPlainObject(value) &&
    Object.keys(value).every(key => key === 'duties' || key === 'savedId' || key === 'independent') &&
    (value.independent === undefined || value.independent === true && value.duties?.length > 1) &&
    (value.savedId === undefined || CHECKS.string(value.savedId, { pattern: 'REPLY_ID' })) &&
    Array.isArray(value.duties) && value.duties.length > 0 && value.duties.length <= max &&
    [...value.duties].every(row => isPlainObject(row) && Object.keys(row).length === 3 &&
      typeof row.groupId === 'string' && /^group-[a-f0-9]{8}$/.test(row.groupId) &&
      (row.botId === 'main' || CHECKS.string(row.botId, { pattern: 'BOT_ID' })) &&
      CHECKS.string(row.duty, { nonBlank: true, max: length }) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(row.duty)) &&
    new Set(value.duties.map(row => row.botId)).size === value.duties.length,
  botHandoff: (value, max) => value === 'solo' || value === 'named' || (isPlainObject(value) &&
    Object.keys(value).every(key => ['chatId', 'replyId', 'botIds'].includes(key)) &&
    CHECKS.string(value.chatId, { pattern: 'CHAT_ID' }) && CHECKS.string(value.replyId, { pattern: 'REPLY_ID' }) &&
    CHECKS.botInvites(value.botIds, max) && value.botIds.length > 0),
  samples: value => value instanceof Float32Array && value.length > 0 && value.length <= MAX_DICTATION_SAMPLES,
  dictationOptions: value => isPlainObject(value) && CHECKS.string(value.recordingId, { pattern: 'REPLY_ID' })
    && (value.draft === undefined || typeof value.draft === 'boolean'),
  restartRestore: value => value === null || (typeof value?.text === 'string' && restartRestoreOf(value) !== null),
});

// shape name -> (value, options) => the value sent on: a copy with only the
// fields the method takes, so nothing else the page attached travels.
export const SHAPES = Object.freeze({
  copy: value => ({ ...value }),
  bounds: value => (value === null ? null : { x: value.x, y: value.y, width: value.width, height: value.height }),
  credential: value => (value === null ? null : { username: value.username, password: value.password }),
  errorReport: value => ({ kind: value.kind, area: value.area, name: value.name, frames: [...value.frames], components: [...value.components] }),
  dictationOptions: value => ({ recordingId: value.recordingId, draft: value.draft === true }),
  restartRestore: restartRestoreOf,
  // Text of at most max characters, or null for anything else.
  textOrNull: (value, { max }) => (typeof value === 'string' && value.length <= max ? value : null),
});

// rule name -> (values by parameter name, ...options) => boolean: checks
// that need more than one argument.
export const RULES = Object.freeze({
  // `param` may be other than null only when `other` is `value`.
  nullUnless: (values, param, other, value) => values[param] === null || values[other] === value,
});

export function passes([name, options], value) {
  const check = CHECKS[name];
  if (!check) throw new Error(`Unknown check ${name}.`);
  return check(value, options);
}

// A default is a JSON value; each call gets its own copy.
const defaultOf = param => JSON.parse(JSON.stringify(param.default));

// The arguments a method's handler receives, from the ones it was called
// with: defaults filled in, every check passed, values shaped. Throws an
// Error with the method's message (or the parameter's own) on the first
// failed check; the chat or tab an argument names is checked last. The
// preload passes `prepares` (its own steps); main has already received
// prepared values.
export function checkArguments(method, args, prepares = null) {
  const params = method.params;
  const values = params.map((param, index) => {
    let value = args[index];
    if (value === undefined && Object.hasOwn(param, 'default')) value = defaultOf(param);
    if (prepares && param.prepare) value = prepares[param.prepare](value);
    return value;
  });
  const fail = param => { throw new Error(param?.message ?? method.invalid ?? 'Invalid request.'); };
  const checkParam = (param, index) => {
    if (!param.check || (param.optional && values[index] === undefined)) return;
    if (!passes(param.check, values[index])) fail(param);
  };
  params.forEach((param, index) => { if (!param.last) checkParam(param, index); });
  if (method.rules) {
    const named = Object.fromEntries(params.map((param, index) => [param.name, values[index]]));
    for (const [name, ...options] of method.rules) if (!RULES[name](named, ...options)) fail(null);
  }
  params.forEach((param, index) => { if (param.last) checkParam(param, index); });
  const shaped = values.map((value, index) => {
    const shape = params[index].shape;
    return shape && !(params[index].optional && value === undefined) ? SHAPES[shape[0]](value, shape[1]) : value;
  });
  while (shaped.length && shaped.at(-1) === undefined && params[shaped.length - 1].optional) shaped.pop();
  return shaped;
}
