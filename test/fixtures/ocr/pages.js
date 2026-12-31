// Pages made from the pictures here for the OCR tests: tilted, ruled, partly
// dark, on a desk, beside a photo.
import { createRaster, paintImage } from "../../../src/ocr/raster.js";

export function fill(page, left, top, width, height, value) {
  for (let y = top; y < Math.min(page.height, top + height); y++) page.gray.fill(value, y * page.width + left, y * page.width + Math.min(page.width, left + width));
  return page;
}

// Turned clockwise about its middle, on paper or on a ground of another shade.
export function tilted(page, degrees, { width = page.width, height = page.height, ground = 255 } = {}) {
  const out = createRaster(width, height), sin = Math.sin(degrees * Math.PI / 180), cos = Math.cos(degrees * Math.PI / 180);
  out.gray.fill(ground);
  const { width: w, height: h } = page;
  // The unit square's first row is at y = 1.
  paintImage(out, { ...page, alpha: null }, [w * cos, w * sin, h * sin, -h * cos, width / 2 - (w * cos + h * sin) / 2, height / 2 - (w * sin - h * cos) / 2]);
  return out;
}

export function placed(page, picture, left, top) {
  for (let y = 0; y < picture.height; y++) page.gray.set(picture.gray.subarray(y * picture.width, (y + 1) * picture.width), (top + y) * page.width + left);
  return page;
}

export function inverted(page, left, top, width, height) {
  for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) page.gray[y * page.width + x] = 255 - page.gray[y * page.width + x];
  return page;
}

// Soft light and dark areas with hard-edged discs, as in a photo.
export function photo(width, height) {
  const out = createRaster(width, height);
  for (let y = 0, at = 0; y < height; y++) for (let x = 0; x < width; x++, at++) {
    out.gray[at] = 128 + 60 * Math.sin(x / 283 + 2 * Math.sin(y / 161)) + 50 * Math.sin(y / 237 + x / 411);
  }
  for (let disc = 0; disc < 14; disc++) {
    const cx = disc * 7919 % width, cy = disc * 6101 % height, r = 20 + disc * 37 % 90;
    for (let y = Math.max(0, cy - r); y < Math.min(height, cy + r); y++) for (let x = Math.max(0, cx - r); x < Math.min(width, cx + r); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) out.gray[y * width + x] = disc % 2 ? 235 : 25;
    }
  }
  return out;
}

// The part of a page at left, top.
export function cropped(page, left, top, width, height) {
  const out = createRaster(width, height);
  for (let y = 0; y < height; y++) out.gray.set(page.gray.subarray((top + y) * page.width + left, (top + y) * page.width + left + width), y * width);
  return out;
}

// Darker towards the bottom, with a camera's noise. The same every time.
export function photographed(page) {
  let seed = 7;
  for (let y = 0, at = 0; y < page.height; y++) for (let x = 0; x < page.width; x++, at++) {
    seed = Math.imul(seed, 1_103_515_245) + 12_345 >>> 0;
    page.gray[at] = Math.max(0, Math.min(255, page.gray[at] * (1 - 0.3 * y / page.height) + ((seed >>> 16 & 255) / 255 - 0.5) * 24));
  }
  return page;
}

// Paler ink in an area: black becomes shade.
export function paler(page, shade, [left, top, width, height] = [0, 0, page.width, page.height]) {
  for (let y = top; y < top + height; y++) for (let at = y * page.width + left; at < y * page.width + left + width; at++) page.gray[at] = 255 - (255 - page.gray[at]) * (255 - shade) / 255;
  return page;
}

// Drawn over the page as ink is: what is under it still shows.
export function inked(page, x, y, shade, radius = 0) {
  for (let row = Math.max(0, y - radius); row <= Math.min(page.height - 1, y + radius); row++) for (let column = Math.max(0, x - radius); column <= Math.min(page.width - 1, x + radius); column++) {
    if ((row - y) ** 2 + (column - x) ** 2 <= radius * radius) page.gray[row * page.width + column] = Math.min(page.gray[row * page.width + column], shade);
  }
  return page;
}

// A pen's ring and stroke, and a stamp: a picture enlarged and turned.
export function ringed(page, x, y, wide, tall) {
  for (let step = 0; step < 4_000; step++) inked(page, Math.round(x + wide * Math.cos(step / 636)), Math.round(y + tall * Math.sin(step / 636)), 60, 4);
  return page;
}
export function struck(page, fromX, fromY, toX, toY) {
  for (let step = 0; step <= 3_000; step++) inked(page, Math.round(fromX + (toX - fromX) * step / 3_000), Math.round(fromY + (toY - fromY) * step / 3_000), 50, 4);
  return page;
}
export function stamped(page, word, left, top, times, degrees, shade) {
  const larger = createRaster(Math.round(word.width * times), Math.round(word.height * times));
  paintImage(larger, { ...word, alpha: null }, [larger.width, 0, 0, -larger.height, 0, larger.height]);
  const turned = tilted(larger, degrees, { height: larger.height + Math.round(larger.width * 0.4) });
  for (let y = 0; y < turned.height; y++) for (let x = 0; x < turned.width; x++) {
    const at = (top + y) * page.width + left + x;
    page.gray[at] = page.gray[at] * (255 - (255 - turned.gray[y * turned.width + x]) * (255 - shade) / 255) / 255;
  }
  return page;
}

export function resized(page, share) {
  const out = createRaster(Math.round(page.width * share), Math.round(page.height * share));
  paintImage(out, { ...page, alpha: null }, [out.width, 0, 0, -out.height, 0, out.height]);
  return out;
}
