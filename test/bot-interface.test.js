// What the bot roster and editor derive from existing jobs and open chats.
// The desktop smoke test exercises real saves through the sandboxed window.
import test from "node:test";
import assert from "node:assert/strict";
import { botAccent, botAccentStyle, botLook, BOT_PALETTE, COLORS, SHAPES, MAIN_BOT, colorHex, facePaint } from "../src/desktop/renderer/bot-appearance.js";
import { contrast, themeTokens } from "../scripts/check-contrast.js";
import { shapeSettings, faceShape, SHAPE_CONTROLS } from "../src/desktop/renderer/bot-shape.js";
import { BOT_STARTERS, DEFAULT_MISSION, briefingTask, chooseTemplate, editorForm, randomLook, saveBotProfile, specialtyPreview } from "../src/desktop/renderer/bot-editor.js";
import { botChatStarters, botForShortcut, botForSummary, botPresence, botRoster, findBots, libraryOwnerProps, mainConversation, orion, sidebarRoster, welcomeSchedule } from "../src/desktop/renderer/bots-view.js";
import { scheduleFrom } from "../src/desktop/renderer/schedule-view.js";
import { toggleBotPin } from "../src/desktop/renderer/bot-pins.js";
import { panelLayout, sidebarForPanel } from "../src/desktop/renderer/panel-view.js";
import { COMPACT_SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } from "../src/desktop/renderer/browser-panel-view.js";

const scout = { id: "d4350aee", name: "Scout", enabled: true, mission: "Compare quotes" };
const bots = [scout, { ...scout, id: "d4350aef", name: "Ledger" }];
const regular = { id: "chat-a", lastActivity: 100, status: "idle", createdAt: 1 };
const newer = { ...regular, id: "chat-b", lastActivity: 110, createdAt: 2 };
const specialist = { ...regular, id: "chat-c", botId: scout.id, lastActivity: 200 };

test("the bot's library uses its own id and only Gizmo refreshes the main overview", () => {
  let calls = 0;
  const changed = () => { calls++; };
  const main = libraryOwnerProps(MAIN_BOT, changed);
  const specialist = libraryOwnerProps(scout.id, changed);
  assert.equal(main.botId, null);
  assert.equal(specialist.botId, scout.id);
  specialist.onChanged();
  assert.equal(calls, 0);
  main.onChanged();
  assert.equal(calls, 1);
});

test("Gizmo keeps the last general conversation while a specialist is selected", () => {
  const list = [newer, regular, specialist];
  assert.equal(mainConversation(list, bots, regular.id), regular);
  assert.equal(mainConversation(list, bots, specialist.id, regular), regular);
  assert.equal(mainConversation(list, bots, specialist.id, { id: "chat-gone" }), newer);
  const finished = { ...regular, settled: true };
  assert.equal(mainConversation([finished, newer], bots, null, regular), newer, "finished automatically while away");
  assert.equal(mainConversation([finished, newer], bots, specialist.id, finished), finished, "explicitly opened in History");
  assert.equal(mainConversation([specialist], null, specialist.id), null, "waits for the bot directory");
  assert.equal(mainConversation([specialist], [], specialist.id), specialist, "a deleted bot leaves a usable conversation");
  assert.equal(botForSummary(specialist, bots, "Locked"), scout);
  assert.equal(botForSummary(specialist, null).id, scout.id);
  assert.equal(botForSummary(specialist, [], "Locked").id, scout.id);
  assert.equal(botForSummary(specialist, []), null);
  assert.equal(botForSummary(regular, null), null);
  assert.equal(orion.id, MAIN_BOT);
  assert.equal(orion.schedule, undefined);
});

test("bot search ranks an exact name first and can select either duplicate by @handle", () => {
  const list = [{ ...bots[1], mission: "Work with Scout" }, { ...scout, id: "cded0123", name: "Scout Team" }, scout];
  const ids = query => findBots(orion, list, query).map(bot => bot.id);
  assert.deepEqual(ids(" SCOUT "), [scout.id, list[1].id, list[0].id]);
  assert.deepEqual(ids("@Scout-Team"), [list[1].id]);
  assert.deepEqual(ids("team compare"), [list[1].id]);
  assert.deepEqual(ids("@gizmo"), [orion.id]);
  assert.deepEqual(ids("missing"), []);
  list.push({ ...scout, id: "1234beef" });
  list[0].mission = "Ask @scout~1234beef to check the price";
  assert.deepEqual(ids("@scout~1234beef"), ["1234beef"]);
  assert.deepEqual(ids("ask @scout~1234beef"), [list[0].id], "plain text still searches instructions");
  assert.deepEqual(ids(""), [orion.id, ...list.map(bot => bot.id)]);
  assert.deepEqual(findBots(orion, null, "Gizmo"), [orion]);
});

test("specialists named Gizmo or Orion keep their names and distinct handles", () => {
  const saved = [{ ...bots[0], name: "Gizmo" }, { ...bots[1], name: "Orion" }];
  const roster = botRoster({ bots: saved }, []);
  assert.deepEqual(roster.bots.map(bot => bot.name), ["Gizmo", "Orion"]);
  assert.equal(new Set(roster.profiles.map(bot => bot.handle.toLowerCase())).size, 3);
  for (const bot of roster.bots) {
    assert.deepEqual(findBots(roster.mainBot, roster.bots, "@" + bot.handle), [bot]);
  }
});

test("the roster, runs and welcome screen agree on task ownership during a refresh", () => {
  const first = { id: "a1234567", name: "Compare suppliers", botId: scout.id, enabled: true, lastStatus: "running", nextRunAt: "2026-10-21T16:30:00.000Z" };
  const main = { id: "b1234567", name: "Check mail", newResults: 2, recentRuns: [{ started: "2026-12-18" }, { started: "2026-12-17" }] };
  const other = { id: "c1234567", name: "Scan calendar", recentRuns: [{ started: "2026-12-19" }] };
  const jobs = [first, main, other];
  const loading = botRoster(null, jobs);
  assert.equal(loading.bots, null);
  assert.equal(loading.entries[0].owner, undefined);
  assert.equal(welcomeSchedule(loading).next, null, "a missing specialist’s task never falls back to Gizmo");
  assert.deepEqual(loading.mainBot.tasks, [main, other]);
  const roster = botRoster({ bots, workspace: "/team" }, [...jobs, { id: scout.id, name: "An older copy of Scout" }]);
  assert.equal(roster.profiles.length, 3);
  assert.equal(roster.bots[0], roster.profiles[1]);
  assert.deepEqual(roster.bots[0].tasks, [first]);
  assert.equal(roster.mainBot.workspace, "/team");
  assert.equal(roster.mainBot.unreadReports, 2);
  assert.deepEqual(roster.mainBot.recentRuns.map(run => run.taskName), ["Scan calendar", "Check mail", "Check mail"]);
  assert.equal(main.recentRuns[0].taskId, undefined, "row data stays unchanged");
  assert.equal(scout.tasks, undefined, "the saved profile stays unchanged");
  assert.equal(botPresence(roster.bots[0], specialist).state, "working");
  assert.equal(roster.entries.find(entry => entry.id === first.id).owner, roster.bots[0]);
  assert.deepEqual(welcomeSchedule(roster).next, { name: first.name, at: first.nextRunAt, bot: true, id: scout.id });
  const otherScout = { ...scout, id: "0000aaaa", mission: `Ask @Scout~${scout.id} for quotes` };
  const copies = botRoster({ bots: [scout, otherScout] }, [first]);
  assert.deepEqual(copies.bots.map(bot => bot.qualifiedName), [`Scout (@Scout~${scout.id})`, "Scout (@Scout~0000aaaa)"]);
  assert.equal(copies.entries.find(entry => entry.id === first.id).owner.qualifiedName, copies.bots[0].qualifiedName);
  assert.equal(welcomeSchedule(copies).next.id, scout.id);
  const find = text => findBots(copies.mainBot, copies.bots, text).map(bot => bot.id);
  assert.deepEqual(find(" @" + copies.bots[0].handle + " quotes"), [scout.id], "a leading handle selects only its owner");
  assert.deepEqual(find("@SCOUT~0000AAAA"), [otherScout.id]);
});

test("number keys and cycling visit the same bots in roster order without stopping on older work", () => {
  const next = id => botForShortcut(bots, id, "next-chat");
  const previous = id => botForShortcut(bots, id, "previous-chat");
  assert.deepEqual([0, 1, 2, 3, 8].map(index => botForShortcut(bots, scout.id, "chat-number", index)),
    [MAIN_BOT, scout.id, bots[1].id, null, null]);
  assert.equal(next(MAIN_BOT), scout.id);
  assert.equal(next(scout.id), bots[1].id);
  assert.equal(previous(scout.id), MAIN_BOT);
  assert.equal(next(bots[1].id), MAIN_BOT);
  assert.equal(previous(MAIN_BOT), bots[1].id);
  assert.equal(next("missing"), scout.id);
  assert.equal(botForShortcut(null, null, "next-chat"), MAIN_BOT);
  assert.equal(botForShortcut([], MAIN_BOT, "previous-chat"), MAIN_BOT);
});

test("pins follow bot ids through renames and refreshes, with one stop per bot in the same shortcut order", () => {
  const newest = { ...scout, id: "1234abcd" };
  const list = [newest, ...bots];
  const pins = [bots[1].id, scout.id, MAIN_BOT];
  const order = [...pins, newest.id];
  assert.deepEqual(sidebarRoster(orion, null, pins).pins, [MAIN_BOT]);
  const roster = sidebarRoster(orion, list, pins);
  assert.deepEqual(roster.entries.map(bot => bot.id), order);
  assert.deepEqual(roster.pins, pins);
  assert.deepEqual(sidebarRoster(orion, [{ ...scout, name: "New name" }, newest, bots[1]], pins).entries.map(bot => bot.id), order);
  assert.deepEqual(sidebarRoster(orion, [newest, scout], pins).pins, [scout.id, MAIN_BOT], "a deleted bot frees a spot");
  assert.deepEqual(sidebarRoster(orion, list).entries, [orion, ...list]);
  for (const [index, id] of order.entries()) {
    assert.equal(botForShortcut(list, MAIN_BOT, "chat-number", index, pins), id);
    assert.equal(botForShortcut(list, id, "next-chat", null, pins), order[(index + 1) % order.length]);
    assert.equal(botForShortcut(list, id, "previous-chat", null, pins), order.at(index - 1));
  }
});

test("editing a pin preserves missing bots unless a new pin needs one spot", () => {
  const saved = Object.freeze([scout.id, bots[1].id, MAIN_BOT]);
  const visible = sidebarRoster(orion, [], saved).pins;
  assert.deepEqual(toggleBotPin(saved, visible, MAIN_BOT), [scout.id, bots[1].id]);
  assert.deepEqual(toggleBotPin([scout.id], [], MAIN_BOT), [scout.id, MAIN_BOT]);
  assert.deepEqual(toggleBotPin(saved, visible, "1234abcd"), [scout.id, MAIN_BOT, "1234abcd"]);
  assert.deepEqual(toggleBotPin(saved, [bots[1].id, MAIN_BOT], "1234abcd"), [bots[1].id, MAIN_BOT, "1234abcd"]);
  assert.deepEqual(toggleBotPin(saved, saved, "1234abcd"), saved);
});

test("a compact roster gives up only its own width for Browser or Files", () => {
  const room = SIDE_BY_SIDE_MIN_WIDTH + COMPACT_SIDEBAR_WIDTH;
  for (const kind of ["browser", "files"]) {
    const panel = { kind, open: true, wide: false };
    assert.equal(panelLayout(panel, { windowWidth: room, compact: true }).beside, true);
    assert.equal(panelLayout(panel, { windowWidth: room, compact: false }).solo, true);
    assert.equal(panelLayout(panel, { windowWidth: room - 1, compact: true }).solo, true);
  }
  const beside = { wantsBeside: true, compact: true, windowWidth: room };
  assert.equal(sidebarForPanel(beside), null);
  assert.equal(sidebarForPanel({ ...beside, windowWidth: room - 1 }), "hide");
  assert.equal(sidebarForPanel({ ...beside, collapsed: true, hiddenForPanel: true }), "show");
  assert.equal(sidebarForPanel({ ...beside, collapsed: true, hiddenForPanel: false }), null);
});

test("live prompts, browser handoffs and unattended reports take priority over drafts", () => {
  const draft = { text: "  Check the quote  " };
  const presence = (over, bot = scout) => botPresence(bot, { ...specialist, ...over }, undefined, draft);
  for (const profile of [orion, scout]) {
    for (const [state, detail] of [
      [{ status: "awaiting_approval" }, "Needs approval"],
      [{ status: "awaiting_approval", promptKind: "question" }, "Needs your answer"],
      [{ status: "working", browserWait: "certificate" }, "Choose a certificate in its browser"],
      [{ status: "working", browserPaused: true }, "Paused: you have the browser"],
    ]) {
      const current = presence(state, profile);
      assert.equal(current.state, "waiting");
      assert.equal(current.sub, detail);
      assert.equal(current.draft, undefined);
    }
    assert.equal(presence({ status: "working", phase: "Thinking" }, profile).state, "thinking");
    assert.equal(presence({ status: "working", phase: "Writing" }, profile).state, "working");
    assert.equal(presence({ status: "done" }, profile).state, "done");
    assert.equal(presence({ status: "error" }, profile).state, "waiting");
    assert.deepEqual(presence({}, profile), { state: "idle", tone: "idle", sub: "Check the quote", draft: true });
  }
  assert.equal(botPresence(scout, null).sub, scout.mission);
  assert.equal(presence({}, { ...scout, lastStatus: "running" }).state, "working");
  assert.equal(presence({}, { ...scout, unreadReports: 2 }).sub, "2 new reports");
  assert.equal(botPresence(scout, null, undefined, { attachments: [{}] }).sub, "Attachment");
});

test("adding colors preserves assigned faces, saved indices and random looks", () => {
  const plain = botLook(scout.id);
  assert.deepEqual(plain, { shape: 3, color: 5 });
  assert.equal(colorHex(plain.color), "#f13966");
  assert.equal(new Set(COLORS.map(([, hex]) => hex)).size, COLORS.length);
  for (const invalid of [null, [], { shape: -1, color: 1 }, { shape: "1", color: 4 },
    { shape: 0, color: 1.5 }, { shape: SHAPES.length, color: 0 }, { shape: 1, color: COLORS.length }]) {
    assert.deepEqual(botLook(scout.id, invalid), plain);
  }
  assert.deepEqual(botLook(MAIN_BOT), { shape: 0, color: "#ffffff" });
  assert.equal(colorHex(botLook(MAIN_BOT, { shape: 0, color: 0 }).color), "#8053f6", "a saved Violet still wins");
  assert.deepEqual(botLook(scout.id, { shape: 4, color: 1, svg: "<script>" }), { shape: 4, color: 1 });
  for (let shape = 0; shape < SHAPES.length; shape++) {
    for (let color = 0; color < COLORS.length; color++) {
      const next = randomLook({ shape, color });
      assert.notEqual(next.shape, shape);
      assert.notEqual(next.color, color);
      assert.deepEqual(botLook(MAIN_BOT, next), next);
    }
  }
});

test("bot accents and eyes keep contrast across themes, presets and custom colours", () => {
  const themes = themeTokens();
  const samples = [...COLORS.keys(), ...Object.values(BOT_PALETTE), "#000000", "#ffffff", "#ff00ff", "#00ff00", "#0000ff", "#ff0000", "#777777", "#e1e1e1"];
  for (const color of samples) {
    const face = facePaint(color);
    assert.equal(face.fill, colorHex(color));
    assert.ok(contrast(face.fill, face.eyes) >= 4.5);
    for (const [theme, surface] of Object.entries(themes)) {
      const { fill, onFill, text } = botAccent(color, theme === "dark");
      assert.ok(contrast(fill, onFill) >= 4.5);
      for (const token of ["ground", "rail", "panel", "raised", "selected", "hover", "well", "bubble"]) {
        assert.ok(contrast(text, surface[token]) >= 4.5, `${theme} ${color} text on ${token}`);
        if (token !== "bubble") assert.ok(contrast(fill, surface[token]) >= 3, `${theme} ${color} control on ${token}`);
      }
    }
  }
  assert.equal(botAccent(1, true).fill, colorHex(1), "keep the original fill when possible");
  assert.equal(botAccent("#ffffff", false).fill, "#000000");
  assert.deepEqual(botAccentStyle("var(--invalid)"), botAccentStyle("#ffffff"));
});

test("all presets are editable and keep the eyes on a finite face at the slider limits", () => {
  for (let base = 0; base < SHAPES.length; base++) {
    const preset = shapeSettings(base);
    assert.deepEqual(faceShape(preset), faceShape(base));
    for (let mask = 0; mask < 2 ** SHAPE_CONTROLS.length; mask++) {
      const shape = { base };
      SHAPE_CONTROLS.forEach(([key, , min, max], i) => { shape[key] = mask & (1 << i) ? min : max; });
      const saved = botLook(scout.id, { shape: { ...shape, path: "<svg>" }, color: "#facade" });
      assert.deepEqual(saved.shape, shape);
      const { path, eyes, x, y } = faceShape(saved.shape);
      assert.match(path, /^M[0-9. LCM-]+Z$/);
      assert.ok(eyes > .45 && eyes <= 1 && x > 20 && x < 44 && y > 20 && y < 44);
      assert.notEqual(randomLook(saved).shape, base);
    }
  }
});

test("saved custom shapes accept only known bases and bounded whole-number controls", () => {
  for (const patch of [{ base: -1 }, { base: SHAPES.length }, { tilt: Infinity }, { slant: "0" }, { taper: 4.5 }, { width: 9999 }]) {
    const shape = { ...shapeSettings(2), ...patch };
    assert.equal(shapeSettings(shape), null);
    assert.deepEqual(botLook(scout.id, { shape, color: 0 }), botLook(scout.id));
  }
});

test("the twelve swatches and generated faces reuse supported colors without reindexing saved looks", () => {
  const colors = Object.values(BOT_PALETTE).map(colorHex);
  assert.equal(new Set(colors).size, 12);
  assert.ok(colors.every(value => /^#[a-f0-9]{6}$/.test(value)));
  assert.deepEqual(Object.keys(BOT_PALETTE), ["White", "Brown", "Red", "Orange", "Yellow", "Green", "Cyan", "Blue", "Purple", "Pink", "Gray", "Black"]);
  for (const color of [...COLORS.keys(), "#ffffff", "#ba413c"]) {
    const look = botLook(scout.id, { color, shape: 2 });
    assert.equal(look.color, color);
    const next = randomLook(look);
    assert.ok(colors.includes(colorHex(next.color)));
    assert.notEqual(colorHex(next.color), colorHex(color));
  }
});

test("previously saved custom colors are opaque RGB values with visible eyes, never external paints or markup", () => {
  for (const color of ["#000000", "#FFFFFF", "#Ba415C"]) {
    const saved = botLook(scout.id, { shape: 4, color });
    assert.deepEqual(saved, { shape: 4, color: color.toLowerCase() });
    const next = randomLook(saved);
    assert.ok(Object.values(BOT_PALETTE).includes(next.color) && colorHex(next.color));
  }
  assert.notEqual(facePaint("#ffffff").eyes, facePaint("#000000").eyes);
  for (const color of [null, "0", "#fff", "#ff0a12cc", "red", "#1234g9", "url(https://example.org)", ["#abcdef"]]) {
    assert.equal(colorHex(color), undefined);
    assert.deepEqual(botLook(scout.id, { shape: 4, color }), botLook(scout.id));
  }
});

test("only the matching instructions get a template suggestion, even after renaming", () => {
  const opening = mission => botChatStarters({ name: "Inbox", mission })[0];
  const labels = ["Check my inbox", "Polish a draft", "Compare sources", "Check my inbox"];
  for (const [index, label] of labels.entries()) {
    const item = opening(BOT_STARTERS[index].instructions);
    assert.equal(item.label, label);
    assert.ok(item.icon);
    if (label === "Check my inbox") {
      assert.equal(item.inbox, true);
      assert.equal(Boolean(item.daily), index === 3);
      assert.equal(item.text, undefined);
    } else assert.ok(item.text.trim());
  }
  assert.equal(opening(DEFAULT_MISSION).label, "Plan a task");
  assert.equal(opening("Take meeting notes.").label, "Work with me");
});

test("a fresh suggestion recognizes previously saved RGB colors and custom shapes without changing them", () => {
  const first = editorForm(null, botLook).look;
  const oldFace = { color: colorHex(first.color).toUpperCase(), shape: shapeSettings(first.shape) };
  const profiles = [{ id: "old" }, { id: "two" }];
  const lookup = id => id === "old" ? oldFace : { shape: 2, color: BOT_PALETTE.Green };
  const next = editorForm(null, lookup, false, profiles).look;
  assert.notEqual(next.shape, first.shape);
  assert.notEqual(colorHex(next.color), colorHex(first.color));
  assert.deepEqual(editorForm(null, lookup, false, profiles.toReversed()).look, next);
  assert.deepEqual(oldFace.shape, shapeSettings(first.shape));
});

test("new profiles use all nine hues before repeating and stay distinct through the 40-bot limit", () => {
  const profiles = [orion], saved = new Map([[orion.id, botLook()]]);
  const faces = new Set(), colors = new Set();
  for (let i = 0; i < 40; i++) {
    const { look } = editorForm(null, id => saved.get(id), false, profiles);
    const id = String(i);
    profiles.push({ id });
    saved.set(id, look);
    assert.ok(Object.values(BOT_PALETTE).includes(look.color));
    colors.add(colorHex(look.color));
    faces.add(look.shape + ":" + colorHex(look.color));
    assert.equal(colors.size, Math.min(9, i + 1));
    assert.equal(faces.size, i + 1);
  }
});

test("specialties are searchable and the editor keeps overrides separate from automatic suggestions", () => {
  const mission = BOT_STARTERS.find(item => item.label === "Writing").instructions;
  const roster = botRoster({ bots: [{ ...scout, mission }, { ...bots[1], specialty: "Overdue invoices" }] }, []);
  const [writer, ledger] = roster.bots;
  assert.equal(botPresence(ledger, null).sub, "Overdue invoices");
  assert.equal(botPresence(writer, null).sub, writer.rosterSpecialty);
  assert.deepEqual(findBots(roster.mainBot, roster.bots, "editing"), [writer]);
  assert.deepEqual(findBots(roster.mainBot, roster.bots, "invoices"), [ledger]);
  const custom = botRoster({ bots: [{ ...scout, mission: "Flag overdue invoices for review.", inferredSpecialty: "Invoices and payments" }] }, []);
  const [billing] = custom.bots;
  assert.equal(billing.rosterSpecialty, "Invoices and payments");
  assert.equal(specialtyPreview(billing.mission, billing), billing.rosterSpecialty);
  assert.equal(specialtyPreview("An unsaved change.", billing), "e.g. Supplier invoices and payments");
  assert.equal(specialtyPreview(billing.mission, null), "e.g. Supplier invoices and payments");
  assert.equal(specialtyPreview(mission, null), writer.rosterSpecialty);
  assert.equal(specialtyPreview("Custom", { mission: "Custom", specialtyPending: true }), "Asking AI…");
  assert.equal(specialtyPreview("Custom", { mission: "Custom" }), "e.g. Supplier invoices and payments");
  assert.equal(specialtyPreview("Custom", { mission: "Custom", inferredSpecialty: "" }), "No specialty suggested");
  assert.deepEqual(findBots(custom.mainBot, custom.bots, "payments"), [billing]);
  for (const duplicate of [false, true]) {
    const form = item => editorForm({ type: "bot", item }, botLook, duplicate);
    assert.equal(form(writer).specialty, "");
    assert.equal(form(billing).specialty, "");
    assert.equal(form(billing).instructions, billing.mission);
    assert.equal(form(ledger).specialty, ledger.specialty);
  }
});

test("starter profiles are on demand and a duplicate copies only its source's profile", () => {
  const fresh = editorForm(null, botLook);
  assert.deepEqual([fresh.label, fresh.name, fresh.instructions], [undefined, "", ""]);
  assert.equal(briefingTask(fresh), null);
  assert.equal(scheduleFrom(fresh), null);
  assert.ok(!("learns" in fresh));
  assert.equal(fresh.workMode, "manual");
  assert.equal(fresh.approvalMode, "ask");
  assert.deepEqual(BOT_STARTERS.map(s => s.label), ["Inbox", "Writing", "Research", "Briefing", "Custom"]);
  assert.ok(BOT_STARTERS.every(item => !("look" in item) && !("name" in item)), "templates change only instructions");
  assert.equal(briefingTask({ ...fresh, ...BOT_STARTERS[3] }), null);
  const briefing = { ...fresh, ...BOT_STARTERS[3], daily: true };
  assert.equal(briefingTask(briefing).schedule, "0 8 * * *");
  assert.equal(briefingTask(briefing).approvalMode, "ask");
  assert.equal(briefingTask(briefing).scope, "daily-brief-read-only");
  assert.equal(briefingTask({ ...briefing, time: "14:35" }).schedule, "35 14 * * *");
  assert.equal(briefingTask({ ...briefing, daily: false }), null);
  assert.equal(briefingTask({ ...briefing, ...BOT_STARTERS[0] }), null);
  const item = { ...scout, name: "A".repeat(80), schedule: "10 9 * * 1-5", approvalMode: "auto", notebook: "private", runs: 8,
    computer: { ownFolder: false, ownBrowser: false, key: "private" }, tasks: [{ prompt: "private" }], permissions: ["private"],
    lastSession: "private", recentRuns: [{ report: "private" }], memory: "private", skills: ["private"] };
  const entry = { type: "bot", item, id: item.id };
  const edit = editorForm(entry, botLook);
  assert.equal(scheduleFrom(edit), item.schedule);
  assert.equal(edit.approvalMode, "auto");
  const copy = editorForm(entry, botLook, true);
  assert.equal(copy.name.length, 80);
  assert.match(copy.name, / copy$/);
  assert.equal(copy.instructions, scout.mission);
  assert.deepEqual(copy.look, botLook(scout.id));
  assert.equal(scheduleFrom(copy), null);
  assert.equal(copy.approvalMode, "ask");
  assert.equal(copy.quiet, true);
  assert.deepEqual(copy.computer, { ownFolder: true, ownBrowser: true });
  assert.doesNotMatch(JSON.stringify(copy), /private/);
  for (const key of ["id", "notebook", "runs", "session", "lastSession", "recentRuns", "workspace", "tasks", "permissions", "skills", "memory"]) {
    assert.ok(!(key in copy));
  }
  const task = editorForm({ type: "task", item: { ...item, prompt: "Repeat", approvalMode: "ask" } }, botLook);
  assert.ok(!("learns" in task));
  assert.equal(task.instructions, "Repeat");
  assert.equal(task.approvalMode, "ask");
  assert.equal(scheduleFrom(task), item.schedule);
});

test("saving a fresh Briefing template has no task, and editing a scheduled profile sends only the profile", async () => {
  const calls = [];
  const api = { bots: { create: fields => calls.push(["create", fields]), action: (...args) => calls.push(args) } };
  const look = { shape: { ...shapeSettings(4), tilt: -17 }, color: "#e8346a" };
  let form = { ...editorForm(null, botLook), name: "Daybreak", look, instructions: "My custom draft" };
  const choose = label => { form = chooseTemplate(form, form.label ?? "Custom", BOT_STARTERS.find(item => item.label === label)); };
  choose("Briefing");
  assert.equal(form.instructions, BOT_STARTERS[3].instructions);
  form = { ...form, instructions: "Lead with deadlines." };
  choose("Custom");
  assert.equal(form.instructions, "My custom draft");
  assert.deepEqual(form.look, look);
  choose("Briefing");
  assert.equal(form.instructions, "Lead with deadlines.");
  assert.deepEqual(form.look, look);
  await saveBotProfile(api, "new", "profile", form);
  assert.deepEqual(calls, [["create", { name: "Daybreak", mission: form.instructions, specialty: "", suggestSpecialty: false, contributions: undefined, approvalMode: "ask",
    workMode: "manual", schedule: null, firstTask: null, computer: { ownFolder: true, ownBrowser: true } }]]);
  for (const mode of ["ask", "auto"]) {
    const item = { ...scout, schedule: "10 9 * * 1-5", approvalMode: mode };
    const existing = editorForm({ type: "bot", item }, botLook);
    calls.length = 0;
    await saveBotProfile(api, item.id, "profile", { ...existing, label: "Briefing", instructions: "Check it.", daily: true });
    assert.deepEqual(calls, [[item.id, "profile", { name: item.name, mission: "Check it.", specialty: "", suggestSpecialty: false, contributions: undefined, approvalMode: mode }]]);
  }
});
