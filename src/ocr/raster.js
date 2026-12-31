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
// than 45% black, so shadows and grey paper do not read as marks.
function flattenBackground(raster) {
  const means = boxMeans(raster, Math.max(8, Math.round(raster.width / 50)));
  for (let at = 0; at < means.length; at++) {
    const share = raster.gray[at] / Math.max(1, means[at]);
    raster.gray[at] = share >= 0.92 ? 255 : share <= 0.45 ? 0 : Math.round((share - 0.45) / 0.47 * 255);
  }
}

const DARK = 160;

// Clears lines longer than a twelfth of the page. The engine takes a ruled
// table for a picture and skips it. Returns whether they formed a grid.
function removeRules({ width, height, gray }) {
  const shortest = Math.round(Math.max(width, height) / 12);
  const clear = new Uint8Array(gray.length);
  const scan = (lines, length, index) => {
    let bands = 0, last = -10;
    for (let line = 0; line < lines; line++) {
      let run = 0, found = false;
      for (let at = 0; at <= length; at++) {
        if (at < length && gray[index(line, at)] < DARK) { run++; continue; }
        if (run >= shortest) { found = true; for (let back = at - run; back < at; back++) clear[index(line, back)] = 1; }
        run = 0;
      }
      if (!found) continue;
      if (line - last > 5) bands++;
      last = line;
    }
    return bands;
  };
  const across = scan(height, width, (y, x) => y * width + x);
  const down = scan(width, height, (x, y) => y * width + x);
  for (let at = 0; at < clear.length; at++) if (clear[at]) gray[at] = 255;
  return across >= 3 && down >= 2;
}

// Returns { raster, grid, blank }: the page as black on white, whether it has
// a ruled table, and whether it has no marks beyond a few specks.
export function cleanPage(page) {
  let total = 0;
  for (const value of page.gray) total += value;
  const inverted = total / page.gray.length < 110;
  let raster = { ...page, gray: inverted ? page.gray.map((value) => 255 - value) : page.gray.slice() };
  // Small pictures are enlarged; larger ones are smoothed against specks.
  if (Math.max(page.width, page.height) < 1_800) raster = doubled(raster);
  else raster.gray = boxMeans(raster, 1);
  flattenBackground(raster);
  const grid = removeRules(raster);
  let ink = 0;
  for (const value of raster.gray) if (value < DARK) ink++;
  return { raster, grid, blank: ink < Math.max(20, raster.gray.length * 0.00002) };
}
