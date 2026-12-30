// The app transport owns bearer authentication and response limits. Neither
// caller input nor any link from Google can choose a request destination.
import { APP_INFO } from "./directory.js";
import { AppProblem } from "./request.js";
import { MAX_INBOX_MESSAGES } from "../event-task.js";
import { documentText, header, list, messageBody, presentationText, text } from "./google-content.js";
export { GOOGLE_SCOPES } from "./directory.js";
export { googleAccess, googleSignIn } from "./google-oauth.js";

const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
const MAIL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const CALENDARS = "https://www.googleapis.com/calendar/v3/calendars";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const SLIDES = "https://slides.googleapis.com/v1/presentations";
const TASKS = "https://tasks.googleapis.com/tasks/v1";
const hosts = [...new Set([USERINFO, MAIL, CALENDARS, DRIVE, DOCS, SHEETS, SLIDES, TASKS].map(url => new URL(url).hostname))];

async function get(request, endpoint, params = {}, invalidReason) {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
  }
  const result = await request({ url: url.href, method: "GET", headers: {} });
  if (!result || typeof result !== "object" || Array.isArray(result) || result.error) {
    throw new AppProblem("Google returned an invalid response.", invalidReason);
  }
  return result;
}

async function check(request) {
  const account = await get(request, USERINFO);
  if (account.email_verified === false || typeof account.email !== "string" || account.email.length > 254 ||
      !/^[a-z0-9_+.'-]+@[a-z0-9.-]+$/i.test(account.email)) throw new AppProblem("Google did not confirm an account email address.");
  return account.email;
}

// Includes IDs received from list responses, which never went through the tool validator.
function segment(id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_@.+:=-]{1,256}$/.test(id) || id === "." || id === "..") {
    throw new AppProblem("Invalid Google Workspace ID.");
  }
  return encodeURIComponent(id);
}

function action(scope, description, required, optional, read) {
  return {
    scope, description, required, optional,
    async run({ limit = 10, ...args }, request) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new AppProblem("Choose a limit from 1 to 25.");
      for (const field of ["query", "parent"]) {
        if (args[field] === "" && !required.includes(field)) delete args[field];
      }
      if ((args.query !== undefined || required.includes("query")) &&
          (typeof args.query !== "string" || !args.query.trim() || args.query.length > 500)) throw new AppProblem("Provide a valid Google query.");
      return read({ ...args, limit }, request);
    },
  };
}

async function message(request, id, full) {
  const data = await get(request, `${MAIL}/${segment(id)}`, full ? {
    format: "full", fields: "id,threadId,labelIds,snippet,payload",
  } : {
    format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"],
    fields: "id,threadId,labelIds,snippet,payload(headers)",
  });
  const part = data.payload;
  const threadId = data.threadId || id;
  return {
    id, threadId, from: header(part, "from"), to: header(part, "to"), subject: header(part, "subject"),
    date: header(part, "date"), unread: list(data.labelIds).includes("UNREAD"), snippet: text(data.snippet, 320),
    url: `https://mail.google.com/mail/#all/${segment(threadId)}`,
    ...(full ? messageBody(part) : {}),
  };
}

// A provider can return extra rows even if it omits a continuation token.
function hasMore(result, limit, rows = result.items) {
  return Boolean(result.nextPageToken || result.incompleteSearch) || list(rows).length > limit;
}

// Google can omit an empty collection. Validate a present page before
// clipping it or starting any of the per-message requests.
function identifiedRows(rows = [], validId = id => typeof id === "string" && id.trim()) {
  if (!Array.isArray(rows)) throw new AppProblem("Google returned an invalid response.");
  if (rows.some(row => !validId(row?.id))) throw new AppProblem("Invalid Google Workspace ID.");
  return rows;
}

async function searchMail({ query, limit }, request) {
  const result = await get(request, MAIL, { q: query, maxResults: limit, fields: "messages(id),nextPageToken" });
  // messages.list only returns IDs. Bound both fan-out and total requests.
  const ids = identifiedRows(result.messages, isGmailId).slice(0, limit).map(item => item.id);
  const items = [];
  for (let i = 0; i < ids.length; i += 4) {
    items.push(...await Promise.all(ids.slice(i, i + 4).map(id => message(request, id, false))));
  }
  return { items, more: hasMore(result, limit, result.messages) };
}

// Reply watches never request snippets, bodies, attachments or a URL
// supplied by a message. The chooser is bounded to 21 GETs. Each later
// check is one metadata-only read of the selected thread.
export const isGmailId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const mailFields = "id,threadId,labelIds,internalDate,payload(headers(name,value))";
const invalidMail = () => new AppProblem("Gmail returned incomplete thread metadata.", "incomplete");
export const gmailItemProblem = error => error instanceof AppProblem && ["missing", "incomplete", "invalid", "too_large"].includes(error.reason);

async function gmailHeaders(request, { threadId, subject, inboxSince }) {
  if (threadId !== undefined) {
    if (!isGmailId(threadId)) throw invalidMail();
    const thread = await get(request, "https://gmail.googleapis.com/gmail/v1/users/me/threads/" + threadId, {
      format: "metadata", metadataHeaders: ["From", "Sender"], fields: `id,messages(${mailFields})`,
    });
    if (thread.id !== threadId || !Array.isArray(thread.messages) || thread.nextPageToken ||
        thread.truncated || thread.incompleteSearch || !thread.messages.length || thread.messages.length > 500) throw invalidMail();
    return thread.messages;
  }
  // Only the host chooses the inbox and time window. Sender and subject
  // filters are literal comparisons on the returned headers.
  if (inboxSince !== undefined) {
    if (!Number.isSafeInteger(inboxSince) || inboxSince < 0) throw invalidMail();
    const page = await get(request, MAIL, { labelIds: "INBOX", q: "after:" + Math.floor(inboxSince / 1000),
      maxResults: MAX_INBOX_MESSAGES, fields: "messages(id,threadId),nextPageToken" });
    if (page.nextPageToken || page.truncated || page.incompleteSearch) throw invalidMail();
    return messageHeaders(request, page, MAX_INBOX_MESSAGES, ["From", "Sender", "Subject"]);
  }
  if (typeof subject !== "string" || subject.length > 120 || /[\x00-\x1f\x7f]/.test(subject)) throw invalidMail();
  // Quote the whole subject. A term pasted into the search field cannot
  // turn into additional Gmail operators or direct a request elsewhere.
  const phrase = subject.replace(/["\\]/g, " ").trim();
  if (subject.trim() && !phrase) throw invalidMail();
  const list = await get(request, MAIL, { maxResults: 20, fields: "messages(id,threadId)",
    ...(phrase && { q: `subject:"${phrase}"` }) });
  return messageHeaders(request, list, 20, ["From", "Subject"], { picker: true });
}

async function messageHeaders(request, list, limit, headers, { picker = false } = {}) {
  const messages = list.messages === undefined ? [] : list.messages;
  if (!Array.isArray(messages) || messages.length > limit) throw invalidMail();
  async function read(item) {
    try {
      if (!isGmailId(item?.id) || !isGmailId(item.threadId)) throw invalidMail();
      const row = await get(request, MAIL + "/" + item.id, {
        format: "metadata", metadataHeaders: headers, fields: mailFields,
      }, picker ? "incomplete" : undefined);
      if (row.id !== item.id || row.threadId !== item.threadId) throw invalidMail();
      return row;
    } catch (error) {
      // Leave a gap for the picker to report. Access and service failures
      // affect the whole list, and scheduled reads must account for every row.
      if (picker && gmailItemProblem(error)) return null;
      throw error;
    }
  }
  const rows = [];
  for (let start = 0; start < messages.length; start += 4) {
    rows.push(...await Promise.all(messages.slice(start, start + 4).map(read)));
  }
  return rows;
}

function instant(value) {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

function interval(query) {
  const now = Date.now();
  const dates = query ? query.split("/").map(instant) : [now, now + 7 * 86_400_000];
  if (dates.length !== 2 || !(dates[0] < dates[1])) throw new AppProblem("Use an increasing start/end range of ISO dates or timestamps with time zones.");
  return { timeMin: new Date(dates[0]).toISOString(), timeMax: new Date(dates[1]).toISOString() };
}

// Rebuild an event link with only the event key. Calendar also returns
// www.google.com/calendar/event links for some accounts.
function eventUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return "";
  try {
    const url = new URL(value);
    const eid = url.searchParams.get("eid");
    if (["https://calendar.google.com", "https://www.google.com"].includes(url.origin) &&
        url.pathname === "/calendar/event" && eid && /^[a-zA-Z0-9_-]{1,1024}={0,2}$/.test(eid)) {
      return `https://calendar.google.com/calendar/event?eid=${encodeURIComponent(eid)}`;
    }
  } catch { /* A link is optional. */ }
  return "";
}

async function events({ query, parent = "primary", limit }, request) {
  const range = interval(query);
  const result = await get(request, `${CALENDARS}/${segment(parent)}/events`, {
    ...range, maxResults: limit, singleEvents: true, orderBy: "startTime",
    fields: "timeZone,nextPageToken,items(id,summary,status,start,end,location,organizer(email),htmlLink)",
  });
  const items = identifiedRows(result.items).slice(0, limit).map(event => ({
    id: text(event.id), title: text(event.summary), status: text(event.status, 32), location: text(event.location),
    start: text(event.start?.dateTime || event.start?.date, 48), end: text(event.end?.dateTime || event.end?.date, 48),
    allDay: Boolean(event.start?.date), organizer: text(event.organizer?.email), url: eventUrl(event.htmlLink),
  }));
  return { items, ...range, timeZone: text(result.timeZone, 80), more: hasMore(result, limit) };
}

async function searchDrive({ query, parent, limit }, request) {
  const where = ["trashed = false"];
  if (query) where.push(`name contains '${query.replace(/[\\']/g, "\\$&")}'`);
  if (parent !== undefined) { segment(parent); where.push(`'${parent}' in parents`); }
  const result = await get(request, DRIVE, {
    q: where.join(" and "), pageSize: limit, orderBy: "modifiedTime desc", supportsAllDrives: true, includeItemsFromAllDrives: true,
    fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,modifiedTime,size)",
  });
  const items = list(result.files).slice(0, limit).map(file => ({
    id: file?.id, name: text(file?.name), mimeType: text(file?.mimeType, 128), modifiedTime: text(file?.modifiedTime, 48),
    size: text(file?.size, 24), url: `https://drive.google.com/open?id=${segment(file?.id)}`,
  }));
  return { items, more: hasMore(result, limit, result.files) };
}

async function readDocument({ id }, request) {
  const doc = await get(request, `${DOCS}/${segment(id)}`, {
    includeTabsContent: true, fields: "title,tabs(title,documentTab(body),childTabs)",
  });
  return { items: [{ id, title: text(doc.title), url: `https://docs.google.com/document/d/${segment(id)}/edit`, ...documentText(doc) }] };
}

const sheetUrl = id => `https://docs.google.com/spreadsheets/d/${segment(id)}/edit`;

async function sheetTabs({ id, limit }, request) {
  const book = await get(request, `${SHEETS}/${segment(id)}`, {
    fields: "properties(title),sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))",
  });
  const tabs = list(book.sheets);
  const items = tabs.slice(0, limit).map(tab => {
    const { title, gridProperties, sheetId } = tab?.properties ?? {};
    return {
      title: text(title), rows: Number.isSafeInteger(gridProperties?.rowCount) ? gridProperties.rowCount : null,
      columns: Number.isSafeInteger(gridProperties?.columnCount) ? gridProperties.columnCount : null,
      url: sheetUrl(id) + (Number.isSafeInteger(sheetId) ? `#gid=${sheetId}` : ""),
    };
  });
  return { id, title: text(book.properties?.title), items, more: tabs.length > limit };
}

function column(letters) {
  return [...letters.toUpperCase()].reduce((number, letter) => number * 26 + letter.charCodeAt(0) - 64, 0);
}

// A bounded A1 rectangle, including quoted tab names. Put it in the query
// string of values:batchGet so a tab name can never become a request path.
function rectangle(query, limit) {
  const match = /^((?:'(?:[^']|'')+'|[\p{L}\p{N}_-]+)!)?([A-Za-z]{1,3})([1-9]\d{0,7})(?::([A-Za-z]{1,3})([1-9]\d{0,7}))?$/u.exec(query);
  if (!match) throw new AppProblem("Use an A1 cell range such as 'Team plan'!A2:D10.");
  const [, tab = "", left, start, right = left, end = start] = match;
  const columns = column(right) - column(left) + 1;
  if (columns < 1 || columns > 25 || +end < +start) throw new AppProblem("Choose an increasing range up to 25 columns wide.");
  const last = Math.min(+end, +start + limit - 1);
  return { range: `${tab}${left}${start}:${right}${last}`, first: +start, rows: last - +start + 1, columns, truncated: last < +end };
}

async function readSheet({ id, query, limit }, request) {
  const area = rectangle(query ?? `A1:J${limit}`, limit);
  const data = await get(request, `${SHEETS}/${segment(id)}/values:batchGet`, {
    ranges: area.range, majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE",
  });
  const result = list(data.valueRanges)[0];
  let remaining = 10_000, truncated = area.truncated;
  const items = list(result?.values).slice(0, area.rows).map((row, index) => {
    const values = list(row).slice(0, area.columns).map(cell => {
      if (typeof cell === "boolean" || Number.isFinite(cell)) return cell;
      const value = text(cell, Math.min(remaining, 512));
      if (typeof cell === "string" && value.length < cell.length) truncated = true;
      remaining -= value.length;
      return value;
    });
    return { row: area.first + index, values };
  });
  return { id, url: sheetUrl(id), range: text(result?.range, 512) || area.range, items, truncated };
}

async function readSlides({ id, query = "1", limit }, request) {
  if (!/^[1-9]\d{0,5}$/.test(query)) throw new AppProblem("Choose the first slide number to read.");
  const presentation = await get(request, `${SLIDES}/${segment(id)}`, {
    fields: "title,slides(pageElements(shape(text),table(tableRows(tableCells(text))),elementGroup(children)))",
  });
  return { id, title: text(presentation.title), url: `https://docs.google.com/presentation/d/${segment(id)}/edit`,
    ...presentationText(presentation, Number(query), limit) };
}

async function taskLists({ limit }, request) {
  const result = await get(request, `${TASKS}/users/@me/lists`, { maxResults: limit, fields: "nextPageToken,items(id,title,updated)" });
  const items = list(result.items).slice(0, limit).map(item => ({ id: text(item?.id), title: text(item?.title), updated: text(item?.updated, 48) }));
  return { items, more: hasMore(result, limit) };
}

async function openTasks({ parent, limit }, request) {
  const result = await get(request, `${TASKS}/lists/${segment(parent)}/tasks`, {
    maxResults: limit, showCompleted: false, showDeleted: false, fields: "nextPageToken,items(id,title,notes,due,parent,updated)",
  });
  const items = list(result.items).slice(0, limit).map(task => ({
    id: text(task?.id), title: text(task?.title), notes: text(task?.notes, 512),
    due: text(task?.due, 10), parent: text(task?.parent), updated: text(task?.updated, 48),
  }));
  return { items, more: hasMore(result, limit) };
}

export const GOOGLE_APP = {
  ...APP_INFO.google, auth: "bearer",
  setup: "In Google Cloud, enable the APIs you want, configure OAuth consent and add yourself as a test user if needed. Create a Desktop app OAuth client, download its JSON file and select it here.",
  help: "https://developers.google.com/identity/protocols/oauth2/native-app",
  hosts, check, gmailHeaders,
  actions: {
    gmail_search: action("gmail", "Search Gmail with query in Gmail search syntax. Returns headers and message IDs.", ["query"], [], searchMail),
    gmail_read: action("gmail", "Read one message by id as text, without attachments.", ["id"], [],
      async ({ id }, request) => ({ items: [await message(request, id, true)] })),
    calendar_events: action("calendar", "List events for the next 7 days. Optional query is start/end using UTC dates or ISO timestamps with offsets, end exclusive. Parent is a calendar ID, default primary.", [], ["query", "parent"], events),
    drive_search: action("drive", "List recent files or search by name prefix in query. Optional parent is a folder ID.", [], ["query", "parent"], searchDrive),
    docs_read: action("docs", "Read document text across tabs and tables by file id.", ["id"], [], readDocument),
    sheets_tabs: action("sheets", "List tab names and grid sizes by spreadsheet id.", ["id"], [], sheetTabs),
    sheets_read: action("sheets", "Read formatted cells by spreadsheet id. Query is an A1 range up to 25 columns wide, default A1:J10. Limit counts rows.", ["id"], ["query"], readSheet),
    slides_read: action("slides", "Read slide text by presentation id. Query is the first slide number, default 1. Limit counts slides.", ["id"], ["query"], readSlides),
    task_lists: action("tasks", "List Google task lists and their IDs.", [], [], taskLists),
    tasks_open: action("tasks", "Read open tasks with the task list ID as parent.", ["parent"], [], openTasks),
  },
};
