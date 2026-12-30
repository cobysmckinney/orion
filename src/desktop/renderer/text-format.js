// Small text formatters the pages share.

// A size as the pages show it: "650 B", "43 KB", "2.5 MB", "1.2 GB" (decimal
// units; one decimal place below 10 of a unit, none above). '' for a value
// that is not a size.
const UNITS = [['GB', 1_000_000_000], ['MB', 1_000_000], ['KB', 1_000]];

export function byteLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  for (const [unit, size] of UNITS) {
    if (bytes < size) continue;
    const value = bytes / size;
    return `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 1 : 0 })} ${unit}`;
  }
  return `${Math.round(bytes)} B`;
}

// "1 time", "3 times".
export const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

// Length and selection offsets count UTF-16 units. Never cut between the
// two halves of a supplementary character at the boundary.
export function boundedText(value, limit) {
  if (typeof value !== 'string' || limit <= 0) return '';
  if (value.length <= limit) return value;
  return value.slice(0, value.codePointAt(limit - 1) > 0xffff ? limit - 1 : limit);
}
