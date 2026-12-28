import { isBotId } from '../../bot-tasks.js';
import { MAIN_BOT_IDENTITY } from '../../bot-mentions.js';

export const MAX_PINNED_BOTS = 3;

// A pin names a bot, never one of its conversations. Keep usable pins from
// an older file or import, but reject a bad edit as a whole.
export function botPins(value, { strict = false } = {}) {
  const pins = [];
  if (Array.isArray(value)) {
    for (const id of value) {
      if ((id === MAIN_BOT_IDENTITY.id || isBotId(id)) && !pins.includes(id)) pins.push(id);
      if (pins.length === MAX_PINNED_BOTS) break;
    }
  }
  if (strict && (!Array.isArray(value) || value.length !== pins.length)) throw new Error('Choose up to three different bots to pin.');
  return pins;
}
