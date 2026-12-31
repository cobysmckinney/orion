// Settings, Labs (#1537): the page is drawn from the list, waits for a first
// experiment, and an old link follows a feature that has left Labs.
import test from "node:test";
import assert from "node:assert/strict";
import { markup } from "./fixtures/renderer-components.js";

const { LabsPage, GraduatedPage, GraduatedSettings } = await import("../src/desktop/renderer/LabsSettings.jsx");
const { SettingsPanel } = await import("../src/desktop/renderer/SettingsPanel.jsx");
const { ManagedNotice } = await import("../src/desktop/renderer/ManagedNotice.jsx");
const { shownTabs, settingsPlace, labDestinations, settingsPointer } = await import("../src/desktop/renderer/settings-tabs.js");

const trial = { id: "trial", name: "Trial feature", description: "Lets Gizmo try the fixture.", issue: 1537, since: "27.3", review: "2099-01-01", on: true };
const moved = { id: "moved", name: "Moved feature", description: "Used to be a Lab.", issue: 1, since: "27.3", graduated: { since: "27.4", tab: "general" }, on: false };
const noop = () => {};
const page = (view) => markup(LabsPage, { view, onSet: noop, onOpen: noop });

test("the page lists each experiment with its switch, sentence and tracking issue", () => {
  const html = page({ blocked: false, labs: [trial, moved] });
  assert.match(html, /These can change or disappear/);
  assert.match(html, /id="lab-trial"[^>]*checked=""/);
  assert.match(html, /Lets Gizmo try the fixture\./);
  assert.match(html, /Since Gizmo 27\.3/);
  assert.match(html, /href="https:\/\/github\.com\/[^"]+\/issues\/1537"/);
  assert.doesNotMatch(html, /Moved feature|no experiments/);
});

test("an administrator's switch disables the page and says so", () => {
  const html = page({ blocked: true, labs: [{ ...trial, on: false }] });
  assert.match(html, /turned off by your administrator/);
  assert.match(html, /id="lab-trial"[^>]*disabled=""/);
  const notice = markup(ManagedNotice, { policy: { managed: true, disableLabs: true, disabledTools: [], requireApproval: [] } });
  assert.match(notice, /Experimental features \(Labs\)/);
});

test("with no experiments the page says so and the tab waits for one", () => {
  assert.match(page({ blocked: false, labs: [] }), /There are no experiments right now/);
  assert.doesNotMatch(page(null), /no experiments/, "not while it loads");
  const ids = (current, labs) => shownTabs(current, labs).map(([id]) => id);
  assert.ok(!ids("general", []).includes("labs"));
  assert.ok(!ids("general", [moved]).includes("labs"));
  assert.ok(ids("general", [trial]).includes("labs"));
  assert.ok(ids("labs", []).includes("labs"), "a link still opens it");
  assert.equal(settingsPointer("labs"), "Settings, Labs");
  const html = markup(SettingsPanel, { values: null, loads: { config: {}, appearance: {}, zoom: {} }, target: { tab: "labs" },
    onTab: noop, onSave: noop, onError: noop, update: {} });
  assert.match(html, /<h2 class="settings-panel-title">Labs<\/h2>/);
  assert.match(html, /<option value="labs"/);
});

test("a feature that left Labs has its switch on its new tab, where search and old links lead", () => {
  const html = markup(GraduatedPage, { tab: "general", view: { blocked: true, labs: [trial, moved] }, onSet: noop });
  assert.match(html, /id="lab-moved"/);
  assert.doesNotMatch(html, /disabled=""|checked=""|Trial feature/);
  assert.equal(markup(GraduatedPage, { tab: "models", view: { labs: [moved] }, onSet: noop }), "");
  assert.equal(markup(GraduatedSettings, { tab: "models", labs: [moved], onError: noop }), "", "nothing is loaded for a tab without one");
  const tab = (...link) => settingsPlace(...link, [trial, moved]).tab;
  assert.equal(tab("labs", "lab-moved"), "general");
  assert.equal(tab("labs", "lab-trial"), "labs");
  assert.equal(tab("models", "lab-moved"), "models");
  assert.deepEqual(labDestinations([trial, moved]).map(([tab, anchor]) => [tab, anchor]), [["labs", ""], ["labs", "lab-trial"], ["general", "lab-moved"]]);
  assert.deepEqual(labDestinations([]), []);
});
