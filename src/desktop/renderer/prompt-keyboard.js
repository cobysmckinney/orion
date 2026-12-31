// Who gets the keyboard around a prompt a web page causes (a sign-in, a
// dialog, a certificate). One rule, kept here and asked by everything else:
//
//   From the moment a prompt shows until the site has taken the answer, or
//   the user acts on purpose (a click, a shortcut, two unhurried presses of
//   Tab), no page is given the keyboard, and keys that were meant for a prompt
//   that is not there any more go nowhere.
//
// A page can take a prompt away, put another in its place, open a tab, go on
// to another page or refuse a password at any moment, also in the middle of
// typing. So nothing decides by itself where the keyboard goes: the panel
// reports what is on display (show, displayed), a prompt how it ended
// (answered, promptLeft), the window its keys and clicks (key, release), and
// whoever loads a page for the user that they want to be in it (expectPage).
// Pure: no DOM, tested as a table in test/prompt-keyboard.test.js.
//
// The state:
//   free  nothing is held. The page may be given the keyboard if the user
//         asked for it and no prompt is on display
//   sent  a name and password are on their way: keys go nowhere until the
//         site takes them (the page gets the keyboard) or does not (held)
//   held  the prompt went without an answer, or another one came: keys go
//         nowhere until the user acts
import { browserShortcut, shortcutFor } from "../shortcuts.js";

// How long after a key press the user still counts as typing.
export const TYPING_WINDOW_MS = 1_500;
// How long a shortcut that leaves the tab may take to do so.
const LEAVING_MS = 3_000;
// Shortcuts that leave the tab, its panel and the bot as they are.
const STAYS = new Set(["zoom-in", "zoom-out", "zoom-reset", "stop", "toggle-sidebar", "take-over", "bookmark"]);
const ALWAYS_PASS = /^(?:Shift|Control|Alt|AltGraph|Meta|CapsLock|Escape|F\d{1,2})$/;

const NOTHING = Object.freeze({ tab: null, prompts: [], sent: "", commits: 0, loading: false });

export function createPromptKeyboard({ focusPage = (_tab, done) => done(false), now = Date.now } = {}) {
  let state = "free";
  // Of a hold: until when Tab is still part of the typing, whether a first Tab
  // has gone to who asks, whether keys were dropped, what kind of prompt went
  // and in which tab.
  let hold = {};
  let answer = null; // the sign-in that was sent: { id, tab, newPage, commits }
  let answered = null; // the id of the prompt the user answered last
  // The page the user wants to be in: its tab, after how many pages, over
  // which prompts, whether it was seen loading, and whether main was asked.
  let wanted = null;
  let inPage = false; // the page has the system's focus: no key comes here to be held
  let leaving = 0; // until when the user's own shortcut may take the prompt away, unless they go on here
  let facts = NOTHING, isDisplayed = false;
  let notice = "";
  let pressing = false; // the mouse button is down
  const listeners = new Set();
  let starting = []; // who waits to hear whether the window opens with a prompt; null: it is known

  // The page the user wants is there and in view.
  const isThere = () => Boolean(wanted) && isDisplayed && !facts.prompts.length && facts.tab === wanted.tab && (wanted.after === null || facts.commits > wanted.after);

  function noticeText() {
    if (state === "free" && isThere() && facts.sent === "sent") return "The site has not answered yet. Click in the page to type there.";
    if (state === "free" || (state === "sent" && !hold.typed)) return "";
    if (hold.landed) return "Pause, then press Tab again to go on.";
    const how = "Click, or pause and press Tab.";
    if (state === "sent") return `The site has not answered yet. ${how}`;
    if (facts.prompts.length) return `Keys do nothing yet, as this request is new. ${how}`;
    return `${hold.kind === "dialog" ? "The page’s question" : hold.kind === "certificate" ? "The certificate request" : "The sign-in request"} is gone. ${how}`;
  }
  // After every event: gives the page the keyboard if all allows it, and tells
  // the panel what to say.
  function settle() {
    if (state !== "free" || facts.prompts.some((id) => id !== answered && !wanted?.over.includes(id))) wanted = null;
    if (isThere() && facts.sent !== "sent" && !wanted.asked) {
      const mine = wanted;
      mine.asked = true;
      // Refused while another program is in front: asked again when it is not.
      focusPage(mine.tab, (got) => { if (got && wanted === mine) wanted = null; });
    }
    const text = noticeText();
    // The line stays until the button is up: without it everything below moves,
    // and the click would miss what the user pressed.
    if (text === notice || (pressing && !text)) return;
    notice = text;
    for (const listener of listeners) listener();
  }
  function start(next, { kind = hold.kind, tab = facts.tab, typed = false } = {}) {
    state = next;
    hold = { until: now() + TYPING_WINDOW_MS, landed: false, typed, kind, tab };
    if (inPage) free();
  }
  function free() { state = "free"; hold = {}; answer = null; }
  const want = (tab, after, loading = false) => { wanted = { tab, after, over: facts.prompts, loading, asked: false }; };
  // The load ended without a page (a download, no content, an error): a later
  // one of the page's own is not what the user asked for.
  function followLoad() {
    if (!wanted || wanted.after === null || wanted.tab !== facts.tab || facts.commits > wanted.after) return;
    if (facts.loading) wanted.loading = true;
    else if (wanted.loading) wanted = null;
  }

  // The prompt went as its tab, the panel or the bot did, by the user's own shortcut.
  const wasLeft = () => state === "held" && hold.tab !== undefined && facts.tab !== hold.tab && now() < leaving;

  // The answer was sent. What the site made of it, once it shows.
  function followAnswer() {
    if (facts.tab !== answer.tab || facts.prompts.some((id) => id !== answer.id)) return start("held");
    if (facts.prompts.length || facts.sent === "sent") return undefined;
    // Keys pressed meanwhile were for a prompt, and more may follow.
    if (facts.sent !== "accepted" || hold.typed) return start("held", { typed: hold.typed });
    const { tab, newPage, commits } = answer;
    free();
    // The page that is signed in to, not the one it was opened from.
    return want(tab, newPage ? commits : null, true);
  }

  const keyboard = {
    connect(page) { focusPage = page; },
    // Whether keys go nowhere, and nothing may take the focus.
    held: () => state !== "free",
    notice: () => notice,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },

    // What the panel shows. tab: the tab's id. prompts: the ids of those on
    // display. sent: "sent" while a sign-in waits for the site, "accepted"
    // once it took it. commits: how many pages the tab has loaded. loading:
    // whether one is on its way. null: the panel is gone.
    show(next) {
      if ((next?.tab ?? null) !== facts.tab) inPage = false;
      facts = next ?? NOTHING;
      if (!next) isDisplayed = false;
      if (wasLeft()) free();
      else if (state === "sent") followAnswer();
      followLoad();
      settle();
    },
    // Main tells: the user's click put the system's focus in the page, so keys
    // go there now, whatever was held here; or the page lost it.
    pageFocused(on = true) {
      inPage = on;
      if (!on) return;
      pressing = false;
      free();
      wanted = null;
      leaving = 0;
      settle();
    },
    // Gizmo's own window has it again.
    windowFocused() { inPage = false; if (wanted) wanted.asked = false; settle(); },
    // The window has just opened, or was loaded again: whether a prompt is on
    // display is not known until started(). whenStarted(run) calls run(prompting,
    // waited) then, or at once when it is known. Returns what takes it back.
    whenStarted(run) {
      if (!starting) { run(facts.prompts.length > 0, false); return () => {}; }
      starting.push(run);
      return () => { starting = starting?.filter((each) => each !== run) ?? null; };
    },
    started() { const waiting = starting ?? []; starting = null; for (const run of waiting) run(facts.prompts.length > 0, true); },
    // Whether the page itself is in view, not covered by the panel's lists.
    displayed(value) { isDisplayed = value; if (wanted) wanted.asked = false; settle(); },

    // The user answered a prompt. how: "sent" (a name and password),
    // "answered" (a dialog: the page goes on), "loads" (a certificate: a page
    // follows) or "cancelled". newPage: the sign-in is for the
    // page the tab goes on to, not for a part of the one it shows.
    answered(id, how, { newPage = true } = {}) {
      free();
      answered = id;
      wanted = null;
      if (how === "sent") { answer = { id, tab: facts.tab, newPage, commits: facts.commits }; start("sent", { kind: "sign-in" }); }
      else if (how !== "cancelled") want(facts.tab, how === "loads" ? facts.commits : null);
      settle();
    },
    // The answer never got there: the prompt is still the user's to answer.
    notAnswered(id) {
      if (answer?.id === id) free();
      if (answered === id) answered = wanted = null;
      settle();
    },
    // A prompt is off the display. engaged: the user was in it, or typed at it.
    promptLeft(id, { tab, kind, engaged }) {
      if (id === answered || !engaged) return;
      start("held", { kind, tab });
      if (wasLeft()) free();
      settle();
    },

    // The user loads a page. tab: its tab, null for a new one (then call the
    // result with its id). The page gets the keyboard once it is there and in
    // view, unless a prompt comes first or the user goes elsewhere.
    expectPage(tab) {
      want(tab, tab === null ? 0 : tab === facts.tab ? facts.commits : 0);
      const mine = wanted;
      settle();
      return (opened) => { if (wanted === mine && mine && opened) { mine.tab = opened; settle(); } };
    },

    // A click, or what else shows that the user knows where the keyboard is.
    release() { free(); wanted = null; leaving = 0; inPage = false; settle(); },
    // The user presses the mouse button: keys work from now on. pressed(): it is up.
    press() { pressing = true; keyboard.release(); },
    pressed() { pressing = false; settle(); },
    // A shortcut, pressed here or in a page.
    shortcut(action) {
      free();
      wanted = null;
      if (!STAYS.has(action)) leaving = now() + LEAVING_MS;
      settle();
    },
    // What to do with a key press: "pass" it on, "drop" it, or "land": put
    // focus on the text that says who asks. Tab is the usual key after a user
    // name, so it is dropped until the user pauses. The first one after that
    // lands on text, and only another, after another pause, goes on to the
    // controls. inControl: something on the page has the focus.
    key(event, { mac = false, inControl = true } = {}) {
      inPage = false;
      if (pressing) keyboard.pressed();
      if (ALWAYS_PASS.test(event.key)) return "pass";
      const command = (mac ? event.metaKey : event.ctrlKey && !event.metaKey) && !event.altKey;
      const action = shortcutFor(event, { mac })?.id ?? (command ? browserShortcut(String(event.key).toLowerCase(), event.shiftKey) : null);
      if (action) { keyboard.shortcut(action); return "pass"; }
      leaving = 0;
      if (state === "free") { if (inControl) wanted = null; return "pass"; }
      const verdict = heldKey(event.key);
      settle();
      return verdict;
    },
  };
  function heldKey(key) {
    if (key !== "Tab") { hold.until = now() + TYPING_WINDOW_MS; hold.typed = true; return "drop"; }
    if (now() < hold.until) { hold.typed = true; return "drop"; }
    if (hold.landed) { free(); return "pass"; }
    hold.until = now() + TYPING_WINDOW_MS;
    hold.landed = true;
    return "land";
  }
  return keyboard;
}

// The window's own.
export const keyboard = createPromptKeyboard();
