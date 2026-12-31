// Reads a PNG file into grey pixels with Node's zlib. The size is checked
// before anything is unpacked, and unpacking stops at the bytes that size
// needs, so a small file cannot expand without bound.
import { inflateSync } from "node:zlib";
import { onPlainGround } from "./raster.js";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
// Adam7: x start, y start, x step, y step.
const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

export const isPng = (bytes) => SIGNATURE.equals(bytes.subarray(0, 8));
const damaged = () => new Error("The PNG file is damaged or not a kind Gizmo can read.");

function chunks(bytes) {
  const found = { data: [], palette: null, transparency: null, header: null };
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + size);
    if (body.length !== size) throw damaged();
    if (type === "IHDR") found.header = body;
    else if (type === "PLTE") found.palette = body;
    else if (type === "tRNS") found.transparency = body;
    else if (type === "IDAT") found.data.push(body);
    else if (type === "IEND") break;
    at += size + 12;
  }
  return found;
}

function readHeader(header) {
  if (header?.length !== 13) throw damaged();
  const width = header.readUInt32BE(0), height = header.readUInt32BE(4);
  const [depth, color, compression, filter, interlace] = header.subarray(8);
  if (!width || !height || !DEPTHS[color]?.includes(depth) || compression || filter || interlace > 1) throw damaged();
  return { width, height, depth, color, interlace, bits: CHANNELS[color] * depth };
}

const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

// Undoes a row's filter in place; before is the row above, or null.
function unfilter(kind, row, before, step) {
  if (kind > 4) throw damaged();
  if (!kind) return;
  for (let at = 0; at < row.length; at++) {
    const left = at >= step ? row[at - step] : 0, up = before ? before[at] : 0;
    const corner = at >= step && before ? before[at - step] : 0;
    row[at] += kind === 1 ? left : kind === 2 ? up : kind === 3 ? (left + up) >> 1 : paeth(left, up, corner);
  }
}

// Grey and opacity of pixel x in a row.
function pixelReader({ depth, color, palette, transparency }) {
  const max = 2 ** depth - 1;
  const sample = (row, index) => depth === 8 ? row[index] : depth === 16 ? row[index * 2]
    : (row[(index * depth) >> 3] >> (8 - depth - ((index * depth) & 7))) & max;
  const luma = (r, g, b) => (r * 77 + g * 150 + b * 29) >> 8;
  if (color === 3) {
    if (!palette) throw damaged();
    return (row, x) => {
      const entry = sample(row, x);
      return [luma(palette[entry * 3] ?? 0, palette[entry * 3 + 1] ?? 0, palette[entry * 3 + 2] ?? 0), transparency?.[entry] ?? 255];
    };
  }
  if (color === 0) return (row, x) => [depth < 8 ? sample(row, x) * 255 / max : sample(row, x), 255];
  if (color === 4) return (row, x) => [sample(row, x * 2), sample(row, x * 2 + 1)];
  const step = color === 6 ? 4 : 3;
  return (row, x) => [luma(sample(row, x * step), sample(row, x * step + 1), sample(row, x * step + 2)), step === 4 ? sample(row, x * 4 + 3) : 255];
}

// Returns { width, height, gray, pale }, clear parts drawn on white, or on
// black behind light marks. pale: some marks cannot be seen on either.
export function readPng(bytes, maxPixels) {
  const found = chunks(bytes), header = readHeader(found.header);
  const { width, height, bits, interlace } = header;
  if (width * height > maxPixels) throw Object.assign(new Error("too many pixels"), { code: "TOO_LARGE" });
  const passes = (interlace ? PASSES : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx), rows = Math.ceil((height - y) / dy);
    return { x, y, dx, dy, columns, rows, stride: Math.ceil(columns * bits / 8) };
  }).filter(({ columns, rows }) => columns > 0 && rows > 0);
  const expected = passes.reduce((sum, { rows, stride }) => sum + rows * (stride + 1), 0);
  let data;
  try { data = inflateSync(Buffer.concat(found.data), { maxOutputLength: expected }); } catch { throw damaged(); }
  if (data.length !== expected) throw damaged();
  const read = pixelReader({ ...header, ...found }), step = Math.max(1, bits >> 3);
  const gray = new Uint8Array(width * height);
  let at = 0, alpha = null;
  for (const pass of passes) {
    let before = null;
    for (let line = 0; line < pass.rows; line++) {
      const row = data.subarray(at + 1, at + 1 + pass.stride);
      unfilter(data[at], row, before, step);
      for (let column = 0; column < pass.columns; column++) {
        const [value, opacity] = read(row, column);
        const to = (pass.y + line * pass.dy) * width + pass.x + column * pass.dx;
        gray[to] = value;
        if (opacity !== 255) (alpha ??= new Uint8Array(gray.length).fill(255))[to] = opacity;
      }
      before = row;
      at += pass.stride + 1;
    }
  }
  return { width, height, pale: onPlainGround({ gray, alpha }), gray };
}
