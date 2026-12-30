// Where a conversation is scrolled to, kept as an item of the message list
// and an offset into it instead of a pixel position. Items that are off
// screen are not laid out (content-visibility in style.css) and have an
// estimated height until they are, so a pixel position saved in one showing
// of a chat points somewhere else in the next.
//
// A prefix of restored rows can be grouped into blocks. The anchor always
// names a row, even when the grouping changes between visits.
const blockSize = item => Number(item?.dataset?.messageCount) || 0;
// A CSS zoom changes client rectangles but leaves scrollTop in the
// scroller's own units. Store offsets in those same units across zooms.
const scrollUnits = (scroller, distance) => distance / (scroller.currentCSSZoom || 1);

function firstVisible(items, top) {
  let low = 0, high = items.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (items[middle].getBoundingClientRect().bottom > top) high = middle;
    else low = middle + 1;
  }
  return low;
}

const rowId = group => group?.entry?.id ?? group?.entries?.[0]?.id;

// The index can move as the transcript window slides. Remember the first
// entry's id too, without retaining its text in a hidden chat's scroll state.
export function findAnchor(scroller, list, groups) {
  const items = list?.children;
  if (!scroller || !items?.length) return null;
  const top = scroller.getBoundingClientRect().top;
  const position = firstVisible(items, top);
  let index = position;
  for (let i = 0; i < position && blockSize(items[i]); i++) index += blockSize(items[i]) - 1;
  let item = items[position];
  if (blockSize(item)) {
    const row = firstVisible(item.children, top);
    index += row;
    item = item.children[row];
  }
  const id = rowId(groups?.[index]);
  return { index, ...(id !== undefined && { id }), offset: Math.round(scrollUnits(scroller, top - item.getBoundingClientRect().top)) };
}

// Scrolls so the anchored item sits where it did. The item is laid out at its
// real size first: as an off-screen estimate it would put the offset, which
// was measured in the real item, somewhere else. Returns a function that lets
// the item be skipped again when it is off screen (call it once the view has
// been drawn), or null when the anchor does not name an item of the list
// (the conversation changed).
export function scrollToAnchor(scroller, list, anchor, groups) {
  if (!scroller || !list || !Number.isInteger(anchor?.index) || anchor.index < 0) return null;
  let index = anchor.index, position = 0;
  if (anchor.id !== undefined && groups && rowId(groups[index]) !== anchor.id) {
    index = groups.findIndex(group => rowId(group) === anchor.id);
    // The reader went beyond the window. Leave the earlier messages control
    // in reach instead of jumping to unrelated text at the old index.
    if (index < 0) { scroller.scrollTop = 0; return () => {}; }
  }
  while (blockSize(list.children[position]) && index >= blockSize(list.children[position])) {
    index -= blockSize(list.children[position++]);
  }
  const block = list.children[position];
  const item = blockSize(block) ? block.children[index] : list.children[position + index];
  if (!item) return null;
  const target = blockSize(block) ? block : item;
  target.style.contentVisibility = "visible";
  scroller.scrollTop += scrollUnits(scroller, item.getBoundingClientRect().top - scroller.getBoundingClientRect().top) + anchor.offset;
  return () => { target.style.contentVisibility = ""; };
}

// Whether the view keeps following new output after a scroll. Near the bottom
// it does. Further away it still does while the reader has not scrolled up:
// the distance then grew because content below did (a reply streaming, items
// being laid out as they come into view), not because the reader left.
export function followsAfterScroll({ following, distance, movedUp, slack }) {
  return distance < slack || (following && !movedUp);
}
