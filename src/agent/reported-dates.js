// Dates as people write them, compared by meaning and not by spelling:
// "2027-03-14", "March 14, 2027" and "14 March" agree. A comparison has three
// results. true: they share a part and nothing differs. false: a shared part
// differs. null: they share nothing ("Friday" and "March 14"), so neither
// can show the other wrong.
const LANGUAGES = ["en", "es", "fr", "de", "it", "pt", "nl"];
const plain = text => text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/\.$/, "");

function names(field, count, dateOf) {
  const found = new Map(), clashes = new Set();
  const add = (name, number) => {
    if (found.has(name) && found.get(name) !== number) clashes.add(name);
    found.set(name, number);
  };
  for (const language of LANGUAGES) {
    const format = new Intl.DateTimeFormat(language, { [field]: "long", timeZone: "UTC" });
    for (let i = 0; i < count; i++) add(plain(format.format(dateOf(i))), i);
  }
  for (const name of clashes) found.delete(name);
  return found;
}
const months = names("month", 12, i => new Date(Date.UTC(2027, i, 5)));
["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].forEach((name, i) => months.set(name, i));
months.set("sept", 8);
const weekdays = names("weekday", 7, i => new Date(Date.UTC(2027, 0, 3 + i))); // 3 January 2027 is a Sunday.
// Short names only as written in English with a capital: "Sat", not "sat".
const shortDays = { Sun: 0, Mon: 1, Tue: 2, Tues: 2, Wed: 3, Thu: 4, Thur: 4, Thurs: 4, Fri: 5, Sat: 6 };

const day = "(?<day>\\d{1,2})(?:st|nd|rd|th|er|[ºª.])?";
const month = "(?<month>\\p{L}{3,10})\\.?";
const year = "(?<year>\\d{4})";
const forms = [
  "(?<year>\\d{4})[-/.](?<number>\\d{1,2})[-/.](?<day>\\d{1,2})",
  "(?<first>\\d{1,2})[/.-](?<second>\\d{1,2})[/.-](?<year>\\d{4})",
  `${month}\\s+(?:the\\s+)?${day}(?!\\d|[:/%]|\\s?(?:am|pm|h)\\b)(?:,?\\s+${year})?`,
  `${day}[\\s-]+(?:of\\s+|de\\s+|di\\s+)?${month}(?:(?:,?\\s+|-)(?:de\\s+|del\\s+)?${year})?`,
  `${month}\\s+(?:de\\s+)?${year}`,
  "(?<weekday>\\p{L}{3,13}(?:-feira)?)",
].map(source => new RegExp(`(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`, "gu"));

const real = ({ y, m, d }) => (m === undefined || m >= 0 && m < 12) && (d === undefined || d >= 1 && d <= new Date(Date.UTC(y ?? 2028, (m ?? 0) + 1, 0)).getUTCDate());

function read({ 0: raw, groups }) {
  const y = groups.year && Number(groups.year), d = groups.day && Number(groups.day);
  let options;
  if (groups.weekday) {
    const weekday = shortDays[groups.weekday] ?? weekdays.get(plain(groups.weekday));
    return weekday === undefined ? null : { weekday, options: [{}] };
  }
  if (groups.first) {
    const [a, b] = [Number(groups.first), Number(groups.second)];
    options = [{ y, m: a - 1, d: b }, { y, m: b - 1, d: a }];
  } else {
    const m = groups.number ? Number(groups.number) - 1 : months.get(plain(groups.month));
    // "It may 2 times fail" has no month. "14 may" does.
    if (m === undefined || !y && /^(?:may|march|mar)\b/.test(raw)) return null;
    options = [{ ...(y && { y }), m, ...(d && { d }) }];
  }
  options = options.filter(real);
  return { options };
}

// When something was looked up or written is not the date in question.
const aside = /\b(?:as of|dated|today(?: is|,)?|yesterday(?:,)?|(?:last |was |were )?(?:updated|modified|posted|published|checked|verified|retrieved|accessed|sent|written|reviewed)(?: on| at|:)?)\s*$/i;

// Returns [{ options, weekday?, raw }] in reading order.
export function datesIn(text) {
  // An address or a file name can hold a date of its own.
  const source = String(text ?? "").replace(/\bhttps?:\/\/\S+/gi, url => " ".repeat(url.length));
  const taken = [], found = [];
  for (const form of forms) for (const match of source.matchAll(form)) {
    const start = match.index, end = start + match[0].length;
    if (taken.some(([from, to]) => start < to && end > from)) continue;
    const date = read(match);
    if (!date) continue;
    // An impossible day ("31 February 2027") must not be read as its month.
    taken.push([start, end]);
    if (date.options.length && !aside.test(source.slice(Math.max(0, start - 40), start))) found.push({ ...date, start, end, raw: match[0] });
  }
  found.sort((a, b) => a.start - b.start);
  // "Friday, March 14" and "2027-03-14 (Sunday)" are one date each.
  const dates = [];
  for (const date of found) {
    const last = dates.at(-1);
    const single = last && (last.weekday === undefined) !== (date.weekday === undefined);
    if (single && /^,?\s*(?:the\s+|\()?$/.test(source.slice(last.end, date.start))) {
      Object.assign(last, { options: last.weekday === undefined ? last.options : date.options, weekday: last.weekday ?? date.weekday,
        end: date.end, raw: source.slice(last.start, date.end) });
    } else dates.push(date);
  }
  return dates;
}

const weekdayOf = (date, { y, m, d }) => date.weekday ??
  (y !== undefined && m !== undefined && d !== undefined ? new Date(Date.UTC(y, m, d)).getUTCDay() : undefined);

function compareOption(a, one, b, other) {
  let shared = false;
  const pairs = [["y", "y"], ["m", "m"], ["d", "d"]].map(([key]) => [one[key], other[key]]);
  for (const [left, right] of [...pairs, [weekdayOf(a, one), weekdayOf(b, other)]]) {
    if (left === undefined || right === undefined) continue;
    if (left !== right) return false;
    shared = true;
  }
  return shared || null;
}

export function sameDate(a, b) {
  const results = a.options.flatMap(one => b.options.map(other => compareOption(a, one, b, other)));
  return results.includes(true) ? true : results.includes(null) ? null : false;
}

export function today(now = new Date()) {
  return { options: [{ y: now.getFullYear(), m: now.getMonth(), d: now.getDate() }], raw: "today" };
}

// One entry per date, keeping the most complete wording.
export function distinctDates(dates) {
  const detail = date => Math.max(...date.options.map(option => Object.keys(option).length)) + (date.options.length === 1);
  const kept = [];
  for (const date of dates) {
    const at = kept.findIndex(item => sameDate(item, date) === true);
    if (at < 0) kept.push(date);
    else if (detail(date) > detail(kept[at])) kept[at] = date;
  }
  return kept;
}
