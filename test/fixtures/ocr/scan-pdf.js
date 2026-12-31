// PDFs whose pages are pictures, built for the OCR tests, and PNG files of
// every kind.
import { crc32, deflateSync } from "node:zlib";

// picture: { width, height, data, filter, space, bits, extra } or null.
// A page is { picture, content, width, height, rotate, annotations }. Without
// content the picture fills the page. annotations are dictionaries' entries;
// their appearance shows the picture when stamp is set.
export function scanPdf(pages) {
  const objects = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const add = (value) => objects.push(value);
  const stream = (dictionary, data) => Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, "latin1"), data, Buffer.from("\nendstream")]);
  const kids = pages.map(({ picture = null, content, contentFilter = "", width = 650, height = 280, rotate = 0, annotations = [], stamp = false }) => {
    const image = picture && add(stream(`/Type /XObject /Subtype /Image /Width ${picture.width} /Height ${picture.height} ` +
      `${picture.space === null ? "" : `/ColorSpace /${picture.space ?? "DeviceGray"}`} /BitsPerComponent ${picture.bits ?? 8} /Filter /${picture.filter ?? "FlateDecode"} ${picture.extra ?? ""}`, picture.data));
    const commands = Buffer.isBuffer(content) ? content : Buffer.from(content ?? (picture ? `q ${width} 0 0 ${height} 0 0 cm /Im1 Do Q` : ""));
    const contents = add(stream(contentFilter, commands));
    const shown = stamp && add(stream(`/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /Im1 ${image} 0 R >> >>`, Buffer.from("/Im1 Do")));
    const notes = annotations.map((entries) => add(`<< /Type /Annot /Rect [40 40 600 240] ${shown ? `/AP << /N ${shown} 0 R >>` : ""} ${entries} >>`));
    return add(`<< /Type /Page /Parent 2 0 R /Rotate ${rotate} /MediaBox [0 0 ${width} ${height}] ` +
      `/Resources << /Font << /F1 3 0 R >> ${image ? `/XObject << /Im1 ${image} 0 R >>` : ""} >> /Contents ${contents} 0 R /Annots [${notes.map((id) => `${id} 0 R`).join(" ")}] >>`);
  });
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const parts = [Buffer.from("%PDF-1.5\n")], offsets = [];
  let length = parts[0].length;
  objects.forEach((object, index) => {
    offsets.push(length);
    const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from("\nendobj\n")]);
    parts.push(part);
    length += part.length;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF`));
  return Buffer.concat(parts);
}

export const flatPicture = ({ width, height, gray }) => ({ width, height, data: deflateSync(gray) });

const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]), size = Buffer.alloc(4), check = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, check]);
};

// rows: each { filter, bytes }, already filtered, in file order.
export function pngFile({ width, height, depth = 8, color = 0, interlace = 0, rows, palette, transparency, data }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    ...(palette ? [chunk("PLTE", Buffer.from(palette))] : []), ...(transparency ? [chunk("tRNS", Buffer.from(transparency))] : []),
    chunk("IDAT", data ?? deflateSync(Buffer.concat(rows.map(({ filter = 0, bytes }) => Buffer.from([filter, ...bytes]))))), chunk("IEND", Buffer.alloc(0))]);
}
