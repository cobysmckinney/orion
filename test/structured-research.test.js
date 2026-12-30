// The optional evidence brief refreshes a saved report with the same tools
// as any other workflow. Exercise the refresh against a real artifact.
import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { askBefore } from "./helpers/approval-rules.js";

const { home: fixture, workspace } = agentFixture("structured-research");

const { readBuiltInSkills } = await import("../src/built-in-skills.js");
const { CONFIG_DIR, CONFIG_PATH, MAX_WORKFLOW_CHARS } = await import("../src/constants.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { readFileTool } = await import("../src/tools.js");
const { default: feature, createArtifactTool } = await import("../src/features/artifacts.js");
const { default: bots } = await import("../src/features/bots.js");
const { createAgent } = await import("../src/agent.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { createComparisonActions } = await import("../src/desktop/comparison-actions.js");
const { artifactStamp, createArtifactReview } = await import("../src/desktop/artifact-actions.js");
const { fileRevision } = await import("../src/file-writes.js");
const { createBot, deleteBot } = await import("../src/bots.js");
const { botChatDirectory } = await import("../src/desktop/bots-data.js");
const { callsWith, final } = await import("./helpers/model-replies.js");
const { checkedPage, compareClaims, comparisonHtml, readComparison } = await import("../src/artifacts/comparison.js");
const { replySummary } = await import("../src/reply-records.js");
const { artifactOf } = await import("../src/desktop/renderer/artifact-view.js");

const { activeWorkflows } = await import("../src/optional-skills/workflows.js");
const [brief] = activeWorkflows(["evidence-brief"], []);
const [mail] = activeWorkflows(["mail-digest"], []);

test("the optional brief covers claim ids, source dates, freshness, conflicts and open questions", () => {
  assert.ok(!readBuiltInSkills().some(skill => [brief.name, mail.name].includes(skill.name)));
  assert.match(brief.description, /^Use for research/);
  assert.match(brief.content, /id \(C1, C2/);
  assert.match(brief.content, /source URL and title, source date or “undated”/);
  assert.match(brief.content, /date you fetched it/);
  assert.match(brief.content, /Mark unsupported claims unavailable/);
  assert.match(brief.content, /Never guess a date/);
  assert.match(brief.content, /current, aging or stale/);
  assert.match(brief.content, /conflicts and open questions/);
  assert.match(brief.content, /what could not be verified/);
});

test("a refresh re-reads the earlier report and sources, with explicit handling of incomplete checks", () => {
  assert.match(brief.content, /open the earlier report with read_file, then web_fetch every public source again/);
  assert.match(brief.content, /unchanged, changed \(old to new\), newly stale, new or dropped/);
  assert.match(brief.content, /changes since last verified run/i);
  assert.match(brief.content, /same path with overwrite: true when authorized/);
  assert.match(brief.content, /missing or unreadable baseline/);
  assert.match(brief.content, /preserve the last verified date/);
});

test("a recurring run gets a self-contained prompt and says when an unattended save was skipped", () => {
  assert.match(brief.content, /schedule_task with a self-contained prompt covering topic, criteria, sources, path/);
  assert.match(brief.content, /saving needs approval unattended, return the findings in the run report and say the file was not saved/);
});

test("the optional digest can compare runs without enabling a second skill", () => {
  assert.match(mail.content, /sender, subject and received date/);
  assert.match(mail.content, /last verified report/);
  assert.match(mail.content, /new, changed and resolved threads/);
  assert.match(mail.content, /unattended run keep the mailbox read-only/);
});

test("both workflows fit one request's workflow budget together", () => {
  const sections = [brief, mail].map(skill => `### Skill: ${skill.name}\n${skill.content}`).join("\n\n");
  assert.ok(sections.length <= MAX_WORKFLOW_CHARS);
});

test("the tools used to refresh the research report exist", () => {
  const known = new Set(TOOL_DEFINITIONS.map((definition) => definition.name ?? definition.function?.name));
  for (const definition of [...feature.definitions, ...bots.definitions]) known.add(definition.name ?? definition.function?.name);
  for (const name of ["create_artifact", "read_file", "web_fetch", "web_search", "extract_document", "schedule_task"]) {
    assert.ok(brief.content.includes(name) && known.has(name), name);
  }
});

test("the report is a real artifact file that a refresh reads back and replaces at the same path", async () => {
  const folder = join(fixture, "reports");
  mkdirSync(folder);
  const state = feature.createState({ ui: {} });
  const context = { state, ui: {} };
  const page = (verified, ledger) => `<!doctype html><h1>Trackers</h1><p>Last verified: ${verified}</p><table><tr><td>C1</td><td>${ledger}</td></tr></table>` +
    "<h2>Changes since last verified run</h2><p>none</p>";

  const first = await createArtifactTool({ type: "html", title: "Trackers", path: folder, html: page("2026-12-01", "Pro plan $10") }, context);
  assert.equal(first.ok, true, first.error);
  assert.equal(first.action, "artifact_created");
  assert.equal(state.items[0].comparison, undefined, "an ordinary report stays an ordinary HTML file");

  // The earlier report is read back with the file tool, as the workflow says.
  const earlier = readFileTool({ path: first.path });
  assert.match(JSON.stringify(earlier), /Last verified: 2026-12-01/);
  assert.match(JSON.stringify(earlier), /Pro plan \$10/);

  // Saving over it needs overwrite: true; without it nothing changes.
  const refused = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.match(refused.error, /already exists/);
  assert.match(readFileSync(first.path, "utf8"), /2026-12-01/);

  const second = await createArtifactTool({ type: "html", title: "Trackers", path: first.path, overwrite: true, html: page("2026-12-19", "Pro plan $12") }, context);
  assert.equal(second.action, "artifact_updated", second.error);
  assert.equal(second.path, first.path);
  assert.equal(second.id, first.id, "a refresh is the same artifact, one version on");
  assert.match(readFileSync(first.path, "utf8"), /Last verified: 2026-12-19/);

  // A report that is gone is not invented: the read says so.
  const missing = readFileTool({ path: join(folder, "never-saved.html") });
  assert.match(missing.error, /ENOENT/);
});

// The real desktop chat, receipt, tool policy and report file. Only the
// network, model and native dialogs are scripted.
async function researchChat(t, { specialist = true, slug = "pricing" } = {}) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, baseConfig + "LEARNING_MODE=off\n");
  const bot = specialist ? createBot({ name: "Pricing", mission: "Compare public prices." }) : null;
  const path = join(workspace, slug + ".html");
  const sources = ["https://first.example/" + slug, "https://second.example/" + slug];
  const requests = [], visits = [], events = [], reviews = [], approvals = [], responses = [];
  const run = { price: "$10", unavailable: new Set(), allow: true };
  const lookupSpy = t.mock.method(dns, "lookup", async () => [{ address: "93.184.215.14", family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => { lookupSpy.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, "fetch", async input => {
    const url = String(input);
    visits.push(url);
    const number = sources.indexOf(url) + 1;
    if (!number || run.unavailable.has(number)) throw new Error("Request timed out");
    if (run.page) return run.page(number);
    const price = number === 1 ? "Pro plan " + run.price : "Starter plan $8";
    return new Response("<html><title>Prices</title><body><p>" + price + " per month.</p></body></html>",
      { headers: { "content-type": "text/html" } });
  });
  const chats = createChatManager({
    createAgent, bots: botChatDirectory, send: event => events.push(event),
    agentDependencies: {
      loadCustomTools: async () => [],
      executeLlmCall: async (messages, _text, signal, options) => {
        if (responses.length) return responses.shift();
        requests.push({ messages, options });
        if (run.extract) return run.extract(signal);
        return final(JSON.stringify({ claims: [
          { id: "C1", source: 1, label: "Pro plan", status: "supported", role: "primary", freshness: "current",
            value: run.price, quote: "Pro plan " + run.price },
          // The model keeps asserting $8 even if the host saw a timeout.
          { id: "C2", source: 2, label: "Starter plan", status: "supported", value: "$8", quote: "Starter plan $8" },
        ] }));
      },
    },
  });
  t.after(async () => { await chats.quitAll(); if (bot) deleteBot(bot.id); });
  const first = chats.start();
  await t.waitFor(() => assert.ok(chats.configured && chats.get(first).agent.ready), { interval: 5 });
  let chatId = bot ? chats.openBot(bot.id).id : first;
  await chats.whenStarted(chatId);
  chats.activate(chatId);
  const agent = () => chats.get(chatId).agent;
  const snapshot = () => agent().sessionSnapshot();
  const lookup = (id, artifactId) => {
    const chat = chats.get(id), record = chat.agent.featureAction("artifactRecord", artifactId);
    return record && { ...record, botId: chat.botId ?? null, conversationId: chat.agent.conversationId };
  };
  let displayed;
  const actions = createComparisonActions({ chats, lookup, displayed: () => displayed,
    choose: async () => ({ canceled: false, filePath: path }),
    confirm: async review => { reviews.push(review); return run.allow; } });
  const messages = () => events.filter(event => event.type === "message").map(event => event.entry.text).slice(-5).join("\n");
  async function settled() {
    await t.waitFor(() => {
      if (chats.get(chatId).ui.prompting) {
        const prompt = events.findLast(event => event.type === "prompt" && event.chatId === chatId);
        if (prompt) {
          approvals.push(prompt);
          chats.answer(chatId, prompt.id, run.approve?.(prompt) ?? "approve");
        }
      }
      assert.equal(chats.busy(chatId), false, messages());
    }, { interval: 5, timeout: 10_000 });
  }
  async function submit(text, ...replies) {
    responses.push(...replies);
    const { done } = chats.submit(chatId, text);
    await settled();
    await done;
    assert.equal(responses.length, 0, messages());
  }
  await submit("Compare the two prices.", ...sources.map(url => callsWith("web_fetch", { url })), final("Pro costs $10, Starter costs $8."));
  const reply = snapshot().replyRecords.at(-1);
  assert.equal(replySummary(reply).comparison, true, JSON.stringify(reply));
  const save = () => actions.save(chatId, reply.id);
  const record = () => lookup(chatId, "a1");
  async function select() {
    const row = record();
    displayed = { chatId, record: row, identity: await artifactStamp(path) };
    return [chatId, row.conversationId, row.id, row.version, row.updatedAt];
  }
  async function refresh() {
    assert.equal(await actions.refresh(...await select()), true);
    await settled();
  }
  const html = () => readFileSync(path, "utf8");
  function ledger() {
    const row = record();
    assert.ok(row?.comparison, messages());
    assert.equal(row.path, path);
    assert.equal(row.comparison.owner, bot?.id ?? null);
    assert.equal(row.comparison.conversationId, agent().conversationId);
    const view = events.findLast(item => item.chatId === chatId && item.type === "artifact")?.artifact;
    assert.equal(artifactOf(view)?.comparison, true, "the Files panel can offer Refresh");
    assert.equal(view.comparison, true, "only the flag crosses the bridge");
    assert.ok(!Object.hasOwn(view, "path"));
    const data = readComparison(readFileTool({ path, max_lines: 1 }), row.comparison.revision);
    assert.ok(data, messages());
    assert.deepEqual(data.sources, sources);
    return data;
  }
  async function reopen() {
    const closed = await chats.closeBot(bot.id);
    const reopened = await chats.openSession(closed.sessionId);
    assert.equal(reopened.botId, bot.id);
    assert.notEqual(reopened.id, chatId);
    chatId = reopened.id;
    await chats.whenStarted(chatId);
    chats.activate(chatId);
    await settled();
  }
  const review = createArtifactReview({ chats, lookup, displayed: () => displayed });
  async function notes(change) {
    const input = await select();
    displayed.revision = fileRevision(readFileSync(path));
    const { key } = await review(...input);
    return (await review(...input, change && { key, ...change })).notes;
  }
  return { notes, events, show: source => { displayed = source; }, path, sources, run, requests, visits, reviews, approvals, actions, save, record, select, refresh, chats, first,
    settled, ledger, html, reopen, snapshot, submit, messages };
}

test("the report compares both claims to the last complete run across a timeout, show and reopen (#1373)", async t => {
  const r = await researchChat(t);
  assert.deepEqual(r.visits, r.sources);
  assert.equal(existsSync(r.path), false);
  r.run.allow = false;
  assert.equal(await r.save(), false);
  assert.deepEqual(r.visits, r.sources);
  assert.ok(!existsSync(r.path));
  r.run.allow = true;
  assert.equal(await r.save(), true);
  await r.settled();
  const first = r.ledger();
  assert.ok(first.verifiedAt);
  assert.deepEqual(first.claims.map(row => [row.id, row.value]), [["C1", "$10"], ["C2", "$8"]]);
  assert.match(r.html(), /Complete coverage · 2 of 2/);
  assert.deepEqual(r.visits, [...r.sources, ...r.sources]);
  assert.equal(r.requests.length, 1);
  const { messages, options } = r.requests[0];
  assert.deepEqual(options.tools, []);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].content.includes(brief.content));
  assert.match(messages[0].content, /Pro costs \$10/);
  assert.ok(!messages[0].content.includes(r.path));
  assert.equal(r.snapshot().replyRecords.at(-1).comparisonOwner, undefined);
  assert.equal(r.snapshot().activeSkills.includes(brief.name), false);

  await r.refresh();
  const unchanged = r.ledger();
  assert.ok(unchanged.verifiedAt > first.verifiedAt, r.messages());
  assert.equal(unchanged.verifiedAt, unchanged.attemptedAt);
  assert.match(r.html(), /Unchanged · \$10/);
  assert.doesNotMatch(r.requests.at(-1).messages[0].content, /Pro costs/);

  r.run.price = "$12";
  r.run.unavailable.add(2);
  await r.refresh();
  const partial = r.ledger();
  assert.equal(partial.verifiedAt, unchanged.verifiedAt);
  assert.ok(partial.attemptedAt > unchanged.attemptedAt);
  assert.deepEqual(partial.claims, unchanged.claims);
  assert.match(r.html(), /Incomplete coverage · 1 of 2/);
  assert.match(r.html(), /Changed · \$10 → \$12/);
  assert.match(r.html(), /Unverified · Timed out/);
  assert.match(r.html(), /Last verified value · \$8/);
  assert.match(r.html(), /Last verified · .*Last attempt · /);

  const old = r.record();
  await r.submit("Show the same file.", callsWith("show_artifact", { path: r.path }), final("Shown."));
  assert.equal(r.record().version, old.version, "showing it is not a new version (#1555)");
  assert.deepEqual(r.ledger(), partial);
  await r.reopen();
  assert.deepEqual(r.ledger(), partial);
  r.run.unavailable.clear();
  await r.refresh();
  const complete = r.ledger();
  assert.ok(complete.verifiedAt > partial.attemptedAt);
  assert.deepEqual(complete.claims.map(row => row.value), ["$12", "$8"]);
  assert.match(r.html(), /Changed · \$10 → \$12/);
  assert.match(r.html(), /Unchanged · \$8/);

  r.run.unavailable = new Set([1, 2]);
  const count = r.requests.length;
  await r.refresh();
  assert.equal(r.requests.length, count, "no pages were available to compare");
  const failed = r.ledger();
  assert.ok(failed.attemptedAt > complete.attemptedAt);
  assert.equal(failed.verifiedAt, complete.verifiedAt);
  assert.deepEqual(failed.claims, complete.claims);
  assert.match(r.html(), /Incomplete coverage · 0 of 2/);
  for (const review of r.reviews) {
    assert.equal(review.defaultId, review.cancelId);
    for (const item of [...r.sources, r.path]) assert.ok(review.detail.includes(item));
  }
});

test("main confirms the original and rechecks it after tool approval even if the byte count stayed the same", async t => {
  const r = await researchChat(t, { specialist: false, slug: "concurrent" });
  await askBefore("create_artifact");
  await r.save();
  await r.settled();
  const saved = r.ledger();
  const original = r.html();
  assert.equal(r.approvals.length, 1);
  const input = await r.select();
  r.run.allow = false;
  assert.equal(await r.actions.refresh(...input), false);
  assert.equal(r.visits.length, 4);
  assert.deepEqual(r.ledger(), saved);
  r.run.allow = true;
  await assert.rejects(r.save(), /new HTML file/);
  assert.deepEqual(r.ledger(), saved);
  const edited = original.replace("Pro plan", "New plan");
  assert.notEqual(edited, original);
  assert.equal(Buffer.byteLength(edited), Buffer.byteLength(original));
  r.run.approve = () => { writeFileSync(r.path, edited); return "approve"; };
  await r.refresh();
  assert.equal(r.approvals.length, 2);
  assert.equal(r.html(), edited);
  assert.equal(r.record().version, 1);
  await assert.rejects(r.actions.refresh(...input), /changed/);
  await assert.rejects(r.actions.refresh(...await r.select()), /changed/);
});

test("a refresh leaves the composer alone, records the report under both replies and marks its earlier review notes stale", async t => {
  const r = await researchChat(t, { specialist: false, slug: "notes" });
  await r.save();
  await r.settled();
  const [note] = await r.notes({ action: "add", section: "C1", comment: "Check the yearly price." });
  assert.equal(note.stale, false);
  const chat = r.chats.get(r.first);

  // Files on their way into a draft would be left out, so they come first.
  // Typed text isn't touched and doesn't get in the way.
  chat.copying++;
  await assert.rejects(r.refresh(), /queued work or attachments/);
  chat.copying--;
  r.chats.setDraft(r.first, true);
  r.run.price = "$12";
  await r.refresh();
  assert.equal(chat.composerDraft, true);
  assert.deepEqual(r.ledger().claims.map(row => row.value), ["$12", "$8"]);

  const [kept, ...others] = await r.notes();
  assert.equal(others.length, 0);
  assert.deepEqual([kept.id, kept.comment, kept.stale], [note.id, note.comment, true]);
  // Both replies wrote the report. Files still shows one entry for it.
  const { outputFiles, replyRecords } = r.snapshot();
  assert.deepEqual(outputFiles.map(file => [file.path, file.replyId]), replyRecords.slice(-2).map(reply => [r.path, reply.id]));
  assert.equal(chat.agent.featureAction("artifactRecord", "a2"), null);
});

test("saving and refreshing continue while the user opens another chat, another file or attaches one to the next message", async t => {
  const r = await researchChat(t, { slug: "background" });
  const id = r.chats.activeChatId, chat = r.chats.get(id);
  t.after(() => chat.staged.clear());
  let looks = 0;
  const lookAway = () => {
    looks++;
    r.chats.activate(r.first);
    r.show(null);
    chat.staged.set("next", { id: "next", name: "next.txt", kind: "text", size: 1, path: join(workspace, "next.txt") });
  };
  // Leave while the pages are read, so every later check runs in the background.
  const answer = () => final(JSON.stringify({ claims: r.sources.map((_, i) => ({ id: "C" + (i + 1), source: i + 1, label: "Plan " + i,
    status: "supported", value: i ? "$8" : r.run.price, quote: (i ? "Starter plan $8" : "Pro plan " + r.run.price) })) }));
  r.run.extract = () => { lookAway(); return answer(); };
  assert.equal(await r.save(), true);
  await r.settled();
  assert.equal(r.chats.activeChatId, r.first);
  assert.equal(r.ledger().claims[0].value, "$10");

  r.chats.activate(id);
  chat.staged.clear();
  r.run.price = "$12";
  await r.refresh();
  assert.equal(looks, 2);
  assert.equal(r.chats.activeChatId, r.first);
  assert.equal(r.ledger().claims[0].value, "$12", r.messages());
  assert.ok(chat.staged.has("next"), "the file stays with the next message");

  // Looking away never excuses a file that changed in the meantime.
  r.chats.activate(id);
  chat.staged.clear();
  const edited = r.html().replace("Changed", "Checked");
  r.run.extract = () => { lookAway(); writeFileSync(r.path, edited); return answer(); };
  await r.refresh();
  assert.equal(r.html(), edited);
  assert.equal(r.record().version, 2);
});

test("a comparison offers Stop but no pause, because an ordinary reply cannot resume it", async t => {
  const r = await researchChat(t, { slug: "pause" });
  const starts = () => r.events.filter(event => event.type === "run-start");
  assert.ok(starts().at(-1).pauseId, "an ordinary request can pause");
  const count = starts().length;
  await r.save();
  await r.settled();
  await r.refresh();
  assert.equal(starts().length, count + 2);
  for (const start of starts().slice(count)) assert.equal(start.pauseId, undefined);
});

test("an explicit approval denial leaves the original untouched", async t => {
  const r = await researchChat(t, { slug: "denied" });
  await askBefore("create_artifact");
  await r.save();
  await r.settled();
  const saved = r.ledger();
  r.run.price = "$12";
  r.run.approve = () => "deny";
  await r.refresh();
  assert.equal(r.approvals.length, 2);
  assert.deepEqual(r.ledger(), saved);
  assert.equal(r.record().version, 1);
  assert.match(r.messages(), /not saved/);
  r.run.approve = () => "approve";
  await r.refresh();
  assert.equal(r.record().version, 2, r.messages());
  assert.equal(r.ledger().claims[0].value, "$12");
});

test("saved inputs cannot follow another bot, a stale preview or a new conversation", async t => {
  const r = await researchChat(t, { slug: "scope" });
  const answerId = r.snapshot().replyRecords.at(-1).id;
  await r.save();
  await r.settled();
  const saved = r.ledger();
  const input = await r.select();
  const [chatId, conversationId, id, version, at] = input;
  await assert.rejects(r.actions.refresh(chatId, "other", id, version, at), /changed/);
  await assert.rejects(r.actions.refresh(chatId, conversationId, "a2", version, at), /changed/);
  await assert.rejects(r.actions.refresh(chatId, conversationId, id, version + 1, at), /changed/);
  await assert.rejects(r.actions.refresh(chatId, conversationId, id, version, at + 1), /changed/);
  r.chats.activate(r.first);
  await assert.rejects(r.actions.refresh(...input), /changed/);
  await assert.rejects(r.actions.save(r.first, answerId), /no longer available/);
  r.chats.activate(chatId);
  assert.equal(r.reviews.length, 1);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.ledger(), saved);
  await r.reopen();
  await assert.rejects(r.actions.refresh(...input));
  // A deleted specialist can leave its chat behind as an ordinary chat.
  // Its saved reply and report still belong to the original bot.
  const chat = r.chats.get(r.chats.activeChatId);
  chat.botId = null;
  chat.agent.featureAction("bindBotChat", null);
  await assert.rejects(r.actions.save(chat.id, answerId), /changed/);
  await assert.rejects(r.actions.refresh(...await r.select()), /changed/);
  assert.equal(r.visits.length, 4);
  assert.equal(r.reviews.length, 1);
  assert.deepEqual(readComparison(readFileTool({ path: r.path }), r.record().comparison.revision), saved);
});

test("fresh reads stop at a redirected address or a download and cannot verify a partial response", async t => {
  const r = await researchChat(t, { slug: "redirected" });
  await r.save();
  await r.settled();
  const first = r.ledger();
  r.run.page = index => index === 1
    ? new Response(null, { status: 302, headers: { location: "https://unreviewed.example/" } })
    : new Response("PDF contents", { headers: { "content-type": "application/pdf" } });
  await r.refresh();
  assert.deepEqual(r.visits, [...r.sources, ...r.sources, ...r.sources]);
  assert.equal(r.requests.length, 1);
  assert.equal(r.ledger().verifiedAt, first.verifiedAt);
  assert.match(r.html(), /Incomplete coverage · 0 of 2/);
  r.run.page = () => new Response("Pro plan $10, Starter plan $8", { status: 206 });
  await r.refresh();
  assert.equal(r.requests.length, 1);
  assert.equal(r.ledger().verifiedAt, first.verifiedAt);
  assert.match(r.html(), /Could not check the complete page/);
});

test("evidence must be fresh, complete, match the same claim and quote a whole value", () => {
  const at = "2026-12-01T00:00:00.000Z", later = "2026-12-15T00:00:00.000Z";
  const url = "https://pricing.example/plans", sources = [url];
  const page = (content, fields) => checkedPage(url, { url, status: 200, final_url: url, fetched_at: later,
    content, total_chars: content.length, ...fields }, at);
  const quote = "Pro plan $10";
  for (const fields of [{ from_cache: true }, { status: 206 }, { truncated: true }, { total_chars: 120 },
    { hint: "JavaScript required" }, { final_url: "https://another.example/" }, { fetched_at: "2026-11-30T23:50:00.000Z" }]) {
    assert.ok(page(quote, fields).problem);
  }
  const row = { id: "C1", source: 1, label: "Pro plan", status: "supported", value: "$10", quote };
  const reply = (...claims) => final(JSON.stringify({ claims }));
  const first = compareClaims({ sources, pages: [page(quote, { fetched_at: at })], reply: reply(row), attemptedAt: at });
  assert.equal(first.complete, true);
  const previous = first.ledger;
  const compare = (content, reply) => compareClaims({ sources, previous, pages: [page(content)], reply, attemptedAt: later });
  for (const bad of [reply(), reply(row, row), reply({ ...row, id: "C2" }), reply({ ...row, source: 2 }),
    reply({ ...row, status: undefined }), reply({ ...row, status: "conflicting" }), reply({ ...row, quote: "Invented $10" }), final("All sources checked."),
    { ...reply(row), message: callsWith("show_artifact", { path: "other.html" }).message }]) {
    const result = compare(quote, bad);
    assert.equal(result.complete, false);
    assert.equal(result.ledger.verifiedAt, at);
    assert.deepEqual(result.ledger.claims, previous.claims);
  }
  for (const content of ["Pro plan $100", "Pro plan $10.95", "Pro plan $10,000"]) {
    assert.equal(compare(content, reply(row)).complete, false);
  }
  assert.equal(compare("Pro plan $10.", reply(row)).complete, true);
  const html = comparisonHtml("Plan <b>name</b>", compare("Pro plan $10", reply({ ...row, status: "conflicting" })));
  assert.match(html, /Conflicting evidence/);
  assert.match(html, /Plan &lt;b&gt;name&lt;\/b&gt;/);
  assert.equal(readComparison({ content: html, revision: "one" }, "another"), null);
  assert.equal(readComparison({ content: html.replace('"C1"', '"C2"'), revision: "one" }, "one"), null);
});

test("an incomplete first save has no verification date until a full check, then a change survives a later gap", async t => {
  const r = await researchChat(t, { slug: "incomplete" });
  r.run.unavailable.add(2);
  await r.save();
  await r.settled();
  assert.equal(r.ledger().verifiedAt, null);
  assert.match(r.html(), /Last verified · Never/);
  assert.match(r.html(), /Incomplete coverage · 1 of 2/);
  r.run.unavailable.clear();
  await r.refresh();
  const full = r.ledger();
  assert.ok(full.verifiedAt);
  assert.match(r.html(), /primary · current/);
  r.run.price = "$12";
  await r.refresh();
  const changed = r.ledger();
  assert.match(r.html(), /Changed · \$10 → \$12/);
  assert.ok(changed.verifiedAt > full.verifiedAt);
  r.run.unavailable.add(1);
  await r.refresh();
  assert.equal(r.ledger().verifiedAt, changed.verifiedAt);
  assert.match(r.html(), /Last verified value · \$12/);
  assert.match(r.html(), /Unchanged · \$8/);
});

test("showing a separately saved report never enrolls it for automatic replacement", async t => {
  const r = await researchChat(t, { slug: "existing" });
  const original = "<!doctype html><h1>Older report</h1><p>C1 · Pro $10</p>";
  writeFileSync(r.path, original);
  await r.submit("Show my older report.", callsWith("show_artifact", { path: r.path }), final("Shown."));
  assert.equal(r.record().comparison, undefined);
  await assert.rejects(r.actions.refresh(...await r.select()), /changed/);
  await assert.rejects(r.save(), /new HTML file/);
  assert.equal(r.html(), original);
  assert.equal(r.reviews.length, 0);
  assert.equal(r.requests.length, 0);
});

test("Stop during the comparison keeps the original report and both dates", async t => {
  const r = await researchChat(t, { slug: "stop" });
  await r.save();
  await r.settled();
  const first = r.ledger();
  let waiting = false;
  r.run.extract = signal => new Promise((_, reject) => {
    waiting = true;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  assert.equal(await r.actions.refresh(...await r.select()), true);
  await t.waitFor(() => assert.ok(waiting), { interval: 5 });
  r.chats.cancel(r.chats.activeChatId);
  await r.settled();
  assert.equal(r.record().version, 1);
  assert.deepEqual(r.ledger(), first);
});

test("a comparison that is running when the window closes is saved, and a new one is refused (#1569)", async t => {
  const answer = r => final(JSON.stringify({ claims: r.sources.map((_, i) => ({ id: "C" + (i + 1), source: i + 1, label: "Plan " + i,
    status: "supported", value: i ? "$8" : r.run.price, quote: (i ? "Starter plan $8" : "Pro plan " + r.run.price) })) }));
  // Closing the window takes the preview with it and leaves working chats running.
  const closeWindow = (r, done) => { r.show(null); assert.equal(r.chats.drain({ pollMs: 10, onDone: done }), 1); };

  for (const refreshing of [false, true]) {
    const r = await researchChat(t, { slug: refreshing ? "closed-refresh" : "closed-save" });
    const id = r.chats.activeChatId;
    const answerId = r.snapshot().replyRecords.at(-1).id;
    if (refreshing) { await r.save(); await r.settled(); }
    r.run.price = "$12";
    let input = refreshing ? await r.select() : null, finished = false;
    r.run.extract = () => { closeWindow(r, () => { finished = true; }); return answer(r); };
    assert.equal(refreshing ? await r.actions.refresh(...input) : await r.save(), true);
    await t.waitFor(() => assert.ok(finished), { interval: 5, timeout: 10_000 });
    assert.equal(r.chats.draining, true);
    assert.match(r.html(), refreshing ? /Changed · \$10 → \$12/ : /\$12/);
    const saved = r.html(), visits = r.visits.length;
    await assert.rejects(r.actions.save(id, answerId));
    if (refreshing) await assert.rejects(r.actions.refresh(...await r.select()));
    assert.equal(r.html(), saved);
    assert.equal(r.visits.length, visits);
  }
});
