// Projections of untrusted Workspace content. Traverse only text-bearing
// structures, never embedded files, URLs, images, scripts or speaker notes.
import { htmlToText } from "../web.js";

const TEXT_LIMIT = 10_000;
const MAX_DEPTH = 12;
export const list = value => Array.isArray(value) ? value : [];
export const text = (value, limit = 256) => typeof value === "string" ? value.slice(0, limit) : "";

export function header(part, name) {
  return text(list(part?.headers).find(h => text(h?.name).toLowerCase() === name)?.value, 320);
}

function* inlineParts(part, depth = 0) {
  if (!part || depth > MAX_DEPTH || part.filename || part.body?.attachmentId || /^\s*attachment\b/i.test(header(part, "content-disposition"))) return;
  const type = text(part.mimeType).toLowerCase();
  if ((type === "text/plain" || type === "text/html") && typeof part.body?.data === "string" && part.body.data) {
    yield { part, type };
  } else if (type.startsWith("multipart/")) {
    for (const child of list(part.parts)) yield* inlineParts(child, depth + 1);
  }
}

// Gmail returns base64url MIME parts. Prefer the plain alternative, with a
// text-only rendering for HTML mail. Never request a separate attachment.
export function messageBody(payload) {
  let selected;
  for (const candidate of inlineParts(payload)) {
    selected ??= candidate;
    if (candidate.type === "text/plain") { selected = candidate; break; }
  }
  if (!selected) return { body: "", bodyUnavailable: true };
  const { part, type } = selected;
  const data = part.body.data;
  const bytes = Buffer.from(data.slice(0, 128_000), "base64url");
  const charset = /charset\s*=\s*["']?([\w.-]+)/i.exec(header(part, "content-type"))?.[1];
  let body;
  try { body = new TextDecoder(charset).decode(bytes); } catch { body = bytes.toString("utf8"); }
  if (type === "text/html") body = htmlToText(body).text;
  return { body: body.slice(0, TEXT_LIMIT), truncated: data.length > 128_000 || body.length > TEXT_LIMIT };
}

function collect(parts, limit) {
  let result = "";
  for (const piece of parts) {
    if (typeof piece !== "string") continue;
    if (piece.length > limit - result.length) return { text: result + piece.slice(0, limit - result.length), truncated: true };
    result += piece;
  }
  return { text: result, truncated: false };
}

function* documentContent(content, depth = 0) {
  if (depth > MAX_DEPTH) return;
  for (const element of list(content)) {
    for (const run of list(element?.paragraph?.elements)) yield run?.textRun?.content;
    for (const row of list(element?.table?.tableRows)) {
      for (const cell of list(row?.tableCells)) yield* documentContent(cell?.content, depth + 1);
    }
    if (element?.tableOfContents) yield* documentContent(element.tableOfContents.content, depth + 1);
  }
}

function* documentTabs(tabs, depth = 0) {
  if (depth > MAX_DEPTH) return;
  for (const tab of list(tabs)) {
    if (tab?.title) yield `\n${text(tab.title)}\n`;
    yield* documentContent(tab?.documentTab?.body?.content);
    yield* documentTabs(tab?.childTabs, depth + 1);
  }
}

export function documentText(document) {
  const parts = document?.tabs ? documentTabs(document.tabs) : documentContent(document?.body?.content);
  return collect(parts, TEXT_LIMIT);
}

function* slideText(content) {
  for (const run of list(content?.textElements)) yield run?.textRun?.content;
}

function* slideElements(elements, depth = 0) {
  if (depth > MAX_DEPTH) return;
  for (const element of list(elements)) {
    if (element?.shape) yield* slideText(element.shape.text);
    for (const row of list(element?.table?.tableRows)) {
      for (const cell of list(row?.tableCells)) yield* slideText(cell?.text);
    }
    if (element?.elementGroup) yield* slideElements(element.elementGroup.children, depth + 1);
  }
}

export function presentationText(presentation, first, limit) {
  const slides = list(presentation?.slides);
  const page = slides.slice(first - 1, first - 1 + limit);
  const items = page.map((slide, index) => ({
    number: first + index, ...collect(slideElements(slide?.pageElements), Math.floor(TEXT_LIMIT / page.length)),
  }));
  return { items, slideCount: slides.length, more: first - 1 + page.length < slides.length };
}
