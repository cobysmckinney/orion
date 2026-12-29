import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EXPRESSIONS } from "../src/desktop/renderer/bot-appearance.js";
import { createBotMotion, GESTURES } from "../src/desktop/renderer/bot-motion.js";

// Simulate the SVG group's clock and events without a timer or a browser.
function head(timeline = { currentTime: 0 }) {
  const properties = new Map();
  return Object.assign(new EventTarget(), {
    dataset: {}, ownerDocument: { timeline }, properties,
    style: { setProperty: (key, value) => properties.set(key, value), removeProperty: key => properties.delete(key) },
    getAnimations: () => [{ startTime: timeline.currentTime }],
    start() {
      this.dispatchEvent(Object.assign(new Event("animationstart"), { animationName: "bot-" + this.dataset.gesture }));
    },
    cycle(name = "bot-" + this.dataset.gesture) {
      this.dispatchEvent(Object.assign(new Event("animationiteration"), { animationName: name }));
    },
  });
}

test("each activity uses its whole repertoire and avoids both recent gestures, even at a shuffle boundary", () => {
  assert.deepEqual(Object.keys(GESTURES), EXPRESSIONS.map(([id]) => id));
  for (const [state, names] of Object.entries(GESTURES)) {
    const node = head();
    let i = 0;
    const play = createBotMotion(() => [0, .999, .75, .25, .5][i++ % 5]);
    let stop = play(node, "scout", state);
    const played = [];
    for (let round = 0; round < 10; round++) {
      for (let n = 0; n < names.length; n++) {
        const current = node.dataset.gesture;
        assert.ok(!played.slice(-2).includes(current), state + " repeated " + current);
        played.push(current);
        node.cycle();
        if (state === "done") {
          assert.equal(node.dataset.gesture, current, "the finish plays just once");
          stop();
          stop = play(node, "scout", state);
        }
      }
      assert.deepEqual(new Set(played.slice(-names.length)), new Set(names));
    }
    stop();
  }
});

test("a bot's visible copies advance together once, independent of other bots, states and previews", () => {
  const live = createBotMotion(() => .5), preview = createBotMotion(() => .5);
  const timeline = { currentTime: 5000 };
  const row = head(timeline), header = head(timeline), other = head(), work = head(), sample = head();
  const stopRow = live(row, "scout", "idle");
  row.start();
  const first = row.dataset.gesture;
  assert.equal(row.properties.get("--offset"), "-2500ms");
  timeline.currentTime += 700;
  const stopHeader = live(header, "scout", "idle");
  header.start();
  assert.equal(header.dataset.gesture, first);
  assert.equal(header.properties.get("--offset"), "-3200ms");
  const stopOther = live(other, "another", "idle");
  const stopWork = live(work, "scout", "working");
  const stopSample = preview(sample, null, "idle");
  assert.equal(sample.properties.get("--offset"), "0ms", "preview starts at the beginning");
  const working = work.dataset.gesture;
  row.cycle("blink");
  assert.equal(row.dataset.gesture, first);
  row.cycle();
  const second = row.dataset.gesture;
  assert.notEqual(second, first);
  assert.equal(header.dataset.gesture, second);
  header.cycle("bot-" + first);
  assert.equal(row.dataset.gesture, second, "a second event from the old cycle is ignored");
  assert.equal(row.properties.get("--offset"), "0ms");
  assert.equal(other.dataset.gesture, first);
  assert.equal(sample.dataset.gesture, first);
  assert.equal(work.dataset.gesture, working);
  stopHeader();
  header.cycle("bot-" + second);
  assert.equal(row.dataset.gesture, second);
  row.cycle();
  assert.equal(header.dataset.gesture, undefined);
  assert.equal(header.properties.size, 0);
  stopRow(); stopOther(); stopWork(); stopSample();
});

test("a face returning from a hidden view resumes the first visible copy's gesture", () => {
  for (const state of ["waiting", "done"]) {
    const play = createBotMotion(() => .5);
    const timeline = { currentTime: 0 };
    const row = head(timeline), chat = head(timeline);
    const stopRow = play(row, "scout", state);
    const stopChat = play(chat, "scout", state);
    // Neither copy is displayed at mount. CSS starts when they appear.
    timeline.currentTime = 1100;
    row.start();
    chat.start();
    assert.equal(chat.properties.get("--offset"), "0ms");
    timeline.currentTime += 2200;
    chat.start();
    assert.equal(chat.dataset.gesture, row.dataset.gesture);
    assert.equal(chat.properties.get("--offset"), "-2200ms", "a finished reaction stays finished");
    assert.equal(row.properties.get("--offset"), "0ms");
    stopRow(); stopChat();
  }
});

test("a new reply updates already mounted Done faces without replaying an earlier reply", () => {
  const play = createBotMotion(() => .5);
  const timeline = { currentTime: 100 };
  const row = head(timeline), header = head(timeline), reply = head(timeline), next = head(timeline);
  // An unread scheduled report can put both faces in Done before the reply.
  const stopRow = play(row, "scout", "done");
  const stopHeader = play(header, "scout", "done");
  row.start();
  timeline.currentTime += 2300;
  const stopReply = play(reply, "scout", "done", true);
  const first = reply.dataset.gesture;
  assert.equal(row.dataset.gesture, first);
  assert.equal(header.dataset.gesture, first);
  assert.equal(row.properties.get("--offset"), "0ms");
  reply.start();
  timeline.currentTime += 400;
  const stopNext = play(next, "scout", "done", true);
  assert.notEqual(next.dataset.gesture, first);
  assert.equal(row.dataset.gesture, next.dataset.gesture);
  assert.equal(header.dataset.gesture, next.dataset.gesture);
  assert.equal(reply.dataset.gesture, first);
  stopRow(); stopHeader(); stopReply(); stopNext();
});

test("a fast second reply gets a full new finish without restarting the previous one", () => {
  const play = createBotMotion(() => .25);
  const timeline = { currentTime: 10 };
  const first = head(timeline), second = head(timeline), copy = head(timeline);
  const stopFirst = play(first, "scout", "done", true);
  first.start();
  const original = first.dataset.gesture;
  timeline.currentTime += 750;
  const stopSecond = play(second, "scout", "done", true);
  second.start();
  timeline.currentTime += 160;
  const stopCopy = play(copy, "scout", "done");
  assert.equal(first.dataset.gesture, original);
  assert.notEqual(second.dataset.gesture, original);
  assert.equal(second.properties.get("--offset"), "0ms");
  assert.equal(copy.dataset.gesture, second.dataset.gesture);
  assert.equal(copy.properties.get("--offset"), "-160ms", "a late copy joins the latest finish");
  stopFirst(); stopSecond(); stopCopy();
});

test("every gesture has matching head and eye animations, and finishes fit the live reply", () => {
  const css = readFileSync(new URL("../src/desktop/renderer/bot-motion.css", import.meta.url), "utf8");
  const animations = new Set([...css.matchAll(/@keyframes ([\w-]+)/g)].map(match => match[1]));
  for (const [state, names] of Object.entries(GESTURES)) {
    for (const name of names) {
      const rule = css.split("[data-gesture=" + name + "] {")[1]?.split("}")[0];
      assert.ok(rule?.includes("--head: bot-" + name + ";"), name);
      assert.match(rule, /--gaze: [\w-]+;/);
      for (const [, part] of rule.matchAll(/--[\w-]+: ([a-z-]+);/g)) assert.ok(animations.has(part), part);
      if (state === "done") assert.ok(Number(/--duration: ([\d.]+)s/.exec(rule)[1]) * 1.06 < 1.8, name);
    }
  }
});
