// A JPEG file is read as a scanned page is: wrapped, unchanged, in a one-page
// PDF in memory for PDF.js to decode. Only its header is read here, so its
// size is known before anything is decoded.

export const isJpeg = (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const damaged = () => new Error("The JPEG file is damaged or not a kind Gizmo can read.");

// Exif orientations as clockwise turns. A mirrored photo is not turned back.
const TURNS = { 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270 };

function exifTurn(segment) {
  if (segment.toString("latin1", 0, 6) !== "Exif\0\0") return 0;
  const tiff = segment.subarray(6), little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (at) => (at + 2 > tiff.length ? 0 : little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (at + 4 > tiff.length ? 0 : little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const directory = u32(4);
  for (let index = 0; index < Math.min(u16(directory), 100); index++) {
    const entry = directory + 2 + index * 12;
    if (u16(entry) === 0x0112) return TURNS[u16(entry + 8)] ?? 0;
  }
  return 0;
}

export function readJpegHeader(bytes) {
  let turn = 0, adobe = false;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) throw damaged();
    const marker = bytes[at + 1];
    if (marker === 0xff) { at++; continue; }
    const size = bytes.readUInt16BE(at + 2), segment = bytes.subarray(at + 4, at + 2 + size);
    if (size < 2) throw damaged();
    if (marker === 0xe1) turn ||= exifTurn(segment);
    if (marker === 0xee) adobe = segment.toString("latin1", 0, 5) === "Adobe";
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (segment.length < 6) throw damaged();
      const header = { height: segment.readUInt16BE(1), width: segment.readUInt16BE(3), components: segment[5], turn, adobe };
      if (!header.width || !header.height || ![1, 3, 4].includes(header.components)) throw damaged();
      return header;
    }
    if (marker === 0xda || marker === 0xd9) throw damaged();
    at += size + 2;
  }
  throw damaged();
}

export function jpegAsPdf(bytes, { width, height, components, turn, adobe }) {
  const space = { 1: "DeviceGray", 3: "DeviceRGB", 4: "DeviceCMYK" }[components];
  // Adobe writes CMYK upside down.
  const decode = components === 4 && adobe ? "/Decode[1 0 1 0 1 0 1 0]" : "";
  const content = `${width} 0 0 ${height} 0 0 cm /I Do`;
  const parts = [], offsets = [];
  let length = 0;
  const write = (part) => { const data = Buffer.from(part, "latin1"); parts.push(data); length += data.length; };
  write("%PDF-1.4\n");
  const object = (text, data) => {
    offsets.push(length);
    write(`${offsets.length} 0 obj\n${text}`);
    if (data) { write("\nstream\n"); parts.push(data); length += data.length; write("\nendstream"); }
    write("\nendobj\n");
  };
  object("<</Type/Catalog/Pages 2 0 R>>");
  object("<</Type/Pages/Kids[3 0 R]/Count 1>>");
  object(`<</Type/Page/Parent 2 0 R/Rotate ${turn}/MediaBox[0 0 ${width} ${height}]/Resources<</XObject<</I 5 0 R>>>>/Contents 4 0 R>>`);
  object(`<</Length ${content.length}>>`, Buffer.from(content));
  object(`<</Type/XObject/Subtype/Image/Width ${width}/Height ${height}/ColorSpace/${space}/BitsPerComponent 8${decode}/Filter/DCTDecode/Length ${bytes.length}>>`, bytes);
  const start = length;
  write(`xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`);
  return new Uint8Array(Buffer.concat(parts));
}
