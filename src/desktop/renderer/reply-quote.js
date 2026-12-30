// The original order of the rendered blocks matters. In particular, two
// links can have precisely the same label, and table rows can move.
import { MAX_REPLY_QUOTE } from '../ipc/contract.js';

const replies = new WeakMap();
const changed = 'The quoted reply is no longer here. Remove the quote or select the passage again.';

export function registerReply(root, text) {
  const blocks = root.querySelectorAll('p, h2, h3, h4, li, pre > code, th, td');
  replies.set(root, { source: text.trim(), blocks });
  return () => replies.delete(root);
}

// Use the text nodes in the same order as renderedMarkdown in the host.
// Paragraphs and rows are separated by newlines, cells by tabs. A chip's
// copy feedback and a code block's Copy button are never part of the text.
function passageMap({ blocks }) {
  const parts = [];
  let text = '', previous;
  for (const block of blocks) {
    if (block.tagName === 'CODE' && !block.childNodes.length) continue;
    if (previous) text += block.parentElement === previous.parentElement && block.parentElement.tagName === 'TR' ? '\t' : '\n';
    previous = block;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest('[data-reply-control]')) continue;
      const chip = node.parentElement.closest('.reference-chip');
      const value = chip?.dataset.quoteText ?? node.parentElement.closest('.compact-path')?.dataset.raw ?? node.data;
      parts.push({ node, start: text.length, end: text.length + value.length, value });
      text += value;
    }
    if (block.tagName === 'CODE') text = text.replace(/\n$/, '');
  }
  return { text, parts };
}

export function selectedPassage() {
  const selection = getSelection();
  if (selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const root = (node.parentElement && node.nodeType === Node.TEXT_NODE ? node.parentElement : node)
    .closest?.('#messages [data-reply-id]');
  if (!root || !replies.has(root)) return;
  return { root, range: range.cloneRange() };
}

async function digest(source) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

// A selection crossing reordered rows could include different text in the
// original reply. Never silently substitute those intervening cells.
function inSourceOrder(parts, selected) {
  return selected.length && parts.indexOf(selected.at(-1)) - parts.indexOf(selected[0]) + 1 === selected.length &&
    selected.every((part, i) => part.value === part.node.data &&
      (!i || selected[i - 1].node.compareDocumentPosition(part.node) & Node.DOCUMENT_POSITION_FOLLOWING));
}

export async function readPassage({ root, range }, conversationId) {
  const reply = replies.get(root);
  if (!reply || !root.isConnected) throw new Error(changed);
  const map = passageMap(reply);
  const selected = map.parts.filter(part => range.intersectsNode(part.node));
  const first = selected[0], last = selected.at(-1);
  if (selected.some(part => part.node.parentElement.closest('.compact-path'))) {
    throw new Error('Expand paths before quoting this passage.');
  }
  if (!first || !inSourceOrder(map.parts, selected)) {
    throw new Error('Select one continuous passage in the original reply order.');
  }
  let start = first.start + (first.node === range.startContainer ? range.startOffset : 0);
  const end = last.node === range.endContainer ? last.start + range.endOffset : last.end;
  const raw = map.text.slice(start, end);
  const text = raw.trim();
  if (!text || !text.isWellFormed()) throw new Error('Select some text from this reply.');
  if (text.length > MAX_REPLY_QUOTE) throw new Error('Select a shorter passage, up to 4,000 characters.');
  start += raw.length - raw.trimStart().length;
  const hash = await digest(reply.source);
  if (!root.isConnected || replies.get(root) !== reply) throw new Error(changed);
  return { conversationId, replyId: root.dataset.replyId, digest: hash, start, text };
}

export async function showPassage(quote) {
  const root = document.querySelector('#messages [data-reply-id="' + CSS.escape(quote.replyId) + '"]');
  const reply = replies.get(root);
  if (!reply || await digest(reply.source) !== quote.digest || replies.get(root) !== reply) throw new Error(changed);
  const { text, parts } = passageMap(reply);
  const end = quote.start + quote.text.length;
  const first = parts.find(part => part.end > quote.start);
  const last = parts.find(part => part.end >= end);
  if (!first || !last || text.slice(quote.start, end) !== quote.text) throw new Error(changed);
  if (parts.some(part => part.end > quote.start && part.start < end && part.node.parentElement.closest('.compact-path'))) {
    throw new Error('Expand paths before returning to this passage.');
  }
  if (first.value !== first.node.data || last.value !== last.node.data) throw new Error(changed);
  const range = new Range();
  range.setStart(first.node, quote.start - first.start);
  range.setEnd(last.node, end - last.start);
  if (range.collapsed || !inSourceOrder(parts, parts.filter(part => range.intersectsNode(part.node)))) {
    throw new Error('Restore the original row order before returning to this passage.');
  }
  root.focus({ preventScroll: true });
  showRange(range);
}

function showRange(range) {
  const selection = getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  const scroller = range.startContainer.parentElement.closest('#conversation');
  const rect = range.getBoundingClientRect();
  if (scroller && rect.height) {
    scroller.scrollTop += rect.top - scroller.getBoundingClientRect().top - (scroller.clientHeight - rect.height) / 2;
  } else range.startContainer.parentElement.scrollIntoView({ block: 'center' });
}

// A focused answer supports ordinary caret navigation without making the
// answer editable. Leave links, Copy and other controls their normal keys.
export function moveInReply(event) {
  if (event.target !== event.currentTarget || event.metaKey || event.altKey) return;
  const key = event.key;
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  event.preventDefault();
  const selection = getSelection();
  if (!event.currentTarget.contains(selection.focusNode)) {
    const first = replies.get(event.currentTarget)?.blocks[0];
    if (!first) return;
    selection.collapse(first, 0);
  }
  const step = key === 'Home' || key === 'End' ? 'lineboundary' : key === 'ArrowUp' || key === 'ArrowDown' ? 'line' :
    event.ctrlKey ? 'word' : 'character';
  selection.modify(event.shiftKey ? 'extend' : 'move', ['Home', 'ArrowLeft', 'ArrowUp'].includes(key) ? 'backward' : 'forward', step);
}
