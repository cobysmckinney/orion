// The browser's methods with which the user loads a page. The page then gets
// the keyboard, by the one rule in prompt-keyboard.js, once it is there.
import { keyboard } from './prompt-keyboard.js';

const inTab = method => (tab, ...rest) => {
  keyboard.expectPage(tab);
  return window.orion.browser[method](tab, ...rest);
};
const inNewTab = method => async (...args) => {
  const opened = keyboard.expectPage(null);
  const tab = await window.orion.browser[method](...args);
  opened(tab);
  return tab;
};

export const loadPage = {
  ...Object.fromEntries(['navigate', 'back', 'forward', 'reload', 'reloadFresh'].map(method => [method, inTab(method)])),
  ...Object.fromEntries(['open', 'reopen', 'openBookmark'].map(method => [method, inNewTab(method)])),
};
