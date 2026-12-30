// The body of a graph_request: what is sent, and what it says. The approval
// (src/graph/approval.js) and the request (src/graph/request.js) both read it
// here, so nobody approves one body while another is sent. Where a body can
// name people (mail, meetings, sharing, inbox rules, automatic replies:
// expectedBody in src/graph/policy.js), one that cannot be read is refused.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { isRecord } from "../is-record.js";
import { resolveAbsPath } from "../paths.js";
import { isGizmoPrivateFile } from "../shareable-files.js";
import { MAX_DOCUMENT_BYTES } from "../constants.js";
import { batchRequests, checkActionPath, classifyGraphRequest, expectedBody, HEADER_NAMES, MAX_HEADER_CHARS, isGraphBatch, normalizeMethod, parseGraphPath, repeatsPropertyNames, segmentName,
  SENDING_ACTIONS } from "./policy.js";
import { readMimeMessage, strictBase64 } from "./mail-mime.js";

// Graph's limit for attaching a file to a message in one request.
export const MAX_ATTACHMENT_BYTES = 3_000_000;
export const MAX_UPLOAD_BYTES = MAX_DOCUMENT_BYTES;
const BODY_FIELDS = ["body", "body_text", "body_file", "attachment_file"];
const NAMED_RECIPIENTS = ["toRecipients", "ccRecipients", "bccRecipients"];

export function requestHeaders(headers = {}) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) throw new Error("headers must be an object.");
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const known = HEADER_NAMES.get(name.toLowerCase());
    if (!known) throw new Error(`Header ${JSON.stringify(name.slice(0, 40))} is not supported. Supported: ${[...HEADER_NAMES.values()].join(", ")}.`);
    if (typeof value !== "string" || !value || value.length > MAX_HEADER_CHARS || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Header ${known} needs a single-line text value.`);
    result[known] = value;
  }
  return result;
}

// Files the model may send to Microsoft 365: anything file tools may read,
// except Gizmo's own configuration (src/shareable-files.js).
function readUploadFile(path, limit) {
  if (typeof path !== "string" || !path.trim()) throw new Error("The file path is empty.");
  const full = resolveAbsPath(path.trim());
  if (isGizmoPrivateFile(full)) throw new Error("Gizmo's own configuration and session files are never uploaded.");
  let stats;
  try { stats = statSync(full); } catch { throw new Error(`No file at ${full}.`); }
  if (!stats.isFile()) throw new Error(`${full} is not a file.`);
  if (stats.size > limit) throw new Error(`${full} is ${stats.size.toLocaleString("en-US")} bytes; the limit here is ${limit.toLocaleString("en-US")}.`);
  return { full, bytes: readFileSync(full) };
}

export const fileDigest = (file) => createHash("sha256").update(file.bytes).digest("hex");

// --- Reading what a body says -------------------------------------------------

function unreadable(expected, why) {
  const instead = expected === "mail"
    ? 'Send it as `body`, a JSON object such as {"message": {"subject": "…", "toRecipients": [{"emailAddress": {"address": "…"}}], "body": {"contentType": "text", "content": "…"}}}; ' +
      "a draft, or a change to one, takes the message itself."
    : "Send it as `body`, a JSON object.";
  return new Error(`Not sent: Gizmo cannot read this request well enough to show who it reaches (${why}). ${instead}`);
}

const TWICE = "its JSON names a property twice, in the same or different case; write each property once";

function parsedJson(text) {
  let value;
  try { value = JSON.parse(text); } catch { return { problem: "it is not valid JSON" }; }
  if (value === null || typeof value !== "object") return { problem: "it is not a JSON object" };
  return repeatsPropertyNames(text) ? { problem: TWICE } : { value };
}

function utf8(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

// "json", "mime" or a reason it is neither, from the Content-Type Graph will
// read the body by. Without one the body itself decides, and is sent as that.
function bodyFormat(text, contentType, expected) {
  if (contentType === undefined) return expected === "mail" && !/^\s*[{[]/.test(text) ? "mime" : "json";
  const [, type, parameters] = /^\s*([^;]*?)\s*(?:;(.*))?$/s.exec(contentType);
  const charset = /charset/i.test(parameters ?? "") ? /(?:^|;)\s*charset\s*=\s*"?(?:utf-8|us-ascii)"?\s*(?:;|$)/i.test(parameters) && parameters.match(/charset/gi).length === 1 : true;
  if (!charset) return { problem: "its Content-Type does not say UTF-8" };
  if (type.toLowerCase() === "application/json") return "json";
  if (type.toLowerCase() === "text/plain" && expected === "mail") return "mime";
  return { problem: `its Content-Type must be application/json${expected === "mail" ? ", or text/plain for base64 MIME" : ""}` };
}

// Actions that work without a body: an empty one says nothing.
const BODILESS_ACTIONS = new Set(["send", "accept", "decline", "tentativelyaccept", "cancel", "createreply", "createreplyall", "createforward", "permanentdelete", "unsubscribe"]);
const needsNoBody = (method, segments) => method === "POST" && BODILESS_ACTIONS.has(segmentName(segments.at(-1)));

// What a body that must be readable says: { value } or { mime }. Throws.
function readableContent(text, contentType, expected, segments) {
  const refuse = (why) => { throw unreadable(expected, why); };
  if (text === null) refuse("it is not UTF-8 text");
  const format = bodyFormat(text, contentType, expected);
  if (format.problem) refuse(format.problem);
  if (format === "json") {
    const { value, problem } = parsedJson(text);
    if (problem || !isRecord(value)) refuse(problem ?? "it is not a JSON object");
    return { value, contentType: contentType ?? "application/json" };
  }
  const bytes = strictBase64(text);
  if (!bytes) refuse("it is neither JSON nor base64 encoded MIME");
  let mime;
  try { mime = readMimeMessage(bytes); } catch (error) { refuse(error.message); }
  if (["sendmail", "forward"].includes(segmentName(segments.at(-1))) && !NAMED_RECIPIENTS.some((name) => mime[name].length)) refuse("its MIME names no recipient");
  return { mime, contentType: contentType ?? "text/plain" };
}

// A `body` object is sent as written. Two spellings of one property
// ("subject" and "Subject") are one name to Graph, which could use either.
function checkObject(body, expected) {
  if (expected !== "mail" && expected !== "json") return;
  if (!isRecord(body)) throw unreadable(expected, "it is not a JSON object");
  if (repeatsPropertyNames(JSON.stringify(body))) throw unreadable(expected, TWICE);
}

// What body_text or body_file says, as far as this place needs it.
function sentContent(text, contentType, expected, segments) {
  if (expected === "mail" || expected === "json") return readableContent(text(), contentType, expected, segments);
  if (expected === "file") return {};
  const { value, problem } = parsedJson(text() ?? "");
  // Graph reads a body as JSON by its Content-Type, wherever it is sent.
  if (problem && /json/i.test(contentType ?? "")) throw unreadable(expected, problem);
  return value ? { value } : {};
}

// { body, contentType, file, value, mime } for one request: the exact bytes
// or text to send, and what they say as JSON (`value`) or as an email (`mime`)
// where that can be read.
export function requestBody(args, method, segments, headers) {
  checkActionPath(method, segments);
  const given = BODY_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null);
  if (given.length > 1) throw new Error(`Pass only one of: ${BODY_FIELDS.join(", ")}.`);
  if (!given.length) return {};
  if (method === "GET" || method === "DELETE") throw new Error(`${method} requests carry no body.`);
  const [field] = given;
  const text = args.body_text;
  if (text === "" && needsNoBody(method, segments)) return { body: text, contentType: headers["Content-Type"] ?? "text/plain" };
  const expected = classifyGraphRequest(args).effect === "read" ? "file" : expectedBody(method, segments);
  if (field === "body") {
    if (typeof args.body !== "object") throw new Error("body must be a JSON object; use body_text for plain text.");
    if (isGraphBatch(segments)) checkBatch(args.body);
    else checkObject(args.body, expected);
    return { body: JSON.stringify(args.body), contentType: "application/json", value: args.body };
  }
  if (field === "body_text") {
    if (typeof text !== "string") throw new Error("body_text must be text.");
    return { body: text, contentType: headers["Content-Type"] ?? "text/plain", ...sentContent(() => text, headers["Content-Type"], expected, segments) };
  }
  if (field === "body_file") {
    const file = readUploadFile(args.body_file, MAX_UPLOAD_BYTES);
    return { body: file.bytes, contentType: headers["Content-Type"] ?? "application/octet-stream", file,
      ...sentContent(() => utf8(file.bytes), headers["Content-Type"], expected, segments) };
  }
  if (method !== "POST" || segments.at(-1)?.toLowerCase() !== "attachments") throw new Error("attachment_file goes with POST .../attachments on a message or event.");
  const file = readUploadFile(args.attachment_file, MAX_ATTACHMENT_BYTES);
  const attachment = { "@odata.type": "#microsoft.graph.fileAttachment", name: basename(file.full), contentBytes: file.bytes.toString("base64") };
  return { body: JSON.stringify(attachment), contentType: "application/json", file };
}

// The body of a tool call, read for its approval. Throws like the send would.
export function readRequestBody(args) {
  const { segments } = parseGraphPath(args.path, { version: args.version });
  return requestBody(args, normalizeMethod(args.method), segments, requestHeaders(args.headers));
}

// --- $batch -------------------------------------------------------------------

const SENDING = new Set(SENDING_ACTIONS);
// Actions on a message that leave what it says and who it goes to alone.
const HARMLESS_ACTIONS = new Set([...SENDING_ACTIONS, "createreply", "createreplyall", "createforward", "move", "copy"]);
const HARMLESS_FIELDS = new Set(["isread", "flag", "categories"]);

// { use, id } of the message a request acts on: "sends" for one that sends
// an existing message, "deletes" for one that deletes the message itself,
// "changes" for one that changes what a message says, carries or reaches.
function messageUse({ method, url, body }) {
  const verb = method.toUpperCase();
  const names = parseGraphPath(url, { relativeOnly: true }).segments;
  const at = names.findIndex((segment) => segmentName(segment) === "messages");
  const key = at < 0 ? null : /\(\s*'?(.*?)'?\s*\)$/.exec(names[at]);
  if (verb === "GET" || at < 0 || (at === names.length - 1 && !key)) return { use: "" };
  const id = key ? key[1] : names[at + 1];
  const last = segmentName(names.at(-1));
  if (verb === "POST" && HARMLESS_ACTIONS.has(last)) return { use: SENDING.has(last) ? "sends" : "", id };
  if (verb === "PATCH" && isRecord(body) && Object.keys(body).every((name) => HARMLESS_FIELDS.has(name.toLowerCase()))) return { use: "" };
  return { use: verb === "DELETE" && names.length === at + (key ? 1 : 2) ? "deletes" : "changes", id };
}

function checkBatchBody(request) {
  const { method, url, headers, body } = request;
  const { segments } = parseGraphPath(url, { relativeOnly: true });
  checkActionPath(normalizeMethod(method), segments);
  if (body === undefined || body === null || (body === "" && needsNoBody(normalizeMethod(method), segments))) return;
  if (classifyGraphRequest({ method, path: url, body }, { nested: true }).effect === "read") return;
  const expected = expectedBody(normalizeMethod(method), segments);
  const type = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "content-type")?.[1];
  if (typeof body === "object") {
    const format = type === undefined || bodyFormat("{}", type, "json");
    if (format.problem) throw unreadable(expected, format.problem);
    checkObject(body, expected);
  } else if (expected === "mail" || expected === "json" || typeof body !== "string" || /json/i.test(type ?? "")) {
    throw unreadable(expected, "a body in a $batch must be a JSON object");
  }
}

// Every body of a batch has to be one the approval can show. The approval
// also shows a saved message as it is now, and Graph may run the requests in
// any order, so the same batch cannot change a message and send one. An id
// has several spellings, so which message is changed is not compared.
// Deleting another message is fine: under any spelling, a deleted message
// can only fail to be sent.
function checkBatch(batch) {
  const requests = batchRequests(batch);
  requests.forEach(checkBatchBody);
  const uses = requests.map(messageUse);
  const sent = new Set(uses.filter(({ use }) => use === "sends").map(({ id }) => id));
  if (sent.size && uses.some(({ use, id }) => use === "changes" || (use === "deletes" && sent.has(id)))) {
    throw new Error("Not sent: this $batch changes a message and sends one, so the approval could not show what would be sent. Make the change first, then send the message in its own request.");
  }
}
