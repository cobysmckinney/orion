// Text without what a person cannot see. A model reads every character, so
// text one bot passes to another, or that names something in an approval, must
// not hold more than the user sees. No Electron, no files.

// Looks blank or like nothing at all: tag characters, soft hyphens, fillers
// and old format marks.
export const BLANKS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u206a-\u206f\u2800\u3164\uffa0\ufff0-\ufffb\u{13430}-\u{1343f}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
// Control characters, zero-width ones and marks that change the direction
// text is read in. Line breaks and tabs stay.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
// The three flags that emoji write with tag characters.
const FLAGS = ["gbeng", "gbsct", "gbwls"].map((code) => "\u{1f3f4}" + [...code, "\x7f"].map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join(""));
const BLANK_OR_FLAG = new RegExp(`${FLAGS.join("|")}|${BLANKS.source}`, "gu");
// One that takes up room separates what is beside it. The others do not show.
const WIDE = /[\u115f\u1160\u2800\u3164\uffa0]/;

// Joiners and style marks do not show either, and a row of them can spell a
// message. Each one stays only where it changes what is seen.
const VIRAMA = "\\u094d\\u09cd\\u0a4d\\u0acd\\u0b4d\\u0bcd\\u0c4d\\u0ccd\\u0d4d\\u0dca";
const PICTURE = "[\\p{Extended_Pictographic}&&\\p{Emoji}]";
const JOINING_LETTER = "[[\\p{L}\\p{M}]&&[\\p{scx=Arabic}\\p{scx=Syriac}]]";
const USEFUL = [
  `(?<=[${PICTURE}--\\p{Emoji_Presentation}])\\ufe0f`, // a symbol shown as an emoji
  `(?<=${PICTURE})\\ufe0e`, // an emoji shown as a symbol
  "(?<=[0-9\\u0023\\u002a])\\ufe0f(?=\\u20e3)", // a keycap
  `(?<=${PICTURE}[\\ufe0f\\p{Emoji_Modifier}]?)\\u200d(?=${PICTURE})`, // one emoji made of several
  `(?<=${JOINING_LETTER})[\\u200c\\u200d](?=${JOINING_LETTER})`, // Persian and other joined scripts
  `(?<=[${VIRAMA}])[\\u200c\\u200d]`, `(?<=\\p{L})\\u200d(?=[${VIRAMA}])`, // Indic conjuncts
];
const MARKS = new RegExp(`(?<useful>${USEFUL.join("|")})|[\\u200c\\u200d\\ufe00-\\ufe0f]`, "gv");

export const visibleText = (text) => text.replace(/\r\n?/g, "\n").replace(CONTROLS, " ")
  .replace(BLANK_OR_FLAG, (found) => (FLAGS.includes(found) ? found : WIDE.test(found) ? " " : ""))
  .replace(MARKS, "$<useful>");

// The same as one line. Long text ends in "…".
export function visibleLine(value, limit) {
  if (typeof value !== "string") return "";
  const text = visibleText(value).replace(/\s+/g, " ").trim();
  return text.length > limit ? `${visibleText(text.slice(0, limit - 1).toWellFormed()).trimEnd()}…` : text;
}
