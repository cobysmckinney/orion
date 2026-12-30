import assert from "node:assert/strict";
import test from "node:test";
import { GOOGLE_APP, GOOGLE_SCOPES } from "../src/apps/google.js";
import { AppProblem } from "../src/apps/request.js";

const { actions } = GOOGLE_APP;
const hidden = "unprojected-fixture";
const encode = value => Buffer.from(value).toString("base64url");

function transport(respond) {
  return async options => {
    const url = new URL(options.url);
    assert.deepEqual(options, { url: url.href, method: "GET", headers: {} });
    assert.equal(url.protocol, "https:");
    assert.ok(GOOGLE_APP.hosts.includes(url.hostname));
    assert.equal(url.port + url.username + url.password + url.hash, "");
    assert.equal(url.searchParams.has("access_token"), false);
    return respond(url);
  };
}

async function run(name, args, respond) {
  const result = await actions[name].run(args, transport(respond));
  assert.ok(Array.isArray(result.items));
  assert.ok(result.items.length <= (args.limit ?? 10));
  assert.ok(!JSON.stringify(result).includes(hidden));
  return result;
}

test("Google lists flag locally clipped rows even without a continuation token", async () => {
  for (const [action, args, field] of [
    ["calendar_events", {}, "items"], ["drive_search", {}, "files"], ["task_lists", {}, "items"],
    ["tasks_open", { parent: "tasks" }, "items"], ["slides_read", { id: "demo" }, "slides"],
  ]) {
    const data = await run(action, { limit: 1, ...args }, () => ({ [field]: [{ id: "first" }, { id: hidden }] }));
    assert.equal(data.more, true, action);
    const only = await run(action, { limit: 1, ...args }, () => ({ [field]: [{ id: "first" }] }));
    assert.equal(only.more, false, action);
  }
  let calls = 0;
  const mail = await run("gmail_search", { limit: 1, query: "is:unread" }, url => {
    calls++;
    if (calls === 1) return { messages: [{ id: "first" }, { id: hidden }] };
    assert.ok(url.pathname.endsWith("/messages/first"));
    return { id: "first", payload: {} };
  });
  assert.equal(mail.more, true);
  assert.equal(calls, 2);
});

test("mail and calendar validate the whole collection before projecting rows or requesting metadata", async () => {
  for (const [action, field, query] of [
    ["gmail_search", "messages", "in:inbox"], ["calendar_events", "items", "2027-01-10/2027-01-11"],
  ]) {
    for (const rows of [null, {}, "", 0, false, [null], [{}], [{ id: 42 }], [{ id: "" }],
      [{ id: "first" }, { id: "  " }], [{ id: "first" }, null]]) {
      let calls = 0;
      await assert.rejects(actions[action].run({ query, limit: 1 }, async () => {
        calls++;
        return { [field]: rows };
      }), AppProblem, action + " " + JSON.stringify(rows));
      assert.equal(calls, 1);
    }
    for (const page of [{}, { [field]: [] }]) {
      const result = await run(action, { query }, () => page);
      assert.deepEqual(result.items, []);
      assert.equal(result.more, false);
    }
  }
});

test("Google exposes only named, scoped reads and a verified email label", async () => {
  assert.equal(GOOGLE_APP.id, "google");
  assert.equal(GOOGLE_APP.name, "Google Workspace");
  assert.equal(GOOGLE_APP.category, "Google Workspace");
  assert.equal(GOOGLE_APP.auth, "bearer");
  assert.equal(new URL(GOOGLE_APP.help).origin, "https://developers.google.com");
  assert.deepEqual([...GOOGLE_APP.hosts].sort(), [
    "docs.googleapis.com", "gmail.googleapis.com", "openidconnect.googleapis.com", "sheets.googleapis.com",
    "slides.googleapis.com", "tasks.googleapis.com", "www.googleapis.com",
  ]);
  const groups = GOOGLE_SCOPES.map(group => group.id);
  assert.deepEqual(new Set(Object.values(actions).map(a => a.scope)), new Set(groups));
  for (const group of GOOGLE_SCOPES) assert.deepEqual(Object.keys(group).sort(), ["description", "id", "name"]);
  for (const [name, action] of Object.entries(actions)) {
    assert.match(name, /^[a-z]+_[a-z]+$/);
    assert.ok(action.description && action.required.concat(action.optional).every(field => ["id", "parent", "query"].includes(field)));
  }
  assert.equal(actions.gmail_search.scope, "gmail");
  assert.equal(actions.calendar_events.scope, "calendar");
  const label = await GOOGLE_APP.check(transport(url => {
    assert.equal(url.href, "https://openidconnect.googleapis.com/v1/userinfo");
    return { email: "someone+test@example.org", email_verified: true, name: hidden, sub: hidden };
  }));
  assert.equal(label, "someone+test@example.org");
  for (const account of [{}, { email: "a@example.org", email_verified: false }, { email: "a@example.org\nsecret" }, { email: "https://a@example.org" }]) {
    await assert.rejects(GOOGLE_APP.check(async () => account), /email/);
  }
});

test("Gmail search uses IDs and limited metadata requests, never a body or a caller-supplied URL", async () => {
  const query = 'from:contact@example.org subject:"A&B" is:unread &fields=raw';
  const calls = [];
  const result = await run("gmail_search", { query, limit: 2 }, url => {
    calls.push(url);
    assert.equal(url.origin, "https://gmail.googleapis.com");
    if (url.pathname === "/gmail/v1/users/me/messages") {
      assert.equal(url.searchParams.get("q"), query);
      assert.equal(url.searchParams.get("maxResults"), "2");
      assert.deepEqual(url.searchParams.getAll("fields"), ["messages(id),nextPageToken"]);
      return { messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }], nextPageToken: hidden };
    }
    assert.match(url.pathname, /^\/gmail\/v1\/users\/me\/messages\/m[12]$/);
    assert.equal(url.searchParams.get("format"), "metadata");
    assert.deepEqual(url.searchParams.getAll("metadataHeaders"), ["From", "To", "Subject", "Date"]);
    return { threadId: "thread", labelIds: ["UNREAD"], raw: hidden, payload: { body: { data: encode(hidden) },
      headers: [{ name: "fRoM", value: "Contact" }, { name: "Subject", value: "A&B" }, { name: "Bcc", value: hidden }] } };
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(result.items.map(m => m.id), ["m1", "m2"]);
  assert.equal(result.items[0].subject, "A&B");
  assert.equal(result.items[0].from, "Contact");
  assert.equal(result.items[0].unread, true);
  assert.equal(result.items[0].url, "https://mail.google.com/mail/#all/thread");
  assert.equal(result.items[0].body, undefined);
  assert.equal(result.more, true);
});

test("Gmail reads inline plain text first, renders HTML to text and omits attachments", async () => {
  const read = async payload => (await run("gmail_read", { id: "msg1" }, url => {
    assert.equal(url.origin + url.pathname, "https://gmail.googleapis.com/gmail/v1/users/me/messages/msg1");
    assert.equal(url.searchParams.get("format"), "full");
    return { payload, raw: hidden };
  })).items[0];
  const html = { mimeType: "text/html", body: { data: encode(`<p>Hello &amp; welcome!</p><script>${hidden}</script><img src="${hidden}">`) } };
  const part = { mimeType: "text/plain", body: { data: encode(hidden) } };
  const mail = await read({ mimeType: "multipart/mixed", parts: [
    { ...part, filename: "a.txt" }, { ...part, headers: [{ name: "Content-Disposition", value: " attachment" }] },
    { mimeType: "multipart/alternative", parts: [html, { mimeType: "text/plain", body: { data: encode("Résumé 📅") } }] },
  ] });
  assert.equal(mail.body, "Résumé 📅");
  assert.equal((await read({ mimeType: "multipart/related", parts: [html, { mimeType: "image/png" }] })).body, "Hello & welcome!");
  assert.ok((await read({ mimeType: "text/plain", body: { attachmentId: hidden } })).bodyUnavailable);
  const long = await read({ mimeType: "text/plain", body: { data: encode("a".repeat(250_000)) } });
  assert.equal(long.body.length, 10_000);
  assert.equal(long.truncated, true);
});

test("metadata fan-out stays bounded even when a list response exceeds the requested limit", async () => {
  let active = 0, high = 0, count = 0;
  const mail = await run("gmail_search", { query: "in:inbox", limit: 25 }, async url => {
    if (url.searchParams.has("q")) return { messages: Array.from({ length: 100 }, (_, n) => ({ id: String(n) })) };
    count++;
    high = Math.max(high, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return {};
  });
  assert.equal(count, 25);
  assert.ok(high <= 4);
  assert.deepEqual(mail.items.map(m => m.id), Array.from({ length: 25 }, (_, n) => String(n)));
});

test("Calendar expands recurring events for a real bounded interval and returns safe event links", async () => {
  const query = "2026-03-08T00:00:00-08:00/2026-03-09T00:00:00-07:00";
  const result = await run("calendar_events", { query, parent: "work@example.org", limit: 2 }, url => {
    assert.equal(url.origin + url.pathname, "https://www.googleapis.com/calendar/v3/calendars/work%40example.org/events");
    assert.equal(url.searchParams.get("timeMin"), "2026-03-08T08:00:00.000Z");
    assert.equal(url.searchParams.get("timeMax"), "2026-03-09T07:00:00.000Z");
    assert.equal(url.searchParams.get("orderBy"), "startTime");
    assert.equal(url.searchParams.get("singleEvents"), "true");
    assert.equal(url.searchParams.get("maxResults"), "2");
    return { timeZone: "America/Los_Angeles", items: [
      { id: "e1", summary: "Review", start: { dateTime: "2026-03-08T13:00:00-07:00" }, end: { dateTime: "2026-03-08T14:00:00-07:00" },
        htmlLink: `https://www.google.com/calendar/event?eid=abc_23&other=${hidden}`, organizer: { email: "person@example.org", extra: hidden } },
      { id: "e2", summary: "Day off", start: { date: "2026-03-08" }, end: { date: "2026-03-09" }, htmlLink: "https://untrusted.invalid/calendar/event?eid=evil" },
      { id: hidden },
    ] };
  });
  assert.equal(result.items[0].title, "Review");
  assert.equal(result.items[0].organizer, "person@example.org");
  assert.equal(result.items[0].url, "https://calendar.google.com/calendar/event?eid=abc_23");
  assert.equal(result.items[1].url, "");
  assert.equal(result.items[1].allDay, true);
  assert.equal(result.items[1].start, "2026-03-08");
  const before = Date.now();
  const week = await run("calendar_events", { query: "", parent: "" }, url => {
    assert.equal(url.pathname, "/calendar/v3/calendars/primary/events");
    return {};
  });
  assert.ok(Date.parse(week.timeMin) >= before && Date.parse(week.timeMin) <= Date.now());
  assert.equal(Date.parse(week.timeMax) - Date.parse(week.timeMin), 7 * 86_400_000);
  const day = await run("calendar_events", { query: "2026-04-03/2026-04-04" }, () => ({}));
  assert.equal(day.timeMax, "2026-04-04T00:00:00.000Z");
});

test("Drive escapes literal file prefixes and projects file metadata without following remote links", async () => {
  const result = await run("drive_search", { query: "Ann's \\ Plan", parent: "folder", limit: 1 }, url => {
    assert.equal(url.origin + url.pathname, "https://www.googleapis.com/drive/v3/files");
    assert.equal(url.searchParams.get("q"), "trashed = false and name contains 'Ann\\'s \\\\ Plan' and 'folder' in parents");
    assert.equal(url.searchParams.get("pageSize"), "1");
    assert.equal(url.searchParams.get("includeItemsFromAllDrives"), "true");
    return { files: [{ id: "d1", name: "Plan", mimeType: "application/vnd.google-apps.document", webViewLink: hidden, owners: [hidden] }, { id: hidden }] };
  });
  assert.equal(result.items[0].url, "https://drive.google.com/open?id=d1");
  assert.equal(result.items[0].name, "Plan");
  await run("drive_search", {}, url => { assert.equal(url.searchParams.get("q"), "trashed = false"); return {}; });
});

test("Docs reads nested tabs, paragraphs, and tables, excluding other contents with a text cap", async () => {
  const paragraph = content => ({ paragraph: { elements: [{ textRun: { content, textStyle: { link: { url: hidden } } } }] } });
  const doc = await run("docs_read", { id: "doc1" }, url => {
    assert.equal(url.origin + url.pathname, "https://docs.googleapis.com/v1/documents/doc1");
    assert.equal(url.searchParams.get("includeTabsContent"), "true");
    const table = { table: { tableRows: [{ tableCells: [{ content: [paragraph("In table\n")] }] }] } };
    return { title: "Plan", tabs: [{ title: "A", documentTab: { body: { content: [paragraph("Hello\n"), table] } },
      childTabs: [{ title: "B", documentTab: { body: { content: [paragraph("Second tab\n" + "z".repeat(12_000))] } } }] }] };
  });
  assert.equal(doc.items[0].title, "Plan");
  assert.match(doc.items[0].text, /Hello\nIn table\n\nB\nSecond tab/);
  assert.equal(doc.items[0].text.length, 10_000);
  assert.ok(doc.items[0].truncated);
  const short = await run("docs_read", { id: "doc2" }, () => ({ tabs: [{ documentTab: { body: { content: [
    { tableOfContents: { content: [paragraph("Contents\n")] } }, paragraph("Chapter 1\n"),
  ] } } }] }));
  assert.equal(short.items[0].text, "Contents\nChapter 1\n");
  assert.equal(short.items[0].truncated, false);
});

test("Sheets lists tabs and reads a bounded A1 range without putting tab names in the URL path", async () => {
  const tabs = await run("sheets_tabs", { id: "s1", limit: 1 }, url => {
    assert.equal(url.origin + url.pathname, "https://sheets.googleapis.com/v4/spreadsheets/s1");
    assert.doesNotMatch(url.searchParams.get("fields"), /data/);
    return { properties: { title: "Budget" }, sheets: [
      { properties: { sheetId: 0, title: "Q1", gridProperties: { rowCount: 500, columnCount: 10 } }, data: [hidden] },
      { properties: { title: hidden } },
    ] };
  });
  assert.equal(tabs.title, "Budget");
  assert.deepEqual(tabs.items, [{ title: "Q1", rows: 500, columns: 10, url: "https://docs.google.com/spreadsheets/d/s1/edit#gid=0" }]);
  assert.equal(tabs.more, true);
  const rows = await run("sheets_read", { id: "s1", query: "'Q1 & Q2'!Y4:AB70", limit: 2 }, url => {
    assert.equal(url.origin + url.pathname, "https://sheets.googleapis.com/v4/spreadsheets/s1/values:batchGet");
    assert.deepEqual(url.searchParams.getAll("ranges"), ["'Q1 & Q2'!Y4:AB5"]);
    assert.equal(url.searchParams.get("majorDimension"), "ROWS");
    assert.equal(url.searchParams.get("valueRenderOption"), "FORMATTED_VALUE");
    return { valueRanges: [{ values: [["abc", true, 0, null, hidden], ["d", "f".repeat(5_000), { hidden }], [hidden]] }] };
  });
  assert.deepEqual(rows.items[0], { row: 4, values: ["abc", true, 0, ""] });
  assert.equal(rows.items[1].values[1].length, 512);
  assert.ok(rows.truncated);
  await run("sheets_read", { id: "s1" }, url => {
    assert.equal(url.searchParams.get("ranges"), "A1:J10");
    return { valueRanges: [{ range: "Sheet1!A1:J10" }] };
  });
});

test("Slides reads a window of shape and table text, including groups, without presenter notes or links", async () => {
  const content = value => ({ textElements: [{ textRun: { content: value, style: { link: { url: hidden } } } }] });
  const result = await run("slides_read", { id: "p1", query: "2", limit: 1 }, url => {
    assert.equal(url.origin + url.pathname, "https://slides.googleapis.com/v1/presentations/p1");
    assert.doesNotMatch(url.searchParams.get("fields"), /notesPage/);
    const pageElements = [
      { shape: { text: content("Title\n") } },
      { elementGroup: { children: [{ shape: { text: content("Grouped\n") } }] } },
      { table: { tableRows: [{ tableCells: [{ text: content("Cell\n") }] }] } },
    ];
    return { title: "Pitch", slides: [{}, { pageElements, slideProperties: { notesPage: hidden } }, {}] };
  });
  assert.equal(result.slideCount, 3);
  assert.deepEqual(result.items, [{ number: 2, text: "Title\nGrouped\nCell\n", truncated: false }]);
});

test("Tasks uses a list ID as parent, excludes completed tasks and preserves the scheduled date", async () => {
  const lists = await run("task_lists", { limit: 1 }, url => {
    assert.equal(url.origin + url.pathname, "https://tasks.googleapis.com/tasks/v1/users/@me/lists");
    assert.equal(url.searchParams.get("maxResults"), "1");
    return { nextPageToken: hidden, items: [{ id: "list01=", title: "Projects" }, { id: hidden }] };
  });
  assert.ok(lists.more);
  const result = await run("tasks_open", { parent: lists.items[0].id, limit: 2 }, url => {
    assert.equal(url.origin + url.pathname, "https://tasks.googleapis.com/tasks/v1/lists/list01%3D/tasks");
    assert.equal(url.searchParams.get("showCompleted"), "false");
    assert.equal(url.searchParams.get("showDeleted"), "false");
    assert.equal(url.searchParams.get("maxResults"), "2");
    return { items: [{ id: "t", title: "Walk", due: "2026-07-06T00:00:00Z", notes: "x".repeat(600), selfLink: hidden }] };
  });
  assert.equal(result.items[0].due, "2026-07-06");
  assert.equal(result.items[0].notes.length, 512);
});

test("invalid IDs, ranges, limits and required fields are rejected before requests", async () => {
  let calls = 0;
  const request = async () => { calls++; return {}; };
  for (const [key, action] of Object.entries(actions)) {
    for (const field of [...action.required, ...action.optional].filter(name => name !== "query")) {
      for (const invalid of [".", "..", "a/b", "%2e%2e", "https://untrusted.invalid", "a?x=1", "x".repeat(257)]) {
        await assert.rejects(action.run({ [field]: invalid }, request), /Invalid Google Workspace ID/, key);
      }
    }
    for (const limit of [-1, 0, 1.1, "2", 26]) await assert.rejects(action.run({ limit }, request), /limit/);
    if (action.required.length) await assert.rejects(action.run({}, request));
  }
  for (const query of [" ", "x".repeat(501)]) await assert.rejects(actions.gmail_search.run({ query }, request), /query/);
  for (const query of ["invalid", "2026-01-02/2026-01-01", "2026-02-30/2026-03-05", "2026-01-01T13:00/2026-01-02", "1/2/3"]) {
    await assert.rejects(actions.calendar_events.run({ query }, request), /start\/end/);
  }
  for (const query of ["A1:Z10", "D2:C3", "A20:B2", "A:A", "../batchUpdate", "A1?access_token=evil", "https://untrusted.invalid/"]) {
    await assert.rejects(actions.sheets_read.run({ id: "s", query }, request), /range/);
  }
  await assert.rejects(actions.slides_read.run({ id: "s", query: "0" }, request), /slide/);
  assert.equal(calls, 0);
});

test("a list response cannot turn an ID into a second API path or external link", async () => {
  let count = 0;
  await assert.rejects(actions.gmail_search.run({ query: "is:unread" }, async () => {
    count++;
    return { messages: [{ id: "../sent?access_token=evil" }] };
  }), /Invalid Google Workspace ID/);
  assert.equal(count, 1);
  await assert.rejects(actions.drive_search.run({}, async () => ({ files: [{ id: "https://untrusted.invalid/" }] })), /Invalid Google Workspace ID/);
  await assert.rejects(actions.gmail_read.run({ id: "msg" }, async () => ({ threadId: "../../bad" })), /Invalid Google Workspace ID/);
});
