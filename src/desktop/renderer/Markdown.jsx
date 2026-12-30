import React, { createContext, useContext, useLayoutEffect, useMemo, useRef } from 'react';
import { createMarkdownView, safeLinkUrl } from '../markdown.js';
import { botMentions } from '../../bot-mentions.js';
import { sentMessageParts } from './composer-input.js';
import { chipRanges, qualifyPaths, referenceRanges, replyFileId } from './references.js';
import { copyText } from './clipboard.js';
import { addTableControls } from './reply-table.js';
import { isCompleted } from '../../outcomes.js';
import { moveInReply, registerReply } from './reply-quote.js';

const api = window.orion;
export const ChatReferences = createContext(null);
export const ReplyReferences = createContext(null);

// A path in a message is text, not authority to open a file. Only an
// unambiguous match in this reply can use its existing Show in folder action.
function referenceRenderer(peers, reply, submitted) {
  // A sent message uses the same complete input as the invitation parser
  // in the composer. Trimming table cells or formatting text cannot create
  // a new invitation. Streaming replies only parse their unfinished lines.
  const { prompt, attachments } = submitted ? sentMessageParts(submitted.text, submitted.attachmentNames, submitted.prompt) : { prompt: null };
  const invitations = prompt === null ? null : botMentions(prompt, peers).invited;
  const sentPaths = new Map();
  function append(parent, reference, raw) {
    const { kind, label, value } = reference;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reference-chip';
    button.dataset.kind = kind;
    button.dataset.raw = raw;
    button.dataset.quoteText = raw.startsWith('[') ? label : raw;
    const name = document.createElement('span');
    name.className = 'truncate';
    name.textContent = label;
    button.append(name);
    const id = reply?.onReveal && replyFileId(reference, reply.files);
    if (id) {
      button.title = 'Show in folder · ' + value;
      button.addEventListener('click', () => reply.onReveal(id));
    } else {
      button.title = 'Copy · ' + value;
      button.addEventListener('click', () => {
        const show = result => { name.textContent = result; setTimeout(() => { name.textContent = reference.label; }, 1500); };
        copyText(value).then(() => show('Copied'), () => show('Copy failed'));
      });
    }
    button.setAttribute('aria-label', value.includes(label) ? button.title : label + ' · ' + button.title);
    parent.append(button);
    return name;
  }
  return {
    prompt,
    finishMessage(parent) {
      // Lines, emphasis and cells split one submitted message into runs.
      // Qualify across those runs without retaining any streamed reply DOM.
      if (sentPaths.size > 1) {
        qualifyPaths([...sentPaths.keys()]);
        for (const [path, name] of sentPaths) if (name.textContent !== path.label) name.textContent = path.label;
      }
      sentPaths.clear();
      // Even an unfinished code block must leave attachments outside the
      // user's Markdown and its copy action.
      if (!attachments?.length) return;
      const list = document.createElement('p');
      for (const name of attachments) {
        if (list.childNodes.length) list.append('\n');
        append(list, { kind: 'attachment', value: name, label: name }, '📎 ' + name);
      }
      parent.append(list);
    },
    localLink(parent, label, url) {
      if (safeLinkUrl(url)) return false;
      const [file] = referenceRanges(url);
      if (!file || file.start || file.end !== url.length) return false;
      append(parent, label === url ? file : { ...file, label }, '[' + label + '](' + url + ')');
      return true;
    },
    inline(source, offset) {
      const invited = invitations ?? botMentions(source, peers).invited;
      return (parent, text, from, appendText) => {
        const ranges = chipRanges(text, invited, reply?.files, invitations ? offset + from : from);
        if (!ranges.length) return false;
        let start = 0;
        for (const range of ranges) {
          if (start < range.start) appendText(text.slice(start, range.start));
          const name = append(parent, range, text.slice(range.start, range.end));
          if (invitations && range.kind !== 'mention') sentPaths.set(range, name);
          start = range.end;
        }
        if (start < text.length) appendText(text.slice(start));
        return true;
      };
    },
  };
}

// Chromium puts line breaks around inline buttons when copying a selection.
// Flatten just the selected references, keeping quotes and full paths. Use
// the browser's normal paragraph, list and table spacing on an inert copy.
function selectedText(range) {
  const ancestor = range.commonAncestorContainer;
  const element = ancestor.nodeType === Node.TEXT_NODE ? ancestor.parentElement : ancestor;
  const selector = 'button.reference-chip[data-raw]';
  const single = element.closest(selector);
  if (single) return single.dataset.raw;
  if (!element.querySelector(selector)) return;
  const fragment = range.cloneContents();
  const chips = fragment.querySelectorAll(selector);
  if (!chips.length) return;
  for (const chip of chips) chip.replaceWith(chip.textContent ? chip.dataset.raw : '');
  for (const control of fragment.querySelectorAll('.copy-code, .message-actions, [data-reply-control]')) control.remove();
  const plain = document.createElement('div');
  plain.className = 'message-content';
  plain.inert = true;
  plain.style.position = 'fixed';
  plain.style.opacity = '0';
  plain.append(fragment);
  document.body.append(plain);
  try { return plain.innerText; } finally { plain.remove(); }
}

export function copyMessageSelection(event) {
  const selection = getSelection();
  if (event.defaultPrevented || !event.clipboardData || !selection.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
  const text = selectedText(range);
  if (text === undefined) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
}

// Adds a copy button to each code block that does not have one yet. The
// button sits in the <pre>, outside the <code> the streaming view appends to.
function addCopyButtons(root) {
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.querySelector(':scope > .copy-code')) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', 'Copy code');
    pre.prepend(button);
  }
}

// Links open in the system browser through the main process; the page itself
// never navigates. Copy buttons copy their block's code.
function handleClick(event) {
  const copy = event.target.closest?.('.copy-code');
  if (copy) {
    event.preventDefault();
    const code = (copy.parentElement?.querySelector('code')?.textContent ?? '').replace(/\n$/, '');
    copyText(code).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); },
      () => { copy.textContent = 'Copy failed'; });
    return;
  }
  const anchor = event.target.closest?.('a');
  if (!anchor) return;
  event.preventDefault();
  const url = safeLinkUrl(anchor.getAttribute('href'));
  if (url) api.openExternal?.(url).catch(() => {});
}

// One streaming view per message: finished blocks render once, and each
// update only rebuilds the unfinished tail. Model text never becomes HTML.
export function Markdown({ text, className = '', submitted = null, receipt, completed = false }) {
  const target = useRef(null);
  const view = useRef(null);
  const peers = useContext(ChatReferences);
  const reply = useContext(ReplyReferences);
  const references = useMemo(() => peers && referenceRenderer(peers, reply, submitted), [peers, reply, submitted]);
  useLayoutEffect(() => {
    target.current.replaceChildren();
    view.current = createMarkdownView(target.current, references);
  }, [references]);
  useLayoutEffect(() => {
    view.current.update(references?.prompt ?? text);
    references?.finishMessage(target.current);
    addCopyButtons(target.current);
  }, [text, references]);
  const replyId = isCompleted(receipt?.outcome) ? receipt.id : undefined;
  useLayoutEffect(() => {
    if (replyId) return registerReply(target.current, text);
  }, [replyId, text, references]);
  useLayoutEffect(() => {
    if (completed) return addTableControls(target.current);
  }, [completed, text, references]);
  return <div className={`message-content ${className}`} ref={target} onClick={handleClick}
    data-reply-id={replyId} tabIndex={replyId ? 0 : undefined} onKeyDown={replyId ? moveInReply : undefined}
    aria-description={replyId ? 'Select text with Shift and the arrow keys. Press Tab to quote it.' : undefined} />;
}
