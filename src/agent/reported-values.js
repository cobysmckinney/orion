// Currencies and times as guests write them, compared by meaning. Each
// comparison is about what both values state: a value without a currency or
// a time says nothing against one that has it.
const codes = new Set(Intl.supportedValuesOf("currency"));
// "$" and "¥" belong to several currencies, so they contradict only others.
const dollars = ["USD", "CAD", "AUD", "NZD", "HKD", "SGD", "MXN"];
const signs = { "€": ["EUR"], "£": ["GBP"], "¥": ["JPY", "CNY"], "₹": ["INR"], "₩": ["KRW"], "$": dollars,
  "US$": ["USD"], "CA$": ["CAD"], "C$": ["CAD"], "AU$": ["AUD"], "A$": ["AUD"], "NZ$": ["NZD"], "HK$": ["HKD"], "S$": ["SGD"] };
const words = { dollar: dollars, buck: dollars, euro: ["EUR"], pound: ["GBP"], yen: ["JPY"] };
const name = "(?:(?:US|CA?|AU?|NZ|HK|S)?\\$|[€£¥₹₩]|(?:[A-Z]{3}|usd|eur|gbp|(?:[Dd]ollar|[Bb]uck|[Ee]uro|[Pp]ound)s?|[Yy]en)(?![A-Za-z]))";
const priced = new RegExp(`(?<![A-Za-z])(${name})\\s*(?=\\d)|\\d[\\d.,'’]*\\s*(${name})`, "g");

function currencyOf(found) {
  const code = found.toUpperCase();
  return signs[found] ?? words[found.toLowerCase().replace(/s$/, "")] ?? (codes.has(code) ? [code] : []);
}
const currenciesIn = text => [...text.normalize("NFKC").matchAll(priced)].flatMap(([, before, after]) => currencyOf(before ?? after));

export function sameCurrency(a, b) {
  const [left, right] = [currenciesIn(a), currenciesIn(b)];
  return !left.length || !right.length || left.some(code => right.includes(code));
}

// "3 PM", "3:00 PM", "3:00" and "15:00". A plain number is no time.
const clock = /(?<![\d:.,])(\d{1,2})(?::(\d\d))?\s?([ap])\.?m\b\.?|(?<![\d:.,])(\d{1,2}):(\d\d)(?::\d\d)?(?![\d:])/gi;
function timesIn(text) {
  return Array.from(text.matchAll(clock), ([, hour, minutes = "00", half, plainHour, plainMinutes]) => half
    ? { at: (hour % 12 + (/p/i.test(half) ? 12 : 0)) * 60 + Number(minutes), half: true }
    // Without AM or PM, "3:00" may be either half of the day. A leading zero
    // is how a 24-hour clock is written, so "03:00" is 3 AM, and never 3 PM.
    : { at: plainHour * 60 + Number(plainMinutes), either: /^(?:[1-9]|1[0-2])$/.test(plainHour) });
}
const sameTime = (a, b) => a.at === b.at || Boolean(a.half) !== Boolean(b.half) && Boolean(a.either || b.either) && a.at % 720 === b.at % 720;

// true or false when both give as many times, else null.
export function sameTimes(a, b) {
  const [left, right] = [timesIn(a), timesIn(b)];
  if (!left.length || left.length !== right.length) return null;
  return left.every((time, i) => sameTime(time, right[i]));
}
export const withoutTimes = text => text.replace(clock, " ");
