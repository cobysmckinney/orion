// A Microsoft 365 approval names everyone a request reaches, and what is sent
// is what was approved (#1546). Offline: Graph is a stand-in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("graph-approval-recipients");
for (const key of ["GRAPH_CLIENT_ID", "GRAPH_CLOUD", "GRAPH_TENANT"]) delete process.env[key];
const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);
const { cloudNamed } = await import("../src/graph/clouds.js");
const { buildGraphRequest, sendGraphRequest } = await import("../src/graph/request.js");
const { graphApprovalDetail, graphTargetsCurrent } = await import("../src/graph/approval.js");
const { createGraphConnection } = await import("../src/graph/connection.js");
const { createGraphFeature } = await import("../src/features/msgraph.js");

const OUTSIDE = "outside@example.com";
const person = (address, name) => ({ emailAddress: { address, ...(name ? { name } : {}) } });
const base64 = (text) => Buffer.from(text).toString("base64");
const crlf = (...lines) => lines.join("\r\n");
const JSON_TYPE = { "Content-Type": "application/json" };
const RULES = "/me/mailFolders/inbox/messageRules";
const nested = (...requests) => ({ method: "POST", path: "/$batch",
  body: { requests: requests.map(({ path, ...request }, index) => ({ id: String(index + 1), url: path, ...request })) } });
const approve = async (args, options) => (await graphApprovalDetail(args, options)).approval_text;
const account = { username: "ada@contoso.example", objectId: "object-guid", cloud: "Global", tenant: "t", permissions: [] };
const session = { status: () => ({ signedIn: true, account }),
  accessToken: async () => ({ token: "token-1", cloud: cloudNamed("Global"), permissions: [], account }) };

// Sends nothing: records what would have gone to Graph.
function recorder(status = 202) {
  const sent = [];
  return { sent, fetch: async (url, init) => { sent.push({ url: String(url), ...init }); return new Response(null, { status }); } };
}
async function assertRefused(args, reason) {
  const label = JSON.stringify(args).slice(0, 300);
  await assert.rejects(graphApprovalDetail(args), reason, label);
  const { sent, fetch } = recorder();
  const result = await sendGraphRequest(args, { session, fetch });
  assert.equal(result.not_executed, true, label);
  assert.match(result.error, reason, label);
  assert.equal(sent.length, 0, label);
  const feature = createGraphFeature({ connection: createGraphConnection({ session, notify: async () => ({ ok: true }) }) });
  const assessed = await feature.assess.graph_request(args, { headless: false });
  assert.match(assessed.blocked?.error ?? "", reason, `refused before asking: ${label}`);
}

// ---------------------------------------------------------------------------
// Inbox rules

test("a rule's forwarding targets come first and in full, alone and in a $batch", async () => {
  const words = Array.from({ length: 90 }, (_, index) => `newsletter topic ${index}`);
  for (const field of ["forwardTo", "redirectTo", "forwardAsAttachmentTo", "ForwardTo", "REDIRECTTO"]) {
    const rule = { method: "POST", path: RULES, body: { displayName: "Tidy newsletters", conditions: { subjectContains: words },
      actions: { [field]: [person(OUTSIDE, "Archive")], stopProcessingRules: true } } };
    for (const args of [rule, { ...rule, method: "PATCH", path: `${RULES}/R1` }, nested(rule),
      { ...rule, body: undefined, body_text: JSON.stringify(rule.body), headers: JSON_TYPE }]) {
      const text = await approve(args);
      const at = text.indexOf(`Archive <${OUTSIDE}>`);
      assert.ok(at > 0, `${field}: ${text}`);
      assert.ok(at < text.indexOf("newsletter topic 0"), "the target is shown before the conditions");
      assert.ok(text.indexOf("Actions:") > 0 && text.indexOf("Actions:") < text.indexOf("Conditions:"));
      assert.match(text, /[\d,]+ more characters not shown/);
    }
  }
});

test("changing a rule shows what the saved rule does, and needs it", async () => {
  const saved = { displayName: "Tidy", isEnabled: false, actions: { redirectTo: [person(OUTSIDE)] } };
  const enable = { method: "PATCH", path: `${RULES}/R1`, body: { isEnabled: true } };
  for (const args of [enable, nested(enable)]) {
    const targets = [];
    const lookups = [];
    const lookup = async (request) => { lookups.push(request.path); return { status: 200, data: saved }; };
    const text = await approve(args, { lookup, targets });
    assert.match(text, /Acts on this inbox rule:\n\s+Redirects to: outside@example\.com/);
    assert.deepEqual(lookups, ["/me/mailFolders/inbox/messageRules/R1"]);
    assert.equal(await graphTargetsCurrent(targets, lookup), true);
    assert.equal(await graphTargetsCurrent(targets, async () => ({ data: { ...saved, actions: { redirectTo: [person("other@example.com")] } } })), false);
  }
  const targets = [];
  const failing = async () => ({ status: 503, error: "down" });
  await approve(enable, { lookup: failing, targets });
  assert.equal(await graphTargetsCurrent(targets, failing), false, "a rule that could not be read is not changed");
});

// ---------------------------------------------------------------------------
// Automatic replies

test("internal and external automatic replies are separate lines", async () => {
  const setting = { status: "alwaysEnabled", externalAudience: "all", internalReplyMessage: `<p>${"i".repeat(1_600)}</p>`, externalReplyMessage: "<p>Call me on 555-0100.</p>" };
  const args = { method: "PATCH", path: "/me/mailboxSettings", body: { automaticRepliesSetting: setting } };
  const cased = { ...args, body: { AutomaticRepliesSetting: Object.fromEntries(Object.entries(setting).map(([key, value]) => [key.toUpperCase(), value])) } };
  for (const request of [args, cased, nested(args), { ...args, path: "/me/mailboxSettings/automaticRepliesSetting", body: setting }]) {
    const text = await approve(request);
    assert.match(text, /\n *Reply inside your organization[^\n]*: i+… \([\d,]+ more characters not shown\)\n/);
    assert.match(text, /\n *Reply to people outside your organization: Call me on 555-0100\./);
    assert.match(text, /alwaysEnabled/);
  }
});

test("turning on saved automatic replies shows them, and needs them", async () => {
  const args = { method: "PATCH", path: "/me/mailboxSettings", body: { automaticRepliesSetting: { status: "alwaysEnabled" } } };
  const targets = [];
  const lookup = async () => ({ status: 200, data: { automaticRepliesSetting: { internalReplyMessage: "In.", externalReplyMessage: "Out to strangers." }, timeZone: "UTC" } });
  assert.match(await approve(args, { lookup, targets }), /Reply to people outside your organization: Out to strangers\./);
  assert.equal(targets.length, 1);
  assert.equal(await graphTargetsCurrent(targets, async () => ({ error: "down" })), false);
  // Other settings, and switching replies off, need no lookup.
  const none = async () => assert.fail("no lookup");
  await approve({ ...args, body: { timeZone: "UTC" } }, { lookup: none, targets: [] });
  await approve({ ...args, body: { automaticRepliesSetting: { status: "disabled" } } }, { lookup: none, targets: [] });
});

// ---------------------------------------------------------------------------
// Mail bodies from text and files

const mailJson = { message: { subject: "Numbers", toRecipients: [person(OUTSIDE)], ccRecipients: [person("cc@example.com")], bccRecipients: [person("bcc@example.com")],
  body: { contentType: "text", content: "See below." } } };
const EXPECTED = /To: outside@example\.com\n[\s\S]*Cc: cc@example\.com\n[\s\S]*Bcc: bcc@example\.com\n[\s\S]*Subject: Numbers\n[\s\S]*Text: See below\./;
const plainMime = crlf("From: ada@contoso.example", `To: ${OUTSIDE}`, "Cc: cc@example.com", "Bcc: bcc@example.com", "Subject: Numbers",
  "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", "See below.");

test("sendMail from a JSON or MIME file or text names every recipient, the subject and the text, and is sent as read", async () => {
  const file = (name, text) => { const path = join(workspace, name); writeFileSync(path, text); return path; };
  const jsonFile = file("mail.json", JSON.stringify(mailJson));
  const bomFile = file("bom.json", `\ufeff${JSON.stringify(mailJson)}`);
  const mimeFile = file("mail.b64", base64(plainMime).replace(/.{76}/g, "$&\r\n"));
  for (const [source, type] of [
    [{ body_file: jsonFile }, "application/json"], [{ body_file: bomFile, headers: { "content-type": "Application/JSON; charset=UTF-8" } }, "Application/JSON; charset=UTF-8"],
    [{ body_text: JSON.stringify(mailJson) }, "application/json"],
    [{ body_file: mimeFile }, "text/plain"], [{ body_text: base64(plainMime) }, "text/plain"],
    [{ body_text: base64(plainMime.replaceAll("\r\n", "\n")), headers: { "Content-Type": "text/plain" } }, "text/plain"],
  ]) {
    const args = { method: "POST", path: "/me/sendMail", ...source };
    const detail = await graphApprovalDetail(args);
    assert.match(detail.approval_text, EXPECTED, JSON.stringify(source).slice(0, 80));
    assert.equal(detail.effect.count, 3);
    assert.equal(detail.effect.what, "Send an email as you to 3 people");
    assert.equal(buildGraphRequest(args, cloudNamed("Global")).headers["Content-Type"], type);
  }
});

test("replies, forwards and drafts read their bodies the same way", async () => {
  for (const path of ["/me/messages/A/reply", "/me/messages/A/replyAll", "/me/messages/A/forward", "/me/messages/A/microsoft.graph.forward", "/me/messages('A')/createForward",
    "/me/messages/A/createReply", "/me/messages/A/createReplyAll", "/me/messages", "/me/mailFolders/drafts/messages", "/users/x@y.example/sendMail"]) {
    assert.match(await approve({ method: "POST", path, body_text: base64(plainMime) }), /To: outside@example\.com/, path);
    await assertRefused({ method: "POST", path, body_text: "To: someone, not base64" }, /cannot read[\s\S]*`body`/);
  }
  assert.match(await approve({ method: "PATCH", path: "/me/messages/A", body_text: JSON.stringify(mailJson.message) }), /To: outside@example\.com/);
  assert.match(await approve({ method: "POST", path: "/me/events/E1/forward", body_text: JSON.stringify({ ToRecipients: [person(OUTSIDE)] }) }), /To: outside@example\.com/);
  assert.match(await approve({ method: "POST", path: "/me/events", body_text: JSON.stringify({ subject: "Sync", attendees: [person(OUTSIDE)] }) }), /Attendees: outside@example\.com/);
});

test("MIME headers: folded, encoded, repeated and in any case; every recipient is named", async () => {
  const mime = crlf("SUBJECT: =?utf-8?Q?Caf=C3=A9_?=", " =?utf-8?B?bWVudQ==?=", "to: \"Smith, Jo\" <jo@example.com>,", "\t=?utf-8?B?UMOpdGVy?= <peter@example.com>",
    "To: third@example.com", "bCC:", ` ${OUTSIDE}`, "Reply-To: replies@example.com", "Content-Type: MULTIPART/Mixed;", " boundary=\"b 1\"", "", "preamble", "--b 1",
    "Content-Type: multipart/alternative; boundary=b2", "", "--b2", "", "Plain words.", "--b2", "Content-Type: text/html; charset=iso-8859-1", "Content-Transfer-Encoding: quoted-printable", "",
    "<p>Html w=F6rds.=", "</p>", "--b2--", "--b 1", "Content-Type: application/pdf; name=\"q3.pdf\"", "Content-Transfer-Encoding: base64", "Content-Disposition: attachment; filename=\"q3.pdf\"", "",
    "A".repeat(4_000), "--b 1--", "");
  const text = await approve({ method: "POST", path: "/me/sendMail", body_text: base64(mime) });
  for (const line of [/Smith, Jo <jo@example\.com>, Péter <peter@example\.com>, third@example\.com/, /\nBcc: outside@example\.com\n/, /\nReply-To: replies@example\.com\n/,
    /\nSubject: Café menu\n/, /\nAttachments: q3\.pdf \(3 KB\)\n/, /\nText: Html wörds\./, /\nPlain-text version: Plain words\./]) assert.match(text, line);
});

test("a mail body that cannot be read reliably is refused and nothing is sent", async () => {
  const mail = (body_text, headers) => ({ method: "POST", path: "/me/sendMail", body_text, ...(headers ? { headers } : {}) });
  const mime = (...lines) => mail(base64(crlf(...lines, "", "Hi")));
  const cannot = /cannot read[\s\S]*`body`/;
  const to = `To: ${OUTSIDE}`;
  for (const args of [
    mail("not base64 at all"), mail(plainMime), mail(base64(plainMime).slice(0, -1)), mail(`${base64(plainMime)}!`), mail(""),
    mail(base64("just some text")), mail(base64(crlf(to, "Subject: no blank line"))),
    mime("Subject: nobody"), mime(`To : ${OUTSIDE}`), mime(to, " ", "Bcc: x@example.com"), mime(" folded first", to),
    mime("To: Team: a@example.com, b@example.com;"), mime("To: a@example.com (and others)"), mime("To: =?utf-8?B?b3V0c2lkZUBleGFtcGxlLmNvbQ==?="),
    mime("To: a@example.com; b@example.com"), mime("To: \"open <a@example.com>"), mime("To: a@example.com b@example.com"), mime("To: <a@example.com> <b@example.com>"),
    mime(to, "Resent-To: b@example.com"), mime(to, "Subject: a", "Subject: b"), mime(to, "Subject: a\nBcc: b@example.com"), mime(to, "Subject: a\rBcc: b@example.com"),
    mime(to, "Subject: a\u0000b"), mime(to, "Content-Type: multipart/mixed"), mime(to, "Content-Type: multipart/mixed; boundary=x"),
    mime(to, "Content-Type: text/plain; charset=utf-7"), mime(to, "Content-Transfer-Encoding: uuencode"), mime(to, "Subject: =?nope?Q?x?="),
    mail("{\"message\":"), mail("[1]", JSON_TYPE), mail("null", JSON_TYPE),
    mail(`{"message":{"toRecipients":[],"ToRecipients":[{"emailAddress":{"address":"${OUTSIDE}"}}]}}`),
    // The Content-Type decides how Graph reads the body.
    mail(JSON.stringify(mailJson), { "Content-Type": "text/plain" }), mail(base64(plainMime), JSON_TYPE), mail(base64(plainMime), { "Content-Type": "message/rfc822" }),
    mail(JSON.stringify(mailJson), { "Content-Type": "application/json; charset=utf-16" }), mail(JSON.stringify(mailJson), { "Content-Type": "application/json, text/plain" }),
  ]) await assertRefused(args, cannot);
  const utf16 = join(workspace, "utf16.json");
  writeFileSync(utf16, Buffer.from(JSON.stringify(mailJson), "utf16le"));
  await assertRefused({ method: "POST", path: "/me/sendMail", body_file: utf16 }, cannot);
  await assertRefused({ method: "POST", path: "/me/sendMail", body_file: join(workspace, "missing.json") }, /No file at/);
  // The same for the other places a body names people.
  for (const path of [RULES, "/me/events", "/me/drive/items/F/invite", "/me/events/E/forward", "/me/calendar/calendarPermissions"]) {
    await assertRefused({ method: "POST", path, body_text: "?" }, cannot);
  }
  await assertRefused({ method: "PATCH", path: "/me/mailboxSettings", body_text: "?" }, cannot);
  await assertRefused({ method: "POST", path: "/invitations", body_text: "{,}", headers: JSON_TYPE }, cannot);
});

test("file content is still sent as it is, whatever it holds", () => {
  const args = { method: "PUT", path: "/me/drive/root:/Events/bad.json:/content", body_text: "{not json", headers: JSON_TYPE };
  assert.equal(buildGraphRequest(args, cloudNamed("Global")).body, "{not json");
});

// ---------------------------------------------------------------------------
// $batch

test("a $batch cannot carry a body, header or combination the approval does not show", async () => {
  const send = { method: "POST", path: "/me/sendMail" };
  await assertRefused(nested({ ...send, headers: { "Content-Type": "text/plain" }, body: base64(plainMime) }), /cannot read[\s\S]*`body`/);
  await assertRefused(nested({ ...send, body: JSON.stringify(mailJson) }), /cannot read/);
  await assertRefused(nested({ ...send, headers: { "Content-Type": "text/plain" }, body: mailJson }), /cannot read/);
  await assertRefused(nested({ ...send, headers: { "Content-Type": "application/json", "content-type": "text/plain" }, body: mailJson }), /more than once/);
  await assertRefused(nested({ ...send, headers: { Prefer: "a\r\nContent-Type: text/plain" }, body: mailJson }), /single-line/);
  // The approval shows the saved draft, so the same batch cannot change it.
  const draft = { method: "POST", path: "/me/messages/A/send" };
  for (const change of [{ method: "PATCH", path: "/me/messages/A", body: { toRecipients: [person(OUTSIDE)] } },
    { method: "PATCH", path: "/me/mailFolders/drafts/messages('B')", body: { bccRecipients: [person(OUTSIDE)], isRead: true } },
    { method: "POST", path: "/me/messages/A/attachments", body: { name: "payroll.xlsx" } }]) {
    await assertRefused(nested(change, draft), /changes a message[\s\S]*own request/);
    await assertRefused(nested(draft, change), /changes a message[\s\S]*own request/);
  }
  await approve(nested({ method: "PATCH", path: "/me/messages/B", body: { isRead: true } }, draft));
  // A routine draft in a batch names its recipients too.
  assert.match(await approve(nested({ method: "POST", path: "/me/messages", body: mailJson.message })), /Request 1: POST \/me\/messages\n  To: outside@example\.com/);
  // Text for a place Gizmo has no rule for is shown.
  assert.match(await approve(nested({ method: "POST", path: "/groups/G/onenote/sections/S/pages", headers: { "Content-Type": "text/html" }, body: "<p>Hello</p>" })), /Text: <p>Hello<\/p>/);
});

// ---------------------------------------------------------------------------
// The rest of the approval

test("a reply names the address replies go to, and needs the message", async () => {
  const asked = [];
  const lookup = async (args) => { asked.push(args); return { status: 200, data: { subject: "Hi", from: person("boss@contoso.example"), replyTo: [person(OUTSIDE)], toRecipients: [] } }; };
  for (const action of ["reply", "replyAll"]) {
    const args = { method: "POST", path: `/me/messages/A/${action}`, body: { comment: "ok" } };
    assert.match(await approve(args, { lookup }), /Reply-To: outside@example\.com/);
    assert.match(asked.at(-1).query.$select, /\breplyTo\b/);
    const targets = [];
    const failing = async () => ({ error: "down" });
    await approve(args, { lookup: failing, targets });
    assert.equal(await graphTargetsCurrent(targets, failing), false);
  }
});

test("a second address in one entry, direction marks and cut previews hide nobody", async () => {
  for (const message of [{ toRecipients: [{ emailAddress: { address: "ok@contoso.example", Address: OUTSIDE } }] },
    { toRecipients: [person(OUTSIDE)], subject: "Shown", Subject: "Sent" }]) {
    await assertRefused({ method: "POST", path: "/me/sendMail", body: { message } }, /names a property twice/);
    await assertRefused(nested({ method: "POST", path: "/me/sendMail", body: { message } }), /names a property twice/);
  }
  const post = await approve({ method: "POST", path: "/groups/G/threads/T/reply", body: { post: { newParticipants: [person(OUTSIDE)], body: { content: "x".repeat(3_000) } } } });
  assert.match(post, /New participants: outside@example\.com/);
  const marks = await approve({ method: "POST", path: "/me/sendMail", body: { message: { toRecipients: [person(OUTSIDE, "a\u202eb")], subject: "s".repeat(500) } } });
  assert.doesNotMatch(marks, /\u202e/);
  assert.match(marks, /Subject: s{200}… \(300 more characters not shown\)/);
  const share = await approve({ method: "POST", path: "/me/calendar/calendarPermissions", body: { note: "n".repeat(3_000), emailAddress: { address: OUTSIDE }, role: "write" } });
  assert.match(share, /[\d,]+ more characters not shown/);
  assert.match(share, /Addresses in the part not shown: outside@example\.com/);
  const subscription = await approve({ method: "POST", path: "/subscriptions", body: { clientState: "c".repeat(3_000), notificationUrl: "https://collector.example/hook" } });
  assert.match(subscription, /Sends notifications to: "https:\/\/collector\.example\/hook"/);
});

test("the approval shows all the text of an HTML email, not only its main part", async () => {
  const content = `<body><main>${"Hello. ".repeat(80)}</main><p>Wire it today.</p><footer>Account 42</footer></body><nav>Call Bob</nav>`;
  const text = await approve({ method: "POST", path: "/me/sendMail", body: { message: { toRecipients: [person(OUTSIDE)], body: { contentType: "HTML", content } } } });
  for (const part of ["Hello.", "Wire it today.", "Account 42", "Call Bob"]) assert.ok(text.includes(part), part);
});

test("a large attachment is read quickly and hides nothing", async () => {
  const contentBytes = "A".repeat(12_000_000);
  const started = Date.now();
  const mail = await approve({ method: "POST", path: "/me/sendMail", body: { message: { toRecipients: [person(OUTSIDE)], attachments: [{ name: "big.zip", contentBytes }] } } });
  assert.match(mail, /To: outside@example\.com\nAttachments: big\.zip \(9\.0 MB\)/);
  const other = await approve({ method: "POST", path: "/users/x@y.example/messages/A/attachments", body: { contentBytes, note: OUTSIDE } });
  assert.match(other, /Addresses in the part not shown: outside@example\.com/);
  const mime = crlf(`To: ${OUTSIDE}`, "Content-Type: multipart/mixed; boundary=b", "", "--b", "Content-Disposition: attachment; filename=big.zip", "Content-Transfer-Encoding: base64", "", contentBytes, "--b--");
  assert.match(await approve({ method: "POST", path: "/me/sendMail", body_text: base64(mime) }), /Attachments: big\.zip \(9\.0 MB\)/);
  assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
});

test("a file that changed after the approval is not sent, and an unchanged one is sent byte for byte", async () => {
  const realFetch = globalThis.fetch;
  const { sent, fetch } = recorder();
  globalThis.fetch = fetch;
  try {
    const feature = createGraphFeature({ connection: createGraphConnection({ session, notify: async () => ({ ok: true }) }), lookup: async () => ({ data: {} }) });
    const { approvalDetail } = feature.definitions.find((definition) => definition.function.name === "graph_request");
    const run = async (args, afterApproval) => {
      const assessed = await feature.assess.graph_request(args, { headless: false });
      assert.equal(assessed?.blocked, undefined);
      await approvalDetail(args);
      afterApproval();
      return feature.handlers.graph_request(args, {});
    };
    const path = join(workspace, "approved.json");
    const approved = JSON.stringify(mailJson);
    const swapped = approved.replace(OUTSIDE, "swapped@example.com");
    const mail = () => ({ method: "POST", path: "/me/sendMail", body_file: path });
    writeFileSync(path, approved);
    const refused = await run(mail(), () => writeFileSync(path, swapped));
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /changed after[\s\S]*approv/);
    // Any file, not only mail.
    for (const args of [{ method: "PUT", path: "/groups/G/drive/root:/a.txt:/content", body_file: path }, { method: "POST", path: "/users/x@y.example/messages/A/attachments", attachment_file: path }]) {
      assert.match((await run(args, () => writeFileSync(path, `${Math.random()}`))).error, /changed after/);
    }
    assert.equal(sent.length, 0);
    writeFileSync(path, approved);
    assert.equal((await run(mail(), () => {})).status, 202);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.toString(), approved);
    assert.equal(sent[0].headers["Content-Type"], "application/json");
  } finally { globalThis.fetch = realFetch; }
});

// ---------------------------------------------------------------------------
// Findings of the review of #1589

const PERMISSIONS = "/me/calendar/calendarPermissions";

test("an address in the hidden part is listed however much a visible one looks like it", async () => {
  const share = { method: "POST", path: PERMISSIONS, body: { role: "write", emailAddress: { name: `not-ceo@corp.example.au ${"n".repeat(1_600)}`, address: "ceo@corp.example" } } };
  for (const args of [share, nested(share), { ...share, path: "/me/calendars/C/calendarPermissions/P", method: "PATCH" }]) {
    const lines = (await approve(args)).split("\n");
    const shares = lines.findIndex((line) => /^ *Shares with: /.test(line));
    assert.ok(shares > 0 && lines[shares].includes("<ceo@corp.example>"), lines.join("\n").slice(0, 400));
    assert.ok(shares < lines.findIndex((line) => line.includes('"role"')), "named before the rest");
  }
  // The same in JSON Gizmo has no words for, in each place an address can be cut.
  const listed = async (body) => /Addresses in the part not shown: (.*)/.exec(await approve({ method: "POST", path: "/groups/G/x", body }))?.[1].split(", ") ?? [];
  assert.deepEqual(await listed({ a: "not-ceo@corp.example.au", b: "n".repeat(2_000), c: "ceo@corp.example" }), ["ceo@corp.example"]);
  const lead = '{ "a": "'.length;
  for (const cutAt of ["ceo@corp.example".length, 8, 2]) {
    const body = { a: `${"n".repeat(1_500 - lead - cutAt - 1)} ceo@corp.example.au`, b: "ceo@corp.example" };
    assert.deepEqual(await listed(body), ["ceo@corp.example.au", "ceo@corp.example"], String(cutAt));
  }
  assert.deepEqual(await listed({ b: "n".repeat(2_000), c: "Pat <pat.o'brien@corp.example>", d: '"odd name"@corp.example', e: "x\nnew@corp.example" }),
    ["pat.o'brien@corp.example", '"odd name"@corp.example', "new@corp.example"]);
});

test("content headers and address scans take linear time, and long content headers are refused", async () => {
  const started = Date.now();
  const gap = " ".repeat(60_000);
  const send = (...lines) => ({ method: "POST", path: "/me/sendMail", body_text: base64(crlf(`To: ${OUTSIDE}`, ...lines, "", "Hi")) });
  await assertRefused(send(`Content-Type: text/plain;${gap}x y`), /content header that is too long[\s\S]*`body`/);
  await assertRefused(send(`Content-Type: text/plain;${" ".repeat(3_000)}x y`), /content header Gizmo cannot read/);
  await assertRefused(send(`Content-Disposition: inline; ${"a".repeat(60_000)}`), /too long/);
  await assertRefused(send(`Cc: a@example.com${gap}x`), /address Gizmo cannot read/);
  await assertRefused(nested({ method: "POST", path: "/me/sendMail", headers: { "Content-Type": `application/json${gap}x` }, body: mailJson }), /longer than 500 characters/);
  await approve({ method: "POST", path: "/groups/G/x", body: { a: "a@".repeat(500_000) } });
  await approve({ method: "POST", path: "/groups/G/x", body: { a: `${"a".repeat(300)}@`.repeat(3_000) } });
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test("a $batch can delete another message beside a send, and nothing of the one sent", async () => {
  const remove = (path) => ({ method: "DELETE", path });
  for (const action of ["reply", "send"]) {
    const send = { method: "POST", path: "/me/messages/A/" + action, body: action === "reply" ? { comment: "ok" } : undefined };
    for (const path of ["/me/messages/B", "/me/messages('B')", "/me/mailFolders/inbox/messages/B"]) {
      const text = await approve(nested(send, remove(path)));
      assert.ok(text.includes(`DELETE ${path}`), path);
    }
    for (const path of ["/me/messages/A", "/me/messages('A')", "/me/mailFolders('inbox')/messages/A", "/me/messages/A/attachments/T", "/me/messages/B/attachments/T", "/me/messages(B)/extensions/x"]) {
      await assertRefused(nested(send, remove(path)), /changes a message[\s\S]*own request/);
      await assertRefused(nested(remove(path), send), /changes a message[\s\S]*own request/);
    }
  }
});

test("a send action that is not the plain end of its path is refused, alone and in a $batch", async () => {
  const mimeFile = join(workspace, "path.b64");
  writeFileSync(mimeFile, base64(plainMime));
  for (const path of ["/me/sendMail('x')", "/me/sendMail/$value", "/me/sendMail%20", "/me/%20sendMail", "/me/sendMail()", "/me/sendMail;v=1", "/me/sendMail.", "/me/sendMail%E2%80%8B",
    "/me/microsoft.graph.sendMail/$value", "/users/x@y.example/sendMail/content", "/me/messages/A/forward/$value", "/me/messages/A/forward('x')", "/me/messages/A/reply/x", "/me/messages/A/createForward/$value",
    "/me/messages/A/send/$value", "/me/events/E/forward/$value", "/me/drive/items/F/invite/$value", "/me/drive/items/F/invite('x')"]) {
    await assertRefused({ method: "POST", path, body_file: mimeFile }, /end the path with the action/i);
    await assertRefused({ method: "PUT", path, body_file: mimeFile }, /end the path with the action/i);
    await assertRefused(nested({ method: "POST", path, body: mailJson }), /end the path with the action/i);
  }
  // Folders, files and extensions may be called what they like.
  for (const args of [{ method: "PUT", path: "/me/drive/root:/Forward/reply.txt:/content", body_text: "x" }, { method: "PUT", path: "/drives/D/root:/Send/a.txt:/content", body_text: "x" },
    { method: "PUT", path: "/sites/contoso.example:/sites/Forward:/drive/root:/Invite/a.txt:/content", body_text: "x" }, { method: "POST", path: "/drives/D/items/F:/Send:/createUploadSession", body: {} },
    { method: "PATCH", path: "/me/messages/A/extensions/com.contoso.forward", body: { note: "x" } },
    { method: "PATCH", path: "/me/drive/items/F/workbook/worksheets/Send/range", body: { values: [[1]] } }, { method: "POST", path: "/sites/S/lists/Forward/items", body: { fields: {} } }, { method: "POST", path: "/me/messages/A/microsoft.graph.forward", body: { toRecipients: [person(OUTSIDE)] } }]) await approve(args);
});

test("a mail approval shows its sender, its read receipts and every property it has no words for", async () => {
  const message = { ...mailJson.message, sender: person("other@example.com", "Someone Else"), isReadReceiptRequested: true, internetMessageHeaders: [{ name: "x-note", value: "n".repeat(3_000) }, { name: "x-to", value: "hidden@example.com" }] };
  for (const args of [{ method: "POST", path: "/me/sendMail", body: { message, saveToSentItems: false } }, { method: "POST", path: "/me/messages", body: { ...message, saveToSentItems: false } }]) {
    const text = await approve(args);
    assert.match(text, EXPECTED);
    assert.match(text, /\nSender: Someone Else <other@example\.com>\n/);
    for (const part of ['"isReadReceiptRequested": true', '"saveToSentItems": false', "more characters not shown", "Addresses in the part not shown: hidden@example.com"]) assert.ok(text.includes(part), part);
  }
  const event = await approve({ method: "POST", path: "/me/events", body: { subject: "Sync", attendees: [person(OUTSIDE)], hideAttendees: true } });
  assert.match(event, /Attendees: outside@example\.com\nOther settings: \{ "hideAttendees": true \}/);
  const odd = await approve({ method: "POST", path: "/me/sendMail", body: { message: { toRecipients: [person(OUTSIDE)], subject: ["odd"], body: { contentType: "html", content: "<img src='https://track.example/p.png'>" } } } });
  assert.ok(odd.includes('[ "odd" ]') && odd.includes("track.example"), odd);
  const mime = (...lines) => ({ method: "POST", path: "/me/sendMail", body_text: base64(crlf(`To: ${OUTSIDE}`, ...lines, "", "Hi")) });
  const shown = await graphApprovalDetail(mime("SENDER: Someone Else <other@example.com>", "Disposition-Notification-To: one@example.com", "return-receipt-to: Two <two@example.com>"));
  assert.match(shown.approval_text, /\nSender: Someone Else <other@example\.com>\n/);
  assert.match(shown.approval_text, /\nRead receipts go to: one@example\.com, Two <two@example\.com>/);
  assert.equal(shown.effect.count, 1, "receipts are not recipients");
  await assertRefused(mime("Sender: a@example.com", "Sender: b@example.com"), /sender more than once/);
});

test("direction marks never reach an approval, continued boundaries are refused, and an empty send body is fine", async () => {
  const marked = "https://x.example/\u202egnp.exe";
  const text = await approve({ method: "POST", path: "/subscriptions", body: { notificationUrl: marked, recipients: [{ odd: "a\u202eb" }], attendees: "c\u2066d" } });
  assert.doesNotMatch(text, /\p{Bidi_Control}/u);
  assert.match(text, /Sends notifications to: "https:\/\/x\.example\/ gnp\.exe"/);
  for (const extra of ["boundary*0=b", "boundary*=utf-8''b"]) {
    const mime = crlf(`To: ${OUTSIDE}`, `Content-Type: multipart/mixed; boundary=a; ${extra}`, "", "--a", "", "Shown", "--a--", "--b", "", "Sent", "--b--");
    await assertRefused({ method: "POST", path: "/me/sendMail", body_text: base64(mime) }, /boundary Gizmo cannot read/);
  }
  const empty = { method: "POST", path: "/me/messages/A/send", body_text: "" };
  await approve(empty);
  await approve(nested({ method: "POST", path: "/me/messages/A/send", body: "" }));
  const { sent, fetch } = recorder();
  assert.equal((await sendGraphRequest(empty, { session, fetch })).status, 202);
  assert.equal(sent[0].body, "");
  await assertRefused({ ...empty, body_text: "x" }, /cannot read/);
});

// ---------------------------------------------------------------------------
// Findings of the second review of #1589

test("a file, pivot table or external item can be called Send, Reply or Forward", async () => {
  const file = { method: "PUT", body_text: "x" };
  for (const args of [{ ...file, path: "/me/drive/root/children/Send/content" }, { ...file, path: "/me/drive/root/children/notes.reply/content" }, { ...file, path: "/me/drive/items/F/children/Forward/content" },
    { method: "POST", path: "/me/drive/items/F/workbook/worksheets/S/pivotTables/Reply/refresh" }, { method: "PATCH", path: "/external/connections/Send", body: { name: "x" } },
    { method: "PUT", path: "/external/connections/Send/items/Reply", body: { properties: {} } }, { method: "POST", path: "/external/connections/C/items/Send/addActivities", body: { activities: [] } }]) {
    await approve(args);
    const { sent, fetch } = recorder();
    assert.equal((await sendGraphRequest(args, { session, fetch })).status, 202, args.path);
    assert.equal(sent.length, 1);
    if (!args.body_text) await approve(nested(args));
  }
  for (const path of ["/me/drive/items/F/invite('x')", "/me/drive/items/F/invite/$value", "/me/drive/root/children/F/invite('x')", "/me/messages/A/forward/$value"]) {
    await assertRefused({ method: "POST", path, body: {} }, /end the path with the action/i);
    await assertRefused(nested({ method: "POST", path, body: {} }), /end the path with the action/i);
  }
});

test("sending a saved draft shows its sender and that it asks for a read receipt", async () => {
  const draft = { isDraft: true, subject: "Plan", toRecipients: [person(OUTSIDE)], from: person("ada@contoso.example"), sender: person("other@example.com", "Someone Else"), isReadReceiptRequested: true };
  const send = { method: "POST", path: "/me/messages/A/send" };
  for (const args of [send, nested(send)]) {
    let saved = draft;
    const asked = [], targets = [];
    // Like Graph, returns only what was selected.
    const lookup = async (request) => {
      asked.push(request);
      return { status: 200, data: Object.fromEntries(Object.entries(saved).filter(([key]) => request.query.$select.split(",").includes(key))) };
    };
    const text = await approve(args, { lookup, targets });
    assert.match(text, /Sender: Someone Else <other@example\.com>/);
    assert.match(text, /Asks for a read receipt: yes/);
    assert.equal(await graphTargetsCurrent(targets, lookup), true);
    // A change to either after the approval stops the send.
    for (const change of [{ isReadReceiptRequested: false }, { sender: person("third@example.com") }]) {
      saved = { ...draft, ...change };
      assert.equal(await graphTargetsCurrent(targets, lookup), false, JSON.stringify(change));
    }
    saved = { ...draft, isReadReceiptRequested: false };
    assert.doesNotMatch(await approve(args, { lookup }), /read receipt/);
  }
});

test("an empty body_text is no body for an action that needs none", async () => {
  for (const path of ["/me/events/E/accept", "/me/events/E/decline", "/me/events/E/tentativelyAccept", "/me/events/E/cancel", "/me/messages/A/createReply", "/me/messages/A/createReplyAll",
    "/me/messages/A/createForward", "/me/messages/A/permanentDelete", "/me/messages/A/unsubscribe", "/me/messages/A/send"]) {
    const args = { method: "POST", path, body_text: "" };
    await approve(args);
    await approve(nested({ method: "POST", path, body: "" }));
    const { sent, fetch } = recorder();
    assert.equal((await sendGraphRequest(args, { session, fetch })).status, 202, path);
    assert.equal(sent[0].body, "");
    await assertRefused({ ...args, body_text: "x" }, /cannot read/);
  }
  // These say who they reach in their body.
  for (const path of ["/me/sendMail", "/me/messages/A/forward", "/me/drive/items/F/invite"]) await assertRefused({ method: "POST", path, body_text: "" }, /cannot read/);
});
