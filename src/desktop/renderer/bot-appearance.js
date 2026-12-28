import { MAIN_BOT_IDENTITY } from '../../bot-mentions.js';
import { isBotId, MAX_BOTS } from '../../bot-tasks.js';
import { isRecord } from '../../is-record.js';
import { SHAPES, shapeSettings } from './bot-shape.js';
export { SHAPES };

// The original eight silhouettes retain their automatic assignments.
const DEFAULT_SHAPES = 8;
// Keep the original indices and default assignments when adding swatches.
const ORIGINAL_COLORS = [
  ['Violet','#8053f6'],
  ['Mint','#02ae99'],
  ['Coral','#fa5833'],
  ['Azure','#167ff1'],
  ['Amber','#f39a08'],
  ['Rose','#f13966'],
  ['Indigo','#485de5'],
  ['Green','#0bb973'],
];
export const COLORS = [
  ...ORIGINAL_COLORS,
  ['Lilac','#c7adff'],
  ['Sky','#48c9ff'],
  ['Orchid','#d540bb'],
  ['Lemon','#ffda45'],
  ['Lime','#aadf48'],
  ['Slate','#73829b'],
  ['Graphite','#242630'],
];

// One swatch per hue. Reuse existing indices where the colors match.
// New swatches use the RGB format that previous releases already read.
export const BOT_PALETTE = {
  White: '#ffffff', Brown: '#ab693e', Red: '#ff3041', Orange: '#ff8116',
  Yellow: 11, Green: 7, Cyan: '#18cee2', Blue: 3,
  Purple: '#a350f4', Pink: '#ff369c', Gray: '#858585', Black: '#000000',
};

export function colorHex(color) {
  if (Number.isInteger(color)) return COLORS[color]?.[1];
  if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) return color.toLowerCase();
}

const channels = hex => hex.slice(1).match(/../g).map(pair => parseInt(pair, 16));

// Relative luminance in sRGB. Pick the higher-contrast ink even for a
// custom colour right in the middle of the range.
function luminance(hex) {
  const [r, g, b] = channels(hex).map(byte => {
    const c = byte / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b;
}

const ink = light => light > .179 ? '#000000' : '#ffffff';

export function facePaint(color) {
  const fill = colorHex(color) ?? COLORS[0][1];
  const light = luminance(fill);
  return { fill, eyes: ink(light), edge: light < .05 || light > .77 };
}

// Preserve the chosen colour wherever it has enough contrast. Move it
// towards the theme's ink only as far as needed for controls (3:1) or
// small text (4.5:1) on the neutral surfaces, including hover states.
export function botAccent(color, dark) {
  const hex = colorHex(color) ?? '#ffffff';
  const target = dark ? '#ffffff' : '#000000';
  const rgb = channels(hex);
  const readable = limit => {
    const passes = value => dark ? luminance(value) >= limit : luminance(value) <= limit;
    if (passes(hex)) return hex;
    if (Math.max(...rgb) - Math.min(...rgb) < 8) return target;
    let low = 0, high = 256, result = target;
    while (high - low > 1) {
      const mix = (low + high) >> 1;
      const next = '#' + rgb.map(c => Math.round(c + ((dark ? 255 : 0) - c) * mix / 256).toString(16).padStart(2, '0')).join('');
      if (passes(next)) { result = next; high = mix; }
      else low = mix;
    }
    return result;
  };
  const fill = readable(dark ? .22 : .21);
  return { fill, onFill: ink(luminance(fill)), text: readable(dark ? .37 : .12) };
}

// CSS switches both variants with the window, including a live System
// theme change. Only validated, opaque RGB values reach the stylesheet.
export function botAccentStyle(color) {
  const light = botAccent(color, false), dark = botAccent(color, true);
  const pair = key => `light-dark(${light[key]}, ${dark[key]})`;
  return { '--accent': pair('fill'), '--on-accent': pair('onFill'), '--accent-ink': pair('text') };
}

export const EXPRESSIONS = [['idle', 'Ready'], ['thinking', 'Thinking'], ['working', 'Working'], ['waiting', 'Needs you'], ['done', 'Done']];
export const MAIN_BOT = MAIN_BOT_IDENTITY.id;

function selectedLook(saved) {
  const { shape, color } = saved ?? {};
  const chosen = Number.isInteger(shape) && SHAPES[shape] ? shape : shapeSettings(shape);
  const hex = colorHex(color);
  if (chosen !== null && hex) return { shape: chosen, color: typeof color === 'string' ? hex : color };
  return null;
}

// Only a preset or bounded sliders and a swatch or six-digit hex colour.
// Shared by the window, the preferences store and portable copies. Reject
// a bad edit as a whole, but salvage valid looks from an older file.
export function botLooks(value, { strict = false } = {}) {
  const invalid = () => { throw new Error('Invalid bot appearance.'); };
  if (!isRecord(value)) return strict ? invalid() : {};
  const result = {};
  let count = 0;
  for (const [id, saved] of Object.entries(value)) {
    const look = (id === MAIN_BOT || isBotId(id)) && isRecord(saved) && selectedLook(saved);
    if (!look || count >= MAX_BOTS + 1) {
      if (strict) invalid();
      continue;
    }
    if (strict && (Object.keys(saved).length !== 2 ||
      (isRecord(look.shape) && Object.keys(saved.shape).length !== Object.keys(look.shape).length))) invalid();
    result[id] = look;
    count++;
  }
  return result;
}

// Existing bots get the same face across restarts, renames and list reorders.
export function botLook(id = MAIN_BOT, saved) {
  const look = selectedLook(saved);
  if (look) return look;
  // Use an existing custom colour value so index 0 still means Violet.
  if (id === MAIN_BOT) return { shape: 0, color: '#ffffff' };
  let seed = 0;
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
  return { shape: seed % DEFAULT_SHAPES, color: 1 + seed % (ORIGINAL_COLORS.length - 1) };
}

export function botExpression(tone, phase) {
  if (tone === 'attention' || tone === 'error') return 'waiting';
  if (tone === 'working') return phase === 'Thinking' ? 'thinking' : 'working';
  return tone === 'unread' || tone === 'done' ? 'done' : 'idle';
}
