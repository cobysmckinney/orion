// All inputs are supplied in a tool call. No DOM, browser or network access.
const rounded = value => Number(value.toFixed(6));
const within = (value, low, high) => Number.isFinite(value) && value >= low && value <= high;

// WCAG 2.2 relative luminance for opaque sRGB. Do not compare a rounded
// ratio to the thresholds. A value just under 4.5 must fail normal AA.
function luminance(hex) {
  if (typeof hex !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return null;
  const digits = hex.length === 4 ? [...hex.slice(1)].map(c => c + c).join("") : hex.slice(1);
  const [r, g, b] = digits.match(/../g).map(pair => {
    const v = Number.parseInt(pair, 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast({ foreground, background }) {
  const a = luminance(foreground);
  const b = luminance(background);
  if (a === null || b === null) return { error: "Use opaque sRGB hex colors such as #fff or #1b2733." };
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return { foreground, background, ratio: rounded(ratio),
    normal_text: { AA: ratio >= 4.5, AAA: ratio >= 7 },
    large_text: { AA: ratio >= 3, AAA: ratio >= 4.5 },
    meets_3_to_1: ratio >= 3 };
}

// Express the fixed part in rem so the result follows the reader's default
// size. The two reference widths are CSS pixels at the supplied root size.
export function fluidType({ min_size, max_size, min_width, max_width, root_size = 16 }) {
  if (![min_size, max_size].every(v => within(v, 1, 512)) || max_size <= min_size ||
      ![min_width, max_width].every(v => within(v, 1, 32768)) || max_width <= min_width ||
      !within(root_size, 1, 128)) return { error: "Use increasing positive sizes and viewport widths in CSS pixels." };
  const slope = (max_size - min_size) / (max_width - min_width);
  const offset = (min_size - min_width * slope) / root_size;
  const scale = rounded(slope * 100);
  if (!Number.isFinite(scale) || !Number.isFinite(offset) || scale === 0) return { error: "Choose more distinct type sizes and viewport widths." };
  const css = `clamp(${rounded(min_size / root_size)}rem, ${rounded(offset)}rem + ${scale}vw, ${rounded(max_size / root_size)}rem)`;
  return { css, root_size, min_width, max_width, note: "Test text zoom and reflow with the actual fonts." };
}

export function grid({ width, columns, gap = 0, padding = 0 }) {
  if (!within(width, 1, 32768) || !Number.isInteger(columns) || !within(columns, 1, 48) ||
      ![gap, padding].every(v => within(v, 0, 4096))) return { error: "Use a positive container width and 1–48 columns. Gap and padding cannot be negative." };
  const tracks = width - padding * 2 - gap * (columns - 1);
  if (tracks <= 0) return { error: "Gaps and padding leave no room for columns." };
  return { width, columns, gap, padding_per_side: padding, column_width: rounded(tracks / columns),
    css: `display: grid; grid-template-columns: repeat(${columns}, minmax(0, 1fr)); column-gap: ${gap}px; padding-inline: ${padding}px; box-sizing: border-box;` };
}
