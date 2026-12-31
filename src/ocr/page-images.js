// Draws the pictures of one PDF page into a raster, from PDF.js's list of
// drawing operations. Text and shapes are not drawn: this only runs for a page
// without a text layer. Runs in the OCR worker (src/ocr/worker.js).
import { createRaster, grayImage, multiply, paintImage, stencilImage } from "./raster.js";
import { MAX_IMAGES_ON_PAGE, MAX_RASTER_PIXELS, MAX_RASTER_SIDE } from "./limits.js";

// An image PDF.js decoded, or null when it could not. Images shared by
// several pages are kept with the document.
const decoded = (page, id) => new Promise((resolve) => (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, resolve));

const fillLevel = (color) => {
  const rgb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(String(color));
  return rgb ? Math.round(rgb.slice(1).reduce((sum, part) => sum + parseInt(part, 16), 0) / 3) : 0;
};

// Follows the transformation through the operations and calls paint for each
// image. Returns how many shapes were drawn.
async function walk({ fnArray, argsArray }, OPS, paint) {
  const saved = [];
  let state = { matrix: [1, 0, 0, 1, 0, 0], fill: 0 }, shapes = 0;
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
      case OPS.constructPath: case OPS.shadingFill: shapes++; break;
      case OPS.paintImageXObject: await paint({ id: args[0], ...state }); break;
      case OPS.paintInlineImageXObject: await paint({ image: args[0], ...state }); break;
      case OPS.paintImageMaskXObject: await paint({ id: args[0].data, image: args[0], stencil: true, ...state }); break;
      default:
    }
  }
  return shapes;
}

// PDF.js leaves out what it cannot draw and only logs a warning. Without this
// a page whose picture was refused or damaged would look blank.
function problems(warnings) {
  const count = (pattern) => warnings.filter((warning) => pattern.test(warning)).length;
  return { tooLarge: count(/exceeded maximum allowed size/), lost: count(/Unable to decode inline image|ignoring XObject/),
    cutOff: count(/JpegImage|EOI marker/) };
}

// warnings: the list PDF.js's warnings for this page are added to. Resolves
// { raster, damaged, shapesLeftOut }, damaged when a picture is missing or
// ends early, or { empty: "blank" | "shapes" | "damaged" | "images" | "tooLarge" }.
export async function drawPageImages(page, OPS, warnings) {
  const view = page.getViewport({ scale: 1 });
  const operations = await page.getOperatorList({ annotationMode: 0 });
  const images = [];
  let failed = 0, found = 0, density = 0, covered = 0;
  const shapes = await walk(operations, OPS, async ({ id, image, stencil, matrix, fill }) => {
    if (++found > MAX_IMAGES_ON_PAGE) return;
    const source = typeof id === "string" ? await decoded(page, id) : image;
    if (!source?.data) { failed++; return; }
    const placed = multiply(view.transform, matrix);
    const across = Math.hypot(placed[0], placed[1]), down = Math.hypot(placed[2], placed[3]);
    if (!across || !down) return;
    density = Math.max(density, source.width / across, source.height / down);
    covered += across * down / (view.width * view.height);
    images.push({ source, stencil, placed, fill });
  });
  if (found > MAX_IMAGES_ON_PAGE) return { empty: "images" };
  const { tooLarge, lost, cutOff } = problems(warnings);
  if (!images.length) return { empty: tooLarge ? "tooLarge" : failed || lost ? "damaged" : shapes ? "shapes" : "blank" };
  const scale = Math.min(density, Math.sqrt(MAX_RASTER_PIXELS / (view.width * view.height)), MAX_RASTER_SIDE / Math.max(view.width, view.height));
  const raster = createRaster(Math.max(1, Math.round(view.width * scale)), Math.max(1, Math.round(view.height * scale)));
  for (const { source, stencil, placed, fill } of images) {
    paintImage(raster, stencil ? stencilImage(source, fill) : grayImage(source), placed.map((value) => value * scale));
  }
  return { raster, damaged: Boolean(failed || lost || cutOff || tooLarge), shapesLeftOut: shapes > 20 && covered < 0.5 };
}
