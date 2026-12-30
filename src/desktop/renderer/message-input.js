// A plaintext editing host with the same value and selection coordinates
// the composer uses for recall, invitations, saved drafts and dictation.
// Each direct child is text or a single noneditable reference. Never read
// or insert HTML, including on paste.
import { boundedText } from './text-format.js';

const source = node => node.dataset?.raw ?? node.textContent;
const at = offset => [offset, offset, 'none'];
const inside = (range, offset) => range.start < offset && offset < range.end;
const editing = (range, [start, end]) => inside(range, start) || inside(range, end);

function offsetOf(field, node, index) {
  let offset = 0;
  for (const child of field.childNodes) {
    if (node === field && index-- === 0) break;
    if (child === node) return offset + (node.nodeType === Node.TEXT_NODE ? index : 0);
    offset += source(child).length;
  }
  return offset;
}

function pointAt(field, offset) {
  let index = 0;
  for (const child of field.childNodes) {
    const length = source(child).length;
    if (offset <= length) {
      if (child.nodeType === Node.TEXT_NODE) return [child, offset];
      return [field, index + Number(offset > 0)];
    }
    offset -= length;
    index++;
  }
  return [field, index];
}

function chip(range, raw) {
  const item = document.createElement('span');
  item.className = 'reference-chip';
  item.contentEditable = 'false';
  item.dataset.kind = range.kind;
  item.dataset.raw = raw;
  // A generated label keeps Home/End and the arrows out of the chip.
  item.dataset.label = range.label;
  item.title = range.value;
  item.setAttribute('role', 'img');
  item.setAttribute('aria-label', range.value);
  return item;
}

// Chromium treats a trailing newline as an editing placeholder unless
// there is a final break after it. The break itself contributes no text.
function showsRanges(field, ranges, trailing) {
  if (trailing !== (field.lastChild?.nodeName === 'BR')) return false;
  let offset = 0, index = 0;
  for (const node of field.childNodes) {
    if (trailing && node === field.lastChild) break;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const range = ranges[index++];
      if (!range || offset !== range.start || source(node).length !== range.end - offset ||
          node.dataset.kind !== range.kind || node.dataset.label !== range.label) return false;
    }
    offset += source(node).length;
  }
  return index === ranges.length;
}

if (globalThis.customElements && !customElements.get('message-input')) {
  customElements.define('message-input', class extends HTMLElement {
    #selection = at(0);
    #undo = [];
    #redo = [];
    #typingEnd = -1;
    #composition = null;
    #composedText = '';
    #expanded = null;
    #typedRange = null;
    #ranges = [];
    #chips = [];

    constructor() {
      super();
      this.addEventListener('focus', () => this.setSelectionRange(...this.#selection));
      this.addEventListener('blur', () => {
        this.#selection = this.#readSelection();
        this.#typingEnd = -1;
        this.#collapse();
      });
      this.addEventListener('compositionstart', () => {
        this.#composition = { text: this.value, selection: this.selection };
      });
      this.addEventListener('compositionend', event => {
        const base = this.#composition, text = this.draftValue;
        const rejected = text === base?.text && text !== this.value;
        this.#composition = null;
        // An IME may select or replace its candidates several times.
        // A cancelled or rejected candidate must also leave redo intact.
        if (base && text !== base.text) {
          this.rememberEdit(base.text, base.selection);
          if (event.data) this.#trackTyping(event.data);
        }
        if (text === this.#composedText) this.render(text, this.#ranges);
        if (rejected) this.setSelectionRange(...base.selection);
      });
      this.addEventListener('beforeinput', event => this.#beforeInput(event));
      this.addEventListener('input', event => {
        if (this.#composition || !event.inputType) return;
        if (['insertText', 'insertReplacementText', 'insertCompositionText'].includes(event.inputType)) {
          this.#trackTyping(event.data ?? '');
        } else if (this.#typedRange && event.inputType.startsWith('delete')) this.#trackTyping('');
        else this.#typedRange = null;
      });
      this.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing) this.#collapse();
        if (this.readOnly || this.disabled || event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key !== 'z' && key !== 'y') return;
        event.preventDefault();
        this.#restore(key === 'y' || event.shiftKey);
      });
      for (const type of ['copy', 'cut']) this.addEventListener(type, event => {
        const [start, end] = this.selection;
        if (start === end) return;
        event.preventDefault();
        event.clipboardData.setData('text/plain', this.value.slice(start, end));
        if (type === 'cut') this.insert('');
      });
    }

    get disabled() { return this.getAttribute('aria-disabled') === 'true'; }
    get readOnly() { return this.getAttribute('aria-readonly') === 'true'; }
    get form() { return this.closest('form'); }
    get placeholder() { return this.getAttribute('aria-placeholder'); }
    get maxLength() { return 100000; }
    // Share the cap between React's input handler and compositionend. A
    // native IME edit is already in the DOM. Reject an oversized replacement
    // or mid-draft insertion instead of dropping selected or following text.
    get draftValue() {
      const text = this.value, base = this.#composition;
      if (text.length > this.maxLength && base && base.selection[0] < base.text.length) return base.text;
      return boundedText(text, this.maxLength);
    }
    get value() { return Array.from(this.childNodes, source).join(''); }
    set value(text) {
      this.clearHistory();
      this.#write(text, at(text.length));
    }
    // A different draft starts a new history. An edit that happens to
    // leave this one empty (such as removing its only mention) does not.
    clearHistory() {
      this.#undo = [];
      this.#redo = [];
      this.#typingEnd = -1;
    }
    #write(text, selection) {
      this.#chips = [];
      this.#typedRange = null;
      this.textContent = text;
      if (text.endsWith('\n')) this.append(document.createElement('br'));
      this.#place(selection);
    }
    // Remember where typing began even across spaces. Backspacing through
    // "Team Files" can reach "Team" again, but must leave a previously
    // pasted or confirmed chip on the other side intact.
    #trackTyping(added) {
      const end = this.selectionStart, start = this.#typedRange?.start ?? Math.max(0, end - added.length);
      this.#typedRange = end > start ? { start, end } : null;
    }
    #readSelection() {
      const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection();
      if (!this.contains(anchorNode) || !this.contains(focusNode)) return this.#selection;
      const a = offsetOf(this, anchorNode, anchorOffset), b = offsetOf(this, focusNode, focusOffset);
      return a === b ? at(a) : a < b ? [a, b, 'forward'] : [b, a, 'backward'];
    }
    get selection() { return document.activeElement === this ? this.#readSelection() : this.#selection; }
    get selectionStart() { return this.selection[0]; }
    get selectionEnd() { return this.selection[1]; }
    get selectionDirection() { return this.selection[2]; }
    select() { this.setSelectionRange(0, this.value.length); }
    focus(options) {
      if (this.disabled || document.activeElement === this) return;
      super.focus(options);
      // In a background window Chromium can change activeElement without
      // dispatching focus. Restore the selection here in that case too.
      if (document.activeElement === this && !document.hasFocus()) this.setSelectionRange(...this.#selection);
    }
    setSelectionRange(start, end, direction = 'none') {
      const selection = [start, end, direction];
      // A saved selection or dictation may resume in the middle of a path.
      if (document.activeElement === this && this.#chips.some(range => editing(range, selection))) {
        this.#paint(this.value, this.#visible(selection));
      }
      this.#place(selection);
    }
    #place([start, end, direction = 'none']) {
      this.#selection = [start, end, direction];
      if (document.activeElement !== this) return;
      const a = pointAt(this, start), b = start === end ? a : pointAt(this, end);
      const selection = getSelection();
      if (direction === 'backward') selection.setBaseAndExtent(...b, ...a);
      else selection.setBaseAndExtent(...a, ...b);
      if (!selection.rangeCount || this.scrollHeight <= this.clientHeight) return;
      const caret = selection.getRangeAt(0).cloneRange();
      caret.collapse(direction === 'backward');
      const box = this.getBoundingClientRect(), point = caret.getBoundingClientRect();
      if (!point.height) {
        if (end === this.value.length) this.scrollTop = this.scrollHeight;
      } else if (point.top < box.top) this.scrollTop -= box.top - point.top + 5;
      else if (point.bottom > box.bottom) this.scrollTop += point.bottom - box.bottom + 5;
    }

    // Native undo refers to DOM nodes which may have become chips. Remember
    // plain text instead, coalescing consecutive typing into a single edit.
    #snapshot(text = this.value, selection = this.selection) {
      return { text, selection, typedRange: this.#typedRange };
    }
    rememberEdit(text = this.value, selection = this.selection, typed = '') {
      if (!typed || this.#typingEnd !== selection[0] || selection[0] !== selection[1]) {
        this.#undo.push(this.#snapshot(text, selection));
        if (this.#undo.length > 60) this.#undo.shift();
      }
      this.#typingEnd = typed ? selection[0] + typed.length : -1;
      this.#redo = [];
    }
    #restore(redo) {
      const next = (redo ? this.#redo : this.#undo).pop();
      if (!next) return;
      (redo ? this.#undo : this.#redo).push(this.#snapshot());
      this.#typingEnd = -1;
      this.#write(next.text, next.selection);
      this.#typedRange = next.typedRange;
      this.dispatchEvent(new Event('input', { bubbles: true }));
    }
    insert(text, [start, end] = this.selection, typed = false) {
      if (this.readOnly || this.disabled) return;
      const before = this.value;
      const added = boundedText(text.replace(/\r\n?/g, '\n'), this.maxLength - before.length + end - start);
      if (text && !added) return;
      const next = before.slice(0, start) + added + before.slice(end);
      if (next === before) { this.setSelectionRange(...at(start + added.length)); return; }
      this.rememberEdit(before, this.selection, typed && added);
      this.#write(next, at(start + added.length));
      this.dispatchEvent(typed ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: added })
        : new Event('input', { bubbles: true }));
    }
    // Joining lines natively can discard a noneditable span on the next
    // line. Delete the break or the adjacent chip at its exact offsets.
    #deletion(type, text, [start, end]) {
      if (start !== end) return [start, end];
      const index = type.endsWith('Backward') ? start - 1 : start;
      if (text[index] === '\n') return [index, index + 1];
      const range = this.#chips.find(r => r.start <= index && index < r.end);
      if (range) return [range.start, range.end];
    }
    #beforeInput(event) {
      const { inputType, data } = event;
      if (this.readOnly || this.disabled) { event.preventDefault(); return; }
      if (event.isComposing) return;
      const text = this.value, selection = this.selection;
      const multiline = data && /[\r\n]/.test(data);
      if (inputType === 'historyUndo' || inputType === 'historyRedo') {
        event.preventDefault();
        this.#restore(inputType === 'historyRedo');
      } else if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') {
        event.preventDefault();
        this.insert('\n');
      } else if (inputType.startsWith('delete') && event.cancelable) {
        const range = this.#deletion(inputType, text, selection);
        if (!range) { this.rememberEdit(text, selection); return; }
        event.preventDefault();
        this.insert('', range);
      } else if (data && event.cancelable && (multiline || text.length + data.length > this.maxLength ||
          inputType === 'insertText' && selection[0] !== selection[1] && this.#ranges.length)) {
        event.preventDefault();
        this.insert(data, selection, inputType === 'insertText' && !multiline);
      } else this.rememberEdit(text, selection, inputType === 'insertText' && data);
    }

    // Leave native typing, selection and the IME alone while the existing
    // nodes still describe this draft. Rebuild only when a reference changes.
    render(text, ranges) {
      this.#ranges = ranges;
      this.#composedText = text;
      if (this.#composition) return;
      const same = this.value === text;
      const selection = same ? this.selection : at(text.length);
      if (!same) {
        this.#typedRange = null;
        this.#typingEnd = -1;
      }
      if (!same || document.activeElement !== this) this.#expanded = null;
      const visible = document.activeElement === this ? this.#visible(selection) : ranges;
      if (this.#paint(text, visible, same)) this.#place(selection);
    }
    // A new match can straddle the caret (typing "./" before "notes.txt").
    // Keep that text editable until both ends of the selection are outside.
    #visible(selection) {
      const current = this.#ranges.find(item => item.start === this.#expanded);
      if (!current || selection[0] < current.start || selection[1] > current.end) this.#expanded = null;
      // Until the extension arrives a trailing dot looks like punctuation.
      const end = this.#typedRange?.end;
      if (selection[0] !== end || selection[1] !== end) this.#typedRange = null;
      const pending = this.#typedRange && this.#ranges.find(item =>
        item.kind !== 'mention' && item.end > this.#typedRange.start &&
        (item.end === end || item.end === end - 1 && this.#composedText[item.end] === '.'));
      return this.#ranges.filter(item => item !== pending && item.start !== this.#expanded && !editing(item, selection));
    }
    #paint(text, ranges, same = false) {
      this.#chips = ranges;
      const trailing = text.endsWith('\n');
      if (same && showsRanges(this, ranges, trailing)) return false;
      const fragment = document.createDocumentFragment();
      let offset = 0;
      for (const range of ranges) {
        if (range.start > offset) fragment.append(text.slice(offset, range.start));
        fragment.append(chip(range, text.slice(range.start, range.end)));
        offset = range.end;
      }
      if (offset < text.length) fragment.append(text.slice(offset));
      if (trailing) fragment.append(document.createElement('br'));
      this.replaceChildren(fragment);
      return true;
    }

    // A view choice finishes an open path label without changing the
    // underlying text, selection or undo history.
    finishPathEdit() {
      this.#typedRange = null;
      this.#expanded = null;
    }
    #collapse() {
      this.#typedRange = null;
      if (this.#composition || this.#chips.length === this.#ranges.length || this.value !== this.#composedText) return;
      const selection = this.selection;
      this.#expanded = null;
      this.#paint(this.#composedText, this.#ranges);
      this.#place(selection);
    }
    // Select the original text on click so a path can be inspected, edited
    // or replaced without needing to delete the surrounding sentence.
    edit(item) {
      if (this.disabled || this.readOnly) return;
      if (!item.dataset.raw) {
        if (this.#chips.length !== this.#ranges.length) this.render(this.value, this.#ranges);
        return;
      }
      const start = offsetOf(this, item, 0), raw = source(item);
      this.#typingEnd = -1;
      this.#expanded = start;
      this.focus();
      this.setSelectionRange(start, start + raw.length);
      this.render(this.value, this.#ranges);
    }
  });
}
