// Reads an email written as MIME (what Graph takes base64 encoded for a send,
// a reply, a forward or a draft) into the shape of a Graph message, so an
// approval shows it like any other (src/graph/approval.js).
//
// This is not a general mail parser. Exchange parses the message again after
// the user approved it, so anything two parsers could read differently
// (mixed line endings, address groups, comments, a repeated Subject, an
// unknown charset) is refused, never guessed at. Repeated To, Cc and Bcc
// headers are all listed. Throws an Error that says what could not be read.
const MAX_DEPTH = 10;
// Content-Type and Content-Disposition, unfolded: room for a long file name.
const MAX_CONTENT_HEADER_CHARS = 4_000;
const fail = (what) => { throw new Error(`its MIME ${what}`); };

// Strictly base64, with line breaks allowed; null for anything else.
export function strictBase64(text) {
  const compact = text.replace(/[\r\n\t ]+/g, "");
  if (!compact || compact.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  const bytes = Buffer.from(compact, "base64");
  return bytes.toString("base64") === compact ? bytes : null;
}

function decodeCharset(bytes, charset) {
  try { return new TextDecoder(charset, { fatal: true }).decode(bytes); } catch { return fail("has text in a character set Gizmo cannot read"); }
}

// The message is handled as latin1 text, one character per byte.
const bytesOf = (text) => Buffer.from(text, "latin1");

// { headers: [{ name, value }], body }. A part may have no headers; a
// message must. One kind of line ending has to be used throughout the
// headers, or another reader could find a different header in them.
function splitHeaders(text, { part = false } = {}) {
  const newline = /^[^\r\n]*(\r\n|\n)/.exec(text)?.[1];
  if (!newline) fail("has no headers");
  if (text.startsWith(newline)) return part ? { headers: [], body: text.slice(newline.length) } : fail("has no headers");
  const end = text.indexOf(newline + newline);
  if (end < 0) fail("has no blank line after its headers");
  const headers = [];
  for (const line of text.slice(0, end).split(newline)) {
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(line)) fail("has a control character or a stray line break in its headers");
    if (/^[ \t]/.test(line)) {
      if (!headers.length || !line.trim()) fail("has a header line Gizmo cannot read");
      headers.at(-1).value += line;
      continue;
    }
    const field = /^([!-9;-~]+):(.*)$/.exec(line);
    if (!field) fail("has a header line Gizmo cannot read");
    headers.push({ name: field[1].toLowerCase(), value: field[2] });
  }
  for (const header of headers) header.value = decodeCharset(bytesOf(header.value), "utf-8").trim();
  return { headers, body: text.slice(end + newline.length * 2) };
}

function only(headers, name) {
  const found = headers.filter((header) => header.name === name);
  if (found.length > 1) fail(`names ${name} more than once`);
  return found[0]?.value;
}

// --- Encoded words: =?utf-8?B?…?= -------------------------------------------

const quotedBytes = (text) => bytesOf(text.replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))));

function decodeRun(run) {
  const words = [];
  for (const [, label, encoding, text] of run.matchAll(/=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi)) {
    const charset = label.split("*")[0].toLowerCase();
    const bytes = encoding.toLowerCase() === "q" ? quotedBytes(text.replace(/_/g, " "))
      : text ? strictBase64(text) ?? fail("has an encoded word Gizmo cannot read") : Buffer.alloc(0);
    // A character may be split between two words of the same charset.
    if (words.at(-1)?.charset === charset) words.at(-1).bytes = Buffer.concat([words.at(-1).bytes, bytes]);
    else words.push({ charset, bytes });
  }
  return words.map(({ charset, bytes }) => decodeCharset(bytes, charset)).join("");
}

function decodeWords(text) {
  return text.replace(/\?=\s+(?==\?[^?\s]+\?[bq]\?)/gi, "?=").replace(/(?:=\?[^?\s]+\?[bq]\?[^?\s]*\?=)+/gi, decodeRun);
}

// --- Addresses ----------------------------------------------------------------

// One "Name <address>" or bare address, up to the comma after it. Groups,
// comments, routes and semicolons are not matched, so they are refused.
const MAILBOX = /(?:((?:"(?:[^"\\]|\\.)*"|[^"<>(),:;@\\])*)<\s*([^\s<>]+)\s*>|([^\s"<>(),:;\\]+))\s*(?:,|$)/y;
const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

function addresses(value) {
  const found = [];
  let at = 0;
  while (at < value.length) {
    const empty = /[\s,]+/y;
    empty.lastIndex = at;
    if (empty.test(value)) { at = empty.lastIndex; continue; }
    MAILBOX.lastIndex = at;
    const match = MAILBOX.exec(value);
    const address = match?.[2] ?? match?.[3];
    if (!address || !ADDRESS.test(address) || address.includes("=?")) fail("has an address Gizmo cannot read");
    const name = decodeWords((match[1] ?? "").replace(/"((?:[^"\\]|\\.)*)"/g, (_, inner) => inner.replace(/\\(.)/g, "$1")).trim());
    found.push({ emailAddress: { address, ...(name ? { name } : {}) } });
    at = MAILBOX.lastIndex;
  }
  return found;
}

const addressesIn = (headers, name) => headers.filter((header) => header.name === name).flatMap((header) => addresses(header.value));

// --- Parts --------------------------------------------------------------------

// "type; name=value; …": { type, params }, names in lower case.
function parameters(value) {
  if (value.length > MAX_CONTENT_HEADER_CHARS) fail("has a content header that is too long");
  const type = /^\s*([^\s;"]+)\s*(?=;|$)/.exec(value);
  if (!type) fail("has a content header Gizmo cannot read");
  const params = new Map();
  // The space after a value belongs to it, so no two parts of the pattern
  // compete for the same run of spaces.
  const param = /;\s*(?:([^\s=;"]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;"]+))\s*)?(?=;|$)/y;
  param.lastIndex = type[0].length;
  while (param.lastIndex < value.length) {
    const match = param.exec(value);
    if (!match) fail("has a content header Gizmo cannot read");
    if (!match[1]) continue;
    const name = match[1].toLowerCase();
    // "boundary*0" and "boundary*" write the same setting another way.
    if (/^(?:boundary|charset)\*/.test(name)) fail("has a character set or boundary Gizmo cannot read");
    if (params.has(name)) fail(`names ${name} more than once`);
    params.set(name, match[2]?.replace(/\\(.)/g, "$1") ?? match[3]);
  }
  return { type: type[1].toLowerCase(), params };
}

// Between the "--boundary" lines. What comes before the first and after the
// closing one is not shown by mail programs.
function splitParts(body, boundary) {
  if (!boundary || !/^[ -~]{1,70}$/.test(boundary)) fail("has parts without a boundary");
  const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = [];
  let from = -1;
  for (const mark of body.matchAll(new RegExp(`(?:^|\\r?\\n)--${escaped}(--)?[ \\t]*(?=\\r?\\n|$)`, "g"))) {
    if (from >= 0) parts.push(body.slice(from, mark.index).replace(/^\r?\n/, ""));
    if (mark[1]) return parts.length ? parts : fail("has no parts");
    from = mark.index + mark[0].length;
  }
  return fail("has parts that do not end");
}

function decodeTransfer(body, encoding) {
  if (["7bit", "8bit", "binary"].includes(encoding)) return bytesOf(body);
  if (encoding === "quoted-printable") return quotedBytes(body.replace(/=[ \t]*\r?\n/g, ""));
  if (encoding !== "base64") fail("has a part in an encoding Gizmo cannot read");
  return body.trim() ? strictBase64(body) ?? fail("has a part whose base64 Gizmo cannot read") : Buffer.alloc(0);
}

function attachmentOf({ type, params }, disposition, body, encoding) {
  const extended = /^utf-8'[^']*'(.*)$/i.exec(disposition.params.get("filename*") ?? params.get("name*") ?? "");
  // "filename*0", "filename*1": a name in pieces, which Gizmo does not join.
  const pieces = [...disposition.params.keys(), ...params.keys()].some((key) => /^(?:file)?name\*\d/.test(key));
  let name = pieces ? "(a name Gizmo cannot read)" : disposition.params.get("filename") ?? params.get("name");
  if (extended && !pieces) { try { name = decodeURIComponent(extended[1]); } catch { /* the plain name */ } }
  return { name: name ? decodeWords(name) : `(unnamed ${type})`, size: encoding === "base64" ? Math.floor(body.replace(/\s+/g, "").length * 3 / 4) : body.length };
}

function readPart({ headers, body }, found, depth = 0) {
  const content = parameters(only(headers, "content-type") || "text/plain");
  const encoding = (only(headers, "content-transfer-encoding") || "7bit").toLowerCase();
  const disposition = parameters(only(headers, "content-disposition") || "inline");
  if (content.type.startsWith("multipart/")) {
    if (depth >= MAX_DEPTH) fail("has too many nested parts");
    if (!["7bit", "8bit", "binary"].includes(encoding)) fail("has parts in an encoding Gizmo cannot read");
    for (const part of splitParts(body, content.params.get("boundary"))) readPart(splitHeaders(part, { part: true }), found, depth + 1);
    return;
  }
  const named = [...disposition.params.keys(), ...content.params.keys()].some((name) => /^(?:file)?name(?:\*|$)/.test(name));
  const text = { "text/plain": found.plain, "text/html": found.html }[content.type];
  if (!text || named || disposition.type !== "inline") found.attachments.push(attachmentOf(content, disposition, body, encoding));
  else text.push(decodeCharset(decodeTransfer(body, encoding), content.params.get("charset") ?? "utf-8"));
}

// The message as Graph would describe it. `plainText` is the plain version
// of a message that also has an HTML one, which is what most people see;
// `receiptsTo` is where the people it reaches are asked to send receipts.
export function readMimeMessage(bytes) {
  const top = splitHeaders(bytes.toString("latin1"));
  if (top.headers.some(({ name }) => name.startsWith("resent-") || name === "apparently-to")) fail("names recipients in Resent or Apparently-To headers");
  const found = { plain: [], html: [], attachments: [] };
  readPart(top, found);
  const from = addresses(only(top.headers, "from") ?? "");
  const sender = addresses(only(top.headers, "sender") ?? "");
  if (from.length > 1 || sender.length > 1) fail("names more than one sender");
  return {
    ...(from.length ? { from: from[0] } : {}), ...(sender.length ? { sender: sender[0] } : {}),
    receiptsTo: ["disposition-notification-to", "return-receipt-to"].flatMap((name) => addressesIn(top.headers, name)),
    toRecipients: addressesIn(top.headers, "to"), ccRecipients: addressesIn(top.headers, "cc"), bccRecipients: addressesIn(top.headers, "bcc"),
    replyTo: addressesIn(top.headers, "reply-to"), subject: decodeWords(only(top.headers, "subject") ?? ""),
    body: found.html.length ? { contentType: "html", content: found.html.join("\n") } : { contentType: "text", content: found.plain.join("\n") },
    ...(found.html.length && found.plain.length ? { plainText: found.plain.join("\n") } : {}),
    attachments: found.attachments,
  };
}
