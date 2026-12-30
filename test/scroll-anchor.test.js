// The conversation's scroll position is kept by item (scroll-anchor.js),
// because off-screen items have estimated heights.
import test from "node:test";
import assert from "node:assert/strict";
import { findAnchor, scrollToAnchor, followsAfterScroll } from "../src/desktop/renderer/scroll-anchor.js";

// A scroller 300 px tall at the top of the window, over items of the given
// heights stacked without gaps. Rectangles move as scrollTop changes.
function view(heights, scrollTop = 0) {
  const scroller = { scrollTop, getBoundingClientRect: () => ({ top: 0, bottom: 300 }) };
  const children = heights.map((height, index) => ({
    style: {},
    getBoundingClientRect() {
      const top = heights.slice(0, index).reduce((sum, value) => sum + value, 0) - scroller.scrollTop;
      return { top, bottom: top + height };
    },
  }));
  return { scroller, list: { children }, heights };
}

test("the anchor is the first item that reaches below the top of the scroller", () => {
  const { scroller, list } = view([100, 200, 400, 150], 0);
  assert.deepEqual(findAnchor(scroller, list), { index: 0, offset: 0 });
  scroller.scrollTop = 99;
  assert.deepEqual(findAnchor(scroller, list), { index: 0, offset: 99 });
  // An item that ends exactly at the top is no longer on screen.
  scroller.scrollTop = 100;
  assert.deepEqual(findAnchor(scroller, list), { index: 1, offset: 0 });
  scroller.scrollTop = 450;
  assert.deepEqual(findAnchor(scroller, list), { index: 2, offset: 150 });
  scroller.scrollTop = 5_000;
  assert.deepEqual(findAnchor(scroller, list), { index: 3, offset: 4_300 }, "past the end: the last item");
  assert.equal(findAnchor(scroller, { children: [] }), null);
  assert.equal(findAnchor(scroller, null), null);
});

test("an anchor leads back to the same place when the items above it have other heights", () => {
  const first = view([100, 200, 400, 150], 450);
  const anchor = findAnchor(first.scroller, first.list);
  // The next showing: the items above are estimates (240 px each), the anchored one is laid out.
  const second = view([240, 240, 400, 150], 0);
  const release = scrollToAnchor(second.scroller, second.list, anchor);
  assert.equal(second.scroller.scrollTop, 240 + 240 + 150);
  assert.deepEqual(findAnchor(second.scroller, second.list), anchor);
  // The anchored item is laid out at its real size until it is released.
  assert.deepEqual(second.list.children.map((item) => item.style.contentVisibility ?? ""), ["", "", "visible", ""]);
  release();
  assert.equal(second.list.children[2].style.contentVisibility, "");
  // Applying it again does not move.
  scrollToAnchor(second.scroller, second.list, anchor)();
  assert.equal(second.scroller.scrollTop, 630);
});

test("an anchor that names no item of the list is refused", () => {
  const { scroller, list } = view([100, 200], 50);
  for (const anchor of [null, undefined, {}, { index: 2, offset: 0 }, { index: -1, offset: 0 }, { index: "0", offset: 0 }]) {
    assert.equal(scrollToAnchor(scroller, list, anchor), null);
  }
  assert.equal(scroller.scrollTop, 50);
});

test("a sliding transcript restores a surviving row by id and an evicted row at the history control", () => {
  const before = view([100, 200, 400, 150], 450);
  const groups = [{ entry: { id: 1 } }, { entry: { id: 2 } }, { turnId: "t", entries: [{ id: 3 }] }, { entry: { id: 4 } }];
  const anchor = findAnchor(before.scroller, before.list, groups);
  assert.deepEqual(anchor, { index: 2, id: 3, offset: 150 });
  const after = view([220, 400, 150, 80], 15);
  scrollToAnchor(after.scroller, after.list, anchor, groups.slice(1))();
  assert.equal(after.scroller.scrollTop, 370);
  scrollToAnchor(after.scroller, after.list, anchor, groups.slice(3))();
  assert.equal(after.scroller.scrollTop, 0);
});

test("CSS zoom leaves the anchor in the scroll container's units", () => {
  const { scroller, list } = view([100, 100, 100], 140);
  scroller.currentCSSZoom = 1.25;
  for (const row of list.children) {
    const read = row.getBoundingClientRect.bind(row);
    row.getBoundingClientRect = () => {
      const { top, bottom } = read();
      return { top: top * scroller.currentCSSZoom, bottom: bottom * scroller.currentCSSZoom };
    };
  }
  const anchor = findAnchor(scroller, list);
  assert.deepEqual(anchor, { index: 1, offset: 40 });
  scroller.scrollTop = 0;
  scroller.currentCSSZoom = 1.5;
  scrollToAnchor(scroller, list, anchor)();
  assert.equal(scroller.scrollTop, 140);
});

test("anchors name the same row in a restored block, at a block boundary and after the last block", () => {
  const heights = [90, 80, 110, 130, 160, 70];
  const { scroller, list } = view(heights);
  const rows = list.children;
  const block = (start, end) => ({
    dataset: { messageCount: String(end - start) }, style: {}, children: rows.slice(start, end),
    getBoundingClientRect: () => ({ top: rows[start].getBoundingClientRect().top, bottom: rows[end - 1].getBoundingClientRect().bottom }),
  });
  const grouped = { children: [block(0, 2), block(2, 4), ...rows.slice(4)] };
  for (const top of [0, 95, 170, 333, 410, 580]) {
    scroller.scrollTop = top;
    const anchor = findAnchor(scroller, list);
    assert.deepEqual(findAnchor(scroller, grouped), anchor);
    scroller.scrollTop = 0;
    const release = scrollToAnchor(scroller, grouped, anchor);
    assert.equal(scroller.scrollTop, top);
    const target = anchor.index < 4 ? grouped.children[Math.floor(anchor.index / 2)] : rows[anchor.index];
    assert.equal(target.style.contentVisibility, "visible");
    release();
    assert.equal(target.style.contentVisibility, "");
  }
  assert.equal(scrollToAnchor(scroller, grouped, { index: 6, offset: 0 }), null);
});

test("the view stops following only when the reader scrolls up, away from the bottom", () => {
  const slack = 80;
  assert.equal(followsAfterScroll({ following: true, distance: 0, movedUp: false, slack }), true);
  assert.equal(followsAfterScroll({ following: false, distance: 79, movedUp: true, slack }), true, "scrolled back to the bottom");
  // Content below grew (a reply streaming, items laid out as they come into view).
  assert.equal(followsAfterScroll({ following: true, distance: 900, movedUp: false, slack }), true);
  assert.equal(followsAfterScroll({ following: true, distance: 100, movedUp: true, slack }), false, "the reader scrolled up");
  assert.equal(followsAfterScroll({ following: false, distance: 900, movedUp: false, slack }), false, "scrolling down in the middle does not start following");
});
