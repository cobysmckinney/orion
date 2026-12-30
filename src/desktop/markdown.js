// A deliberately small, text-only Markdown renderer. No HTML, remote images,
// navigation or executable URLs from model output enter the DOM. Links are
// limited to http(s) and mailto addresses; the page opens them through the
// main process (window.orion.openExternal), never by navigating.

// The only link targets that become links; anything else stays text.
export function safeLinkUrl(value) {
  const text = String(value ?? '').trim();
  if (!/^(?:https?:\/\/|mailto:)/i.test(text) || text.length > 2048 || /[\s<>"'`\\]/.test(text)) return null;
  return text;
}

// The site of a web address ("example.com", without "www."), or '' when it
// has none (a mailto address, or not an address).
function siteOf(address) {
  try { return new URL(address).host.toLowerCase().replace(/^www\./, '').replace(/\.$/, ''); } catch { return ''; }
}

// What a link's tooltip says: where it really goes, whatever its text says.
export function linkDestination(href) {
  if (/^mailto:/i.test(href)) return `Email to ${href.slice(7).split('?')[0]}`;
  return `Opens ${siteOf(href) || href}`;
}

// A name without a scheme or "www." that still reads as a website: a host
// whose last label is two or more letters (any country or new ending). Names
// that end like a file ("notes.md", "Node.js") stay ordinary text.
const BARE_SITE = /^(?:[\p{L}\p{N}-]+\.)+(\p{L}{2,})(?::\d+)?(?:[/?#]|$)/u;
const FILE_ENDINGS = new Set(['md', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'json', 'txt', 'html', 'htm', 'css', 'csv',
  'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bat', 'cmd', 'exe', 'dll', 'msi', 'pdf', 'doc', 'docx',
  'xls', 'xlsx', 'ppt', 'pptx', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'zip', 'tar', 'gz', 'rs', 'go', 'java', 'rb', 'cs',
  'cpp', 'php', 'sql', 'lock', 'env', 'bak', 'tmp', 'mp3', 'mp4', 'wav', 'mov', 'jsonl', 'ipynb', 'vue']);

export const isFileEnding = extension => FILE_ENDINGS.has(extension);

export function isBareSite(text) {
  const match = BARE_SITE.exec(text);
  return Boolean(match) && !isFileEnding(match[1].toLowerCase());
}

// Text as it is seen: compatibility forms folded ("paypal\uff0ecom"), invisible
// characters removed ("pay\u00adpal", "paypal\u200b.com") and ideographic full
// stops read as dots ("paypal\u3002com").
function visibleText(label) {
  return String(label).normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/[\u3002\uff61]/g, '.');
}

// The site one word of a link's text names, or '' when the word is not an
// address. Punctuation and emphasis around it ("paypal.com.", "**paypal.com**",
// "(www.paypal.com)") do not hide the address.
function siteOfWord(word) {
  let end = word.length;
  while (end > 0 && !/[\p{L}\p{N}/]/u.test(word[end - 1])) end--;
  const text = word.slice(0, end).replace(/^[^\p{L}\p{N}]+/u, '');
  if (/^https?:\/\//i.test(text)) return siteOf(text);
  return /^www\./i.test(text) || isBareSite(text) ? siteOf(`https://${text}`) : '';
}

// Every site a link's text names, in order, anywhere in the text
// ("Log in at paypal.com" names paypal.com).
function sitesNamedBy(label) {
  return visibleText(label).split(/\s+/).map(siteOfWord).filter(Boolean);
}

// Whether a link's text names a site other than the one the link opens. A
// page under the named site ("example.com" opening docs.example.com) is that
// site.
export function namesAnotherSite(label, href) {
  const site = siteOf(href);
  return sitesNamedBy(label).some((named) => site !== named && !site.endsWith(`.${named}`));
}

function anchor(text, href) {
  const element = document.createElement('a');
  element.setAttribute('href', href);
  element.setAttribute('rel', 'noopener noreferrer');
  element.setAttribute('title', linkDestination(href));
  element.textContent = text;
  return element;
}

// Text that names a different site than the link opens stays text, and the
// real address follows it as the link: "paypal.com (https://other.example/)".
function link(parent, label, url) {
  const href = safeLinkUrl(url);
  if (!href) { parent.append(document.createTextNode(label)); return; }
  if (!namesAnotherSite(label, href)) { parent.append(anchor(label, href)); return; }
  parent.append(document.createTextNode(`${label} (`), anchor(href, href), document.createTextNode(')'));
}

// Emphasis hugs its text ("*word*"), so a lone asterisk stays an asterisk
// ("*.js and *.ts", "2 * 3 * 4"). A bare URL may contain balanced
// parentheses (https://en.wikipedia.org/wiki/Foo_(bar)).
const INLINE = /(`[^`\n]+`|\*\*(?=\S)[^*\n]+(?<=\S)\*\*|\*(?=\S)[^*\n]+(?<=\S)\*|\[[^\]\n]{1,500}\]\((?:[^()\s]|\([^()\s]*\))+\)|https?:\/\/(?:[^\s<>()`]|\([^\s<>()`]*\))*(?:[^\s<>()`.,;:!?'"*]|\([^\s<>()`]*\)))/g;
function inline(parent, text, references, offset) {
  // Keep source positions through table escapes, emphasis and links.
  // Only unescape a table's literal pipes when emitting the visible text.
  const table = parent.tagName === 'TH' || parent.tagName === 'TD';
  const display = value => table ? value.replace(/\\\|/g, '|') : value;
  const renderText = references?.inline?.(text, offset);
  const plain = (node, from, to) => {
    const value = text.slice(from, to);
    const append = part => node.append(document.createTextNode(display(part)));
    if (value && !renderText?.(node, value, from, append)) append(value);
  };
  let start = 0;
  for (const match of text.matchAll(INLINE)) {
    plain(parent, start, match.index);
    const token = match[0];
    start = match.index + token.length;
    if (token[0] === '[') {
      const split = token.indexOf('](');
      const label = display(token.slice(1, split)), url = display(token.slice(split + 2, -1));
      if (!references?.localLink(parent, label, url)) link(parent, label, url);
      continue;
    }
    if (/^https?:/i.test(token)) { link(parent, display(token), display(token)); continue; }
    const marker = token.startsWith('**') ? 2 : 1;
    const element = document.createElement(token[0] === '`' ? 'code' : marker === 2 ? 'strong' : 'em');
    if (token[0] === '`') element.textContent = display(token.slice(1, -1));
    else plain(element, match.index + marker, start - marker);
    parent.append(element);
  }
  plain(parent, start, text.length);
}
// Use the same delimiters as the composer. A shorter or different marker
// inside a fence is code, so references in it stay literal.
const fenceMarker = line => /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
// Pipe tables: a header row, a separator row, then body rows.
const TABLE_ROW = /^\s*\|.*\|\s*$/;
// A separator row ("| :--- | ---: |"): each cell is three or more dashes with
// optional colons. Checked cell by cell, so a long line that is almost a
// separator costs one pass, not a regex backtracking through its whitespace
// on every streamed token.
const SEPARATOR_CELL = /^:?-{3,}:?$/;
function isTableSeparator(line) {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.every((cell) => SEPARATOR_CELL.test(cell.trim()));
}
const MAX_TABLE_COLUMNS = 40;

function tableCells(line, offset = 0) {
  let start = offset + line.indexOf('|') + 1;
  return line.trim().slice(1, -1).split(/(?<!\\)\|/).slice(0, MAX_TABLE_COLUMNS).map(raw => {
    const text = raw.trim();
    const cell = { text, offset: start + raw.indexOf(text) };
    start += raw.length + 1;
    return cell;
  });
}

function tableAlignments(separator) {
  return tableCells(separator).map(({ text }) => text.startsWith(':') && text.endsWith(':') ? 'center' : text.endsWith(':') ? 'right' : text.startsWith(':') ? 'left' : '');
}

function tableRow(section, cells, tag, alignments, columns, references) {
  const row = document.createElement('tr');
  for (let index = 0; index < columns; index++) {
    const cell = document.createElement(tag);
    if (alignments[index]) cell.setAttribute('align', alignments[index]);
    if (cells[index]) inline(cell, cells[index].text, references, cells[index].offset);
    row.append(cell);
  }
  section.append(row);
  return row;
}

function createTable(header, separator, references, offset) {
  const wrapper = document.createElement('div');
  wrapper.className = 'table-wrap';
  const table = document.createElement('table');
  const head = document.createElement('thead');
  const body = document.createElement('tbody');
  const headings = tableCells(header, offset);
  const alignments = tableAlignments(separator);
  tableRow(head, headings, 'th', alignments, headings.length, references);
  table.append(head, body);
  wrapper.append(table);
  return { element: wrapper, addRow: (line, from) => tableRow(body, tableCells(line, from), 'td', alignments, headings.length, references) };
}

function renderFragment(text, references, offset = 0) {
  const fragment = document.createDocumentFragment();
  let code = null, fence = '', list = null, paragraph = null, table = null;
  // CRLF text (a notebook or report written on Windows) has the same lines.
  const lines = String(text).split('\n');
  for (let index = 0; index < lines.length; index++) {
    const from = offset;
    const line = lines[index].replace(/\r$/, '');
    offset += lines[index].length + 1;
    const marker = fenceMarker(line);
    if (marker && (!code || marker.startsWith(fence))) {
      paragraph = list = table = null;
      if (code) { code = null; continue; }
      fence = marker;
      const pre = document.createElement('pre'); code = document.createElement('code'); pre.append(code); fragment.append(pre); continue;
    }
    if (code) { code.append(document.createTextNode(line + '\n')); continue; }
    if (table && TABLE_ROW.test(line)) { table.addRow(line, from); continue; }
    table = null;
    if (TABLE_ROW.test(line) && isTableSeparator(lines[index + 1] ?? '')) {
      paragraph = list = null;
      table = createTable(line, lines[index + 1], references, from);
      fragment.append(table.element);
      offset += lines[++index].length + 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const item = /^\s*(?:([-*+])|(\d{1,9})\.)\s+(.+)$/.exec(line);
    if (heading) {
      paragraph = list = null;
      const node = document.createElement(`h${Math.min(heading[1].length + 1, 4)}`);
      inline(node, heading[2], references, from + line.length - heading[2].length);
      fragment.append(node);
    } else if (item) {
      paragraph = null;
      const tag = item[1] ? 'UL' : 'OL';
      if (!list || list.tagName !== tag) {
        list = document.createElement(tag);
        // A blank line or a nested bullet ends a list, so numbered steps
        // written apart continue from their own number, not from 1 again.
        if (item[2] && Number(item[2]) !== 1) list.setAttribute('start', String(Number(item[2])));
        fragment.append(list);
      }
      const li = document.createElement('li');
      inline(li, item[3], references, from + line.length - item[3].length);
      list.append(li);
    } else if (!line.trim()) { paragraph = list = null; }
    else {
      list = null;
      if (!paragraph) { paragraph = document.createElement('p'); fragment.append(paragraph); }
      else paragraph.append(document.createTextNode('\n'));
      inline(paragraph, line, references, from);
    }
  }
  return fragment;
}

export function renderMarkdown(target, text) {
  target.replaceChildren(renderFragment(text));
}

// A streamed message only grows; any other text is a replacement, even one of
// the same length that differs only in a block already rendered. The check
// is exact and runs on every token, so it is one equality test of two flat
// strings: measured on a 500,000-character reply it costs the same as
// comparing only the last 256 characters did, while startsWith(previous),
// which walks the characters one by one, tripled the time of the stream.
function extendsText(text, previous) {
  return text.length >= previous.length && text.slice(0, previous.length) === previous;
}

// Streaming view: finished blocks are rendered once and kept; only the text
// after the last stable point is rebuilt on each update. Blank lines, fences
// and confirmed table headers reset paragraph and list state. Inside a fence
// or table each complete line appends to the same element.
export function createMarkdownView(target, references) {
  let previous = '', stableLength = 0, lineStart = 0, openCode = null, fence = '', tailNodes = [];
  let possibleHeader = null, openTable = null;
  const reset = () => {
    target.replaceChildren();
    stableLength = lineStart = 0;
    openCode = possibleHeader = openTable = null;
    tailNodes = [];
  };
  const commitThrough = (text, end) => {
    if (end > stableLength) target.append(renderFragment(text.slice(stableLength, end), references, stableLength));
    stableLength = end;
  };
  // Consumes complete lines not yet seen.
  const consumeLines = (text) => {
    for (let newline = text.indexOf('\n', lineStart); newline !== -1; newline = text.indexOf('\n', lineStart)) {
      const line = text.slice(lineStart, newline).replace(/\r$/, ''), next = newline + 1;
      const marker = fenceMarker(line);
      const row = !openCode && TABLE_ROW.test(line);
      if (!row) openTable = null;
      if (openCode) {
        if (marker?.startsWith(fence)) openCode = null;
        else openCode.append(document.createTextNode(line + '\n'));
        stableLength = next;
      } else if (marker) {
        commitThrough(text, lineStart);
        fence = marker;
        const pre = document.createElement('pre');
        openCode = document.createElement('code');
        pre.append(openCode); target.append(pre);
        stableLength = next;
      } else if (openTable) {
        openTable.addRow(line, lineStart);
        stableLength = next;
      } else if (possibleHeader && isTableSeparator(line)) {
        commitThrough(text, possibleHeader.from);
        openTable = createTable(possibleHeader.line, line, references, possibleHeader.from);
        target.append(openTable.element);
        stableLength = next;
      } else if (!line.trim()) commitThrough(text, next);
      possibleHeader = row && !openTable ? { line, from: lineStart } : null;
      lineStart = next;
    }
  };
  const renderTail = (text) => {
    const tail = text.slice(stableLength);
    // The last line can still switch between a row and ordinary text as
    // more cells arrive. Only a complete non-row closes the table.
    if (openTable && TABLE_ROW.test(tail)) {
      tailNodes = [openTable.addRow(tail, stableLength)];
    } else if (!openCode) {
      const fragment = renderFragment(tail, references, stableLength);
      tailNodes = [...fragment.childNodes];
      target.append(fragment);
    } else if (!fenceMarker(tail)?.startsWith(fence)) {
      // The unfinished last line of an open fence.
      const node = document.createTextNode(tail + '\n');
      tailNodes = [node];
      openCode.append(node);
    } else tailNodes = [];
  };
  return {
    update(text) {
      text = String(text);
      if (!extendsText(text, previous)) reset();
      previous = text;
      for (const node of tailNodes) node.remove();
      tailNodes = [];
      consumeLines(text);
      renderTail(text);
    },
  };
}
