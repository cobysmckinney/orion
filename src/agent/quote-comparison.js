// Arithmetic on a narrow set of figures in the guests' reports, never an
// assertion that a supplier or source is trustworthy. Keep unknown terms
// unknown. Do not convert currencies, assume quantities, or optimize a
// different objective. It never reads the lead's answer. A total needs every
// sentence to have one of a few fixed forms (readQuote). "A $113, including
// $18 delivery" and "$18, waived" have none, which leaves the sum to the
// lead. No figure is better than a false one.
const offers = /\b(?:quote|offer|bid|quotation)s?\b/i;
const sellers = /\b(?:supplier|vendor)s?\b/i;
const compare = /\b(?:compar\w*|cheapest|cheaper|lowest|best price|costs? less|winner|which (?:quote|offer|bid|supplier|vendor)|lower|choose|delivered totals?)\b/i;
const fee = /\b(?:shipping|delivery|freight|postage|carriage)\b/i;
const units = /\bfor (\d+) (?:units?|items?|pieces?)\b/i;
const dated = /\b(?:as of|dated|quoted on|valid (until|through)) (\d{4}-\d\d-\d\d)\b/gi;
const currency = { USD: "$", EUR: "€", GBP: "£" };
const money = /(?<![\p{L}\p{N}])(?:USD|EUR|GBP|[$€£])\s*(\d{1,9}(?:,\d{3})*(?:\.\d{1,2})?)(?!\d|[.,]\d)/giu;
const reserved = "delivery|delivered|shipping|freight|postage|carriage|base|cost|costs|total|totals|the|mandatory|price|prices|fee|fees|USD|EUR|GBP|quote|" +
  "supplier|vendor|offer|bid|includes?|plus|and|with|all-in|it|its|they|their|both|each|all|neither|this|that|these|those|we|you|he|she|our|your|my|for|at|in|on|" +
  "from|to|by|after|before|then|so|but|also|only|now|today|currently|here|there|free|standard|home|local|order|orders|additional|extra|included|including|net|gross|final|list|sticker|current|new|" +
  "monday|tuesday|wednesday|thursday|friday|saturday|sunday|with|no|yes|great|good|note|source|verified|confirmed|unknown|is|I|correction|corrected|update|updated|revised|revision|amended|edit|error|sorry|actually|deposit|setup|installation|handling|" +
  "packaging|insurance|discount|rebate|credit|refund|previous|earlier|original|latest|result|results|answer|summary|winner|cheapest|best|amount|balance|budget|item|unit|product|service|tax|taxes|vat|gst|duty|duties|customs|tariff|minimum|maximum|min|max|average|median|typical|express|overnight|economy|priority|" +
  "expedited|regular|retail|wholesale|market|monthly|annual|weekly|daily|first|second|third|last|next|lowest|highest|higher|lower|rush|optional|estimated|expected|reduced|sale|promo|warranty|support|installments?|nothing|none";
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
  return text.replace(/[*_]/g, "").split(/[;\n]|\.\s+|\s+(?:vs\.?|versus|while|whereas)\s+|,\s+(?!(?:shipping|delivery|freight|postage|carriage)\b)(?=(?:supplier |quote |vendor )?\w+ (?:base|delivered|delivery|shipping|costs|USD|[$€£]))/i)
    .map(row => row.trim()).filter(Boolean);
}

// The forms a sentence may have, as a whole, with # for an amount.
const form = (...parts) => new RegExp("^" + parts.join("") + "$", "iu");
const offer = "(?:the )?(?<kind>(?:supplier|vendor|quote|option|offer|bid) )?(?<name>(?!(?:" + reserved + ")(?![\\p{L}\\p{N}_-]))(?=\\d*\\p{L})[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,24})(?: (?:Ltd|LLC|Inc|GmbH|Co))?(?:['’]s)?(?: ?[:|,]| [–-])? ";
const charge = "(?:shipping|delivery|freight|postage|carriage)(?: (?:fee|cost|charge))?";
const colon = "(?: is|:)? ", must = "(?:an? )?(?:(?:mandatory|required) )?";
const unsaid = "(?:unknown|unclear|missing|unconfirmed|unavailable|unspecified|TBD|not (?:yet )?(?:known|given|provided|confirmed|specified))(?: yet)?";
const openFee = "(?:" + charge + "(?: USD| EUR| GBP)?(?: is|:)?(?: still| currently)? " + unsaid + "|(?:an )?(?:unknown|unconfirmed|unspecified) " + charge + ")";
const asks = "(?:(?:is|quotes|quoted|charges|asks|costs)(?: at)? )?", basis = "(?:base(?: price)?" + colon + ")";
const all = "(?:delivered|all-in|all in|(?:including|with free) (?:delivery|shipping)|(?:delivery|shipping) (?:is )?(?:included|free))";
const net = " (?:before|excluding|without) " + charge;
const forms = {
  bare: form(offer, "(?:price", colon, "|(?:is|quotes|quoted)(?: at)? )?#"),
  base: form(offer, "(?:", basis, "#(?:", net, ")?|", asks, "#(?: base|", net, ")|price", colon, "#", net, ")"),
  both: form(offer, "(?:", basis, "|price", colon, "|", asks, ")#(?: base)?(?:,|,? plus|,? and| \\+) ", must, "(?:# (?:for )?", charge, "|", charge, colon, "#)"),
  open: form(offer, "(?:", basis, "|price", colon, "|", asks, ")#(?: base)?(?:,|,? plus|,? and|,? but| \\+) ", openFee),
  total: form(offer, "(?:(?:total )?delivered(?: price| total| cost)?", colon, "#|", asks, "#,? ", all, ")"),
  fee: form("(?:", offer, ")?", must, charge, colon, "#"),
  free: form("(?:", offer, ")?(?:free (?:delivery|shipping)|(?:delivery|shipping) (?:is )?(?:included|free))"),
  unsaid: form("(?:", offer, ")?", openFee),
};
// A sentence that says nothing about a price.
const things = "(?:(?:supplier|vendor|quote) )?(?:quotes?|prices?|figures?|numbers?|results?|details|pages?|sites?|websites?|emails?|messages?|PDFs?|files?|documents?|suppliers?|vendors?|sources?|quantit(?:y|ies)|amounts?)";
const leading = new RegExp("^" + offer, "iu");
const remark = form("(?:(?:hi|hello|done|sources?|source page|checked|verified|confirmed)|(?:(?:I|we) )?(?:have )?(?:checked|verified|confirmed|read|opened|found) (?:(?:the|both|all|these|your|requested) )*",
  things, "|(?:here|these) are (?:the |my |your )?(?:requested )?", things, "|(?:both|all|the|these) (?:prices|quotes) are (?:current|confirmed|verified))?(?: today)?:?");

// "for 10 units" and a date that still holds say nothing about the sum.
function plain(text) {
  const today = new Date().toLocaleDateString("sv");
  return text.replace(units, " ").replace(dated, (term, ends, date) => ends && date < today ? term : " ")
    .replace(/\s+/g, " ").replace(/ (?=[,.!])/g, "").replace(/[\s.!,]+$/, "").trim();
}

function readQuote(text) {
  const prices = amounts(text), row = plain(text.replace(money, "#"));
  if (!prices.length && remark.test(plain(text.replace(/https?:\/\/\S+|@[\p{L}\p{N}_-]+/gu, " ")))) return;
  const [kind, match] = Object.entries(forms).map(([name, pattern]) => [name, pattern.exec(row)])
    .find(([, found]) => found && /^(?:[A-Z\d]|$)/.test(found.groups.name ?? "")) ?? [];
  if (!match || prices.some(p => !Number.isSafeInteger(p.cents) || p.cents > 99_999_999_999 || p.symbol !== prices[0].symbol)) {
    return { id: /^[A-Z\d]\S*/.exec(leading.exec(row)?.groups.name)?.[0], uncertain: true };
  }
  const id = match.groups.name ?? "", called = Boolean(match.groups.kind), [first, second] = prices.map(p => p.cents);
  if (kind === "free") return { id, called, fee: 0 };
  if (kind === "unsaid") return { id, called, missing: true };
  const item = { id, called, symbol: prices[0].symbol, units: units.exec(text)?.[1] };
  if (kind === "fee") return { ...item, fee: first };
  if (kind === "total") return { ...item, total: first };
  if (kind === "both") return { ...item, base: first, fee: second };
  if (kind === "bare") return { ...item, price: first };
  return { ...item, base: first, missing: kind === "open" };
}

// "Delivery $18" is for the offer it follows in the same report, and only if
// that is the one offer there whose fee is still open.
function ownFees(rows) {
  const offers = new Map();
  let last;
  return rows.map(row => {
    if (!row.id && !row.uncertain) {
      const open = [...offers].filter(([, offer]) => !offer.settled).map(([id]) => id);
      const id = open.length ? open.length === 1 && open[0] === last && last : row.fee === 0 && offers.size === 1 && last;
      if (!id) return { ...row, uncertain: true };
      row = { ...row, id };
    }
    if (row.id) {
      const offer = offers.get(row.id) ?? {};
      offer.settled ||= row.fee !== undefined || row.total !== undefined || row.missing;
      offers.set(last = row.id, offer);
    }
    return row;
  });
}

// A guest can supply just a missing term on its second visit. Keep
// unrelated figures, and retire an unknown only for the same offer.
// A changed amount still needs reconciliation if both versions are given.
function offerRows(post) {
  const { handle = "", message, previous } = typeof post === "string" ? { message: post } : post;
  const read = text => ownFees(rows(codeFirst(text)).map(row => ({ row: readQuote(row), text: row })).filter(item => item.row)
    .map(({ row, text }) => ({ ...row, handle, text })));
  if (!previous) return read(message);
  const prior = read(previous), latest = read(message).map(row => ({ ...row, reply: true }));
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
// A name counts as an offer if it is one letter, is called a supplier or a
// quote somewhere, or is in the request, where a bot's @handle and the first
// word of a sentence don't count. "Refurbished delivered $60" may be anything.
export function deliveredTotals(posts, request = "") {
  const mismatch = inconsistentTerms(posts);
  if (mismatch) return { gap: mismatch };
  const items = new Map(), given = new Map(), unread = [], called = new Set(), quantities = new Set();
  const names = (text, id) => new RegExp("(?<![\\p{L}\\p{N}])" + id + "(?![\\p{L}\\p{N}])", "u").test(text);
  const named = request.replace(/@[\p{L}\p{M}\p{N}_~-]+|(?<=^|[.!?\n]\s*)\p{L}+/gu, " ");
  const isOffer = id => /^[A-Z]$/.test(id) || called.has(key(id)) || names(named, id);
  let symbol, conflict = false, uncertain = false;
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
  for (const [from, post] of posts.entries()) {
    for (const row of offerRows(post)) {
      if (row.called) called.add(key(row.id));
      if (row.uncertain) { unread.push(row); continue; }
      if (row.units || (row.price ?? row.base ?? row.total) !== undefined) quantities.add(row.units);
      if (row.symbol && symbol && row.symbol !== symbol) return { gap: "The quotes use different currencies. A comparable currency is missing." };
      symbol ??= row.symbol;
      const id = key(row.id);
      if (!items.has(id)) items.set(id, { id: row.id, prices: [], fees: new Set() });
      const item = items.get(id);
      if (row.price !== undefined) item.prices.push({ cents: row.price, from });
      if (row.fee !== undefined) item.fees.add(from);
      merge(item, row);
    }
  }
  if (!symbol && !items.size && !unread.some(row => amounts(row.text).length)) return null;
  const values = [...items.values()];
  // "A is $113" doesn't say whether delivery is in it. It is a base price
  // only beside that guest's own fee, or while no report gives a fee.
  for (const item of values) for (const { cents, from } of item.prices) {
    if (item.base === undefined && item.total === undefined && [...item.fees].every(fee => fee === from)) item.base = cents;
    else if (![item.base, item.total, item.base + item.fee].includes(cents)) uncertain = true;
  }
  if (unread.length || quantities.size > 1 || !values.every(item => isOffer(item.id))) uncertain = true;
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
  // A sentence that could not be read may have given the missing term, unless
  // it is about another offer. So may any reply of the guest who left it open.
  const answered = (item, handle) => unread.some(row => row.reply && row.handle === handle || names(row.text, item.id) ||
    !(row.id && isOffer(row.id)) && !values.some(other => names(row.text, other.id)));
  const open = missing.filter(item => isOffer(item.id)).flatMap(item => (item.missing ?? []).filter(({ handle }) => !answered(item, handle)));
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
