// Currencies and times as guests write them, compared by meaning. Each
// comparison is about what both values state: a value without a currency or
// a time says nothing against one that has it.
const codes = new Set(Intl.supportedValuesOf("currency"));
// "$", "dollars" and "pesos" belong to several currencies. They contradict
// only the others.
const dollars = ["USD", "CAD", "AUD", "NZD", "HKD", "SGD", "TWD", "BSD", "BBD", "BZD", "BMD", "BND", "FJD", "GYD", "JMD", "KYD", "LRD", "NAD", "SBD", "SRD", "TTD", "XCD"];
const pesos = ["MXN", "ARS", "COP", "CLP", "UYU", "DOP", "CUP", "PHP"];
const signs = { "€": ["EUR"], "£": ["GBP", "EGP", "FKP", "GIP", "LBP", "SHP"], "¥": ["JPY", "CNY"], "₹": ["INR"], "₩": ["KRW"], "$": [...dollars, ...pesos, "BRL", "NIO"],
  US$: ["USD"], CA$: ["CAD"], C$: ["CAD", "NIO"], AU$: ["AUD"], A$: ["AUD"], NZ$: ["NZD"], HK$: ["HKD"], S$: ["SGD"], NT$: ["TWD"], MX$: ["MXN"], AR$: ["ARS"], R$: ["BRL"] };
const words = { dollar: dollars, buck: dollars, peso: pesos, euro: ["EUR"], pound: signs["£"], sterling: ["GBP"], yen: ["JPY"], yuan: ["CNY"], renminbi: ["CNY"],
  franc: ["CHF", "XAF", "XOF", "XPF"], rupee: ["INR", "PKR", "LKR", "NPR"] };
const countries = { us: "USD", american: "USD", canadian: "CAD", australian: "AUD", "new zealand": "NZD", "hong kong": "HKD", singapore: "SGD", taiwan: "TWD",
  mexican: "MXN", argentine: "ARS", colombian: "COP", chilean: "CLP", brazilian: "BRL", british: "GBP", egyptian: "EGP", swiss: "CHF", indian: "INR", pakistani: "PKR", japanese: "JPY", chinese: "CNY" };
const unit = "dollars?|bucks?|pesos?|euros?|pounds?|sterling|yen|yuan|renminbi|francs?|rupees?";

const national = new RegExp(`\\b(u\\.s\\.|${Object.keys(countries).join("|")})\\s*(?:(?:${unit})\\b|[$£¥])`, "gi");
const sign = /(?<![A-Za-z])((?:US|CA?|AU?|NZ|HK|NT|MX|AR|R|S)?\$|[€£¥₹₩])/g;
const word = new RegExp(`\\b(${unit})\\b`, "gi");
// Other codes are also ordinary words ("ALL", "TOP"), so they need a number
// beside them. A scale, brackets or punctuation may stand between.
const code = /\b(USD|EUR|GBP|usd|eur|gbp)\b|\b([A-Z]{3})\b(?=\s*[:=([–-]*\s*\$?\s*\d)|(?<=\d\s*(?:k|m|mn|bn?|hundred|thousand|million|billion|trillion)?\s*[,;:/()[\]–-]*\s*(?:in\s+)?)([A-Z]{3})\b/gi;

function currenciesIn(value) {
  const found = [];
  const take = (text, pattern, read) => text.replace(pattern, (...match) => {
    const named = read(...match);
    if (named?.length) found.push(named);
    return named?.length ? " " : match[0];
  });
  let text = take(value.normalize("NFKC"), national, (_all, country) => [countries[country.toLowerCase().replaceAll(".", "")]]);
  text = take(text, code, (_all, ...groups) => {
    const name = groups.slice(0, 3).find(Boolean);
    // The pattern ignores case for the words around a code, never for the code.
    return (name === name.toUpperCase() || /^(?:usd|eur|gbp)$/.test(name)) && codes.has(name.toUpperCase()) ? [name.toUpperCase()] : null;
  });
  text = take(text, sign, (_all, symbol) => signs[symbol]);
  take(text, word, (_all, name) => words[name.toLowerCase()] ?? words[name.toLowerCase().slice(0, -1)]);
  // "$95 CAD" is one currency: the code says which dollar.
  const exact = found.filter(named => named.length === 1).flat();
  return new Set([...exact, ...found.filter(named => !named.some(item => exact.includes(item))).flat()]);
}

export function sameCurrency(a, b) {
  const [left, right] = [currenciesIn(a), currenciesIn(b)];
  return !left.size || !right.size || !left.isDisjointFrom(right);
}

// The one currency this names: its code, "$" or "¥" when it could be several,
// or "" when it names none or more than one.
export function currencyCode(text) {
  const name = text.normalize("NFKC").trim().toUpperCase();
  if (codes.has(name)) return name;
  const found = currenciesIn(text);
  if (found.size === 1) return [...found][0];
  if (name === "$" || name === "¥") return name;
  return found.size && /^(?:dollars?|bucks?)$/i.test(name) ? "$" : /^(?:£|pounds?)$/i.test(name) ? "GBP" : "";
}

// "3 PM", "3:00 PM", "3:00" and "15:00". A plain number is no time.
const clock = /(?<![\d:.,])(\d{1,2})(?::(\d\d))?\s?([ap])\.?m\b\.?|(?<![\d:.,])(\d{1,2}):(\d\d)(?::\d\d)?(?![\d:])/gi;
// "6-8 PM" is "6 PM-8 PM", and "9 to 5 PM" starts at 9 AM.
const range = /(?<![\d:.,])([1-9]|1[0-2])(:\d\d)?(\s?(?:-|–|—|to|until)\s?)(?=(\d{1,2})(?::\d\d)?\s?([ap])\.?m\b)/gi;
const withHalves = text => text.replace(range, (_all, start, minutes = "", between, end, half) =>
  start + minutes + (start % 12 < end % 12 ? half : /p/i.test(half) ? "a" : "p") + "m" + between);

const offset = /^(Z\b|[+-]\d\d:\d\d(?!\d))/;
const zoneName = /^\s*\(?((?:UTC|GMT)(?:\s?[+-]\s?\d{1,2}(?::\d\d)?)?|[ECMP][SD]?T|AK[SD]T|HST|AT|BST|IST|WES?T|CES?T|EES?T|MSK|SGT|HKT|JST|KST|A[ECW][SD]T|NZ[SD]?T)\b/i;
const zoneWord = /^\s*\(?(?:(Eastern|Central|Mountain|Pacific)(?=(?: (?:Standard|Daylight))?(?: [Tt]ime\b|\s*(?:$|[,.;)])))|([A-Z][a-z]+(?: [A-Z][a-z]+)?) time\b)/;
function zoneAfter(text, dated) {
  const [near] = dated && offset.exec(text) || /^Z\b/.exec(text) || [];
  if (near) return { zone: /^(?:Z|[+-]00:00)$/.test(near) ? "UTC" : "UTC" + near, length: near.length };
  const [all, name] = zoneName.exec(text) ?? [];
  // "EST", "EDT" and "ET" are one zone, and so are "GMT" and "UTC".
  if (all) return { zone: name.toUpperCase().replace(/\s/g, "").replace("GMT", "UTC").replace(/^([ECMP])[SD]T$/, "$1T"), length: all.length };
  const [, american, place] = zoneWord.exec(text) ?? [];
  return { zone: american ? american[0] + "T" : place, length: 0 };
}

function timesIn(text) {
  const times = Array.from(text.matchAll(clock), ({ 0: raw, index, 1: hour, 2: minutes = "00", 3: half, 4: plainHour, 5: plainMinutes }) => {
    const { zone, length } = zoneAfter(text.slice(index + raw.length), text[index - 1] === "T");
    const place = { start: index, end: index + raw.length + length, zone };
    return half ? { ...place, at: (hour % 12 + (/p/i.test(half) ? 12 : 0)) * 60 + Number(minutes), half: true }
      // Without AM or PM, "3:00" may be either half of the day. A leading zero
      // is how a 24-hour clock is written, so "03:00" is 3 AM, and never 3 PM.
      : { ...place, at: plainHour * 60 + Number(plainMinutes), either: /^(?:[1-9]|1[0-2])$/.test(plainHour) };
  });
  // "2-3 PM ET" names the zone once for both.
  const zones = new Set(times.map(time => time.zone).filter(Boolean));
  return zones.size === 1 ? times.map(time => ({ ...time, zone: [...zones][0] })) : times;
}

export const OTHER_ZONE = "other zone";
function compareTime(a, b) {
  if (a.zone && b.zone && a.zone !== b.zone) return OTHER_ZONE;
  return a.at === b.at || Boolean(a.half) !== Boolean(b.half) && Boolean(a.either || b.either) && a.at % 720 === b.at % 720;
}

// true: the same times. false: different ones. OTHER_ZONE: written in zones
// that are not converted here, so nothing is known. null: one has no time,
// or one gives more times than the other and they share one.
export function sameTimes(a, b) {
  const [left, right] = [timesIn(withHalves(a)), timesIn(withHalves(b))];
  if (!left.length || !right.length) return null;
  const counted = left.length === right.length;
  const results = counted ? left.map((time, i) => compareTime(time, right[i])) : left.flatMap(time => right.map(other => compareTime(time, other)));
  if (counted && results.includes(false)) return false;
  if (!counted && results.includes(true)) return null;
  return results.includes(OTHER_ZONE) ? OTHER_ZONE : counted;
}

export function withoutTimes(value) {
  const text = withHalves(value);
  let rest = "", from = 0;
  for (const { start, end } of timesIn(text)) {
    rest += text.slice(from, start) + " ";
    from = end;
  }
  return rest + text.slice(from);
}
