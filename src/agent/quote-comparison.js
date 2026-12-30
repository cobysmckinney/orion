// Arithmetic on a narrow set of reported facts, never an assertion that a
// supplier or source is trustworthy. Keep unknown terms unknown. Do not
// convert currencies, assume quantities, or optimize a different objective.
const offers = /\b(?:quote|offer|bid|quotation)s?\b/i;
const sellers = /\b(?:supplier|vendor)s?\b/i;
const compare = /\b(?:compar\w*|cheapest|cheaper|lowest|best price|costs? less|winner|which (?:quote|offer|bid|supplier|vendor)|lower|choose|delivered totals?)\b/i;
const fee = /\b(?:shipping|delivery|freight|postage|carriage)\b/i;
const included = /\b(?:delivered|all[ -]in|including (?:delivery|shipping)|(?:free|included) (?:shipping|delivery)|(?:shipping|delivery) (?:is )?included|(?:shipping|delivery) (?:is )?free)\b/i;
const unknown = /\b(?:unknown|unclear|missing|unconfirmed|unavailable|excluded|unspecified|not (?:known|given|provided|included|confirmed|specified)|TBD)\b/i;
const variable = /\b(?:estimat\w*|approx\w*|tax(?:es)?|VAT|per (?:unit|item|kg|mile)|discount|optional|range|duty|duties|surcharges?)\b/i;
const currency = { USD: "$", EUR: "€", GBP: "£" };
const money = /(?<![\p{L}\p{N}])(?:USD|EUR|GBP|[$€£])\s*(\d{1,9}(?:,\d{3})*(?:\.\d{1,2})?)(?!\d|[.,]\d)/giu;
const unsupported = /\b(?:CAD|AUD|HKD|NZD|SGD|MXN|JPY|CHF|INR|CNY)\b|(?:US|CA?|AU?|NZ)\$|[¥₹]/i;
const label = /^(?:the )?(?:(?:supplier|vendor|quote|option|offer|bid)\s+)?([\p{L}\p{N}][\p{L}\p{N}_-]{0,24})(?=[\s:|,-])/iu;
const reserved = /^(?:delivery|delivered|shipping|freight|postage|carriage|base|cost|total|the|mandatory|price|fee|USD|EUR|GBP|quote|supplier|vendor|offer|bid|includes?|plus|and|with|all-in|it|they|source|verified|confirmed|unknown|is)$/i;
const key = text => text.toLowerCase();

export function compareDelivery(text, evidence = "") {
  const priced = /\b(?:prices?|costs?|totals?|fees?|cheaper|lowest|cheapest|delivered|delivery|freight|shipping)\b/i.test(text) ||
    /(?:USD|EUR|GBP|[$€£])\s*\d/i.test(codeFirst(text + " " + evidence));
  return (offers.test(text) && (priced || sellers.test(text)) || sellers.test(text) && priced) && compare.test(text) &&
    !/\b(?:quote|offer|bid) (?:dates?|deadlines?|versions?)\b/i.test(text) &&
    !/\b(?:(?:excluding?|ignore|without|omit|disregard) (?:all |the )?(?:delivery|shipping|fees)|(?:pickup|collection|unit price|base price|speed|quality) only|fastest|earliest|shortest)\b/i.test(text);
}

// "106 USD", "106 dollars" and "113,50 €" are the same amounts written the
// other way round. An amount that already has its symbol in front keeps it.
const names = { usd: "USD", dollar: "USD", dollars: "USD", bucks: "USD", eur: "EUR", euro: "EUR", euros: "EUR", gbp: "GBP", pound: "GBP", pounds: "GBP",
  $: "USD", "€": "EUR", "£": "GBP" };
const after = /(?<![\p{L}\p{N}.,$€£]|(?:USD|EUR|GBP|[$€£])\s?)(\d[\d.,]*)\s?(USD|EUR|GBP|dollars?|bucks|euros?|pounds?|[$€£](?!\s?\d))(?![\p{L}\p{N}])/giu;
export function codeFirst(text) {
  return text.replace(after, (_match, number, unit) => {
    const decimal = /^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(number) ? number.replaceAll(".", "").replace(",", ".") : number;
    return names[unit.toLowerCase()] + " " + decimal;
  }).replace(/(€\s?\d{1,3}(?:\.\d{3})*),(\d{2})(?!\d)/g, (_match, whole, cents) => whole.replaceAll(".", "") + "." + cents);
}
export const answerAmounts = text => amounts(codeFirst(text));

function amounts(text) {
  return Array.from(text.matchAll(money), match => {
    const [whole, fraction = ""] = match[1].replaceAll(",", "").split(".");
    const code = match[0].slice(0, 3).toUpperCase();
    return { symbol: currency[code] ?? match[0][0], cents: Number(whole) * 100 + Number(fraction.padEnd(2, "0")) };
  });
}

function describe(cents, symbol) {
  const whole = Math.floor(cents / 100);
  return symbol + whole + (cents % 100 ? "." + String(cents % 100).padStart(2, "0") : "");
}

// Accept ordinary compact posts, including one bot's base prices and
// another bot's separately labelled fees. No splitting decimal amounts.
function rows(text) {
  return text.replace(/[*_]/g, "").split(/[;\n]|\.\s+|\s+(?:vs\.?|versus|while|whereas)\s+|,\s+(?=(?:supplier |quote |vendor )?\w+ (?:base|delivered|delivery|shipping|costs|USD|[$€£]))/i)
    .map(row => row.trim()).filter(Boolean);
}

function readQuote(text, index) {
  const prices = amounts(text);
  if (unsupported.test(text)) return { uncertain: true };
  if (!prices.length && !fee.test(text) && !unknown.test(text)) return;
  const name = label.exec(text)?.[1];
  const id = name && !reserved.test(name) && (name.length === 1 || /^[A-Z\d]/.test(name)) ? name : "";
  const delivery = fee.test(text);
  const hasBase = /\b(?:base|price|subtotal|before|plus|extra|excluding)\b/i.test(text) || text.includes("+");
  if (!prices.length) {
    if (delivery && included.test(text)) return { id, fee: 0 };
    if (delivery && unknown.test(text)) return { id, missing: true };
    return;
  }
  if (prices.length > 2 || prices.some(p => !Number.isSafeInteger(p.cents) || p.cents > 99_999_999_999 || p.symbol !== prices[0].symbol) ||
      variable.test(text) || /(?:-|−)\s*[$€£]|\b(?:from|up to)\s+(?:USD|EUR|GBP|[$€£])/i.test(text)) return { uncertain: true };
  const [{ symbol, cents: first }, second] = prices;
  const item = { id: id || "Offer " + index, symbol, ...(!id && { unnamed: true }) };
  if (second) {
    if (!delivery || included.test(text) || /\b(?:including|includes?|included|total|already|or)\b/i.test(text) ||
        !/(?:\+|\b(?:plus|fee|extra|add|mandatory|charge|and)\b)/i.test(text)) return { uncertain: true };
    return { ...item, base: first, fee: second.cents, missing: unknown.test(text) };
  }
  if (included.test(text) && !unknown.test(text)) return { ...item, total: first };
  if (delivery && !hasBase && !unknown.test(text) && !/\b(?:before|excludes?|excluding)\b/i.test(text)) {
    return { id, symbol, fee: first };
  }
  return { ...item, base: first, missing: delivery && unknown.test(text) };
}

// A guest can supply just a missing term on its second visit. Keep
// unrelated figures, and retire an unknown only for the same offer.
// A changed amount still needs reconciliation if both versions are given.
function offerRows(post, index) {
  const { message, previous } = typeof post === "string" ? { message: post } : post;
  const read = text => rows(codeFirst(text)).map(row => readQuote(row, index++)).filter(Boolean);
  if (!previous) return read(message);
  const prior = read(previous), latest = read(message);
  for (const row of prior) {
    if (row.missing && latest.some(item => item.id === row.id && (item.fee !== undefined || item.total !== undefined))) {
      delete row.missing;
    }
  }
  return [...prior.filter(row => row.missing || row.symbol || row.fee !== undefined || row.uncertain), ...latest];
}

function inconsistentTerms(posts) {
  const units = new Set(), dates = new Set();
  for (const post of posts) {
    const text = typeof post === "string" ? post : [post.previous, post.message].filter(Boolean).join("\n");
    for (const match of text.matchAll(/\b(?:(?:qty|quantity|lot of)[: =]+(\d+)|(\d+) (?:units?|items?|pieces?))\b/gi)) {
      units.add(match[1] || match[2]);
    }
    for (const match of text.matchAll(/\b(?:as of|dated|quoted on|valid (?:until|through)) (\d{4}-\d\d-\d\d)\b/gi)) dates.add(match[1]);
  }
  if (units.size > 1) return "The reported quantities differ. Obtain quotes for the same quantity.";
  if (dates.size > 1) return "The reported quote dates differ. Confirm which offers are current.";
}

export function deliveredTotals(posts) {
  const mismatch = inconsistentTerms(posts);
  if (mismatch) return { gap: mismatch };
  const items = new Map(), extra = [];
  let symbol, conflict = false, uncertain = false;
  function merge(item, row) {
    for (const field of ["base", "fee", "total"]) if (row[field] !== undefined) {
      if (item[field] !== undefined && item[field] !== row[field]) conflict = true;
      item[field] = row[field];
    }
    if (row.missing) item.missing = true;
  }
  for (const post of posts) {
    for (const row of offerRows(post, items.size + 1)) {
      if (row.uncertain) { uncertain = true; continue; }
      if (row.symbol && symbol && row.symbol !== symbol) return { gap: "The quotes use different currencies. A comparable currency is missing." };
      symbol ??= row.symbol;
      if (!row.id) { extra.push(row); continue; }
      const id = key(row.id);
      if (!items.has(id)) items.set(id, { id: row.id, ...(row.unnamed && { unnamed: true }) });
      merge(items.get(id), row);
    }
  }
  if (!symbol && !extra.length && !items.size && !uncertain) return null;
  const values = [...items.values()];
  const pending = values.filter(item => item.total === undefined && item.base !== undefined && item.fee === undefined);
  if (extra.length && pending.length !== 1) uncertain = true;
  else for (const row of extra) merge(pending[0], row);
  for (const item of values) {
    if (item.base !== undefined && item.fee !== undefined) merge(item, { total: item.base + item.fee });
    if (item.missing && item.total !== undefined) conflict = true;
  }
  if (conflict) return { gap: "Delivery terms or prices conflict. Confirm the current supplier quotes before choosing." };
  if (uncertain) return { gap: "Delivery terms and comparable totals need confirmation before choosing." };
  const missing = values.filter(item => item.total === undefined);
  if (missing.length) {
    // A delivered price below every other known base wins whatever is missing.
    const least = item => item.total ?? item.base ?? 0;
    const sure = values.find(item => item.total !== undefined && values.every(other => other === item || least(other) > item.total));
    return { gap: "Missing delivery terms or base price for " + missing.slice(0, 4).map(item => item.id).join(", ") + ".", missing, values, symbol, sure };
  }
  if (values.length < 2 || values.length > 8) return { gap: "Comparable delivered totals are missing. Confirm all quotes and delivery fees." };
  const low = Math.min(...values.map(item => item.total));
  const winners = values.filter(item => item.total === low);
  const details = values.map(item => item.id + " " +
    (item.base !== undefined && item.fee !== undefined ? describe(item.base, symbol) + " + " + describe(item.fee, symbol) + " = " : "") +
    describe(item.total, symbol));
  const result = winners.length === 1 ? winners[0].id + " has the lowest delivered price" :
    "Tie between " + winners.map(item => item.id).join(" and ");
  return { values, symbol, winners, summary: "Reported delivered totals: " + details.join(", ") + ". " + result + " at " + describe(low, symbol) + "." };
}

// Check the actual answer, including the chosen offer. Repeating both
// figures with the wrong conclusion is not a successful comparison.
export function reportsWinner(answer, result) {
  answer = codeFirst(answer);
  const prices = amounts(answer);
  const text = answer.replaceAll("*", "");
  if (!result.values.every(item => prices.some(price => price.symbol === result.symbol && price.cents === item.total))) return false;
  if (result.winners.length > 1) return /\b(?:tie|tied|equal|same (?:price|cost|total))\b/i.test(text) &&
    !/\b(?:winner is|wins|cheaper|cheapest|pick|choose|recommend)\b/i.test(text);
  // Match the total to the named offer, not just a bag of correct numbers.
  // Labels are short alphanumeric identifiers produced by readQuote.
  for (const item of result.values) {
    const name = new RegExp("(?<![\\p{L}\\p{N}_-])" + RegExp.escape(item.id) + "(?![\\p{L}\\p{N}_-])", "iu");
    if (!text.split(/[;\n]|[.,]\s+|\s+(?:vs\.?|versus|while|whereas|and)\s+/i).some(clause => {
      if (!name.test(clause)) return false;
      const total = amounts(clause).at(-1);
      return total?.symbol === result.symbol && total.cents === item.total;
    })) return false;
  }
  const names = text.matchAll(/(?:\b(?:winner|choose|prefer|pick|recommend|select)(?: is|:)?\s+(?:(?:supplier|quote|option|vendor|offer)\s+)?([\p{L}\p{N}_-]+)|([\p{L}\p{N}_-]+)(?: is| has(?: the)?)?\s+(?:wins|cheaper|cheapest|lower|lowest|best|the winner)\b)/giu);
  const decisions = Array.from(names, match => key(match[1] || match[2])).filter(id => result.values.some(item => key(item.id) === id));
  return decisions.length > 0 && decisions.every(id => id === key(result.winners[0].id));
}
