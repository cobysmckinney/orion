// When Gizmo may move keyboard focus by itself.
//
// A prompt that appears, or a reply that finishes, used to take focus
// wherever the user was. Mid-sentence that sent the next Space or Enter to
// the Approve button, and moved the rest of a URL being typed in the
// browser's address bar into the message box.
//
// The rules, in one place and without the DOM so they can be tested:
//   - focus is never taken from a field the user is typing in;
//   - a prompt a web page causes leaves the keyboard alone while the page has
//     it (the app cannot see what is typed there), and otherwise gets it on its
//     card only: a page can swap one prompt for another at any moment, also
//     while the user pauses in the middle of a password;
//   - when such a prompt goes while the user is typing in it, the rest of what
//     they type reaches nothing (holdKeys below), whatever takes focus then;
//   - a prompt that arrives while the user is typing gets focus on its card,
//     not on a button, so no key press answers it;
//   - a prompt's affirmative buttons accept nothing for a moment after it
//     appears, which also covers a double-click landing on the next prompt.
//
// The same rules hold for the prompts of Gizmo's browser (a page's
// confirm(), a site asking for a client certificate) and its address bar.

import { useEffect, useState } from "react";
import { browserShortcut, shortcutFor } from "../shortcuts.js";

// How long after a key press the user still counts as typing.
export const TYPING_WINDOW_MS = 1_500;
// How long a new prompt's Approve button ignores clicks and keys.
export const ARM_DELAY_MS = 600;

const TEXT_INPUT_TYPES = new Set(["", "text", "search", "url", "email", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"]);

// A field keystrokes go into: an enabled text input, textarea, select or
// editable element.
export function isTextEntry(element) {
  if (!element || element.disabled || element.readOnly) return false;
  const tag = String(element.tagName ?? "").toUpperCase();
  // An open customizable select puts focus on the option being browsed.
  if (tag === "TEXTAREA" || tag === "SELECT" || tag === "OPTION") return true;
  if (tag === "INPUT") return TEXT_INPUT_TYPES.has(String(element.type ?? "").toLowerCase());
  return element.isContentEditable === true;
}

// Whether a hint to focus the message box may be followed: not while the
// user is in another field, a menu or a dialog such as the tour.
export function mayTakeFocus(active, { ownField = null } = {}) {
  if (held) return false;
  if (!active || active === ownField) return true;
  if (isTextEntry(active)) return false;
  return !active.closest?.('dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]');
}

// Where Tab goes while a dialog keeps the keyboard: round its own controls,
// and back to them when focus is anywhere else (a click on the backdrop
// leaves it on the page). null: the next control is inside, as Tab finds it.
// focusable: the dialog's controls in order; backwards: Shift+Tab.
export function trappedTabTarget(focusable, active, backwards = false) {
  if (!focusable.length) return null;
  const first = focusable[0], last = focusable.at(-1);
  const index = focusable.indexOf(active);
  if (index === -1) return backwards ? last : first;
  if (backwards) return index === 0 ? last : null;
  return index === focusable.length - 1 ? first : null;
}

// Keep Tab in a visible overlay, including when a backdrop click put focus
// on the document. Leave an inner menu or a scrolling box its own Tab.
export function trapTab(event, container) {
  if (event.key !== "Tab" || !container) return;
  const controls = [...container.querySelectorAll("button, input, select, textarea, summary, a[href], [tabindex]")]
    .filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
  const active = document.activeElement;
  if (active !== container && container.contains(active) && !controls.includes(active)) return;
  const target = trappedTabTarget(controls, active, event.shiftKey);
  if (target) { event.preventDefault(); target.focus(); }
}

// Focus is lost once the control that had it was disabled or removed.
// Anything else means the user is somewhere, and it stays there.
export function focusIsLost(active = document.activeElement) {
  return !active || active === document.body || active.matches(":disabled");
}

const usable = (node) => node.isConnected && node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length > 0;

// Give focus back to the control a refused save was started from, or to the
// nearest one in its form when the refusal turned that control off.
export function returnFocus(element) {
  if (!element?.isConnected || element === document.body || !focusIsLost()) return;
  if (usable(element)) { element.focus({ preventScroll: true }); return; }
  const controls = [...element.closest("form, dialog")?.querySelectorAll("button, input, select, textarea, a[href]") ?? []];
  const index = controls.indexOf(element);
  const nearest = controls.slice(index + 1).find(usable) ?? controls.slice(0, Math.max(index, 0)).findLast(usable);
  nearest?.focus();
}

// The rows of a page from one row on: itself, those after it, then those
// before it, nearest first.
export function rowsFrom(page, row) {
  const rows = [...page.querySelectorAll(".row")];
  const index = rows.indexOf(row);
  return index < 0 ? rows : [...rows.slice(index), ...rows.slice(0, index).reverse()];
}

// Focus a row, never a control in it that decides something: a held Enter
// would go on to use it. element: a row, or a page without one.
export function focusRow(element) {
  if (!element) return;
  const heading = element.querySelector(".row-head");
  if (!heading) element.tabIndex = -1;
  (heading ?? element).focus();
}

// Where focus goes when a prompt appears:
//   "stay"    the user is typing in a field that still works, or the keyboard
//             is somewhere this page cannot see (elsewhere): leave it there
//   "card"    the user was typing (the message box has just been disabled):
//             the card, where Space and Enter do nothing
//   "button"  nobody is typing: the prompt's default button
// A default button that refuses (Deny on a risky action) keeps getting focus
// in the second case: a stray Enter there denies, which is the safe answer.
export function promptFocus({ active, lastKeyAt = 0, now = Date.now(), affirmative = true, elsewhere = false } = {}) {
  if (elsewhere || isTextEntry(active)) return "stay";
  if (held) return "card";
  return affirmative && now - lastKeyAt < TYPING_WINDOW_MS ? "card" : "button";
}

// Puts focus where a new prompt may have it (promptFocus) and reports when
// its affirmative buttons start accepting input (false for ARM_DELAY_MS).
// promptId: a new value is a new prompt. cardRef: the prompt's element
// (tabIndex -1); buttonRef: its default button or field. affirmative: false
// when that default refuses (Deny), so it may take focus from a typist.
export function usePromptFocus(promptId, cardRef, buttonRef, { affirmative = true, elsewhere = () => false } = {}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const target = promptFocus({ active: document.activeElement, lastKeyAt: lastTypedAt(), affirmative, elsewhere: elsewhere() });
    if (target === "card") cardRef.current?.focus();
    else if (target === "button" && document.activeElement !== cardRef.current) buttonRef.current?.focus();
    setArmed(false);
    const timer = setTimeout(() => setArmed(true), ARM_DELAY_MS);
    return () => clearTimeout(timer);
  }, [promptId]);
  return armed;
}

// The same for a prompt a web page causes (its dialog, a certificate or a
// sign-in): the card or nothing, never a field or a button.
export const usePagePromptFocus = (promptId, cardRef) =>
  usePromptFocus(promptId, cardRef, cardRef, { elsewhere: () => !document.hasFocus() });

// The time of the last key that types something. Modifier keys alone, and
// keys pressed on a button, do not count as typing.
let lastKeyAt = 0;
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Tab", "Escape"]);
export function noteKey(event, now = Date.now()) {
  if (MODIFIERS.has(event?.key) || String(event?.target?.tagName ?? "").toUpperCase() === "BUTTON") return;
  lastKeyAt = now;
}
export const lastTypedAt = () => lastKeyAt;

// --- Keys meant for a prompt that is gone ------------------------------------
//
// A web page can take a prompt away, or put another in its place, while the
// user types a password into it. Many things move focus afterwards (a new tab's
// address bar, the message box when a reply ends, a menu, a search field), so
// this does not depend on them: the keys themselves are held. Until a click, a
// shortcut or two unhurried presses of Tab, no key reaches a control.

// held: until when Tab is still part of the typing, and whether a first Tab
// has gone to who asks.
let held = null;
export function holdKeys(now = Date.now()) { held = { until: now + TYPING_WINDOW_MS, landed: false }; }
export function releaseKeys() { held = null; }

const ALWAYS_PASS = /^(?:Shift|Control|Alt|AltGraph|Meta|CapsLock|Escape|F\d{1,2})$/;

// What to do with a key press: "pass" it on, "drop" it, or "land": put focus
// on the text that says who asks. Tab is the usual key after a user name, so
// it is dropped until the user pauses. The first one after that lands on text,
// and only another, after another pause, goes on to the controls.
export function heldKey(event, now = Date.now(), mac = false) {
  if (!held || ALWAYS_PASS.test(event.key)) return "pass";
  const command = (mac ? event.metaKey : event.ctrlKey && !event.metaKey) && !event.altKey;
  if (shortcutFor(event, { mac }) || (command && browserShortcut(String(event.key).toLowerCase(), event.shiftKey))) {
    releaseKeys();
    return "pass";
  }
  if (event.key !== "Tab") { held.until = now + TYPING_WINDOW_MS; return "drop"; }
  if (now < held.until) return "drop";
  if (held.landed) { releaseKeys(); return "pass"; }
  held = { until: now + TYPING_WINDOW_MS, landed: true };
  return "land";
}

// Who asks in the prompt on display, or the place it was in.
function landOnText() {
  const prompt = document.activeElement?.closest(".browser-dialog") ?? document.querySelector(".browser-dialog");
  document.activeElement?.blur();
  const text = prompt?.querySelector("[tabindex='0']") ?? document.getElementById("browser-panel") ?? document.getElementById("conversation");
  if (text && !text.hasAttribute("tabindex")) text.tabIndex = -1;
  text?.focus();
}

// Starts watching key presses in a window; returns a function that stops.
export function watchTyping(target, { mac = false } = {}) {
  const onKeyDown = (event) => {
    noteKey(event);
    const verdict = heldKey(event, Date.now(), mac);
    if (verdict === "pass") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (verdict === "land") landOnText();
    // Something took focus meanwhile: it shows no caret where nothing is typed.
    else if (isTextEntry(document.activeElement)) document.activeElement.blur();
  };
  // Text that comes without a key press (dictation, the emoji window).
  const onInput = (event) => { if (held) event.preventDefault(); };
  // A screen reader presses a control without a pointer. Keys cannot click here.
  const onClick = (event) => { if (event.isTrusted) releaseKeys(); };
  const listeners = [["keydown", onKeyDown], ["beforeinput", onInput], ["pointerdown", releaseKeys], ["click", onClick]];
  for (const [name, listener] of listeners) target.addEventListener(name, listener, true);
  return () => { for (const [name, listener] of listeners) target.removeEventListener(name, listener, true); };
}

// Arrow keys in a menu (#759): Down and Up move to the next or the previous
// item, wrapping, Home and End to the first or the last. index: the item
// with focus (-1 for none); count: the items that can take focus. Returns
// the item to focus, or null for a key a menu does not use.
export function menuStep(key, index, count) {
  if (count <= 0) return null;
  if (key === "ArrowDown") return index < 0 ? 0 : (index + 1) % count;
  if (key === "ArrowUp") return index < 0 ? count - 1 : (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
