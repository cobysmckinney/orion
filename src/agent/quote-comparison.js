// Arithmetic on a narrow set of figures in the guests' reports, never an
// assertion that a supplier or source is trustworthy. Keep unknown terms
// unknown. Do not convert currencies, assume quantities, or optimize a
// different objective. It never reads the lead's answer. A total needs every
// word of every price to be known (readable): "waived", "x 3" or "withdrawn"
// leaves the sum to the lead. No figure is better than a false one.
const offers = /\b(?:quote|offer|bid|quotation)s?\b/i;
const sellers = /\b(?:supplier|vendor)s?\b/i;
const compare = /\b(?:compar\w*|cheapest|cheaper|lowest|best price|costs? less|winner|which (?:quote|offer|bid|supplier|vendor)|lower|choose|delivered totals?)\b/i;
const fee = /\b(?:shipping|delivery|freight|postage|carriage)\b/i;
const included = /\b(?:delivered|all[ -]in|including (?:delivery|shipping)|(?:free|included) (?:shipping|delivery)|(?:shipping|delivery) (?:is )?included|(?:shipping|delivery) (?:is )?free)\b/i;
const unknown = /\b(?:unknown|unclear|missing|unconfirmed|unavailable|excluded|unspecified|not (?:known|given|provided|included|confirmed|specified)|TBD)\b/i;
// The words a price row may hold beside the offer's name, and those of a
// sentence that says nothing about a price.
const wordSet = text => new Set(text.split(" "));
const priceWords = wordSet("supplier vendor quote quotes quoted offer offers offered bid option price prices priced base subtotal total cost costs charge charges charged " +
  "asks is are comes to at a an the and plus for of its has mandatory required extra additional fee fees usd eur gbp shipping delivery freight postage carriage " +
  "delivered included including includes free all-in all in before excluding excludes excluded confirmed verified checked current unknown unclear missing " +
  "unconfirmed unavailable unspecified tbd not known given provided specified");
const plainWords = wordSet("i we have has checked verified confirmed read opened found here is are the these this both all from on at of and for to in my your result results " +
  "figure figures number numbers price prices detail details quote quotes supplier vendor suppliers vendors source sources page pages site website email emails message messages pdf " +
  "file document attached listed shown today done complete current hello hi requested quantity quantities amount amounts seller sellers");
const units = /\bfor (\d+) (?:units?|items?|pieces?)\b/i;
const dated = /\b(?:as of|dated|quoted on|valid (until|through)) (\d{4}-\d\d-\d\d)\b/gi;
const currency = { USD: "$", EUR: "€", GBP: "£" };
const money = /(?<![\p{L}\p{N}])(?:USD|EUR|GBP|[$€£])\s*(\d{1,9}(?:,\d{3})*(?:\.\d{1,2})?)(?!\d|[.,]\d)/giu;
const label = /^(?:the )?(?:(?:supplier|vendor|quote|option|offer|bid)\s+)?([\p{L}\p{N}][\p{L}\p{N}_-]{0,24})(?=[\s:|,'’-])/iu;
const reserved = new RegExp("^(?:" + ("delivery|delivered|shipping|freight|postage|carriage|base|cost|costs|total|totals|the|mandatory|price|prices|fee|fees|USD|EUR|GBP|quote|" +
  "supplier|vendor|offer|bid|includes?|plus|and|with|all-in|it|its|they|their|both|each|all|neither|this|that|these|those|we|you|he|she|our|your|my|for|at|in|on|" +
  "from|to|by|after|before|then|so|but|also|only|now|today|currently|here|there|free|standard|home|local|order|orders|additional|extra|included|including|net|gross|final|list|sticker|current|new|" +
  "monday|tuesday|wednesday|thursday|friday|saturday|sunday|with|no|yes|great|good|note|source|verified|confirmed|unknown|is|I|correction|corrected|update|updated|revised|revision|amended|edit|error|sorry|actually|deposit|setup|installation|handling|" +
  "packaging|insurance|discount|rebate|credit|refund|previous|earlier|original|latest|result|results|answer|summary|winner|cheapest|best|amount|balance|budget|item|unit|product|service") + ")$", "i");
// What can follow a name in a price row. "Last year $80" names no supplier.
const afterName = new RegExp("^(?:\\s+(?:Ltd|LLC|Inc|GmbH|Co)\\.?)?(?:\\s*[:|,–-]|['’]s\\b|\\s+(?:(?:USD|EUR|GBP)\\b|[$€£+]|(?:base|price[sd]?|quote[sd]?|costs?|charges?|asks?|" +
  "offer(?:s|ed)?|delivered|delivers|delivery|shipping|freight|postage|carriage|fee|total|subtotal|is|at|for|comes|has|mandatory|plus)\\b))", "i");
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
function codeFirst(text) {
  return text.replace(after, (_match, number, unit) => {
    const decimal = /^\d{1,3}(?:\.\d{3})*,\d{1,2}$/.test(number) ? number.replaceAll(".", "").replace(",", ".") : number;
    return names[unit.toLowerCase()] + " " + decimal;
  }).replace(/(€\s?\d{1,3}(?:\.\d{3})*),(\d{2})(?!\d)/g, (_match, whole, cents) => whole.replaceAll(".", "") + "." + cents);
}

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

// Whether these are all known words, after the name, the amounts, a quantity
// and a date that still holds.
function readable(text, known) {
  const today = new Date().toLocaleDateString("sv");
  const rest = text.replace(units, " ").replace(dated, (term, ends, date) => ends && date < today ? term : " ").replaceAll("#", " ");
  return !/[^\p{L}\p{M}\s.,:;()+|–—'’"“”!&-]|(?<!\p{L})-|-(?!\p{L})|[–—](?=\S)/u.test(rest) &&
    (rest.replace(/['’]s\b/g, "").match(/\p{L}[\p{L}\p{M}'’-]*/gu) ?? []).every(word => known.has(word.toLowerCase()) && !/^[AI]$/.test(word));
}

const feeWord = "(?:shipping|delivery|freight|postage|carriage)";
const feeAmount = new RegExp("\\b" + feeWord + "(?: (?:fee|cost|costs|charge|charges|price|is|of|at|confirmed))*\\s*:?\\s*#|#\\s*(?:(?:for|mandatory|required|extra) )*" + feeWord + "\\b(?! (?:included|free))", "i");
function readQuote(text) {
  const prices = amounts(text);
  const row = text.replace(money, "#");
  if (!prices.length && !fee.test(text) && !unknown.test(text)) {
    return readable(text.replace(/https?:\/\/\S+|@[\p{L}\p{N}_-]+/gu, " "), plainWords) ? undefined : { uncertain: true };
  }
  const match = label.exec(row), name = match?.[1];
  const id = name && !reserved.test(name) && /^[A-Z\d]/.test(name) ? name : "";
  const terms = id ? row.slice(match[0].length) : row;
  const delivery = fee.test(text);
  if (!prices.length) {
    if (delivery && unknown.test(text) && !/\b(?:no|nothing|longer|was|were|if|until)\b/i.test(text)) return { id, missing: true };
    return delivery && included.test(text) && !unknown.test(text) && readable(terms, priceWords) ? { id, fee: 0 } : { id, uncertain: true };
  }
  // "A $18 delivery fee" can be a fee or an offer by A.
  if (id && !afterName.test(terms.replace("#", "$")) || /^a # .*\b(?:fee|charge|cost)\b/i.test(row) || !readable(terms, priceWords) ||
      /\bnot\b/i.test(text) && !unknown.test(text)) return { id, uncertain: true };
  const hasBase = /\b(?:base|price|subtotal|before|plus|extra|excluding|excludes)\b/i.test(text) || text.includes("+");
  if (prices.length > 2 || prices.some(p => !Number.isSafeInteger(p.cents) || p.cents > 99_999_999_999 || p.symbol !== prices[0].symbol)) return { id, uncertain: true };
  const [{ symbol, cents: first }, second] = prices;
  const item = { id, symbol, units: units.exec(text)?.[1] };
  if (second) {
    if (!delivery || included.test(text) || /\b(?:including|includes?|included|total|subtotal)\b/i.test(text) ||
        !/(?:\+|\b(?:plus|fee|extra|mandatory|charge|and)\b)/i.test(text)) return { id, uncertain: true };
    return { ...item, base: first, fee: second.cents, missing: unknown.test(text) };
  }
  if (included.test(text) && !unknown.test(text)) return { ...item, total: first };
  if (delivery && !hasBase && !unknown.test(text)) return feeAmount.test(row) ? { ...item, fee: first } : { id, uncertain: true };
  // A price without a name cannot be told from any other amount.
  if (!id) return { uncertain: true };
  return { ...item, base: first, missing: delivery && unknown.test(text) };
}

// A guest can supply just a missing term on its second visit. Keep
// unrelated figures, and retire an unknown only for the same offer.
// A changed amount still needs reconciliation if both versions are given.
function offerRows(post) {
  const { handle = "", message, previous } = typeof post === "string" ? { message: post } : post;
  const read = text => rows(codeFirst(text)).map(row => ({ row: readQuote(row), text: row })).filter(item => item.row)
    .map(({ row, text }) => ({ ...row, handle, text }));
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
  const quantities = new Set(), dates = new Set();
  for (const post of posts) {
    const text = typeof post === "string" ? post : [post.previous, post.message].filter(Boolean).join("\n");
    for (const match of text.matchAll(/\b(?:(?:qty|quantity|lot of)[: =]+(\d+)|(\d+) (?:units?|items?|pieces?))\b/gi)) {
      quantities.add(match[1] || match[2]);
    }
    for (const match of text.matchAll(dated)) dates.add(match[2]);
  }
  if (quantities.size > 1) return "The reported quantities differ. Obtain quotes for the same quantity.";
  if (dates.size > 1) return "The reported quote dates differ. Confirm which offers are current.";
}

// Returns what the reports show about each offer:
//   summary, totals   every total is known;
//   gap               why there is no comparison, for the lead;
//   open              rows in which a guest says a fee is unknown;
//   unreported        offers whose fee no report mentions;
//   conflict          one term with different amounts, and who gave each.
export function deliveredTotals(posts) {
  const mismatch = inconsistentTerms(posts);
  if (mismatch) return { gap: mismatch };
  const items = new Map(), extra = [], given = new Map(), unread = [], quantities = new Set();
  let symbol, conflict = false;
  function merge(item, row) {
    for (const field of ["base", "fee", "total"]) if (row[field] !== undefined) {
      if (item[field] !== undefined && item[field] !== row[field]) conflict = true;
      item[field] = row[field];
      if (!row.text) continue;
      const said = item.id + (field === "base" ? " base price" : field === "fee" ? " delivery" : " delivered");
      given.set(said, [...given.get(said) ?? [], { value: describe(row[field], row.symbol ?? symbol ?? ""), handle: row.handle }]);
    }
    if (row.missing) (item.missing ??= []).push({ text: row.text, handle: row.handle });
  }
  for (const post of posts) {
    for (const row of offerRows(post)) {
      if (row.uncertain) { unread.push(row); continue; }
      if (row.base !== undefined || row.total !== undefined) quantities.add(row.units);
      if (row.symbol && symbol && row.symbol !== symbol) return { gap: "The quotes use different currencies. A comparable currency is missing." };
      symbol ??= row.symbol;
      if (!row.id) { extra.push(row); continue; }
      const id = key(row.id);
      if (!items.has(id)) items.set(id, { id: row.id });
      merge(items.get(id), row);
    }
  }
  if (!symbol && !extra.length && !items.size && !unread.some(row => amounts(row.text).length)) return null;
  let uncertain = unread.length > 0 || quantities.size > 1;
  const values = [...items.values()];
  const pending = values.filter(item => item.total === undefined && item.base !== undefined && item.fee === undefined);
  if (extra.length && pending.length !== 1) uncertain = true;
  else for (const row of extra) merge(pending[0], row);
  for (const item of values) {
    if (item.base !== undefined && item.fee !== undefined) merge(item, { total: item.base + item.fee });
    if (item.missing && item.total !== undefined) conflict = true;
  }
  if (conflict) {
    const differing = [...given].filter(([, said]) => new Set(said.map(item => item.value)).size > 1);
    return { gap: "Delivery terms or prices conflict. Confirm the current supplier quotes before choosing.",
      ...(differing.length && !uncertain && { conflict: { about: differing[0][0], said: differing[0][1] } }) };
  }
  const missing = values.filter(item => item.total === undefined);
  // A sentence that could not be read may have given the missing term.
  const names = (text, item) => new RegExp("(?<![\\p{L}\\p{N}])" + item.id + "(?![\\p{L}\\p{N}])", "u").test(text);
  const answered = item => unread.some(({ text, id }) => (amounts(text).length || fee.test(text)) &&
    (names(text, item) || !id && !values.some(other => names(text, other))));
  const open = missing.filter(item => !answered(item)).flatMap(item => item.missing ?? []);
  if (uncertain) return { gap: "These prices were not added up. Check the posts for conditions, quantities and withdrawn offers, and work out the delivered totals.", open };
  if (missing.length) return { gap: "Missing delivery terms or base price for " + missing.slice(0, 4).map(item => item.id).join(", ") + ".", open,
    unreported: missing.filter(item => !item.missing && item.base !== undefined).map(item => item.id) };
  if (values.length < 2 || values.length > 8) return { gap: "Comparable delivered totals are missing. Confirm all quotes and delivery fees." };
  const low = Math.min(...values.map(item => item.total));
  const winners = values.filter(item => item.total === low);
  const details = values.map(item => item.id + " " +
    (item.base !== undefined && item.fee !== undefined ? describe(item.base, symbol) + " + " + describe(item.fee, symbol) + " = " : "") +
    describe(item.total, symbol));
  const result = winners.length === 1 ? winners[0].id + " has the lowest delivered price" :
    "Tie between " + winners.map(item => item.id).join(" and ");
  return { winners, totals: values.map(item => ({ id: item.id, cents: item.total, text: item.id + " " + describe(item.total, symbol) })),
    summary: "Reported delivered totals: " + details.join(", ") + ". " + result + " at " + describe(low, symbol) + "." };
}
