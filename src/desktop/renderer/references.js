// Inline references are a view of the original text. Offsets, selections,
// drafts and the message sent to the agent all use the same UTF-16 string.
import { isBareSite, isFileEnding } from '../markdown.js';

const ROOT = /^(?:[a-z]:[\\/]|\\\\[^\\]|~[\\/]|\.\.?[\\/]|\/[^/\s]+\/)/i;
const FILE = /\.([a-z][a-z0-9]{0,10})(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/i;
// Extra document types for local references only. Keep Markdown's checks
// for misleading web link labels independent of this list.
const DOCUMENTS = new Set(['ckl', 'cklb', 'docm', 'xlsm', 'pptm', 'ps1', 'psm1', 'rtf', 'odt', 'ods', 'eml', 'msg', 'ics', 'tif', 'tiff', 'heic', 'mdx', 'swift']);
const QUOTES = { '"': '"', "'": "'", '“': '”', '‘': '’' };

function pathKind(path) {
  if (!path || /[<>|?*\x00-\x1f]/.test(path)) return;
  if (ROOT.test(path)) return FILE.test(path) ? 'file' : 'folder';
  // A familiar file name or a relative path. Never pick a word out of a
  // URL, an address or an arbitrary dotted host name.
  if (path.includes('/') && isBareSite(path)) return;
  if (/^[\p{L}\p{M}\p{N}._~-]+(?:[\\/][\p{L}\p{M}\p{N}._~-]+)+[\\/]$/u.test(path)) return 'folder';
  const ending = FILE.exec(path)?.[1].toLowerCase();
  if (!isFileEnding(ending) && !DOCUMENTS.has(ending)) return;
  if (/^\/?[\p{L}\p{M}\p{N}._~ -]+(?:[\\/][\p{L}\p{M}\p{N}._~ -]+)*(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/u.test(path)) return 'file';
}

// Resolve the ambiguous words inside unquoted names, such as "Sales and
// Support" or "Plan for 2026.xlsx". After an existing multiword name, a
// complete relative path is much more likely to be a separate reference.
function joinsName(before, word, after, separator) {
  if (!/^(and|or|for|in|on|to|with|from)$/i.test(word)) return false;
  const next = after.trimStart().split(/\s/, 1)[0].replace(/[.:’”)}\]]+$/, '');
  if (!next || next.includes('/') && isBareSite(next)) return false;
  const name = before.slice(before.lastIndexOf(separator) + 1);
  if (next.includes(separator)) return !name.includes(' ') || !pathKind(next);
  if (/[\\/]/.test(next)) return false;
  if (pathKind(next) && /^(and|or)$/i.test(word)) return false;
  if (/^(and|or|for|in|on|to)$/i.test(word) && /^[\p{Lu}\p{Lt}\p{Lo}\p{N}]/u.test(next)) return true;
  return /^(with|from|for)$/i.test(word) && !/[\\/]/.test(after) && FILE.test(after.trimEnd());
}

// Find the title in the last component before any continuing prose. A
// trailing lowercase word can finish a name like "shared files". Be more
// conservative when a separate path or filename follows that word.
function folderPrefix(path, beforeReference = false) {
  const last = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1;
  const leaf = path.slice(last);
  const title = leaf.match(/^\S+(?: +(?:(?:[-–—]|and|of|for|in|on|to|or) +)?(?:[\p{Lu}\p{Lt}\p{Lo}\p{N}]\S*|\([^\s()]+\)))*/u)?.[0] ?? '';
  const tail = leaf.slice(title.length);
  if (/^ +[-–—]$/.test(tail) || !beforeReference && /^ +\p{Ll}[\p{L}\p{M}\p{N}_-]*$/u.test(tail)) return path;
  return path.slice(0, last + title.length);
}

// A pasted path can have spaces in any component. Quotes give an exact
// boundary even for unusual names.
function unquotedPath(source) {
  const part = source.split(/[\r\n\t<>"\x60|?*!,;]| +(?=(?:[a-z]:[\\/]|\.{1,2}[\\/]|[\\/@~]|\w+:\/\/))/i, 1)[0];
  const separator = part.match(/[\\/]/)[0];
  const otherSeparator = separator === '\\' ? '/' : '\\';
  let end = 0;
  for (const word of part.matchAll(/\S+/g)) {
    const token = word[0].replace(/[.:’”]+$/, '').replace(/(?<!\([^()]*)\)$|[}\]]+$/, '');
    // An independently recognizable path must not turn intervening prose
    // ("before opening docs\readme.md") into part of a directory name.
    if (word.index && pathKind(token)) {
      const prefix = folderPrefix(part.slice(0, end), true);
      if (prefix.length < end || token.includes(otherSeparator)) return prefix;
    }
    if (/^(and|or|then|with|please|from|to|in|for|on|is|using|now|later|today|asap|plus|compared|versus|vs)$/i.test(token)) {
      if (!joinsName(part.slice(0, end), token, part.slice(word.index + token.length), separator)) break;
      continue;
    }
    end = word.index + token.length;
    if (FILE.test(token) || token !== word[0]) break;
  }
  const candidate = part.slice(0, end);
  return FILE.test(candidate) ? candidate : folderPrefix(candidate);
}

function fileAt(line, start, names) {
  const source = line.slice(start, start + 4096);
  // The turn knows where a multiword file name starts, even without
  // quotes. The longest name wins. A later lookup still requires a unique ID.
  const exact = names?.find(name => source.startsWith(name) && /^(?:$|[\s,;!?)\]]|\.(?:\s|$))/.test(source.slice(name.length)));
  if (exact) return { start, end: start + exact.length, kind: 'file', value: exact };
  const close = QUOTES[source[0]];
  let path, length;
  if (close) {
    const last = source.indexOf(close, 1);
    if (last < 2) return;
    path = source.slice(1, last);
    length = last + 1;
  } else {
    path = ROOT.test(source) ? unquotedPath(source) : source.match(/^\S+/)[0].replace(/[.,;:!?)}\]’”'"]+$/, '');
    length = path.length;
  }
  const kind = pathKind(path);
  if (!kind || length === 4096) return;
  return { start, end: start + length, kind, value: path };
}

// Markdown splits a line into separate runs of plain and emphasized text.
// Each bot's tokens are in source order. Find the first one in this run
// without rescanning earlier mentions for every change of formatting.
function firstToken(tokens, from) {
  let low = 0, high = tokens.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (tokens[middle].start < from) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Repetitions of the same path can keep their short label. For distinct
// paths, try the parent directory, then the full path if still ambiguous.
function qualifyDuplicates(ranges, qualify) {
  const seen = new Map();
  for (const { kind, label, value } of ranges) {
    if (kind === 'mention') continue;
    if (!seen.has(label)) seen.set(label, value);
    else if (seen.get(label) !== value) seen.set(label, null);
  }
  for (const range of ranges) {
    if (range.kind !== 'mention' && seen.get(range.label) === null) range.label = qualify(range.value);
  }
}

export function qualifyPaths(ranges) {
  for (const range of ranges) {
    if (range.kind === 'mention') continue;
    const path = range.value;
    const root = /^(?:[a-z]:|\.{1,2}|~)[\\/]$/i.test(path);
    range.label = root ? path : path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  }
  if (ranges.length < 2) return;
  qualifyDuplicates(ranges, path => path.split(/[\\/]/).filter(Boolean).slice(-2).join(path.includes('\\') ? '\\' : '/'));
  qualifyDuplicates(ranges, path => path);
}

// Only the invitation parser gets to decide which @words name a bot.
// Formatting never invents recipients, or hides one inside a path.
export function referenceRanges(text, invited = [], files, from = 0) {
  const ranges = [];
  for (const { tokens } of invited) {
    for (let i = from ? firstToken(tokens, from) : 0; i < tokens.length; i++) {
      const start = tokens[i].start - from, end = tokens[i].end - from;
      if (end > text.length) break;
      const value = text.slice(start, end);
      ranges.push({ start, end, kind: 'mention', label: value, value });
    }
  }
  if (/[\\/.]/.test(text)) {
    const names = files?.map(file => file.name).filter(name => FILE.test(name) && !/[\\/]/.test(name)).sort((a, b) => b.length - a.length);
    let offset = 0, fence = '';
    for (const line of text.split('\n')) {
      const marker = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = '';
      } else if (!fence && !/^\s*>/.test(line)) {
        const starts = /(\x60+)|(?<![^\s(\["'“‘])\S/gu;
        let ticks = '', match;
        while ((match = starts.exec(line))) {
          if (match[1]) {
            if (!ticks || ticks === match[1]) ticks = ticks ? '' : match[1];
            continue;
          }
          const file = !ticks && fileAt(line, match.index, names);
          if (file) {
            ranges.push({ ...file, start: offset + file.start, end: offset + file.end });
            starts.lastIndex = file.end;
          }
        }
      }
      offset += line.length + 1;
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  const visible = ranges.filter((item, index) => item.kind === 'mention' || !(ranges[index + 1]?.start < item.end));
  qualifyPaths(visible);
  return visible;
}

// A path can help delimit adjacent prose, but it carries no file identity.
// Only include unverified paths when preparing an explicit display choice.
// A bare filename (even a quoted one) is never a candidate for shortening.
export function chipRanges(text, invited, files, from, { includePaths = false } = {}) {
  return referenceRanges(text, invited, files, from).filter(range =>
    range.kind === 'mention' || replyFileId(range, files) || includePaths && /[\\/]/.test(range.value));
}

// In a reply, only a file the main process recorded for that exact turn
// can be revealed. Never send a path parsed from a message to the system.
export function replyFileId(reference, files) {
  if (!files?.length || reference.kind !== 'file') return;
  const matches = files.filter(({ name, folder }) => {
    if (reference.value === name) return true;
    if (!folder) return false;
    const path = folder.replace(/[\\/]$/, '') + '/' + name;
    return reference.value.replaceAll('\\', '/') === path.replaceAll('\\', '/');
  });
  if (matches.length === 1) return matches[0].id;
}
