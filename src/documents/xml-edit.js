// Changes to a few elements of an XML part, made in its text: everything
// between the changes stays exactly as it was. The parser (parseXml) says
// where each tag ends; an edit is { start, end, text } on the original text.
import { parseXml, bad } from "../ooxml-package.js";

// Walks a part. open(tag, span, stack) and close(tag, span, stack) get the
// tag's { start, end } in `xml`; stack holds the open elements (the frame
// objects open() returned, or {}), without the element itself. text(value,
// frame) gets the text inside the innermost element.
export function walkXml(xml, { open, text, close }, check, format) {
  const stack = [];
  // The parser reports the end. A "<" cannot stand inside a tag, so the
  // nearest one before is where the tag begins.
  const spanOf = (end) => {
    const start = xml.lastIndexOf("<", end - 1);
    if (start < 0 || xml[end - 1] !== ">") bad();
    return { start, end };
  };
  parseXml(xml, {
    open(tag, end) {
      const span = spanOf(end);
      const frame = open?.(tag, span, stack) ?? {};
      // The closing tag of <a/> is the tag itself.
      frame.span = span;
      frame.selfClosing = tag.isSelfClosing;
      stack.push(frame);
    },
    text(value) { if (stack.length) text?.(value, stack.at(-1)); },
    close(tag, end) {
      const frame = stack.pop();
      close?.(frame, frame.selfClosing ? frame.span : spanOf(end), stack);
    },
  }, check, format);
}

export function applyEdits(xml, edits) {
  const ordered = edits.map((edit, order) => ({ ...edit, order }))
    .sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const pieces = [];
  let at = 0;
  for (const { start, end, text } of ordered) {
    if (start < at || end < start) throw new Error("Two of the changes touch the same place. Make them in separate calls.");
    pieces.push(xml.slice(at, start), text);
    at = end;
  }
  pieces.push(xml.slice(at));
  return pieces.join("");
}

const ATTRIBUTE = /(\s+)([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g;

// An opening tag's text with one attribute set, or removed when value is
// null. value must already be safe inside double quotes.
export function withAttribute(tag, name, value) {
  let found = false;
  const changed = tag.replace(ATTRIBUTE, (whole, space, key) => {
    if (key !== name) return whole;
    found = true;
    return value === null ? "" : `${space}${key}="${value}"`;
  });
  if (found || value === null) return changed;
  return changed.replace(/\s*(\/?>)$/, (ending) => ` ${name}="${value}"${ending.trim()}`);
}

// "<a b='c'/>" as the opening tag "<a b='c'>".
export const asOpeningTag = (tag) => tag.replace(/\s*\/>$/, ">");

// The prefix a tag was written with, for elements added beside it.
export const prefixOf = (tag) => (tag.prefix ? `${tag.prefix}:` : "");
