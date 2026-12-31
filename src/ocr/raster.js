// A page as the OCR engine gets it: one grey byte per pixel. Images are
// painted into it in plain JavaScript, so no canvas, window or native module
// is needed. No imports: this runs in the OCR worker and in tests.

export function createRaster(width, height) {
  return { width, height, gray: new Uint8Array(width * height).fill(255) };
}

const luma = (r, g, b) => (r * 77 + g * 150 + b * 29) >> 8;

// PDF.js image kinds: 1 bit per pixel, RGB and RGBA. alpha is null when
// every pixel is opaque.
export function grayImage({ width, height, kind, data }) {
  const size = width * height, gray = new Uint8Array(size);
  if (kind === 1) {
    const stride = (width + 7) >> 3;
    for (let y = 0, at = 0; y < height; y++) {
      for (let x = 0; x < width; x++, at++) gray[at] = (data[y * stride + (x >> 3)] ?? 255) & (128 >> (x & 7)) ? 255 : 0;
    }
    return { width, height, gray, alpha: null };
  }
  const step = kind === 3 ? 4 : 3;
  if (data.length < size * step) throw new Error("The image has less data than its size says.");
  for (let at = 0, from = 0; at < size; at++, from += step) gray[at] = luma(data[from], data[from + 1], data[from + 2]);
  if (step === 3) return { width, height, gray, alpha: null };
  let alpha = null;
  for (let at = 0, from = 3; at < size; at++, from += 4) {
    if (data[from] === 255) { if (alpha) alpha[at] = 255; continue; }
    alpha ??= new Uint8Array(size).fill(255, 0, at);
    alpha[at] = data[from];
  }
  return { width, height, gray, alpha };
}

// A stencil: a clear bit paints the fill colour, a set bit nothing.
export function stencilImage({ width, height, data }, fill = 0) {
  const stride = (width + 7) >> 3;
  const alpha = new Uint8Array(width * height);
  for (let y = 0, at = 0; y < height; y++) {
    for (let x = 0; x < width; x++, at++) if (!((data[y * stride + (x >> 3)] ?? 255) & (128 >> (x & 7)))) alpha[at] = 255;
  }
  return { width, height, gray: new Uint8Array(width * height).fill(fill), alpha };
}

// The shares of light and of dark marks where a picture's marks end in clear
// parts, or null when it has few clear parts. A white letter inside a coloured
// logo ends in the colour and does not count.
function shadesOnClear({ gray, alpha }) {
  if (!alpha) return null;
  let clear = 0, edges = 0, light = 0, dark = 0;
  for (let at = 1; at < alpha.length - 1; at++) {
    if (alpha[at] < 128) { clear++; continue; }
    if (alpha[at - 1] >= 128 && alpha[at + 1] >= 128) continue;
    edges++;
    if (gray[at] > 200) light++; else if (gray[at] < 100) dark++;
  }
  return clear > alpha.length * 0.3 && edges ? { light: light / edges, dark: dark / edges } : null;
}

// Whether a picture has light marks on nothing: on white paper they are lost.
export const lightOnClear = (image) => (shadesOnClear(image)?.light ?? 0) > 0.2;

// Puts a picture with clear parts on the ground its marks stand out from.
// Returns whether some of them still cannot be seen.
export function onPlainGround(image) {
  const { gray, alpha } = image, shades = shadesOnClear(image);
  if (!alpha) return false;
  const ground = shades && shades.light > 0.2 && shades.light > shades.dark ? 0 : 255;
  for (let at = 0; at < alpha.length; at++) gray[at] = (gray[at] * alpha[at] + ground * (255 - alpha[at])) / 255;
  return Boolean(shades) && (ground ? shades.light : shades.dark) > 0.2;
}

// Averages blocks of pixels, so a page scanned at 600 dpi keeps its thin
// strokes when it is drawn at 300.
export function shrink(image, byX, byY) {
  if (byX <= 1 && byY <= 1) return image;
  const width = Math.max(1, Math.floor(image.width / byX)), height = Math.max(1, Math.floor(image.height / byY));
  const average = (source) => {
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let dy = 0; dy < byY; dy++) {
        const row = (y * byY + dy) * image.width + x * byX;
        for (let dx = 0; dx < byX; dx++) sum += source[row + dx];
      }
      out[y * width + x] = Math.round(sum / (byX * byY));
    }
    return out;
  };
  return { width, height, gray: average(image.gray), alpha: image.alpha && average(image.alpha) };
}

// Multiplies two PDF matrices: the result applies b first, then a.
export function multiply(a, b) {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}

// Paints an image over the unit square of matrix (PDF image space: the first
// row is at the top, y = 1) into the raster.
export function paintImage(raster, source, matrix) {
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-6) return;
  const image = shrink(source, Math.max(1, Math.floor(source.width / Math.hypot(a, b))),
    Math.max(1, Math.floor(source.height / Math.hypot(c, d))));
  const { width, height, gray, alpha } = image;
  const xs = [e, e + a, e + c, e + a + c], ys = [f, f + b, f + d, f + b + d];
  const left = Math.max(0, Math.floor(Math.min(...xs))), right = Math.min(raster.width, Math.ceil(Math.max(...xs)));
  const top = Math.max(0, Math.floor(Math.min(...ys))), bottom = Math.min(raster.height, Math.ceil(Math.max(...ys)));
  // Source pixels per step along the raster, from the inverse matrix.
  const ux = d / determinant * width, uy = -c / determinant * width;
  const vx = b / determinant * height, vy = -a / determinant * height;
  for (let y = top; y < bottom; y++) {
    let u = (left + 0.5 - e) * ux + (y + 0.5 - f) * uy;
    let v = height + (left + 0.5 - e) * vx + (y + 0.5 - f) * vy;
    for (let x = left; x < right; x++, u += ux, v += vx) {
      if (u < 0 || v < 0 || u >= width || v >= height) continue;
      // Bilinear between the four nearest pixels.
      const px = Math.max(0, u - 0.5), py = Math.max(0, v - 0.5);
      const x0 = px | 0, y0 = py | 0, x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1);
      const fx = px - x0, fy = py - y0;
      const mix = (from) => (from[y0 * width + x0] * (1 - fx) + from[y0 * width + x1] * fx) * (1 - fy) +
        (from[y1 * width + x0] * (1 - fx) + from[y1 * width + x1] * fx) * fy;
      const at = y * raster.width + x, value = mix(gray);
      if (!alpha) { raster.gray[at] = value; continue; }
      const cover = mix(alpha) / 255;
      raster.gray[at] = value * cover + raster.gray[at] * (1 - cover);
    }
  }
}

export function rotateRaster({ width, height, gray }, degrees) {
  if (degrees === 0) return { width, height, gray };
  const out = new Uint8Array(gray.length);
  if (degrees === 180) {
    for (let at = 0; at < gray.length; at++) out[gray.length - 1 - at] = gray[at];
    return { width, height, gray: out };
  }
  for (let y = 0, at = 0; y < height; y++) for (let x = 0; x < width; x++, at++) {
    out[degrees === 90 ? x * height + height - 1 - y : (width - 1 - x) * height + y] = gray[at];
  }
  return { width: height, height: width, gray: out };
}

// --- Cleaning up a scan ------------------------------------------------------

// Means over a square of 2r+1 pixels, computed with running column sums.
function boxMeans({ width, height, gray }, r) {
  const means = new Uint8Array(gray.length), columns = new Uint32Array(width);
  const add = (y, sign) => { for (let x = 0, at = y * width; x < width; x++, at++) columns[x] += sign * gray[at]; };
  for (let y = 0; y < Math.min(r, height); y++) add(y, 1);
  for (let y = 0; y < height; y++) {
    if (y + r < height) add(y + r, 1);
    if (y - r - 1 >= 0) add(y - r - 1, -1);
    const rows = Math.min(height, y + r + 1) - Math.max(0, y - r);
    let sum = 0;
    for (let x = 0; x < Math.min(r, width); x++) sum += columns[x];
    for (let x = 0, at = y * width; x < width; x++, at++) {
      if (x + r < width) sum += columns[x + r];
      if (x - r - 1 >= 0) sum -= columns[x - r - 1];
      means[at] = sum / (rows * (Math.min(width, x + r + 1) - Math.max(0, x - r)));
    }
  }
  return means;
}

function doubled({ width, height, gray }) {
  const raster = createRaster(width * 2, height * 2);
  paintImage(raster, { width, height, gray, alpha: null }, [width * 2, 0, 0, -height * 2, 0, height * 2]);
  return raster;
}

// Paper lighter than 92% of its surroundings becomes white and ink darker
// than 45% black, so shadows and grey paper do not read as marks. Where even
// the darkest pixels of a page are much paler than that, as on a faded receipt,
// its ink becomes black and paper starts closer to white. Returns the page with
// that cut much closer to white, where very pale print still shows, or null
// when the paper's own grain would show too.
function flattenBackground(raster) {
  const means = boxMeans(raster, Math.max(8, Math.round(raster.width / 50)));
  const share = (at) => raster.gray[at] / Math.max(1, means[at]);
  const counts = new Uint32Array(101);
  for (let at = 0; at < means.length; at++) counts[Math.min(100, Math.floor(share(at) * 100))]++;
  let darkest = 0;
  for (let seen = counts[0]; seen * 5_000 < means.length; seen += counts[++darkest]);
  // Paler than this it is the paper's own grain.
  const ink = darkest >= FADED_INK && darkest <= PALEST_INK ? darkest / 100 : 0.45, paper = 1 - (1 - ink) * 0.145;
  let grain = 0;
  for (let value = Math.ceil(paper * 100); value < CLEAN_PAPER; value++) grain += counts[value];
  const faint = grain < means.length * MOST_GRAIN ? new Uint8Array(means.length) : null;
  const level = (value, white) => Math.round(Math.min(1, Math.max(0, (value - ink) / (white - ink))) * 255);
  for (let at = 0; at < means.length; at++) {
    const value = share(at);
    if (faint) faint[at] = level(value, CLEAN_PAPER / 100);
    raster.gray[at] = level(value, paper);
  }
  return faint;
}

// PALE_PRINT: no pixel of a mark is darker. PALEST_INK: percent of the paper.
const DARK = 160, PALE_PRINT = 100, PALEST = 240, PALEST_INK = 90, FADED_INK = 62;
// Percent of its surroundings from which clean paper is white, and how many
// pixels may be darker on it.
const CLEAN_PAPER = 97, MOST_GRAIN = 0.01;
// Pale print and thin lines. Paper is lighter once its background is flat.
export const PALE = 215;

// The separate marks darker than level outside seen, which is filled in as they
// are found. each gets every mark's box and pixels.
function marksOf({ width, height, gray }, seen, each = () => {}, level = DARK) {
  const marks = [], pixels = [];
  const visit = (at) => { if (gray[at] < level && !seen[at]) { seen[at] = 1; pixels.push(at); } };
  for (let start = 0; start < gray.length; start++) {
    if (gray[start] >= level || seen[start]) continue;
    let left = width, right = 0, top = height, bottom = 0;
    pixels.length = 0;
    visit(start);
    for (let next = 0; next < pixels.length; next++) {
      const at = pixels[next], x = at % width, y = (at - x) / width;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      if (x > 0) visit(at - 1);
      if (x < width - 1) visit(at + 1);
      if (y > 0) visit(at - width);
      if (y < height - 1) visit(at + width);
    }
    const mark = { left, right, top, bottom, tall: bottom - top + 1, wide: right - left + 1 };
    marks.push(mark);
    each(mark, pixels);
  }
  return marks;
}

// --- Straightening -----------------------------------------------------------

const MAX_STRAIGHT_PIXELS = 14_000_000;

// How far the lines on the page lean, in degrees clockwise from -45 to 45.
// Seen along the lines, ink falls into dense rows with empty ones between, so
// the angle where the rows differ most is the page's. Lines of a sideways page
// count the same: turning by quarters is the engine's part.
function tiltOfInk({ width, height, gray }) {
  const cell = Math.max(1, Math.round(Math.max(width, height) / 1_600));
  const xs = [], ys = [];
  let seed = 1;
  for (let y = 0; y + cell <= height; y += cell) for (let x = 0; x + cell <= width; x += cell) {
    if (gray[(y + (cell >> 1)) * width + x + (cell >> 1)] >= DARK) continue;
    // Placed somewhere in its cell: a regular grid of points has rows of its own, strongest at 45 degrees.
    seed = Math.imul(seed, 1_103_515_245) + 12_345 >>> 0;
    xs.push(x / cell - width / cell / 2 + (seed >>> 8 & 255) / 256);
    ys.push(y / cell - height / cell / 2 + (seed >>> 16 & 255) / 256);
  }
  if (xs.length < 50) return null;
  const reach = Math.ceil(Math.hypot(width, height) / cell / 2) + 2;
  const across = new Uint32Array(reach * 2), down = new Uint32Array(reach * 2);
  const rough = (rows) => { let sum = 0; for (let at = 1; at < rows.length; at++) sum += (rows[at] - rows[at - 1]) ** 2; return sum; };
  // Every point for the fine steps, at most 60,000 for the coarse ones.
  const score = (degrees, step = 1) => {
    const sin = Math.sin(degrees * Math.PI / 180), cos = Math.cos(degrees * Math.PI / 180);
    across.fill(0);
    down.fill(0);
    for (let at = 0; at < xs.length; at += step) {
      across[Math.round(ys[at] * cos - xs[at] * sin) + reach]++;
      down[Math.round(xs[at] * cos + ys[at] * sin) + reach]++;
    }
    return Math.max(rough(across), rough(down));
  };
  const best = (angles, step) => angles.map((degrees) => [degrees, score(degrees, step)]).reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const around = (centre, by, count) => Array.from({ length: count * 2 + 1 }, (_, index) => centre + (index - count) * by);
  let tilt = best(around(0, 0.5, 90), Math.ceil(xs.length / 60_000));
  tilt = best(around(tilt, 0.1, 5), 1);
  tilt = best(around(tilt, 0.02, 5), 1);
  return score(tilt) > score(0) * 1.05 ? tilt : 0;
}

// The tilt of the marks as large as letters, or of all ink when there are too
// few: the grain of a table under the page has lines of its own.
export function tiltOf(raster) {
  const side = Math.max(raster.width, raster.height), only = createRaster(raster.width, raster.height);
  marksOf(raster, new Uint8Array(raster.gray.length), ({ tall, wide }, pixels) => {
    if (Math.max(tall, wide) >= side / 400 && Math.max(tall, wide) <= side / 25) for (const at of pixels) only.gray[at] = 0;
  });
  return tiltOfInk(only) ?? tiltOfInk(raster) ?? 0;
}

// The part of the page inside bounds, turned back by its tilt. Beyond the
// edge the page goes on in its own shade, so its border leaves no mark.
function straighten({ width, height, gray }, degrees, [left, top, right, bottom]) {
  const sin = Math.sin(degrees * Math.PI / 180), cos = Math.cos(degrees * Math.PI / 180);
  const us = [], vs = [];
  for (const [x, y] of [[left, top], [right, top], [left, bottom], [right, bottom]]) { us.push(x * cos + y * sin); vs.push(y * cos - x * sin); }
  const u0 = Math.min(...us), v0 = Math.min(...vs), across = Math.max(...us) - u0, down = Math.max(...vs) - v0;
  const scale = Math.min(1, Math.sqrt(MAX_STRAIGHT_PIXELS / (across * down)));
  const out = createRaster(Math.max(1, Math.round(across * scale)), Math.max(1, Math.round(down * scale)));
  for (let y = 0, at = 0; y < out.height; y++) {
    const v = (y + 0.5) / scale + v0;
    for (let x = 0; x < out.width; x++, at++) {
      const u = (x + 0.5) / scale + u0;
      const px = Math.min(width - 1, Math.max(0, u * cos - v * sin - 0.5)), py = Math.min(height - 1, Math.max(0, u * sin + v * cos - 0.5));
      const x0 = px | 0, y0 = py | 0, x1 = Math.min(width - 1, x0 + 1), y1 = Math.min(height - 1, y0 + 1), fx = px - x0, fy = py - y0;
      out.gray[at] = (gray[y0 * width + x0] * (1 - fx) + gray[y0 * width + x1] * fx) * (1 - fy) +
        (gray[y1 * width + x0] * (1 - fx) + gray[y1 * width + x1] * fx) * fy;
    }
  }
  return out;
}

// Where the ink is, with a margin. Pale pixels count where there are many in a
// row, as at the edges of a tinted area: one is only grain.
function inkBounds({ width, height, gray }, margin = 60) {
  const rows = new Uint32Array(height), columns = new Uint32Array(width);
  for (let y = 0, at = 0; y < height; y++) for (let x = 0; x < width; x++, at++) {
    const ink = gray[at] < DARK ? Math.max(width, height) : gray[at] < PALE ? 1 : 0;
    rows[y] += ink;
    columns[x] += ink;
  }
  const row = (count) => count > width / 10, column = (count) => count > height / 10;
  const left = columns.findIndex(column), top = rows.findIndex(row);
  if (left < 0 || top < 0) return [0, 0, width, height];
  return [Math.max(0, left - margin), Math.max(0, top - margin), Math.min(width, columns.findLastIndex(column) + margin), Math.min(height, rows.findLastIndex(row) + margin)];
}

// --- Dark areas ----------------------------------------------------------------

const CELL = 16;
// How far the values of one even shade lie apart.
const EVEN = 12;

// Whether the marks in an area are light on dark. Ink is the smaller part of
// a piece of text, so each piece with enough contrast has a vote. Returns the
// votes for light marks and for dark ones. below: only pieces darker than it;
// counts: only pieces at whose place it is true.
function votes({ width, gray }, [left, top, right, bottom], { below = 256, contrast = 90, counts = () => true } = {}) {
  let light = 0, dark = 0;
  for (let y = top; y + 32 <= bottom; y += 32) for (let x = left; x + 32 <= right; x += 32) {
    if (!counts(x, y)) continue;
    let low = 255, high = 0, sum = 0;
    for (let row = y; row < y + 32; row += 2) for (let at = row * width + x, end = at + 32; at < end; at += 2) {
      const value = gray[at];
      if (value < low) low = value;
      if (value > high) high = value;
      sum += value;
    }
    const mean = sum / 256;
    if (high - low < contrast || mean >= below) continue;
    if (mean < low + (high - low) * 0.42) light++; else if (mean > low + (high - low) * 0.58) dark++;
  }
  return { light, dark };
}

// The middle value of a list of pixel values, and of the pixels in an area.
const median = (values) => values.toSorted((a, b) => a - b)[values.length >> 1];
function middle({ width, gray }, [left, top, right, bottom], step = 1) {
  const counts = new Uint32Array(256);
  let total = 0;
  for (let y = top; y < bottom; y += step) for (let x = left; x < right; x += step) { counts[gray[y * width + x]]++; total++; }
  let value = 0;
  for (let seen = counts[0]; seen * 2 < total; seen += counts[++value]);
  return value;
}

// Turns light marks on a dark or tinted area into dark ones on white. A ground
// of one even shade becomes quite white, any other is only turned around.
function clearGround(raster, [left, top, right, bottom]) {
  const { width, height, gray } = raster, shade = middle(raster, [left, top, right, bottom], 2);
  const like = (at) => Math.abs(gray[at] - shade) <= EVEN;
  let alike = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) if (like(y * width + x)) alike++;
  const even = alike > (right - left) * (bottom - top) / 2, ground = even ? shade : 0;
  // The cells only come near the area's edges.
  const same = even ? like : (at) => gray[at] < 128;
  const row = (y) => { let count = 0; for (let x = left; x < right; x++) if (same(y * width + x)) count++; return count > (right - left) / 2; };
  while (top > 0 && row(top - 1)) top--;
  while (bottom < height && row(bottom)) bottom++;
  const column = (x) => { let count = 0; for (let y = top; y < bottom; y++) if (same(y * width + x)) count++; return count > (bottom - top) / 2; };
  while (left > 0 && column(left - 1)) left--;
  while (right < width && column(right)) right++;
  const lighter = 255 / Math.max(1, 255 - ground), darker = 255 / Math.max(128, ground);
  for (let y = top; y < bottom; y++) for (let at = y * width + left; at < y * width + right; at++) {
    gray[at] = Math.max(0, 255 - (gray[at] > ground ? (gray[at] - ground) * lighter : (ground - gray[at]) * darker));
  }
}

// A desk or a lid is plain and ends sharply. A shadow does not, and what it
// covers can be text, so nothing with a mark in it is taken for ground.
function plainGround({ width, height, gray }, cells, columns, dark, means) {
  let edges = 0, sharp = 0;
  for (const cell of cells) {
    const column = cell % columns, row = Math.floor(cell / columns);
    let inside = true;
    for (let y = Math.max(0, row - 1); y <= row + 1; y++) for (let x = Math.max(0, column - 1); x <= Math.min(columns - 1, column + 1); x++) {
      const other = y * columns + x;
      if (other >= dark.length || dark[other]) continue;
      inside = false;
      if (x !== column && y !== row) continue;
      edges++;
      if (means[other] > means[cell] * 1.3) sharp++;
    }
    if (!inside) continue;
    let low = 255, high = 0;
    for (let y = row * CELL; y < Math.min(height, (row + 1) * CELL); y++) for (let at = y * width + column * CELL, end = Math.min(at + CELL, (y + 1) * width); at < end; at++) {
      if (gray[at] < low) low = gray[at];
      if (gray[at] > high) high = gray[at];
    }
    if (high > 40 && low < high * 0.6) return false;
  }
  return sharp > edges * 0.8;
}

// Paints the cells, and the ink that goes on from them, in the shade of paper.
function paintOut({ width, height, gray }, cells, columns, paper) {
  const edge = [];
  for (const cell of cells) {
    const left = cell % columns * CELL, top = Math.floor(cell / columns) * CELL;
    for (let y = top; y < Math.min(height, top + CELL); y++) for (let x = left; x < Math.min(width, left + CELL); x++) {
      gray[y * width + x] = paper;
      if (y === top || x === left || y === top + CELL - 1 || x === left + CELL - 1) edge.push(y * width + x);
    }
  }
  // At most two cells beyond: a letter that touches the edge stays.
  for (let step = 0, from = edge; step < CELL * 2 && from.length; step++) {
    const next = [];
    for (const at of from) {
      const x = at % width;
      for (const other of [x > 0 ? at - 1 : -1, x < width - 1 ? at + 1 : -1, at - width, at + width]) {
        if (other >= 0 && other < gray.length && gray[other] < 150) { gray[other] = paper; next.push(other); }
      }
    }
    from = next;
  }
}

// Letters in light on dark, in an area of another shape than a rectangle. Only
// its dark cells count: the holes of dark letters on paper beside it are light
// marks too.
function lightLetters({ width, height, gray }, cells, columns, [left, top, right, bottom], level = 170) {
  const area = createRaster(right - left, bottom - top);
  for (const cell of cells) {
    const x0 = cell % columns * CELL, y0 = Math.floor(cell / columns) * CELL;
    for (let y = y0; y < Math.min(height, y0 + CELL); y++) for (let x = x0; x < Math.min(width, x0 + CELL); x++) {
      if (gray[y * width + x] > level) area.gray[(y - top) * area.width + x - left] = 0;
    }
  }
  return unreadLetters(area, []) >= 8;
}

// The cells marked 1 that touch each other, with the box around them. They are
// marked 2.
function connected(marked, start, columns) {
  const rows = marked.length / columns, cells = [start];
  let left = columns, right = 0, top = rows, bottom = 0;
  marked[start] = 2;
  for (let next = 0; next < cells.length; next++) {
    const cell = cells[next], column = cell % columns, row = (cell - column) / columns;
    left = Math.min(left, column); right = Math.max(right, column); top = Math.min(top, row); bottom = Math.max(bottom, row);
    for (const [other, inside] of [[cell - 1, column > 0], [cell + 1, column < columns - 1], [cell - columns, row > 0], [cell + columns, row < rows - 1]]) {
      if (inside && marked[other] === 1) { marked[other] = 2; cells.push(other); }
    }
  }
  return { cells, left, right, top, bottom, across: right - left + 1, down: bottom - top + 1 };
}
const cellArea = ({ left, right, top, bottom }, { width, height }) =>
  [left * CELL, top * CELL, Math.min(width, (right + 1) * CELL), Math.min(height, (bottom + 1) * CELL)];

// The same for tinted areas lighter than half-way to black, such as a coloured
// heading with white text: their ground is darker than the paper. Dark text on
// a tint, or in a shadow, stays as it is.
function settleTints(raster) {
  const { width, height } = raster, columns = Math.ceil(width / CELL), rows = Math.ceil(height / CELL);
  const grounds = new Uint8Array(columns * rows), counts = new Uint32Array(256);
  for (let row = 0, cell = 0; row < rows; row++) for (let column = 0; column < columns; column++, cell++) {
    grounds[cell] = middle(raster, [column * CELL, row * CELL, Math.min(width, (column + 1) * CELL), Math.min(height, (row + 1) * CELL)], 2);
    counts[grounds[cell]]++;
  }
  let paper = 255;
  for (let above = counts[255]; above * 4 < grounds.length; above += counts[--paper]);
  const tinted = grounds.map((ground) => (ground < paper * 0.85 ? 1 : 0));
  let changed = false, unread = false;
  for (let start = 0; start < tinted.length; start++) {
    if (tinted[start] !== 1) continue;
    const { cells, ...box } = connected(tinted, start, columns);
    if (box.across < 8 || box.down < 2) continue;
    // A photo and a shadow have many shades.
    const shades = cells.map((cell) => grounds[cell]), shade = median(shades), area = cellArea(box, raster);
    if (shades.filter((value) => Math.abs(value - shade) <= EVEN).length < cells.length * 0.7) continue;
    // Not where the tint ends: paper and a table's line are beside it.
    const own = new Set(cells), whole = (x, y) => { const cell = y / CELL * columns + x / CELL; return [cell, cell + 1, cell + columns, cell + columns + 1].every((each) => own.has(each)); };
    const { light, dark } = votes(raster, area, { contrast: 45, counts: whole });
    if (light < 3 || light <= dark * 2) continue;
    if (cells.length >= box.across * box.down * 0.6) { clearGround(raster, area); changed = true; }
    else unread ||= lightLetters(raster, cells, columns, area, (shade + 255) / 2);
  }
  return { changed, unread };
}

// Wide dark areas with light marks in them, such as a table's heading, become
// dark marks on light. Dark ground around the page, a desk or a scanner's lid,
// is painted out. Returns whether anything changed and whether light marks
// stay in an area that could not be turned.
function settleDarkAreas(raster) {
  const { width, height, gray } = raster;
  const columns = Math.ceil(width / CELL), rows = Math.ceil(height / CELL), dark = new Uint8Array(columns * rows), means = new Uint8Array(columns * rows);
  let paper = 0, paperCells = 0;
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    let sum = 0, count = 0;
    for (let y = row * CELL; y < Math.min(height, (row + 1) * CELL); y++) {
      for (let at = y * width + column * CELL, end = Math.min(at + CELL, (y + 1) * width); at < end; at++) { sum += gray[at]; count++; }
    }
    means[row * columns + column] = sum / count;
    if (sum < 128 * count) dark[row * columns + column] = 1;
    else { paper += sum / count; paperCells++; }
  }
  if (!paperCells) return { changed: false, unread: false };
  paper = Math.round(paper / paperCells);
  let changed = false, unread = false;
  for (let start = 0; start < dark.length; start++) {
    if (dark[start] !== 1) continue;
    const { cells, left, right, top, bottom, across, down } = connected(dark, start, columns);
    const area = cellArea({ left, right, top, bottom }, raster);
    if (across >= 8 && down >= 2) {
      const all = votes(raster, area);
      if (cells.length >= across * down * 0.7 && all.light >= 3 && all.light > all.dark * 2) { clearGround(raster, area); changed = true; continue; }
      // Any other shape has light paper beside it, so only its dark parts count.
      const { light, dark: against } = votes(raster, area, { below: 140 });
      if (light >= 3 && light > against * 2) {
        unread ||= lightLetters(raster, cells, columns, area);
      }
    }
    const atEdge = left === 0 || top === 0 || right === columns - 1 || bottom === rows - 1;
    if (atEdge && plainGround(raster, cells, columns, dark, means)) { paintOut(raster, cells, columns, paper); changed = true; }
  }
  return { changed, unread };
}

// --- Lines -------------------------------------------------------------------

const ACROSS = 1, DOWN = 2;

// Marks straight runs of ink in one direction and returns how many separate
// lines they form. keep decides on a run shorter than a twelfth of the page.
function markRuns({ gray }, marks, bit, { lines, length, index, longest, keep }) {
  let bands = 0, last = -10;
  for (let line = 0; line < lines; line++) {
    let run = 0, found = false;
    for (let at = 0; at <= length; at++) {
      if (at < length && gray[index(line, at)] < PALE) { run++; continue; }
      if (run >= longest || (run && keep(line, at - run, at - 1))) {
        found ||= run >= longest;
        for (let back = at - run; back < at; back++) marks[index(line, back)] |= bit;
      }
      run = 0;
    }
    if (!found) continue;
    if (line - last > 5) bands++;
    last = line;
  }
  return bands;
}

// Clears the marked lines with their soft edges. Where a line's ink goes on
// beyond it a letter crosses or touches it, and is left whole.
function clearRuns({ gray }, marks, bit, { lines, length, index }) {
  for (let at = 0; at < length; at++) for (let line = 0; line < lines; line++) {
    if (!(marks[index(line, at)] & bit)) continue;
    let first = line, last = line;
    while (last + 1 < lines && marks[index(last + 1, at)] & bit) last++;
    const from = line, to = last;
    while (first > 0 && gray[index(first - 1, at)] < PALE) first--;
    while (last + 1 < lines && gray[index(last + 1, at)] < PALE) last++;
    line = Math.max(line, to);
    if (last - first - (to - from) <= 3) {
      for (let y = Math.max(0, first - 2); y <= Math.min(lines - 1, last + 2); y++) gray[index(y, at)] = 255;
    } else {
      for (let y = from; y <= to; y++) if (marks[index(y, at)] === (ACROSS | DOWN)) gray[index(y, at)] = 255;
    }
  }
}

// Clears rules, boxes and table lines: the engine takes a ruled table for a
// picture and skips it, and reads what is left of a line as letters. Returns
// whether they formed a grid.
function removeRules(raster) {
  const { width, height, gray } = raster, side = Math.max(width, height);
  const marks = new Uint8Array(gray.length), longest = Math.round(side / 12), shorter = Math.round(side / 25);
  const dark = (x, y) => y >= 0 && y < height && gray[y * width + x] < PALE;
  // A shorter line counts when it is thin, or when it is the side of a box.
  const thickness = (x, y) => {
    let count = 1;
    for (let up = y - 1; count < 40 && dark(x, up); up--) count++;
    for (let below = y + 1; count < 40 && dark(x, below); below++) count++;
    return count;
  };
  const rows = { lines: height, length: width, index: (y, x) => y * width + x, longest,
    keep: (y, first, last) => last - first >= shorter && [0.2, 0.5, 0.8].filter((share) => thickness(Math.round(first + (last - first) * share), y) * 15 <= last - first).length >= 2 };
  const near = (x, y) => { for (let by = -3; by <= 3; by++) if (y + by >= 0 && y + by < height && marks[(y + by) * width + x] & ACROSS) return true; return false; };
  const columns = { lines: width, length: height, index: (x, y) => y * width + x, longest,
    keep: (x, first, last) => last - first >= side / 80 && near(x, first) && near(x, last) };
  const across = markRuns(raster, marks, ACROSS, rows), down = markRuns(raster, marks, DOWN, columns);
  clearRuns(raster, marks, ACROSS, rows);
  clearRuns(raster, marks, DOWN, columns);
  return across >= 3 && down >= 2;
}

// Darkens pale print to the shade of other print, which the engine would leave
// out beside it. Only marks in rows, as letters stand, show that there is any;
// then the points, commas and single figures on their lines count too. The
// grain of a poor scan is pale as well, but does not stand in rows.
function darkenPale(raster, faint) {
  const { gray } = raster, side = Math.max(raster.width, raster.height);
  const pale = ({ darkest }) => darkest > PALE_PRINT;
  const marksTo = (from, level) => {
    const marks = [];
    marksOf({ ...raster, gray: from }, new Uint8Array(gray.length), (mark, pixels) => {
      if (mark.tall > side / 25 || mark.wide > side / 8 || pixels.length < 4) return;
      let darkest = 255;
      for (const at of pixels) if (from[at] < darkest) darkest = from[at];
      marks.push({ ...mark, darkest, pixels: darkest > PALE_PRINT ? pixels.slice() : [] });
    }, level);
    // Fine black print has a pale letter here and there, pale print only those.
    const large = marks.filter(({ tall, wide }) => tall >= 10 && wide > tall / 10);
    const rows = rowsOf(large).filter((row) => row.marks.length >= 4 && row.marks.filter(pale).length >= row.marks.length * 0.8);
    return { marks: marks.filter(pale), rows, inRows: rows.reduce((sum, row) => sum + row.marks.length, 0), large: large.filter(pale).length, from };
  };
  let found = marksTo(faint ?? gray, PALEST);
  if (found.inRows * 2 < found.large) found = marksTo(gray, PALE);
  if (found.inRows < 5) return;
  const lines = found.rows.map(({ marks }) => ({ top: Math.min(...marks.map(({ top }) => top)), bottom: Math.max(...marks.map(({ bottom }) => bottom)) }));
  for (const { darkest, top, bottom, tall, pixels } of found.marks) {
    if (!lines.some((line) => { const margin = (line.bottom - line.top) * 0.3; return top >= line.top - margin && bottom <= line.bottom + margin && tall <= (line.bottom - line.top) * 1.4; })) continue;
    for (const at of pixels) gray[at] = Math.min(gray[at], (found.from[at] - darkest) * 255 / (255 - darkest));
  }
}

// Returns { raster, grid, blank, tilt }: the page as black on white with
// straight lines, whether it has a ruled table, whether it has no marks beyond
// a few specks, and how many degrees it leaned.
export function cleanPage(page) {
  let total = 0;
  for (const value of page.gray) total += value;
  const whole = votes(page, [0, 0, page.width, page.height]);
  const inverted = total / page.gray.length < 128 && whole.light >= whole.dark;
  let raster = { ...page, gray: inverted ? page.gray.map((value) => 255 - value) : page.gray.slice() };
  // Small pictures are enlarged; larger ones are smoothed against specks.
  if (Math.max(page.width, page.height) < 1_800) raster = doubled(raster);
  else raster.gray = boxMeans(raster, 1);
  const flat = { ...raster, gray: raster.gray.slice() };
  let faint = flattenBackground(flat);
  const lean = tiltOf(flat), inked = { ...flat, gray: flat.gray.slice() };
  // Pale print at the edge of a page is not cut off with the margin.
  if (Math.abs(lean) >= 0.1) darkenPale(inked, faint);
  const bounds = inkBounds(inked);
  // Drawing a page again blurs it a little, so not for less than three pixels
  // from one end to the other.
  const drift = Math.abs(Math.sin(lean * Math.PI / 180)) * Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
  const tilt = Math.abs(lean) >= 0.1 && drift >= 3 ? lean : 0;
  if (tilt) raster = straighten(raster, tilt, bounds);
  const areas = settleDarkAreas(raster), tints = settleTints(raster);
  if (areas.changed || tints.changed || tilt) faint = flattenBackground(raster);
  else raster = flat;
  const grid = removeRules(raster);
  darkenPale(raster, faint);
  let dark = 0, pale = 0;
  for (const value of raster.gray) { if (value < DARK) dark++; if (value < PALE) pale++; }
  const blank = dark < Math.max(20, raster.gray.length * 0.00002) && pale < Math.max(150, raster.gray.length * 0.00008);
  return { raster, grid, blank, tilt, unread: areas.unread || tints.unread };
}

// --- What was not read ---------------------------------------------------------

// Whether an area has ink that belongs to none of the words.
export function hasInk({ width, gray }, { left, top, right, bottom }, words) {
  const near = words.filter((word) => word.left < right && word.right > left && word.top < bottom && word.bottom > top);
  let ink = 0;
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    if (gray[y * width + x] < DARK && !near.some((word) => x >= word.left && x < word.right && y >= word.top && y < word.bottom)) ink++;
  }
  return ink >= 6;
}

// How many characters stand in the box of a number, and the box with paper
// around it. A zero's dot is in the same place as the zero, and two digits that
// touch are as wide as two: digits are about three quarters as wide as tall.
export function wordMarks({ width, height, gray }, { left, top, right, bottom }) {
  const margin = 20, out = createRaster(right - left + margin * 2, bottom - top + margin * 2);
  for (let y = Math.max(0, top); y < Math.min(height, bottom); y++) {
    out.gray.set(gray.subarray(y * width + Math.max(0, left), y * width + Math.min(width, right)), (y - top + margin) * out.width + margin);
  }
  const marks = marksOf(out, new Uint8Array(out.gray.length)).filter(({ tall, wide }) => tall > 1 && wide > 1);
  const highest = Math.min(...marks.map(({ top: y }) => y)), low = highest + Math.max(...marks.map(({ tall }) => tall)) * 0.4;
  const places = [];
  // Nothing small stands high up in a number: that is a piece of a figure.
  for (const { left: from, right: to, tall } of marks.filter(({ bottom: end }) => end > low).sort((a, b) => a.left - b.left)) {
    const last = places.at(-1);
    if (last && Math.min(last.to, to) - from >= Math.min(last.to - last.from, to - from) / 2) { last.to = Math.max(last.to, to); last.tall = Math.max(last.tall, tall); } else places.push({ from, to, tall });
  }
  const tallest = Math.max(0, ...places.map(({ tall }) => tall));
  const count = places.reduce((sum, { from, to, tall }) => sum + (tall > tallest / 2 ? Math.max(1, Math.round((to - from + 1) / (tallest * 0.76))) : 1), 0);
  // Alone and a little larger, a number is read best.
  const larger = createRaster(Math.round(out.width * 1.4), Math.round(out.height * 1.4));
  paintImage(larger, { ...out, alpha: null }, [larger.width, 0, 0, -larger.height, 0, larger.height]);
  return { raster: larger, count };
}

// Puts marks of about one height and close together in rows. slope is how far
// one may stand above the next, as a share of its height.
function rowsOf(marks, { gap = 1.5, slope = 0.4 } = {}) {
  const rows = [];
  for (const mark of marks.toSorted((a, b) => a.left - b.left)) {
    const row = rows.find(({ end }) => {
      const tall = Math.max(mark.tall, end.tall);
      return mark.left - end.right < tall * gap && mark.left >= end.left && Math.abs(mark.bottom - end.bottom) < tall * slope && tall < Math.min(mark.tall, end.tall) * 2.2;
    });
    if (row) { row.end = mark; row.marks.push(mark); } else rows.push({ end: mark, marks: [mark] });
  }
  return rows;
}

const letterHeight = (words) => words.map(({ top, bottom }) => bottom - top).sort((a, b) => a - b)[words.length >> 1] ?? 30;
// 1 in the words' boxes and 2 close around them.
function coverOf({ width, height, gray }, words) {
  const cover = new Uint8Array(gray.length);
  const paint = ({ left, top, right, bottom }, pad, value) => {
    for (let y = Math.max(0, top - pad); y < Math.min(height, bottom + pad); y++) cover.fill(value, y * width + Math.max(0, left - pad), y * width + Math.min(width, right + pad));
  };
  for (const word of words) paint(word, Math.round((word.bottom - word.top) * 0.25), 2);
  for (const word of words) paint(word, 0, 1);
  return cover;
}

// Counts marks outside the words that look like letters: rows of at least five
// separate marks of about the words' height, close together. A photo, a logo
// or specks have marks too, but not in such rows.
export function unreadLetters(raster, words, level = DARK) {
  const letter = letterHeight(words);
  const marks = marksOf(raster, coverOf(raster, words), undefined, level).filter(({ tall, wide }) => tall >= letter * 0.4 && tall <= letter * 2.5 && wide <= letter * 4 && wide > tall / 10);
  return rowsOf(marks).reduce((sum, { marks: { length } }) => sum + (length >= 5 ? length : 0), 0);
}

// Counts marks much larger than letters that hide or are text: a pen's ring or
// stroke and a stamp over the words, and a stamp's own letters on empty paper.
export function strayMarks(raster, words) {
  // One or two very large letters are more likely a part of a stamp than a word.
  const letter = letterHeight(words), sure = words.filter(({ confidence, text, top, bottom }) => confidence > 0.6 && text.length > (bottom - top > letter * 2.5 ? 2 : 1));
  const cover = coverOf(raster, sure), large = [];
  let count = 0;
  marksOf(raster, new Uint8Array(raster.gray.length), (mark, pixels) => {
    const { left, right, top, bottom, tall, wide } = mark;
    if (tall <= letter * 1.5 || Math.max(tall, wide) <= letter * 2.5) return;
    let inside = 0, outside = 0;
    for (const at of pixels) if (cover[at] === 1) inside++; else if (!cover[at]) outside++;
    large.push({ ...mark, unread: !inside });
    const thin = pixels.length < tall * wide * 0.2 && Math.max(tall, wide) > letter * 4;
    const near = thin && sure.some((word) => word.left - letter * 2 < right && word.right + letter * 2 > left && word.top < bottom && word.bottom > top);
    if ((inside >= 6 && outside >= letter * 4) || near) count++;
  }, PALE);
  // Often a stamp is read in part.
  return count + rowsOf(large.filter(({ tall, wide }) => wide < tall * 2), { gap: 0.8, slope: 0.7 }).filter(({ marks }) => marks.length >= 4 && marks.filter(({ unread }) => unread).length >= 2).length;
}
