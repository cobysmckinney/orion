// Scan forward once, without splitting a dense log into millions of strings.
// Return the offset after the next complete LF, CRLF or CR, or -1. A limit
// between CR and LF must never turn the CR into a complete line ending.
export function nextLineBreak(text, start, limit = text.length) {
  for (let i = start; i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) return i + 1;
    if (code === 13) {
      const next = i + (text.charCodeAt(i + 1) === 10 ? 2 : 1);
      return next <= limit ? next : -1;
    }
  }
  return -1;
}

// Search and extraction omit the terminator. File pages keep it verbatim.
export function lineContentEnd(text, next) {
  if (next === -1) return text.length;
  return next - (text.charCodeAt(next - 1) === 10 && text.charCodeAt(next - 2) === 13 ? 2 : 1);
}
