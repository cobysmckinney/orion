// The browser's methods with which the user loads a page. The page then gets
// the keyboard, by the one rule in prompt-keyboard.js, once it is there.
import { keyboard } from './prompt-keyboard.js';
import { api } from './chat-actions.js';

// The only way a page gets the keyboard without a click in it.
keyboard.connect((tab, done) => { api.browser.focusPage(tab).then(done, () => done(false)); });

const inTab = load => (tab, ...rest) => {
  keyboard.expectPage(tab);
  return load(tab, ...rest);
};
const inNewTab = load => async (...args) => {
  const opened = keyboard.expectPage(null);
  const tab = await load(...args);
  opened(tab);
  return tab;
};

export const loadPage = {
  navigate: inTab((tab, address) => api.browser.navigate(tab, address)),
  back: inTab(tab => api.browser.back(tab)),
  forward: inTab(tab => api.browser.forward(tab)),
  reload: inTab(tab => api.browser.reload(tab)),
  reloadFresh: inTab(tab => api.browser.reloadFresh(tab)),
  open: inNewTab((address, chatId) => api.browser.open(address, chatId)),
  reopen: inNewTab(chatId => api.browser.reopen(chatId)),
  openBookmark: inNewTab((id, chatId) => api.browser.openBookmark(id, chatId)),
};
