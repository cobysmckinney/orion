// Draws the pictures of one PDF page into a raster, from PDF.js's list of
// drawing operations. Text, shapes and annotations are not drawn, only
// noticed, so the result can say what was left out. Runs in the OCR worker
// (src/ocr/worker.js).
import { createRaster, grayImage, lightOnClear, multiply, paintImage, stencilImage } from "./raster.js";
import { MAX_IMAGES_ON_PAGE, drawnScale } from "./limits.js";

// An image PDF.js decoded, or null when it could not. Images shared by
// several pages are kept with the document.
const decoded = (page, id) => new Promise((resolve) => (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, resolve));

const fillLevel = (color) => {
  const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(String(color));
  return rgb ? Math.round(rgb.slice(1).reduce((sum, part) => sum + parseInt(part, 16), 0) / 3) : 0;
};

// The points each step of PDF.js's path data ends in: move, line, curve,
// quadratic curve, close.
const STEP = [2, 2, 6, 4, 0];
const LINE = 1, CLOSE = 4;
const WIDE_BOX = 72;

// Sorts the parts of a path into marks, which can be letters or a signature,
// and small filled boxes, which only many together make a picture of. Rules,
// boxes, rounded boxes and table lines are neither.
function sortPath([paint, [data], bounds], OPS) {
  const found = { marks: 0, tiles: 0 };
  if (paint === OPS.endPath || !data) return found;
  const filled = paint !== OPS.stroke && paint !== OPS.closeStroke;
  let part = null;
  const finish = () => {
    if (!part) return;
    const wide = part.right - part.left, tall = part.top - part.bottom;
    const rounded = part.curves <= 4 && part.lines >= 2 && !part.slanted && Math.max(wide, tall) > WIDE_BOX;
    if (part.steps > 60) found.marks += 5;
    else if ((part.curves && !rounded) || part.slanted || (!part.curves && part.lines > 5)) found.marks++;
    else if (filled && Math.min(wide, tall) >= 2 && Math.max(wide, tall) <= 40) found.tiles++;
    part = null;
  };
  let x = 0, y = 0;
  for (let at = 0; at < data.length;) {
    const step = data[at++], size = STEP[step];
    if (size === undefined) break;
    if (step === CLOSE) continue;
    const toX = data[at + size - 2], toY = data[at + size - 1];
    at += size;
    if (step === 0) { finish(); part = { left: toX, right: toX, bottom: toY, top: toY, lines: 0, curves: 0, steps: 0, slanted: false }; }
    else if (part) {
      part.steps++;
      if (step === LINE) { part.lines++; part.slanted ||= Math.abs(toX - x) > 0.5 && Math.abs(toY - y) > 0.5; } else part.curves++;
      part.left = Math.min(part.left, toX); part.right = Math.max(part.right, toX);
      part.bottom = Math.min(part.bottom, toY); part.top = Math.max(part.top, toY);
    }
    x = toX;
    y = toY;
  }
  finish();
  return bounds ? found : { marks: 0, tiles: 0 };
}

// Follows the transformation through the operations and calls paint for each
// image. Returns how much else was drawn: shapes of any kind, those that can
// be letters (marks, tiles), and letters of a font without readable text.
async function walk({ fnArray, argsArray }, OPS, paint) {
  const saved = [], drawn = { shapes: 0, marks: 0, tiles: 0, letters: 0 };
  let state = { matrix: [1, 0, 0, 1, 0, 0], fill: 0 };
  const transform = (matrix) => { if (matrix) state = { ...state, matrix: multiply(state.matrix, matrix) }; };
  const save = () => saved.push(state);
  const restore = () => { state = saved.pop() ?? state; };
  for (let index = 0; index < fnArray.length; index++) {
    const args = argsArray[index];
    switch (fnArray[index]) {
      case OPS.save: save(); break;
      case OPS.restore: restore(); break;
      case OPS.transform: transform(args); break;
      case OPS.paintFormXObjectBegin: save(); transform(args[0]); break;
      case OPS.paintFormXObjectEnd: restore(); break;
      case OPS.setFillRGBColor: state = { ...state, fill: fillLevel(args[0]) }; break;
      case OPS.shadingFill: drawn.shapes++; break;
      case OPS.constructPath: {
        if (args[0] === OPS.endPath) break;
        const { marks, tiles } = sortPath(args, OPS);
        drawn.shapes++;
        drawn.marks += marks;
        drawn.tiles += tiles;
        break;
      }
      case OPS.showText: drawn.letters += args[0].filter((glyph) => typeof glyph === "object" && glyph && /\S/.test(glyph.unicode ?? "?")).length; break;
      case OPS.paintImageXObject: await paint({ id: args[0], ...state }); break;
      case OPS.paintInlineImageXObject: await paint({ image: args[0], ...state }); break;
      case OPS.paintImageMaskXObject: await paint({ id: args[0].data, image: args[0], stencil: true, ...state }); break;
      default:
    }
  }
  return drawn;
}

// PDF.js leaves out what it cannot draw and only logs a warning. Without this
// a page whose picture was refused or damaged would look blank.
function problems(warnings) {
  const count = (pattern) => warnings.filter((warning) => pattern.test(warning)).length;
  return { tooLarge: count(/exceeded maximum allowed size/), lost: count(/Unable to decode inline image|ignoring XObject/),
    cutOff: count(/JpegImage|EOI marker/) };
}

// Whether a picture has fewer rows than its size says. PDF.js fills up the
// missing ones with black and does not say so.
export function endsEarly({ width, height, kind, data }) {
  const step = kind === 3 ? 4 : 3, stride = (width + 7) >> 3;
  if (kind === 1 && data.length < stride * height) return true;
  const black = kind === 1 ? (row) => data.subarray(row * stride, row * stride + (width >> 3)).every((value) => value === 0) : (row) => {
    for (let at = row * width * step, end = at + width * step; at < end; at += step) if (data[at] || data[at + 1] || data[at + 2]) return false;
    return true;
  };
  const enough = Math.max(8, Math.ceil(height / 100));
  let missing = 0;
  while (missing < height && black(height - 1 - missing)) missing++;
  if (missing < Math.min(enough, height)) return false;
  // A black border goes all around.
  return missing === height || !Array.from({ length: Math.min(8, height - missing) }, (_, row) => row).every(black);
}

// The sizes of the JBIG2 pictures in a PDF whose data is too short to say even
// how large the page is. PDF.js returns a white picture for them. A blank page
// has that much data. The dictionary of a stream is never compressed.
const SHORTEST_JBIG2 = 30;
export function emptyJbig2(bytes) {
  const sizes = [];
  for (let at = bytes.indexOf("/JBIG2Decode"); at >= 0; at = bytes.indexOf("/JBIG2Decode", at + 1)) {
    const after = bytes.toString("latin1", at, at + 1_000), data = /stream\r?\n/.exec(after);
    if (!data || !after.slice(data.index + data[0].length, data.index + data[0].length + SHORTEST_JBIG2 + 9).includes("endstream")) continue;
    const before = bytes.toString("latin1", Math.max(0, at - 1_000), at), dictionary = before.slice(before.lastIndexOf(" obj") + 1) + after.slice(0, data.index);
    const size = (name) => Number(new RegExp(`/${name}\\s+(\\d+)`).exec(dictionary)?.[1]);
    sizes.push({ width: size("Width"), height: size("Height") });
  }
  return sizes;
}

// Annotations that show or hold words: stamps, notes, comments, signatures and
// filled fields. Links, markings without a comment and empty fields do not.
const holdsWords = ({ subtype, hasAppearance, fieldType, fieldValue, checkBox, radioButton, contentsObj, annotationFlags = 0 }) => {
  const HIDDEN = 2, NO_VIEW = 32;
  if (subtype === "Link" || subtype === "Popup" || annotationFlags & (HIDDEN | NO_VIEW)) return false;
  if (subtype === "Widget") {
    if (checkBox || radioButton) return Boolean(fieldValue) && fieldValue !== "Off";
    return fieldType === "Sig" ? Boolean(hasAppearance) : /\S/.test(String(fieldValue ?? ""));
  }
  return ["Stamp", "FreeText", "Ink"].includes(subtype) || /\S/.test(contentsObj?.str ?? "");
};

async function hasAnnotations(page) {
  // What cannot be listed was not read either.
  try { return (await page.getAnnotations()).some(holdsWords); } catch { return true; }
}

// The pictures on a page and how much of it they cover, 0 to 1 or more.
async function findPictures(page, OPS) {
  const view = page.getViewport({ scale: 1 }), images = [];
  const operations = await page.getOperatorList({ annotationMode: 0 });
  let failed = 0, found = 0, density = 0, covered = 0;
  const drawn = await walk(operations, OPS, async ({ id, image, stencil, matrix, fill }) => {
    if (++found > MAX_IMAGES_ON_PAGE) return;
    const source = typeof id === "string" ? await decoded(page, id) : image;
    if (!source?.data) { failed++; return; }
    const placed = multiply(view.transform, matrix);
    const across = Math.hypot(placed[0], placed[1]), down = Math.hypot(placed[2], placed[3]);
    if (!across || !down) return;
    density = Math.max(density, source.width / across, source.height / down);
    covered += Math.min(across, view.width) * Math.min(down, view.height) / (view.width * view.height);
    images.push({ source, stencil, placed, fill });
  });
  return { view, images, failed, found, density, covered, drawn };
}

// How much of a page its pictures cover.
export const pictureShare = async (page, OPS) => (await findPictures(page, OPS)).covered;

// Draws the page. warnings: the list PDF.js's warnings for this page are added
// to; whole: whether the pictures' decoder already said they are whole;
// hasText: whether the letters drawn here are in the page's text layer; empty:
// the sizes of pictures known to have no data.
// Resolves { raster, shrunk, damaged, pale, shapesLeftOut, annotationsLeftOut },
// damaged when a picture is missing or ends early, pale when it has light
// marks on nothing, shrunk the share of its size it is drawn in; or { empty:
// "blank" | "shapes" | "annotations" | "damaged" | "images" | "tooLarge" }.
export async function drawPageImages(page, OPS, warnings, { whole = false, hasText = false, empty = [] } = {}) {
  const { view, images, failed, found, density, drawn } = await findPictures(page, OPS);
  if (found > MAX_IMAGES_ON_PAGE) return { empty: "images" };
  const { tooLarge, lost, cutOff } = problems(warnings), annotationsLeftOut = await hasAnnotations(page);
  if (!images.length) {
    return { empty: tooLarge ? "tooLarge" : failed || lost ? "damaged" : drawn.shapes || drawn.letters ? "shapes" : annotationsLeftOut ? "annotations" : "blank" };
  }
  const scale = Math.min(density, drawnScale(view.width, view.height, Infinity));
  const raster = createRaster(Math.max(1, Math.round(view.width * scale)), Math.max(1, Math.round(view.height * scale)));
  let short = false, pale = false;
  for (const { source, stencil, placed, fill } of images) {
    short ||= !stencil && !whole && endsEarly(source);
    short ||= empty.some(({ width, height }) => width === source.width && height === source.height);
    const image = stencil ? stencilImage(source, fill) : grayImage(source);
    pale ||= lightOnClear(image);
    paintImage(raster, image, placed.map((value) => value * scale));
  }
  return { raster, shrunk: scale / density, damaged: Boolean(failed || lost || cutOff || tooLarge || short), pale,
    shapesLeftOut: drawn.marks + (hasText ? 0 : drawn.letters) >= 3 || drawn.tiles >= 30, annotationsLeftOut };
}
